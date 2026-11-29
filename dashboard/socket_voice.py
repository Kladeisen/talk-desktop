"""Socket voice engines: xAI Grok Voice and Google Gemini Live.

Both providers speak over a WebSocket the renderer opens itself. This module owns the backend half:
which key to use, minting a short-lived token with it (the key never reaches the renderer), and the
first message the renderer sends (Grok ``session.update`` / Gemini ``setup``). Instructions and tools
come from the same builder the OpenAI engine uses, so persona, chat handoff and confirmation policy
are identical across engines.

Wire references (checked 2026-11-15):
- xAI: docs.x.ai/developers/model-capabilities/audio/speech-to-speech and .../ephemeral-tokens —
  ``POST /v1/realtime/client_secrets`` with the API key; the browser passes the token as the
  WebSocket subprotocol ``xai-client-secret.<token>``; OpenAI-Realtime-shaped events, PCM16 24 kHz.
- Gemini: ai.google.dev/gemini-api/docs/live-api (get-started-websocket, ephemeral-tokens, tools,
  session-management) — ``POST /v1beta/auth_tokens`` with the API key; the browser connects to
  ``BidiGenerateContentConstrained?access_token=<token>``; input PCM16 16 kHz, output 24 kHz;
  connections last about 10 minutes and continue through ``sessionResumption``.
"""

from __future__ import annotations

import datetime as _dt
import os
from typing import Any, Callable, Iterable

PROVIDERS = ("grok", "gemini")

GROK_DEFAULT_MODEL = "grok-voice-latest"  # alias for grok-voice-3.0
GROK_VOICES = ("eve", "ara", "leo", "rex", "sal")
GROK_DEFAULT_VOICE = "eve"
GROK_WS_URL = "wss://api.x.ai/v1/realtime"
GROK_CLIENT_SECRETS_URL = "https://api.x.ai/v1/realtime/client_secrets"
GROK_TOKEN_SECONDS = 600
GROK_RATE = 24_000

GEMINI_DEFAULT_MODEL = "gemini-3.8-live"
# Prebuilt Live voices; names are case-sensitive on the wire.
GEMINI_VOICES = ("Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr")
GEMINI_DEFAULT_VOICE = "Puck"
GEMINI_WS_URL = ("wss://generativelanguage.googleapis.com/ws/"
                 "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained")
GEMINI_AUTH_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens"
# One token covers the call and its resumptions (Google: reconnects within expireTime may reuse it).
GEMINI_TOKEN_HOURS = 4
GEMINI_INPUT_RATE = 16_000
GEMINI_OUTPUT_RATE = 24_000

KEY_NAMES = {
    "grok": ("TALK_XAI_API_KEY", "XAI_API_KEY"),
    "gemini": ("TALK_GEMINI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"),
}
NO_KEY_CODE = {"grok": "XAI_NO_KEY", "gemini": "GEMINI_NO_KEY"}
KEY_REJECTED_CODE = {"grok": "XAI_KEY_REJECTED", "gemini": "GEMINI_KEY_REJECTED"}


class SocketVoiceError(Exception):
    """A start failure with a stable code the desktop words plainly. Never carries a key."""

    def __init__(self, code: str, message: str, status: int = 502):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.status = status


def check_provider(provider: str) -> str:
    p = str(provider or "").strip().lower()
    if p not in PROVIDERS:
        raise SocketVoiceError("SOCKET_PROVIDER", f"unknown voice provider '{p}'", 400)
    return p


def resolve_key(provider: str, lookup: Callable[[str], str | None]) -> tuple[str, str]:
    """(key, env name) from the first configured name. A name set but blank is a refusal, not a skip."""
    for name in KEY_NAMES[provider]:
        value = lookup(name)
        if value is None:
            continue
        value = str(value).strip()
        if not value:
            raise SocketVoiceError(NO_KEY_CODE[provider], f"{name} is set but empty", 503)
        return value, name
    raise SocketVoiceError(NO_KEY_CODE[provider], "no API key (" + " or ".join(KEY_NAMES[provider][1:]) + ")", 503)


def resolve_voice(provider: str, requested: str | None) -> str:
    if provider == "grok":
        v = str(requested or "").strip().lower()
        return v if v in GROK_VOICES else GROK_DEFAULT_VOICE
    v = str(requested or "").strip()
    return v if v in GEMINI_VOICES else GEMINI_DEFAULT_VOICE


def resolve_model(provider: str, settings: dict | None) -> str:
    settings = settings or {}
    key = "grokModel" if provider == "grok" else "geminiModel"
    env = "TALK_GROK_MODEL" if provider == "grok" else "TALK_GEMINI_MODEL"
    raw = os.environ.get(env) or str(settings.get(key) or "")
    raw = raw.strip()
    if provider == "gemini":
        raw = raw.removeprefix("models/")
    return raw or (GROK_DEFAULT_MODEL if provider == "grok" else GEMINI_DEFAULT_MODEL)


# ── first message ──────────────────────────────────────────────────────────

def grok_session_update(instructions: str, tools: Iterable[dict], voice: str) -> dict[str, Any]:
    """OpenAI-Realtime-shaped session.update that xAI accepts. The model rides the socket URL."""
    session: dict[str, Any] = {
        "type": "realtime",
        "instructions": instructions,
        "voice": voice,
        "turn_detection": {"type": "server_vad"},
        "audio": {
            "input": {
                "format": {"type": "audio/pcm", "rate": GROK_RATE},
                # Cumulative user transcripts (conversation.item.input_audio_transcription.updated).
                "transcription": {"model": "grok-transcribe"},
            },
            "output": {"format": {"type": "audio/pcm", "rate": GROK_RATE}},
        },
    }
    tools = list(tools or [])
    if tools:
        session["tools"] = [{"type": "function", "name": t["name"], "description": t.get("description", ""),
                             "parameters": t.get("parameters") or {"type": "object", "properties": {}}}
                            for t in tools]
        session["tool_choice"] = "auto"
    return {"type": "session.update", "session": session}


def _gemini_schema(value: Any) -> Any:
    """JSON-Schema type names upper-cased into the Live API's Type enum."""
    if isinstance(value, dict):
        return {k: (v.upper() if k == "type" and isinstance(v, str) else _gemini_schema(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [_gemini_schema(v) for v in value]
    return value


def gemini_setup(instructions: str, tools: Iterable[dict], voice: str, model: str,
                 thinking_level: str = "LOW") -> dict[str, Any]:
    """The Live API's first message. Tools are NON_BLOCKING so the voice keeps talking while the chat
    works (supported on 3.8 Live, required on 3.8 Live Extended Thinking)."""
    setup: dict[str, Any] = {
        "model": "models/" + model.removeprefix("models/"),
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}},
        },
        "systemInstruction": {"parts": [{"text": instructions}]},
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
        "sessionResumption": {},
        # Audio-only sessions stop near 15 minutes without compression.
        "contextWindowCompression": {"slidingWindow": {}},
    }
    # Extended Thinking refuses a setup without a thinking level ("Thinking level must be specified");
    # plain 3.8 Live refuses one that has it. LOW keeps the delay closest to the plain model.
    if "extended-thinking" in model:
        setup["generationConfig"]["thinkingConfig"] = {"thinkingLevel": thinking_level}
    tools = list(tools or [])
    if tools:
        setup["tools"] = [{"functionDeclarations": [
            {"name": t["name"], "description": t.get("description", ""),
             "parameters": _gemini_schema(t.get("parameters") or {"type": "object", "properties": {}}),
             "behavior": "NON_BLOCKING"} for t in tools]}]
    return {"setup": setup}


# ── tokens ─────────────────────────────────────────────────────────────────

def _scrub(text: str, secret: str) -> str:
    text = str(text or "")
    return text.replace(secret, "[key]") if secret else text


def _raise_for(provider: str, status: int, body: str, key: str) -> None:
    detail = _scrub(body, key)[:200]
    # Both vendors answer a bad key with 400 (checked live 2026-11-15): "Incorrect API key provided" /
    # "API key not valid".
    if status in (401, 403) or (status == 400 and "api key" in str(body or "").lower()):
        raise SocketVoiceError(KEY_REJECTED_CODE[provider], f"the API key was rejected ({status})")
    if status == 429:
        raise SocketVoiceError("LIVE_QUOTA_REACHED", f"{provider} quota or rate limit ({status})")
    raise SocketVoiceError("SOCKET_TOKEN_FAILED", f"{provider} token request failed ({status}): {detail}")


def parse_grok_token(payload: Any) -> str:
    if isinstance(payload, dict):
        for cand in (payload.get("value"), (payload.get("client_secret") or {}).get("value")
                     if isinstance(payload.get("client_secret"), dict) else payload.get("client_secret"),
                     payload.get("token")):
            if isinstance(cand, str) and cand:
                return cand
    raise SocketVoiceError("SOCKET_TOKEN_FAILED", "xAI token response had no value")


def parse_gemini_token(payload: Any) -> str:
    name = payload.get("name") if isinstance(payload, dict) else None
    if isinstance(name, str) and name:
        return name
    raise SocketVoiceError("SOCKET_TOKEN_FAILED", "Gemini token response had no name")


def mint_grok_token(key: str, post: Callable[..., Any]) -> str:
    try:
        r = post(GROK_CLIENT_SECRETS_URL, json={"expires_after": {"seconds": GROK_TOKEN_SECONDS}},
                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"}, timeout=20)
    except OSError as exc:
        raise SocketVoiceError("SOCKET_UNREACHABLE", "could not reach xAI") from exc
    if r.status_code != 200:
        _raise_for("grok", r.status_code, r.text, key)
    return parse_grok_token(r.json())


def mint_gemini_token(key: str, post: Callable[..., Any], now: _dt.datetime | None = None) -> str:
    now = now or _dt.datetime.now(tz=_dt.timezone.utc)
    stamp = lambda d: d.strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    body = {"uses": 1, "expireTime": stamp(now + _dt.timedelta(hours=GEMINI_TOKEN_HOURS)),
            "newSessionExpireTime": stamp(now + _dt.timedelta(minutes=2))}
    try:
        r = post(GEMINI_AUTH_TOKENS_URL, json=body,
                 headers={"x-goog-api-key": key, "Content-Type": "application/json"}, timeout=20)
    except OSError as exc:
        raise SocketVoiceError("SOCKET_UNREACHABLE", "could not reach Google") from exc
    if r.status_code != 200:
        _raise_for("gemini", r.status_code, r.text, key)
    return parse_gemini_token(r.json())


def build_session(provider: str, *, key: str, instructions: str, tools: list[dict], voice: str,
                  model: str, post: Callable[..., Any]) -> dict[str, Any]:
    """Everything the renderer needs to open the call. Holds the token, never the key."""
    if provider == "grok":
        token = mint_grok_token(key, post)
        return {"provider": "grok", "model": model, "voice": voice,
                "url": f"{GROK_WS_URL}?model={model}", "protocols": [f"xai-client-secret.{token}"],
                "first": grok_session_update(instructions, tools, voice),
                "inputRate": GROK_RATE, "outputRate": GROK_RATE}
    token = mint_gemini_token(key, post)
    from urllib.parse import quote
    return {"provider": "gemini", "model": model, "voice": voice,
            "url": f"{GEMINI_WS_URL}?access_token={quote(token, safe='')}", "protocols": [],
            "first": gemini_setup(instructions, tools, voice, model),
            "inputRate": GEMINI_INPUT_RATE, "outputRate": GEMINI_OUTPUT_RATE}


__all__ = [
    "GEMINI_VOICES", "GROK_VOICES", "PROVIDERS", "SocketVoiceError", "build_session", "check_provider",
    "gemini_setup", "grok_session_update", "mint_gemini_token", "mint_grok_token", "parse_gemini_token",
    "parse_grok_token", "resolve_key", "resolve_model", "resolve_voice",
]
