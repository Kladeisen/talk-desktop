"""Topology harness, broker leg (H2): the real dashboard/companion_broker.py behind the real make_router.

The renderer leg (tools/topology-harness.mjs) runs against a FAKE broker. This file keeps that fake
honest and covers the broker's own failure paths:

* contract: every row of the fake's STATUS table (tools/topology/fakes.mjs) is reproduced on the real
  broker, which must answer the same status and message; the shared constants must match too. If they
  disagree, the renderer matrix is testing a broker that does not exist: this fails loudly.
* broker-side matrix rows, named after the harness invariants (no silent drop, no orphaned helper, no
  pet hidden on intent, lease re-acquired on return, close always works locally).

Real Broker + real make_router through FastAPI's TestClient, an injected clock and a fake helper child
(fake Popen; it only talks to the broker's real private helper server on 127.0.0.1). No GTK, no real
helper, no network beyond loopback. Run with: bash tools/topology-harness.sh (or pytest this file).
"""
import fcntl
import importlib.util
import json
import os
import re
import socket
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
FAKES = ROOT / 'tools' / 'topology' / 'fakes.mjs'
STATE = {'lifecycle': 'idle', 'capabilities': ['bots', 'hidePet'], 'status': '', 'bands': [], 'muted': False}
OWNER = {'profile': 'default', 'connection': 'local'}
linux = pytest.mark.skipif(not sys.platform.startswith('linux'), reason='the pop-out runtime is Linux-only')


# ── The fake broker's contract table (tools/topology/fakes.mjs) ───────────
def fake_contract(text=None):
    """STATUS rows and BROKER constants of the fake, read from its source (no node needed).

    Every row line must parse: a row this reader cannot read is a row nobody checks."""
    text = FAKES.read_text() if text is None else text
    block = re.search(r'^export const STATUS = \{\n(.*?)^\}', text, re.S | re.M)
    assert block, f'{FAKES.name}: export const STATUS = {{ ... }} not found'
    status, lines = {}, [line for line in block.group(1).splitlines() if line.strip() and not line.strip().startswith('//')]
    for line in lines:
        row = re.fullmatch(r"\s*(\w+): \[(\d{3}), '((?:[^'\\]|\\.)*)'\],(?:\s*//.*)?", line)
        assert row, f'{FAKES.name}: unreadable STATUS row {line.strip()!r}'
        status[row.group(1)] = (int(row.group(2)), row.group(3).replace("\\'", "'"))
    block = re.search(r'^export const BROKER = \{\n(.*?)^\}', text, re.S | re.M)
    assert block, f'{FAKES.name}: export const BROKER = {{ ... }} not found'
    constants = {key: int(value.replace('_', '')) for key, value in re.findall(r'\b([A-Z_]+): ([\d_]+)', block.group(1))}
    constants['ACTIONS'] = set(re.findall(r"'(\w+)'", re.search(r'ACTIONS: \[(.*?)\]', block.group(1)).group(1)))
    return status, constants


# ── The real broker, a clock and a fake helper child ──────────────────────
def load_broker():
    spec = importlib.util.spec_from_file_location('topology_real_broker', ROOT / 'dashboard' / 'companion_broker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Clock:
    """Injected broker clock: tests move it; the broker's own 1 s watch() loop still runs for real."""
    def __init__(self): self.t = 1000.0
    def __call__(self): return self.t
    def advance(self, seconds): self.t += seconds


class FakeChild:
    """Stands in for native_helper.py: reads the bootstrap from stdin, POSTs /ready to the broker's
    real helper server, then lives until terminated or told to exit (exit code 3 = user close)."""
    def __init__(self, world, args, env, behaviour):
        self.world, self.args, self.env, self.behaviour = world, args, env, behaviour
        self.returncode, self.terminated, self.pid = None, 0, 40000 + len(world.children)
        self.boot, self._written = None, b''
        self.stdin = SimpleNamespace(write=self._write, close=self._start)

    def _write(self, data): self._written += data

    def _start(self):
        self.boot = json.loads(self._written.decode())
        def run():
            if self.behaviour == 'dies-at-start':
                self.returncode = 1  # gone before the broker checks: 'failed to initialize its view'
            if self.behaviour != 'never-ready':
                self.post('/ready', {})
        threading.Thread(target=run, daemon=True).start()

    def post(self, path, payload, token=None, raw=None):
        """One request on the helper's private channel: (status, json body)."""
        body = raw if raw is not None else json.dumps(payload).encode()
        request = urllib.request.Request(self.boot['url'] + path, body, headers={
            'Authorization': 'Bearer ' + (self.boot['token'] if token is None else token), 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=3) as reply:
                return reply.status, json.loads(reply.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b'{}')

    def exit(self, code): self.returncode = code
    def poll(self): return self.returncode
    def terminate(self):
        self.terminated += 1
        if self.returncode is None:
            self.returncode = -15
    kill = terminate
    def wait(self, timeout=None): return self.returncode


class World:
    """One real broker + its router + every fake helper it spawned."""
    def __init__(self, tmp_path, monkeypatch, behaviour='ready', runtime=True, module=None, root=None):
        self.module = module or load_broker()
        self.root = root or tmp_path / 'plugin'
        (self.root / 'data').mkdir(parents=True, exist_ok=True)
        self.clock = Clock()
        self.broker = self.module.Broker(self.root, clock=self.clock)
        self.children, self.behaviour = [], behaviour
        fake = SimpleNamespace(**vars(subprocess))
        fake.Popen = self.popen
        monkeypatch.setattr(self.module, 'subprocess', fake)
        if runtime:
            monkeypatch.setattr(self.broker, 'helper_probe', lambda: {'argv': ['helper'], 'env': {'WAYLAND_DISPLAY': 'wayland-test'}, 'runtime': 'GTK3/WebKit2/native Wayland'})  # launch() probes via helper_probe (W1)
        app = FastAPI()
        self.router = self.module.make_router(self.broker)
        app.include_router(self.router)
        self.client = TestClient(app, client=('127.0.0.1', 50000))

    def popen(self, args, **kw):
        child = FakeChild(self, args, kw.get('env'), self.behaviour)
        self.children.append(child)
        return child

    def post(self, path, body=None, raw=None):
        """(status, detail-or-json) for one owner REST call."""
        reply = self.client.post(path, content=raw if raw is not None else json.dumps(body or {}), headers={'content-type': 'application/json'})
        data = reply.json() if reply.content else {}
        return reply.status_code, (data.get('detail', data) if reply.status_code >= 400 else data)

    def claim(self, **extra):
        status, lease = self.post('/companion/claim', {**OWNER, **extra})
        assert status == 200, lease
        return lease

    def owner(self):
        """A claimed lease with a published presentation."""
        lease = self.claim()
        assert self.post('/companion/pulse', {**lease, 'state': STATE})[0] == 200
        return lease

    def launched(self):
        lease = self.owner()
        status, reply = self.post('/companion/launch', lease)
        assert (status, reply.get('running')) == (200, True), reply
        return lease, self.children[-1]

    def alive(self): return [c for c in self.children if c.returncode is None]

    def wait(self, predicate, seconds=3.0):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(.02)
        return predicate()

    def close(self): self.broker.close()


@pytest.fixture
def world(tmp_path, monkeypatch):
    made = []
    def make(**options):
        w = World(tmp_path / str(len(made)), monkeypatch, **options)
        made.append(w)
        return w
    yield make
    for w in made:
        w.close()


# ── Contract: the fake's STATUS table == the real broker ──────────────────
# One reproducer per fake row: how the renderer (or the helper) meets that answer on the real broker.
# Each returns (status, detail). A row without a reproducer fails test_every_fake_row_is_checked.
def _owner_unavailable(make):
    w = make(); w.owner()
    return w.post('/companion/pulse', {'token': 'not-the-lease', 'generation': 'g', 'state': STATE})

def _helper_auth(make):
    w = make(); _, child = w.launched()
    status, body = child.post('/state', {}, token='wrong')
    return status, body.get('error')

def _route_local(make): return make().post('/companion/claim', {'profile': 'default', 'connection': 'remote-a'})
def _route_renderer(make): return make().post('/companion/claim', {'profile': 'default', 'connection': 'local', 'host': 'renderer'})
def _route_profile(make): return make().post('/companion/claim', {'connection': 'local'})
def _route_missing(make): return make().post('/companion/not-a-route', {})

def _already_owned(make):
    w = make(); w.claim()
    return w.post('/companion/claim', OWNER)

def _stale_generation(make):
    w = make(); lease = w.owner()
    return w.post('/companion/pulse', {**lease, 'generation': 'an-older-generation', 'state': STATE})

def _action_unavailable(make):
    w = make(); lease, child = w.launched()
    status, body = child.post('/command', {'id': 'cmd-start-0001', 'generation': lease['generation'], 'action': 'start'})
    return status, body.get('error')

def _bot_action_unavailable(make):
    w = make(); lease, child = w.launched()
    status, body = child.post('/command', {'id': 'cmd-bot-00001', 'generation': lease['generation'], 'action': 'botChat', 'bot': 'nobody'})
    return status, body.get('error')

def _no_presentation(make):
    w = make(); lease = w.claim()
    return w.post('/companion/launch', lease)

def _other_process(make):
    w = make(); lease = w.owner()
    with open(w.root / 'data' / 'companion.lock', 'a') as other:  # another plugin process holds the install lock
        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return w.post('/companion/launch', lease)

def _user_closed(make):
    w = make(); lease, child = w.launched()
    assert child.post('/closed', {})[0] == 200
    child.exit(w.module.USER_CLOSE_EXIT)
    assert w.wait(lambda: w.broker.owner is None), 'watch() reaps the helper'
    return w.post('/companion/pulse', {**lease, 'state': STATE})

def _voice_owner_gone(make):
    # The helper's /command handler is broker.command(); with the lease over, its server is shutting
    # down too, so call the handler the endpoint runs.
    w = make(); lease, _ = w.launched()
    w.broker.close()
    try:
        w.broker.command({'id': 'cmd-late-0001', 'generation': lease['generation'], 'action': 'bots'})
    except HTTPException as error:
        return error.status_code, error.detail
    return 200, None

def _helper_owner_gone(make):
    w = make(); _, child = w.launched()
    w.clock.advance(w.module.LEASE_SECONDS + 1)  # the owner stopped pulsing: /state ends the lease
    status, body = child.post('/state', {})
    return status, body.get('error')

def _presentation_too_large(make):
    w = make(); lease = w.claim()
    return w.post('/companion/pulse', {**lease, 'state': {**STATE, 'status': 'x' * w.module.MAX_BODY}})

def _image_too_large(make):
    w = make(); lease = w.claim(connection='remote-a', host='renderer')
    return w.post('/companion/host/image', {**lease, 'id': 'a' * 64, 'data': 'data:image/png;base64,' + 'A' * w.module.MAX_IMAGE_BODY})

def _too_many_pending(make):
    w = make(); lease, child = w.launched()
    for n in range(32):
        assert child.post('/command', {'id': f'cmd-bots-{n:04d}', 'generation': lease['generation'], 'action': 'bots'})[0] == 200
    status, body = child.post('/command', {'id': 'cmd-bots-9999', 'generation': lease['generation'], 'action': 'bots'})
    return status, body.get('error')

def _missing_runtime(make, monkeypatch):
    w = make(runtime=False)
    monkeypatch.setenv('WAYLAND_DISPLAY', 'wayland-1')
    failed = SimpleNamespace(returncode=1, stdout='', stderr='ValueError: Namespace GtkLayerShell not available\n')
    w.module.subprocess.run = lambda *args, **kw: failed
    return w.post('/companion/launch', w.owner())

def _view_failed(make):
    w = make(behaviour='dies-at-start')
    return w.post('/companion/launch', w.owner())

REPRODUCE = {
    'ownerUnavailable': _owner_unavailable, 'helperAuth': _helper_auth, 'routeLocal': _route_local,
    'routeRenderer': _route_renderer, 'routeProfile': _route_profile, 'routeMissing': _route_missing,
    'alreadyOwned': _already_owned, 'staleGeneration': _stale_generation, 'actionUnavailable': _action_unavailable,
    'botActionUnavailable': _bot_action_unavailable, 'noPresentation': _no_presentation, 'otherProcess': _other_process,
    'userClosed': _user_closed, 'voiceOwnerGone': _voice_owner_gone, 'helperOwnerGone': _helper_owner_gone,
    'presentationTooLarge': _presentation_too_large, 'imageTooLarge': _image_too_large, 'tooManyPending': _too_many_pending,
    'missingRuntime': _missing_runtime, 'viewFailed': _view_failed,
}
# The real message may add a detail in parentheses after the fake's text (the runtime check names
# what it missed); the fake's text must still be the exact prefix, so log searches keep matching.
DETAIL_SUFFIX = {'missingRuntime'}
FAKE_STATUS, FAKE_CONSTANTS = fake_contract()


def compare(key, fake, real):
    """None when the real broker answers what the fake's row says, else the loud complaint."""
    status, detail = real
    ok = status == fake[0] and (detail == fake[1] or (key in DETAIL_SUFFIX and isinstance(detail, str) and detail.startswith(fake[1] + ' (')))
    return None if ok else (f'fake broker contract broken: STATUS.{key} in tools/topology/fakes.mjs is {list(fake)}, '
                            f'but the real broker answers [{status}, {detail!r}]. The renderer matrix is testing a broker '
                            'that does not exist: fix the fake (or the broker) so they agree.')


def test_every_fake_row_is_checked():
    assert FAKE_STATUS, 'no STATUS rows read from tools/topology/fakes.mjs'
    assert sorted(set(FAKE_STATUS) - set(REPRODUCE)) == [], 'new fake STATUS rows need a real-broker reproducer here'
    assert sorted(set(REPRODUCE) - set(FAKE_STATUS)) == [], 'reproducers for rows the fake no longer has'


@linux
@pytest.mark.parametrize('key', sorted(REPRODUCE))
def test_contract_fake_status_matches_real_broker(key, world, monkeypatch):
    fn = REPRODUCE[key]
    real = fn(world, monkeypatch) if fn.__code__.co_argcount == 2 else fn(world)
    problem = compare(key, FAKE_STATUS[key], real)
    assert problem is None, problem


def test_contract_constants_match_real_broker():
    module = load_broker()
    for name in ('LEASE_SECONDS', 'MAX_BODY', 'MAX_IMAGE_BODY', 'USER_CLOSE_EXIT'):
        assert FAKE_CONSTANTS[name] == getattr(module, name), f'fake BROKER.{name} = {FAKE_CONSTANTS[name]}, real {getattr(module, name)}'
    assert FAKE_CONSTANTS['ACTIONS'] == module.ACTIONS, 'fake BROKER.ACTIONS differs from the real ACTIONS'
    helper = (ROOT / 'companion' / 'native_helper.py').read_text()
    assert re.search(r'wake\.wait\(\.2\)|wake\.wait\(0\.2\)', helper), 'native_helper poll is no longer 200 ms (fake HELPER_POLL_MS)'
    assert FAKE_CONSTANTS['HELPER_POLL_MS'] == 200 and FAKE_CONSTANTS['WATCH_MS'] == 1000


def test_contract_command_timeout_matches_fake(world):
    """The fake's COMMAND_TIMEOUT_S: a command nobody acknowledges times out after it, not before."""
    w = world(); lease, child = w.launched()
    assert child.post('/command', {'id': 'cmd-bots-0001', 'generation': lease['generation'], 'action': 'bots'})[0] == 200
    for _ in range(3):  # keep the lease alive while the command waits
        w.clock.advance(FAKE_CONSTANTS['COMMAND_TIMEOUT_S'] / 3)
        assert w.post('/companion/pulse', {**lease, 'state': STATE})[0] == 200
    assert w.post('/companion/pulse', {**lease, 'state': STATE})[1]['commands'], 'still pending at exactly the timeout'
    w.clock.advance(.01)
    assert w.post('/companion/pulse', {**lease, 'state': STATE})[1]['commands'] == []
    assert w.broker.done['cmd-bots-0001'] == {'ok': False, 'error': 'Command timed out'}


def test_contract_check_fails_loudly_on_a_lying_fake(world):
    """Negative control: one altered fake row must be reported, with both answers named."""
    text = FAKES.read_text().replace("ownerUnavailable: [401, 'Owner unavailable']", "ownerUnavailable: [401, 'Owner gone']")
    status, _ = fake_contract(text)
    problem = compare('ownerUnavailable', status['ownerUnavailable'], _owner_unavailable(world))
    assert problem and "'Owner unavailable'" in problem and 'Owner gone' in problem
    with pytest.raises(AssertionError, match='unreadable STATUS row'):
        fake_contract(FAKES.read_text().replace("userClosed: [410, 'Pop-out closed by the user'],", 'userClosed: STATUS_410,'))


def test_contract_every_route_the_renderer_calls_exists():
    """A /companion/* path the owner code calls but the real router lacks is a 404 in production."""
    source = (ROOT / 'desktop' / 'plugin.js').read_text()
    start = source.index('function installCompanionTransport(')
    hosted = source.index('function installHostedBots(')
    owner = source[start:source.index('\n// ── Pet "needs you" badge', start)] + source[hosted:source.index('\n// ── Contribution registration', hosted)]
    called = set(re.findall(r"'(/companion/[a-z/-]+)'", owner))
    served = {route.path for route in load_broker().make_router(SimpleNamespace()).routes}
    assert called and sorted(called - served) == []


# ── Broker-side matrix rows ───────────────────────────────────────────────
@linux
def test_no_orphaned_helper_lease_expiry_closes_the_helper_exactly_once(world):
    """The owner stops pulsing (dead renderer, route away): expire() closes the helper once, even when
    watch() and a late owner request race for it."""
    w = world()
    lease, child = w.launched()
    w.clock.advance(w.module.LEASE_SECONDS + .5)
    late = [w.post('/companion/pulse', {**lease, 'state': STATE}) for _ in range(3)]  # races watch()
    assert w.wait(lambda: w.broker.child is None and w.broker.owner is None)
    time.sleep(1.2)  # one more watch() tick: nothing left to close
    assert child.terminated == 1, f'helper terminated {child.terminated} times'
    assert w.alive() == [] and w.broker.server is None and w.broker.file_lock is None
    assert {status for status, _ in late} == {401}, late
    assert w.claim(), 'the install is free for the next owner'


@linux
def test_no_orphaned_helper_a_live_lease_keeps_its_helper(world):
    """Control: pulsing within the lease keeps the helper (the expiry above is not a timer bug)."""
    w = world()
    lease, child = w.launched()
    for _ in range(3):
        w.clock.advance(w.module.LEASE_SECONDS - .5)
        assert w.post('/companion/pulse', {**lease, 'state': STATE})[0] == 200
    time.sleep(1.2)
    assert child.terminated == 0 and w.broker.child is child


@linux
@pytest.mark.parametrize('reaped', [False, True], ids=['before-reap', 'after-reap'])
def test_close_always_works_locally_exit_3_without_closed_post_is_user_closed(world, reaped):
    """The user closed the pop-out, its /closed POST failed, the helper exited 3: the owner's next
    release says userClosed (before watch() reaped it) or 410 (after), never a relaunchable 401."""
    w = world()
    if not reaped:
        w.broker.watch = lambda generation: None  # deterministic: the owner's release beats watch()
    lease, child = w.launched()
    assert child.post('/closed', {}, token='wrong')[0] == 401, 'the notification is lost'
    child.exit(w.module.USER_CLOSE_EXIT)
    if reaped:
        assert w.wait(lambda: w.broker.owner is None), 'watch() reaps the exited helper'
        assert w.post('/companion/release', lease) == (410, 'Pop-out closed by the user')
    else:
        assert w.broker.child is child and w.broker.owner is not None
        assert w.post('/companion/release', lease) == (200, {'released': True, 'userClosed': True})
    assert w.post('/companion/pulse', {**lease, 'state': STATE}) == (410, 'Pop-out closed by the user')
    assert w.post('/companion/launch', lease) == (410, 'Pop-out closed by the user'), 'nothing relaunches it'
    assert len(w.children) == 1


@linux
def test_close_always_works_locally_control_a_crash_is_not_a_user_close(world):
    """Control: exit 1 (a crash) without /closed ends the lease as 401, which the owner may relaunch."""
    w = world()
    lease, child = w.launched()
    child.exit(1)
    assert w.wait(lambda: w.broker.owner is None)
    assert w.post('/companion/release', lease) == (401, 'Owner unavailable')
    assert w.claim()


@linux
def test_lease_reacquired_on_return_after_backend_restart(world, tmp_path, monkeypatch):
    """The backend restarts (a new broker, same install): the old token is 401 Owner unavailable (not
    410, not a hang), a fresh claim works and gets a different lease, and it can launch again."""
    old = world()
    lease, child = old.launched()
    # The process dies: no close(); its flock and helper server go with it.
    old.broker.server.shutdown(); old.broker.server.server_close(); old.broker.server = None
    old.broker.file_lock.close(); old.broker.file_lock = None
    child.exit(0)  # the real helper gives up ~5 s after its server vanished
    new = World(tmp_path / 'restarted', monkeypatch, module=old.module, root=old.root)
    try:
        assert new.post('/companion/pulse', {**lease, 'state': STATE}) == (401, 'Owner unavailable')
        assert new.post('/companion/release', lease) == (401, 'Owner unavailable')
        fresh, helper = new.launched()
        assert fresh['token'] != lease['token'] and fresh['generation'] != lease['generation']
        assert helper.returncode is None and new.post('/companion/pulse', {**fresh, 'state': STATE})[0] == 200
    finally:
        new.close()


@linux
def test_stale_generation_cannot_drive_or_close_the_current_helper(world):
    """A request with the lease's token but another generation is 409 on every owner route, and
    neither pulses the lease nor closes or relaunches the helper."""
    w = world()
    lease, child = w.launched()
    stale = {**lease, 'generation': 'an-older-generation'}
    for path, body in (('/companion/pulse', {**stale, 'state': STATE}), ('/companion/launch', stale),
                       ('/companion/release', stale), ('/companion/host/image', {**stale, 'id': 'a' * 64, 'data': 'data:image/png;base64,AA'})):
        assert w.post(path, body) == (409, 'Stale owner generation'), path
    status, body = child.post('/command', {'id': 'cmd-stale-001', 'generation': 'an-older-generation', 'action': 'bots'})
    assert (status, body.get('error')) == (409, 'Stale owner generation')
    assert child.terminated == 0 and w.broker.child is child and len(w.children) == 1
    w.clock.advance(w.module.LEASE_SECONDS + .5)
    assert w.post('/companion/pulse', {**stale, 'state': STATE}) == (401, 'Owner unavailable'), 'a stale owner never pulses the lease'


def _post_routes():
    return sorted(route.path for route in load_broker().make_router(SimpleNamespace()).routes if 'POST' in getattr(route, 'methods', ()))


@pytest.mark.parametrize('path', _post_routes())
def test_no_silent_drop_oversize_body_is_413_on_every_route(world, path):
    """Every owner POST route refuses an oversized body with 413 and the message the fake's table
    gives that route (the fake's handle(): host/image -> imageTooLarge, else presentationTooLarge)."""
    w = world()
    module = w.module
    image = path == '/companion/host/image'
    limit = module.MAX_IMAGE_BODY if image else module.MAX_BODY
    key = 'imageTooLarge' if image else 'presentationTooLarge'
    assert w.post(path, raw=b'{"x":"' + b'a' * limit + b'"}') == tuple(FAKE_STATUS[key]), path
    assert w.post(path, raw=b'{"x":"' + b'a' * (limit - 8) + b'"}')[0] != 413, 'just under the limit is not refused for size'


@linux
def test_no_silent_drop_oversize_body_on_the_helper_channel(world):
    w = world()
    _, child = w.launched()
    for path in ('/state', '/command', '/sprite', '/closed', '/ready'):
        status, body = child.post(path, None, raw=b'{"x":"' + b'a' * w.module.MAX_BODY + b'"}')
        assert (status, body.get('error')) == (413, 'Invalid body length'), path
    assert child.terminated == 0, 'a refused body does not cost the helper'


@linux
@pytest.mark.parametrize('names', [['wayland-1'], ['wayland-0.lock', 'wayland-1'], ['bus', 'wayland-1', 'wayland-1.lock']])
def test_no_silent_drop_launch_discovers_wayland_from_the_runtime_dir(world, tmp_path, monkeypatch, request, names):
    """A pooled backend started without WAYLAND_DISPLAY: the socket in XDG_RUNTIME_DIR is found and
    handed to the runtime check and the helper (the bug in the history), and the launch succeeds.
    wayland-1 is a bound, listening AF_UNIX socket like a compositor's; lock/decoy entries are plain files."""
    runtime = tmp_path / 'xdg'
    runtime.mkdir()
    for name in names:
        if name != 'wayland-1':
            (runtime / name).touch()
    monkeypatch.chdir(runtime)  # bind by relative name: tmp paths can exceed the 108-byte sun_path limit
    display = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    request.addfinalizer(display.close)
    display.bind('wayland-1')
    display.listen(1)
    monkeypatch.chdir(tmp_path)
    assert stat.S_ISSOCK(os.stat(runtime / 'wayland-1').st_mode)
    monkeypatch.delenv('WAYLAND_DISPLAY', raising=False)
    monkeypatch.setenv('XDG_RUNTIME_DIR', str(runtime))
    w = world(runtime=False)
    checks = []
    w.module.subprocess.run = lambda args, **kw: checks.append(kw['env']) or SimpleNamespace(returncode=0, stdout='', stderr='')
    status, reply = w.post('/companion/launch', w.owner())
    assert (status, reply.get('running')) == (200, True), reply
    assert checks and checks[0]['WAYLAND_DISPLAY'] == 'wayland-1'
    assert w.children[-1].env['WAYLAND_DISPLAY'] == 'wayland-1' and w.children[-1].env['GDK_BACKEND'] == 'wayland'
    assert w.module.Broker.capabilities()['reason'] != 'Desktop pet windows need a Wayland layer-shell compositor'


@linux
@pytest.mark.parametrize('names', [None, [], ['wayland-0.lock']], ids=['no-runtime-dir', 'empty', 'only-a-lock'])
def test_no_silent_drop_launch_without_a_display_is_503_naming_it(world, tmp_path, monkeypatch, names):
    """No compositor socket anywhere: a 503 that names Wayland layer-shell, the runtime check and the
    helper never start, and capabilities() says the same before anyone tries."""
    monkeypatch.delenv('WAYLAND_DISPLAY', raising=False)
    if names is None:
        monkeypatch.delenv('XDG_RUNTIME_DIR', raising=False)
    else:
        runtime = tmp_path / 'xdg'
        runtime.mkdir()
        for name in names:
            (runtime / name).touch()
        monkeypatch.setenv('XDG_RUNTIME_DIR', str(runtime))
    w = world(runtime=False)
    w.module.subprocess.run = lambda *a, **kw: pytest.fail('runtime check ran without a display')
    lease = w.owner()
    assert w.post('/companion/launch', lease) == (503, 'The pop-out pet currently requires Linux Wayland layer-shell')
    assert w.children == []
    assert w.module.Broker.capabilities() == {'desktopWindows': False, 'rendererHost': True, 'platform': sys.platform,
                                              'reason': 'Desktop pet windows need a Wayland layer-shell compositor'}
    assert w.post('/companion/pulse', {**lease, 'state': STATE})[0] == 200, 'the lease survives a refused launch'


@linux
def test_no_silent_drop_missing_runtime_is_503_with_stderr_and_recovers(world, monkeypatch):
    """The runtime check fails: 503 Missing native runtime with the check's last stderr line, no
    helper, the install lock not taken, and the same lease launches once the runtime is there."""
    monkeypatch.setenv('WAYLAND_DISPLAY', 'wayland-1')
    w = world(runtime=False)
    result = {'check': SimpleNamespace(returncode=1, stdout='', stderr='Traceback (most recent call last):\n  ...\nValueError: Namespace GtkLayerShell not available\n')}
    w.module.subprocess.run = lambda *a, **kw: result['check']
    lease = w.owner()
    status, detail = w.post('/companion/launch', lease)
    assert status == 503 and detail.startswith(FAKE_STATUS['missingRuntime'][1]), detail
    assert detail.endswith('(ValueError: Namespace GtkLayerShell not available)'), detail
    assert w.children == [] and w.broker.file_lock is None
    result['check'] = SimpleNamespace(returncode=1, stdout='', stderr='')
    assert w.post('/companion/launch', lease) == (503, FAKE_STATUS['missingRuntime'][1]), 'no stderr: no empty parentheses'
    result['check'] = SimpleNamespace(returncode=0, stdout='', stderr='')
    status, reply = w.post('/companion/launch', lease)
    assert (status, reply.get('running')) == (200, True) and len(w.alive()) == 1


@linux
def test_no_pet_hidden_on_intent_running_only_with_a_live_ready_helper(world):
    """launch says running:true only for a helper that is up and ready; a helper that dies at start
    is 503 and leaves nothing behind, and a repeated launch is the same singleton."""
    w = world(behaviour='dies-at-start')
    lease = w.owner()
    assert w.post('/companion/launch', lease) == tuple(FAKE_STATUS['viewFailed'])
    assert w.alive() == [] and w.broker.child is None and w.broker.server is None and w.broker.file_lock is None
    # Not in the fake (it never answers viewFailed): the failed start runs close(), so the lease is
    # gone too and the owner's next pulse is 401; it must claim again before it can retry.
    assert w.post('/companion/pulse', {**lease, 'state': STATE}) == (401, 'Owner unavailable')
    w2 = world()
    lease, child = w2.launched()
    assert w2.post('/companion/launch', lease) == (200, {'running': True, 'singleton': True})
    assert len(w2.children) == 1 and w2.alive() == [child]
