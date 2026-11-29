"""Topology harness, cross-process cases (H2): the real hosted pump in its own node process
(tools/topology/owner-process.mjs: installHostedBots cut out of desktop/plugin.js, real timers) talks
HTTP to the real make_router (dashboard/companion_broker.py) served here on 127.0.0.1 only.

The broker has an injected clock (so an 8 s lease expiry costs no wall time) and a fake helper child;
no GTK, no real helper, no real Hermes backend. Every server and process is torn down by the test.

Cases (invariant names as in tools/topology/README.md):
* dead owner: the owner process is killed mid-lease -> expiry stops the helper (no orphaned helper);
* renderer reload: a new owner process against the live broker -> no duplicate helper, re-claim;
* stale tunnel: the server stops and restarts on the same port -> a visible reason, then recovery.
"""
import http.server
import importlib.util
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
OWNER = ROOT / 'tools' / 'topology' / 'owner-process.mjs'
pytestmark = [pytest.mark.skipif(not shutil.which('node'), reason='node unavailable'),
              pytest.mark.skipif(not sys.platform.startswith('linux'), reason='the pop-out broker is Linux-only')]


def load_broker():
    spec = importlib.util.spec_from_file_location('topology_crossprocess_broker', ROOT / 'dashboard' / 'companion_broker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Clock:
    """Wall time plus a skew the test adds: 'the owner has been silent for 9 s' without waiting 9 s."""
    def __init__(self): self.skew = 0.0
    def __call__(self): return time.monotonic() + self.skew
    def advance(self, seconds): self.skew += seconds


class FakeChild:
    """native_helper.py stand-in: POSTs /ready on the broker's real helper channel, then lives until
    terminated. Records every terminate()."""
    def __init__(self, backend):
        self.backend, self.returncode, self.terminated, self.written = backend, None, 0, b''
        self.pid = 50000 + len(backend.children)
        self.stdin = SimpleNamespace(write=self._write, close=self._start)
    def _write(self, data): self.written += data
    def _start(self):
        import urllib.request
        boot = json.loads(self.written.decode())
        request = urllib.request.Request(boot['url'] + '/ready', b'{}', headers={'Authorization': 'Bearer ' + boot['token'], 'Content-Type': 'application/json'})
        threading.Thread(target=lambda: urllib.request.urlopen(request, timeout=3).read(), daemon=True).start()
    def poll(self): return self.returncode
    def terminate(self):
        self.terminated += 1
        if self.returncode is None:
            self.returncode = -15
    kill = terminate
    def wait(self, timeout=None): return self.returncode


class Backend:
    """This machine's backend: the real broker + router, reachable over a loopback HTTP 'tunnel'
    that the test can drop and bring back on the same port."""
    def __init__(self, tmp_path, monkeypatch):
        self.module = load_broker()
        root = tmp_path / 'plugin'
        (root / 'data').mkdir(parents=True)
        self.clock = Clock()
        self.broker = self.module.Broker(root, clock=self.clock)
        self.children, self.duplicates = [], []
        fake = SimpleNamespace(**vars(subprocess))
        fake.Popen = self.popen
        monkeypatch.setattr(self.module, 'subprocess', fake)
        monkeypatch.setattr(self.broker, 'helper_probe', lambda: {'argv': ['helper'], 'env': {'WAYLAND_DISPLAY': 'wayland-test'}, 'runtime': 'GTK3/WebKit2/native Wayland'})  # launch() probes via helper_probe (W1)
        app = FastAPI(); app.include_router(self.module.make_router(self.broker))
        self.client = TestClient(app, client=('127.0.0.1', 50000))
        self.gate = threading.Lock()
        probe = socket.socket(); probe.bind(('127.0.0.1', 0)); self.port = probe.getsockname()[1]; probe.close()
        self.server, self.epoch, self.log = None, 0, []  # log: (tunnel epoch, path, status) per relayed POST
        self.up()

    def popen(self, args, **kw):
        alive = [c for c in self.children if c.returncode is None]
        if alive:  # invariant 2: at most one helper per install, at every launch
            self.duplicates.append([c.pid for c in alive])
        child = FakeChild(self)
        self.children.append(child)
        return child

    def up(self):
        backend = self
        self.epoch += 1
        epoch = self.epoch
        class Relay(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
                with backend.gate:
                    reply = backend.client.post(self.path, content=body, headers={'content-type': 'application/json'})
                    backend.log.append((epoch, self.path, reply.status_code))
                self.send_response(reply.status_code); self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(reply.content))); self.end_headers(); self.wfile.write(reply.content)
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', self.port), Relay)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def down(self):
        server, self.server = self.server, None
        if server:
            server.shutdown(); server.server_close()

    @property
    def url(self): return f'http://127.0.0.1:{self.port}'
    def alive(self): return [c for c in self.children if c.returncode is None]

    def close(self):
        self.down(); self.broker.close()


class Owner:
    """One renderer: the owner process and the snapshots it printed."""
    def __init__(self, backend, bots=''):
        env = {**os.environ, 'BROKER_URL': backend.url, 'RUN_MS': '45000', 'BOTS': bots, 'POLL_MS': '100', 'FETCH_MS': '1500'}
        self.proc = subprocess.Popen(['node', str(OWNER)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        self.lines = []
        threading.Thread(target=self._read, daemon=True).start()
    def _read(self):
        for line in self.proc.stdout:
            try: self.lines.append(json.loads(line))
            except ValueError: pass
    @property
    def last(self): return self.lines[-1] if self.lines else {}
    def seen(self, predicate): return any(predicate(line) for line in self.lines)
    def kill(self):
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGKILL)
        self.proc.wait(5)
    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try: self.proc.wait(5)
            except subprocess.TimeoutExpired: self.kill()


def wait(predicate, seconds=6.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(.03)
    return predicate()


@pytest.fixture
def topology(tmp_path, monkeypatch):
    made = {'backend': None, 'owners': []}
    def backend():
        made['backend'] = Backend(tmp_path, monkeypatch)
        return made['backend']
    def owner(b, **kw):
        o = Owner(b, **kw)
        made['owners'].append(o)
        return o
    yield SimpleNamespace(backend=backend, owner=owner)
    for o in made['owners']:
        o.kill()
    if made['backend']:
        made['backend'].close()


def launched(b, o):
    assert wait(lambda: b.alive() and o.last.get('open')), ('the pop-out never opened', o.last, o.proc.stderr.read() if o.proc.poll() is not None else '')
    return b.alive()[0]


def test_dead_owner_expiry_stops_the_helper_not_orphaned(topology):
    """The owner process dies mid-lease (crash, kill): nothing releases, so the lease must expire and
    expire() must stop the helper exactly once."""
    b = topology.backend()
    o = topology.owner(b)
    child = launched(b, o)
    o.kill()
    time.sleep(.3)
    assert child.returncode is None, 'still inside the lease: the helper stays'
    b.clock.advance(b.module.LEASE_SECONDS + 1)
    assert wait(lambda: child.returncode is not None, 3), 'watch() never reaped the dead owner\'s helper'
    time.sleep(1.1)
    assert child.terminated == 1 and b.alive() == [] and b.broker.owner is None
    assert len(b.children) == 1 and b.duplicates == []


def test_renderer_reload_no_duplicate_helper(topology):
    """A renderer reload (old owner gone without dispose, new owner at once) never runs two helpers."""
    b = topology.backend()
    first = topology.owner(b)
    child = launched(b, first)
    first.kill()
    second = topology.owner(b, bots='alpha')
    assert wait(lambda: second.seen(lambda s: '/companion/claim 409' in s['errors'])), ('the old lease blocks the new claim', second.last)
    b.clock.advance(b.module.LEASE_SECONDS + 1)  # the old lease runs out
    assert wait(lambda: child.returncode is not None and len(b.children) == 2 and b.alive(), 6), ('re-claim after expiry', second.last)
    assert b.duplicates == [], f'two helpers at once: {b.duplicates}'
    assert child.terminated == 1


@pytest.mark.xfail(strict=True, reason='finding reload-orphans-popout (H1, t_4a7104a7): after a reload the 409 from the '
                   'orphaned lease makes the hosted pump stand down (wantPopOut=false); the pop-out never comes back')
def test_renderer_reload_reclaims_and_the_popout_comes_back(topology):
    b = topology.backend()
    first = topology.owner(b)
    launched(b, first)
    first.kill()
    second = topology.owner(b)
    assert wait(lambda: second.seen(lambda s: '/companion/claim 409' in s['errors']))
    b.clock.advance(b.module.LEASE_SECONDS + 1)
    assert wait(lambda: len(b.children) == 2 and b.alive() and second.last.get('open'), 4), ('the pop-out is back', second.last)


@pytest.mark.parametrize('bots', ['', 'alpha'], ids=['pet-only', 'pet-and-bots'])
def test_stale_tunnel_drop_then_same_port_restart_no_orphan_no_duplicate(topology, bots):
    """The tunnel to this backend drops (server stopped) and comes back on the same port. Whatever
    the owner does, the helper of the abandoned lease is gone after expiry and never doubled."""
    b = topology.backend()
    o = topology.owner(b, bots=bots)
    child = launched(b, o)
    b.down()
    assert wait(lambda: o.seen(lambda s: s['trace'].count('pulse-failed') >= 4), 4), o.last
    b.up()
    time.sleep(.6)
    b.clock.advance(b.module.LEASE_SECONDS + 1)
    assert wait(lambda: child.returncode is not None, 3), 'the abandoned lease\'s helper is reaped'
    time.sleep(1.5)
    assert b.duplicates == [] and len(b.alive()) <= 1 and child.terminated == 1


def stale_tunnel(topology, bots, recovered, restart=True):
    """Drop the tunnel for > 3 pulses, bring it back on the same port (with restart=False it stays
    down: the negative control), let the old lease run out.
    Returns (owner, backend, a reason was visible during the drop, `recovered` held afterwards).
    `recovered(o, b, old)` gets old = (the pre-drop helper, the pre-drop lease generation)."""
    b = topology.backend()
    o = topology.owner(b, bots=bots)
    child = launched(b, o)
    old = (child, b.broker.owner['generation'])
    b.down()
    assert wait(lambda: o.seen(lambda s: s['trace'].count('pulse-failed') >= 4), 4), o.last
    reason = wait(lambda: bool(o.last.get('error')), 1.5)
    if restart:
        b.up()
    b.clock.advance(b.module.LEASE_SECONDS + 1)
    return o, b, reason, wait(lambda: recovered(o, b, old), 4)


def bots_back(o, b, old):
    """Recovery, not leftovers: the pre-drop helper was reaped exactly once, the owner made a
    successful claim and launch over the restarted tunnel, and a distinct live helper of a new
    lease (new generation) shows the bot."""
    child, generation = old
    over_new_tunnel = {(path, status) for epoch, path, status in list(b.log) if epoch >= 2}
    owner, state, alive = b.broker.owner, b.broker.state or {}, b.alive()
    return (child.returncode is not None and child.terminated == 1
            and ('/companion/claim', 200) in over_new_tunnel and ('/companion/launch', 200) in over_new_tunnel
            and len(alive) == 1 and alive[0] is not child
            and owner is not None and owner['generation'] != generation
            and [bot.get('id') for bot in state.get('bots') or []] == ['alpha'])


HOSTED_SILENT = ('finding hosted-lease-lost-silently (H1, t_4a7104a7): with only the pet popped out, >3 failed pulses over a '
                 'dropped tunnel -> release -> standDown with no reason at all')
POPOUT_LOST = ('finding hosted-lease-lost-silently (H1, t_4a7104a7): after the tunnel is back nothing re-opens the pop-out '
               '(standDown set wantPopOut=false); with bot pets on, only the bot windows return')


@pytest.mark.parametrize('bots', [pytest.param('', marks=pytest.mark.xfail(strict=True, reason=HOSTED_SILENT), id='pet-only'),
                                  pytest.param('alpha', id='pet-and-bots')])
def test_stale_tunnel_reason_is_visible_while_down(topology, bots):
    """No silent drop: while the tunnel is down the owner shows a reason (the panel's error line)."""
    o, _, reason, _ = stale_tunnel(topology, bots, lambda o, b, old: True)
    assert reason, ('no visible reason while the tunnel was down', o.last)


def test_stale_tunnel_bot_pets_come_back(topology):
    """Bot pets do not silently vanish: once the tunnel is back the bot windows are re-claimed and
    shown by a new helper of a new lease (see bots_back)."""
    o, b, _, ok = stale_tunnel(topology, 'alpha', bots_back)
    assert ok, ('bot windows did not return', o.last, b.log[-6:], [(c.pid, c.returncode) for c in b.children])
    assert b.duplicates == [] and len(b.children) == 2


def test_stale_tunnel_recovery_needs_the_tunnel_negative_control(topology):
    """Negative control for the case above: with the tunnel left down, bots_back must not hold
    (the pre-drop helper and its state cannot pass for a recovery)."""
    o, b, _, ok = stale_tunnel(topology, 'alpha', bots_back, restart=False)
    assert not ok, ('recovery predicate held with the tunnel still down', b.log[-6:])
    assert all(epoch == 1 for epoch, _, _ in b.log), 'nothing reached the broker after the drop'
    assert wait(lambda: b.alive() == [], 3) and b.children[0].terminated == 1 and len(b.children) == 1


@pytest.mark.xfail(strict=True, reason=POPOUT_LOST)
@pytest.mark.parametrize('bots', ['', 'alpha'], ids=['pet-only', 'pet-and-bots'])
def test_stale_tunnel_popout_comes_back(topology, bots):
    """Lease re-acquired on return: the pop-out the user did not close is back after the tunnel is."""
    o, b, _, ok = stale_tunnel(topology, bots, lambda o, b, old: bool(b.alive()) and b.alive()[0] is not old[0] and o.last.get('open') and o.last.get('wantPopOut')
                                and (b.broker.state or {}).get('petVisible') is True)
    assert ok, ('the pop-out did not come back after the tunnel did', o.last)
