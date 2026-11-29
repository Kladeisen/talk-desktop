"""Grok Voice and Gemini Live engines (dashboard/socket_voice.py): keys, tokens, first messages.

No network: the token POST is a stub that records what would be sent.
"""
from __future__ import annotations

import datetime as dt
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

REPO = Path(__file__).resolve().parents[1]


def sv():
    spec = importlib.util.spec_from_file_location("socket_voice_test", REPO / "dashboard" / "socket_voice.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


TOOLS = [{"type": "function", "name": "send_to_chat", "description": "Send it.",
          "parameters": {"type": "object", "properties": {"request": {"type": "string"}}, "required": ["request"]}}]


class Post:
    def __init__(self, status=200, payload=None, text=""):
        self.calls = []
        self.status, self.payload, self.text = status, payload, text

    def __call__(self, url, **kw):
        self.calls.append((url, kw))
        return SimpleNamespace(status_code=self.status, text=self.text, json=lambda: self.payload)


@pytest.mark.parametrize("provider,env", [("grok", {"XAI_API_KEY": "xk"}), ("gemini", {"GOOGLE_API_KEY": "gk"})])
def test_key_resolution_order_and_blank_refusal(provider, env):
    m = sv()
    assert m.resolve_key(provider, env.get)[0] in ("xk", "gk")
    scoped = "TALK_XAI_API_KEY" if provider == "grok" else "TALK_GEMINI_API_KEY"
    assert m.resolve_key(provider, {**env, scoped: "scoped"}.get) == ("scoped", scoped)
    with pytest.raises(m.SocketVoiceError) as blank:
        m.resolve_key(provider, {**env, scoped: "  "}.get)
    assert blank.value.code.endswith("NO_KEY")
    with pytest.raises(m.SocketVoiceError) as none:
        m.resolve_key(provider, {}.get)
    assert none.value.status == 503


def test_grok_session_carries_token_not_key_and_openai_shaped_update():
    m = sv()
    post = Post(payload={"value": "eph-123", "expires_at": 1})
    s = m.build_session("grok", key="SECRET", instructions="Be Pippa.", tools=TOOLS, voice="ara",
                        model="grok-voice-latest", post=post)
    url, kw = post.calls[0]
    assert url == m.GROK_CLIENT_SECRETS_URL and kw["headers"]["Authorization"] == "Bearer SECRET"
    assert "SECRET" not in json.dumps(s)
    assert s["protocols"] == ["xai-client-secret.eph-123"]
    assert s["url"] == "wss://api.x.ai/v1/realtime?model=grok-voice-latest"
    sess = s["first"]["session"]
    assert s["first"]["type"] == "session.update" and sess["voice"] == "ara"
    assert sess["instructions"] == "Be Pippa." and sess["turn_detection"]["type"] == "server_vad"
    assert sess["audio"]["input"]["format"] == {"type": "audio/pcm", "rate": 24000}
    assert sess["tools"][0]["name"] == "send_to_chat" and sess["tool_choice"] == "auto"


def test_gemini_session_uses_constrained_endpoint_and_nonblocking_tools():
    m = sv()
    post = Post(payload={"name": "auth_tokens/abc/def"})
    now = dt.datetime(2026, 11, 15, 12, 0, tzinfo=dt.timezone.utc)
    m_mint = m.mint_gemini_token("GKEY", post, now=now)
    assert m_mint == "auth_tokens/abc/def"
    url, kw = post.calls[0]
    assert url == m.GEMINI_AUTH_TOKENS_URL and kw["headers"]["x-goog-api-key"] == "GKEY"
    assert kw["json"]["uses"] == 1 and kw["json"]["expireTime"] == "2026-11-15T16:00:00Z"
    s = m.build_session("gemini", key="GKEY", instructions="Be Pippa.", tools=TOOLS, voice="Kore",
                        model="gemini-3.8-live", post=post)
    assert "GKEY" not in json.dumps(s)
    assert s["url"].startswith(m.GEMINI_WS_URL + "?access_token=auth_tokens%2Fabc%2Fdef")
    setup = s["first"]["setup"]
    assert setup["model"] == "models/gemini-3.8-live"
    assert setup["generationConfig"]["speechConfig"]["voiceConfig"]["prebuiltVoiceConfig"]["voiceName"] == "Kore"
    assert "sessionResumption" in setup and setup["contextWindowCompression"] == {"slidingWindow": {}}
    decl = setup["tools"][0]["functionDeclarations"][0]
    assert decl["behavior"] == "NON_BLOCKING"
    assert decl["parameters"]["type"] == "OBJECT" and decl["parameters"]["properties"]["request"]["type"] == "STRING"
    assert (s["inputRate"], s["outputRate"]) == (16000, 24000)


@pytest.mark.parametrize("status,text,code", [
    (401, "bad key SECRET", "XAI_KEY_REJECTED"),
    # xAI's real answer to a wrong key (2026-11-15): 400, not 401.
    (400, '{"error":"Incorrect API key provided. SECRET"}', "XAI_KEY_REJECTED"),
    (429, "slow down SECRET", "LIVE_QUOTA_REACHED"),
    (500, "boom SECRET", "SOCKET_TOKEN_FAILED"),
])
def test_token_errors_are_coded_and_never_echo_the_key(status, text, code):
    m = sv()
    with pytest.raises(m.SocketVoiceError) as err:
        m.mint_grok_token("SECRET", Post(status=status, text=text))
    assert err.value.code == code and "SECRET" not in str(err.value)


def test_voice_and_model_fallbacks():
    m = sv()
    assert m.resolve_voice("grok", "REX") == "rex" and m.resolve_voice("grok", "marin") == "eve"
    assert m.resolve_voice("gemini", "puck") == "Puck"  # case-sensitive on the wire: unknown → default
    assert m.resolve_model("gemini", {"geminiModel": "models/gemini-3.8-live-extended-thinking"}) == "gemini-3.8-live-extended-thinking"
    assert m.resolve_model("grok", {}) == "grok-voice-latest"
    with pytest.raises(m.SocketVoiceError):
        m.check_provider("openai")
