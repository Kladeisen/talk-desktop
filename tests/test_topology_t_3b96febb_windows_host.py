"""t_3b96febb W3: a Windows machine's own local backend hosts the pop-out windows for a remote chat.

Topology: Hermes Desktop on Windows, chat on a remote Linux gateway. The renderer already claims a
host:'renderer' lease on the viewer's OWN backend (connectionId 'local') and launches there; this file
covers the broker half on that Windows backend. Settled design (fix card t_c21748ab):

* windows_helper(root) returns [sys.executable, '-I', <root>/companion/win/helper.py] iff that file and
  <root>/companion/win/<arch>/WebView2Loader.dll exist; arch from platform.machine().upper():
  AMD64 -> x64, ARM64 -> arm64, anything else -> no helper.
* win32 with a helper: capabilities desktopWindows True, rendererHost True, platform 'win32' (cheap,
  no subprocess). launch() Popens exactly that argv with creationflags CREATE_NEW_PROCESS_GROUP |
  CREATE_NO_WINDOW and an allowlisted env (SYSTEMROOT, WINDIR, LOCALAPPDATA, APPDATA, USERPROFILE,
  TEMP, TMP, USERNAME if set; PATH = <SYSTEMROOT>\\System32;<SYSTEMROOT>;
  WEBVIEW2_DEFAULT_BACKGROUND_COLOR=00000000; nothing else).
* --check runs argv + ['--check'] (timeout 10, same env and flags); a non-zero exit is a 503 that starts
  'Missing Windows runtime: Microsoft Edge WebView2 Runtime'.
* The T3 SSH-session refusal (t_c831aaa7) applies on win32 too, before the helper is consulted.

Standalone: no H2 fixtures. Every platform input is mocked (sys.platform, platform.machine, env,
subprocess.run / Popen), so it runs on Linux CI. Each test loads a fresh copy of the broker from a
fake plugin root in tmp (dashboard/ copied there), so the broker's own default root is the fake one.
The xfail cases are strict and accept only an AssertionError, so they fail for the asserted reason
and not for a missing name; the controls pass on d7257ba, on 60abbdc and after the fix.
"""
import importlib.util
import platform
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

# The broker's deps import on the real platform: pydantic's zoneinfo import reads sysconfig, which
# breaks under a mocked sys.platform. Each test then loads the broker itself after its mocks.
import fastapi  # noqa: F401

ROOT = Path(__file__).resolve().parents[1]
W3 = pytest.mark.xfail(strict=True, raises=AssertionError, reason='t_3b96febb W3: Windows local backend hosts pop-out windows')

CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW = 0x00000200, 0x08000000
PARENT_ENV = {
    'SYSTEMROOT': 'C:\\Windows', 'WINDIR': 'C:\\Windows', 'LOCALAPPDATA': 'C:\\Users\\viewer\\AppData\\Local',
    'APPDATA': 'C:\\Users\\viewer\\AppData\\Roaming', 'USERPROFILE': 'C:\\Users\\viewer',
    'TEMP': 'C:\\Users\\viewer\\AppData\\Local\\Temp', 'TMP': 'C:\\Users\\viewer\\AppData\\Local\\Temp', 'USERNAME': 'viewer',
}
# Must never reach the helper: a browser-arguments override, an interpreter path, an agent socket.
HOSTILE_ENV = {
    'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS': '--remote-debugging-port=9222',
    'PYTHONPATH': 'C:\\evil', 'SSH_AUTH_SOCK': '\\\\.\\pipe\\openssh-ssh-agent',
}
HELPER_ENV = {**PARENT_ENV, 'PATH': 'C:\\Windows\\System32;C:\\Windows', 'WEBVIEW2_DEFAULT_BACKGROUND_COLOR': '00000000'}
WEBVIEW2_MISSING = 'Missing Windows runtime: Microsoft Edge WebView2 Runtime'
SSH_REASON = "This backend runs in an SSH session, so it can't open windows on the viewer's screen"
POPOUT_HINT = "; shift-click the pet for Hermes' own pop-out"


class Spawned(Exception):
    """Raised by the fake Popen once it has recorded the launch: no window, no 5 s ready wait."""


def plugin_root(tmp_path, helper=True, dlls=('x64', 'arm64')):
    root = tmp_path / 'plugin'
    shutil.copytree(ROOT / 'dashboard', root / 'dashboard', ignore=shutil.ignore_patterns('__pycache__'))
    win = root / 'companion' / 'win'
    win.mkdir(parents=True)
    if helper:
        (win / 'helper.py').write_text('# fake W3 helper\n')
    for arch in dlls:
        (win / arch).mkdir()
        (win / arch / 'WebView2Loader.dll').write_bytes(b'MZ')
    return root


def load_broker(root):
    spec = importlib.util.spec_from_file_location(f'w3_broker_{abs(hash(str(root)))}', root / 'dashboard' / 'companion_broker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def spawn(monkeypatch):
    """Record every subprocess.run / Popen. run answers like a --check (exit code in spawn.check_rc)."""
    class Spawn:
        runs, popens, check_rc = [], [], 0
    record = Spawn()
    class Done:
        def __init__(self, rc):
            self.returncode, self.stdout, self.stderr = rc, 'WebView2 131.0.2903.70\n' if rc == 0 else '', '' if rc == 0 else 'WebView2 runtime not found'
    def run(argv, **kwargs):
        record.runs.append((list(argv), kwargs))
        return Done(record.check_rc)
    def popen(argv, **kwargs):
        record.popens.append((list(argv), kwargs))
        raise Spawned()
    monkeypatch.setattr(subprocess, 'run', run)
    monkeypatch.setattr(subprocess, 'Popen', popen)
    return record


def windows(monkeypatch, machine='AMD64', ssh=None):
    """A Windows host as the broker sees it. ssh: None, ('env', NAME) or ('argv', flag)."""
    monkeypatch.setattr(sys, 'platform', 'win32')
    monkeypatch.setattr(platform, 'machine', lambda: machine)
    for name in ('SSH_CONNECTION', 'SSH_CLIENT', 'TALK_DESKTOP_SSH_DESKTOP_WINDOWS'):
        monkeypatch.delenv(name, raising=False)
    for name, value in {**PARENT_ENV, **HOSTILE_ENV}.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(sys, 'argv', [a for a in sys.argv if a != '--ssh-session-token-file'])
    if ssh and ssh[0] == 'env':
        monkeypatch.setenv(ssh[1], '192.0.2.10 50522 198.51.100.20 22')
    elif ssh:
        monkeypatch.setattr(sys, 'argv', [*sys.argv, ssh[1], 'C:\\token'])


def renderer_owner(module, root):
    """A host:'renderer' lease for a chat on a remote connection, with a published presentation."""
    broker = module.Broker(root)
    owner = broker.claim({'profile': 'default', 'connection': 'ssh-b', 'host': 'renderer'})
    broker.pulse({**owner, 'state': {'lifecycle': 'idle', 'capabilities': [], 'status': '', 'bands': [], 'muted': False}})
    return broker, owner


def launch_outcome(module, broker, owner):
    """('spawned',) when the fake Popen ran, ('http', status, detail) when the broker refused."""
    try:
        broker.launch(owner)
    except Spawned:
        return ('spawned',)
    except module.HTTPException as error:
        return ('http', error.status_code, str(error.detail))
    return ('returned',)


def helper_argv(root):
    return [sys.executable, '-I', str(root / 'companion' / 'win' / 'helper.py')]


# ── (a) both files, AMD64: desktop windows ──────────────────────────────

@W3
@pytest.mark.parametrize('machine', ['AMD64', 'amd64', 'ARM64'])
def test_a_win32_with_helper_and_webview2_loader_has_desktop_windows(tmp_path, monkeypatch, spawn, machine):
    root = plugin_root(tmp_path)
    windows(monkeypatch, machine)
    module = load_broker(root)
    caps = module.Broker.capabilities()
    assert (caps.get('desktopWindows'), caps.get('rendererHost'), caps.get('platform')) == (True, True, 'win32'), \
        f'a Windows backend with companion/win/helper.py and the {machine} WebView2Loader.dll reports {caps}'
    assert caps.get('reason') == ''
    assert spawn.runs == [] and spawn.popens == [], 'capabilities must stay cheap: no subprocess'


# ── (b) controls: no helper -> no desktop windows, no subprocess (pass today) ──

@pytest.mark.parametrize('layout', [
    pytest.param({'helper': True, 'dlls': ()}, id='dll-missing'),
    pytest.param({'helper': True, 'dlls': ('arm64',)}, id='dll-for-other-arch'),
    pytest.param({'helper': False, 'dlls': ('x64', 'arm64')}, id='helper-missing'),
    pytest.param({'helper': True, 'dlls': ('x64', 'arm64'), 'machine': 'X86'}, id='arch-x86'),
])
def test_b_win32_without_a_usable_helper_has_no_desktop_windows(tmp_path, monkeypatch, spawn, layout):
    layout = dict(layout)
    machine = layout.pop('machine', 'AMD64')
    root = plugin_root(tmp_path, **layout)
    windows(monkeypatch, machine)
    module = load_broker(root)
    caps = module.Broker.capabilities()
    assert caps['desktopWindows'] is False and caps['platform'] == 'win32'
    assert isinstance(caps['reason'], str) and caps['reason'].strip()
    broker, owner = renderer_owner(module, root)
    try:
        outcome = launch_outcome(module, broker, owner)
        assert outcome[:2] == ('http', 503) and outcome[2].strip(), outcome
        assert broker.child is None
    finally:
        broker.close()
    assert spawn.runs == [] and spawn.popens == [], 'no helper: nothing may be spawned or checked'


# ── (c) launch: argv, creation flags, allowlisted env ───────────────────

@W3
def test_c_win32_launch_popens_the_helper_detached_with_an_allowlisted_env(tmp_path, monkeypatch, spawn):
    root = plugin_root(tmp_path)
    windows(monkeypatch)
    module = load_broker(root)
    broker, owner = renderer_owner(module, root)
    try:
        outcome = launch_outcome(module, broker, owner)
    finally:
        broker.close()
    assert outcome == ('spawned',), f'a host:renderer launch on a Windows backend with the helper did not spawn it: {outcome}'
    assert len(spawn.popens) == 1
    argv, kwargs = spawn.popens[0]
    assert argv == helper_argv(root)
    assert kwargs.get('creationflags') == CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW, kwargs.get('creationflags')
    env = kwargs.get('env')
    assert env == HELPER_ENV, f'helper env is not the allowlist: {env}'
    for name in HOSTILE_ENV:
        assert name not in env
    assert [n for n in env if n.startswith('WEBVIEW2_')] == ['WEBVIEW2_DEFAULT_BACKGROUND_COLOR']
    # The --check ran first with the same argv, env and flags.
    assert [r[0] for r in spawn.runs] == [helper_argv(root) + ['--check']]
    assert spawn.runs[0][1].get('env') == HELPER_ENV and spawn.runs[0][1].get('creationflags') == CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW


# ── (d) --check fails: WebView2 runtime missing ─────────────────────────

@W3
def test_d_win32_check_failure_is_a_503_naming_the_webview2_runtime(tmp_path, monkeypatch, spawn):
    root = plugin_root(tmp_path)
    windows(monkeypatch)
    spawn.check_rc = 1
    module = load_broker(root)
    broker, owner = renderer_owner(module, root)
    try:
        outcome = launch_outcome(module, broker, owner)
        assert outcome[:2] == ('http', 503) and outcome[2].startswith(WEBVIEW2_MISSING), \
            f'launch with a failing --check gave {outcome}, want 503 starting {WEBVIEW2_MISSING!r}'
        assert broker.child is None
    finally:
        broker.close()
    assert len(spawn.runs) == 1, spawn.runs
    argv, kwargs = spawn.runs[0]
    assert argv == helper_argv(root) + ['--check'] and kwargs.get('timeout') == 10
    assert kwargs.get('env') == HELPER_ENV
    assert kwargs.get('creationflags') == CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
    assert spawn.popens == []


# ── (e) win32 inside an SSH session: refused like T3 on Linux ───────────

@W3
@pytest.mark.parametrize('ssh', [('env', 'SSH_CONNECTION'), ('env', 'SSH_CLIENT'), ('argv', '--ssh-session-token-file')], ids=lambda s: s[1])
def test_e_win32_backend_in_an_ssh_session_refuses_desktop_windows(tmp_path, monkeypatch, spawn, ssh):
    root = plugin_root(tmp_path)  # a usable helper: only the SSH signal may refuse
    windows(monkeypatch, ssh=ssh)
    module = load_broker(root)
    caps = module.Broker.capabilities()
    assert (caps['desktopWindows'], caps['reason']) == (False, SSH_REASON), f'win32 backend with {ssh[1]} reports {caps}'
    broker, owner = renderer_owner(module, root)
    try:
        outcome = launch_outcome(module, broker, owner)
        assert outcome == ('http', 503, SSH_REASON + POPOUT_HINT), outcome
        assert broker.child is None
    finally:
        broker.close()
    assert spawn.runs == [] and spawn.popens == [], 'an SSH-session backend must not spawn or check a helper'


# ── Linux control: today's values on Wayland ────────────────────────────

def test_linux_wayland_control_reports_todays_values(tmp_path, monkeypatch, spawn):
    root = plugin_root(tmp_path)
    monkeypatch.setattr(sys, 'platform', 'linux')
    for name in ('SSH_CONNECTION', 'SSH_CLIENT', 'TALK_DESKTOP_SSH_DESKTOP_WINDOWS'):
        monkeypatch.delenv(name, raising=False)
    module = load_broker(root)
    monkeypatch.setattr(module, 'wayland_display', lambda: 'wayland-1')
    exists = module.os.path.exists
    monkeypatch.setattr(module.os.path, 'exists', lambda path: path == '/usr/bin/python' or exists(path))
    assert module.Broker.capabilities() == {'desktopWindows': True, 'rendererHost': True, 'platform': 'linux', 'reason': ''}
    assert spawn.runs == [] and spawn.popens == []
