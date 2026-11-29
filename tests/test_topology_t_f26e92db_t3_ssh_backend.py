"""t_f26e92db T3: a backend started inside an SSH session must not offer or open desktop windows.

Defensive contract check, not a reproduction. It does not simulate an SSH launch, a compositor or
a host display. It fixes the broker's inputs at an injected boundary and asserts what the broker
must do with them:

  1. SSH signal: env SSH_CONNECTION (variant A) or `--ssh-session-token-file <file>` in sys.argv
     (variant B). Every SSH_* variable is cleared first and sys.argv is reset to a neutral argv.
  2. Display lookup: the module's wayland_display() is replaced to return 'wayland-1' (a compositor
     is "found"). WAYLAND_DISPLAY is cleared and XDG_RUNTIME_DIR points at an empty tmp dir, so
     nothing real on this machine can be found either way.
  3. Spawn boundary: the module's subprocess.run and subprocess.Popen are recorders. In the SSH
     variants both raise Spawned; in the control, run returns returncode 0.
  4. Interpreter check: the module's os.path.exists answers True for '/usr/bin/python' (other
     paths go to the real function). Only the broker module sees this proxy.

helper_runtime() (branch feat/windows-capability-gate) is NOT replaced: that is where the fix goes.
The audit finding behind the case: a dashboard started over SSH without WAYLAND_DISPLAY falls back
to $XDG_RUNTIME_DIR/wayland-* and reports desktopWindows:true.

Fixed by t_c831aaa7: helper_runtime() refuses before the display lookup. The env
TALK_DESKTOP_SSH_DESKTOP_WINDOWS=1 (exactly '1') restores the old behaviour for a deliberate setup.

Standalone on purpose: no fixtures from the other topology files. No GTK, no network, no socket.
"""
import importlib.util
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
SSH_REASON = "This backend runs in an SSH session, so it can't open windows on the viewer's screen"
POPOUT_HINT = "; shift-click the pet for Hermes' own pop-out"
STATE = {'lifecycle': 'idle', 'capabilities': ['bots', 'hidePet'], 'status': '', 'bands': [], 'muted': False}
OWNER = {'profile': 'default', 'connection': 'local'}
NEUTRAL_ARGV = ['hermes', 'serve', '--isolated', '--host', '127.0.0.1', '--port', '0']
linux = pytest.mark.skipif(not sys.platform.startswith('linux'), reason='the Wayland path under test is Linux-only')


class Spawned(Exception):
    """The broker tried to start a process at the injected spawn boundary."""


class _OsPath:
    """os.path for the broker module only: '/usr/bin/python' exists, everything else is real."""

    def __getattr__(self, name):
        return getattr(os.path, name)

    @staticmethod
    def exists(path):
        return True if os.fspath(path) == '/usr/bin/python' else os.path.exists(path)


class _Os:
    path = _OsPath()

    def __getattr__(self, name):
        return getattr(os, name)


class Boundary:
    """The injected inputs for one test, and what the broker did at them."""

    def __init__(self, spawn_ok):
        self.calls = []
        fake = SimpleNamespace(**vars(subprocess))
        fake.run = self._recorder('run', spawn_ok)
        fake.Popen = self._recorder('Popen', False)
        self.subprocess = fake

    def _recorder(self, name, ok):
        def call(args, **kw):
            self.calls.append((name, list(args)))
            if ok:
                return SimpleNamespace(returncode=0, stdout='', stderr='')
            raise Spawned(f'subprocess.{name}({list(args)!r})')
        return call


@pytest.fixture
def backend(tmp_path, monkeypatch):
    """make(spawn_ok) -> (module, broker, client, boundary), with every input of the case injected."""
    for name in [key for key in os.environ if key.startswith('SSH_')]:
        monkeypatch.delenv(name)
    monkeypatch.delenv('WAYLAND_DISPLAY', raising=False)
    monkeypatch.delenv('TALK_DESKTOP_SSH_DESKTOP_WINDOWS', raising=False)
    xdg = tmp_path / 'xdg'
    xdg.mkdir()
    monkeypatch.setenv('XDG_RUNTIME_DIR', str(xdg))
    monkeypatch.setattr(sys, 'argv', list(NEUTRAL_ARGV))
    spec = importlib.util.spec_from_file_location('topology_t3_broker', ROOT / 'dashboard' / 'companion_broker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, 'wayland_display', lambda: 'wayland-1')
    monkeypatch.setattr(module, 'os', _Os())

    def make(spawn_ok):
        boundary = Boundary(spawn_ok)
        monkeypatch.setattr(module, 'subprocess', boundary.subprocess)
        root = tmp_path / 'plugin'
        (root / 'data').mkdir(parents=True, exist_ok=True)
        broker = module.Broker(root)
        app = FastAPI()
        app.include_router(module.make_router(broker))
        client = TestClient(app, client=('127.0.0.1', 50000), raise_server_exceptions=False)
        return module, broker, client, boundary
    return make


def call_runtime(broker):
    """runtime() as ('ok', env), (status, raw detail) for HTTPException, or ('raised', repr)."""
    try:
        return 'ok', broker.runtime()
    except HTTPException as error:
        return error.status_code, error.detail  # raw: [] or {} must not pass as an explanation
    except Exception as error:  # Spawned today: the check reached the spawn boundary
        return 'raised', repr(error)


def is_explanation(value):
    """A real explanation is a string with non-whitespace text; [], {}, None are not."""
    return isinstance(value, str) and bool(value.strip())


def ssh_connection(monkeypatch, tmp_path):
    monkeypatch.setenv('SSH_CONNECTION', '203.0.113.7 50522 192.0.2.10 22')  # documentation addresses


def ssh_client(monkeypatch, tmp_path):
    monkeypatch.setenv('SSH_CLIENT', '203.0.113.7 50522 22')  # documentation address


def ssh_session_token_file(monkeypatch, tmp_path):
    token = tmp_path / 'ssh-session-token'
    token.write_text('x')
    monkeypatch.setattr(sys, 'argv', NEUTRAL_ARGV + ['--ssh-session-token-file', str(token)])


SIGNALS = pytest.mark.parametrize('signal', [ssh_connection, ssh_client, ssh_session_token_file],
                                  ids=['SSH_CONNECTION', 'SSH_CLIENT', 'ssh-session-token-file'])


@linux
@SIGNALS
def test_t_f26e92db_t3_ssh_session_backend_refuses_desktop_windows(backend, monkeypatch, tmp_path, signal):
    signal(monkeypatch, tmp_path)
    module, broker, client, boundary = backend(spawn_ok=False)
    # Gather every fact first, so the first failing assertion still shows the whole picture.
    caps = module.Broker.capabilities()
    runtime = call_runtime(broker)
    lease = client.post('/companion/claim', json=OWNER)
    assert lease.status_code == 200, f'claim failed: {lease.status_code} {lease.text}'
    pulse = client.post('/companion/pulse', json={**lease.json(), 'state': STATE})
    assert pulse.status_code == 200, f'pulse failed: {pulse.status_code} {pulse.text}'
    launch = client.post('/companion/launch', json=lease.json())
    facts = f'caps={caps} runtime={runtime} launch={launch.status_code} {launch.text} calls={boundary.calls} child={broker.child}'

    assert caps['desktopWindows'] is False, f"desktopWindows={caps['desktopWindows']!r} | {facts}"
    assert is_explanation(caps.get('reason')), f"reason={caps.get('reason')!r} | {facts}"
    assert runtime[0] == 503, f'runtime()={runtime!r} | {facts}'
    assert is_explanation(runtime[1]), f'runtime() detail={runtime[1]!r} | {facts}'
    assert launch.status_code == 503, f'/companion/launch={launch.status_code} {launch.text} | {facts}'
    assert boundary.calls == [], f'spawn calls={boundary.calls} | {facts}'
    assert broker.child is None, f'child={broker.child!r} | {facts}'
    assert caps['reason'] == SSH_REASON, f"reason={caps['reason']!r}"
    assert runtime[1] == SSH_REASON + POPOUT_HINT, f'runtime() detail={runtime[1]!r}'
    assert launch.json().get('detail') == SSH_REASON + POPOUT_HINT, f'launch={launch.text}'


@linux
@SIGNALS
def test_t_f26e92db_t3_override_env_restores_desktop_windows_in_ssh_session(backend, monkeypatch, tmp_path, signal):
    signal(monkeypatch, tmp_path)
    monkeypatch.setenv('TALK_DESKTOP_SSH_DESKTOP_WINDOWS', '1')
    module, broker, client, boundary = backend(spawn_ok=True)
    assert_local_behaviour(module, broker, boundary)


@linux
@pytest.mark.parametrize('value', ['', '0', 'true'])
def test_t_f26e92db_t3_override_only_exact_one(backend, monkeypatch, tmp_path, value):
    ssh_connection(monkeypatch, tmp_path)
    monkeypatch.setenv('TALK_DESKTOP_SSH_DESKTOP_WINDOWS', value)
    module, broker, client, boundary = backend(spawn_ok=False)
    caps = module.Broker.capabilities()
    assert caps['desktopWindows'] is False and caps['reason'] == SSH_REASON, f'caps={caps}'
    assert call_runtime(broker) == (503, SSH_REASON + POPOUT_HINT), f'calls={boundary.calls}'
    assert boundary.calls == [], f'calls={boundary.calls}'


@linux
def test_t_f26e92db_t3_control_no_ssh_signal_keeps_desktop_windows(backend):
    module, broker, client, boundary = backend(spawn_ok=True)
    assert_local_behaviour(module, broker, boundary)


def assert_local_behaviour(module, broker, boundary):
    """What 60abbdc reports for a local backend: windows offered, the --check run once, env ok."""
    caps = module.Broker.capabilities()
    assert caps['desktopWindows'] is True, f"desktopWindows={caps['desktopWindows']!r} caps={caps}"
    assert caps['reason'] == '', f"reason={caps['reason']!r}"
    runtime = call_runtime(broker)
    assert runtime[0] == 'ok', f'runtime()={runtime!r} calls={boundary.calls}'
    assert runtime[1]['WAYLAND_DISPLAY'] == 'wayland-1', f"WAYLAND_DISPLAY={runtime[1].get('WAYLAND_DISPLAY')!r}"
    assert len(boundary.calls) == 1, f'calls={boundary.calls}'
    assert boundary.calls[0][0] == 'run' and boundary.calls[0][1][-1] == '--check', f'calls={boundary.calls}'
