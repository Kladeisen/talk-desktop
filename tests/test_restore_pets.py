"""Restore pets: the broker remembers the last teardown nobody asked for and shows it read-only.

The renderer half (teardown.v1 record, reason line, Restore pets button) runs in
tools/restore-pets-test.mjs; this file covers CompanionBroker.last_teardown and its capabilities reply.
"""
import importlib.util
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
STATE = {'lifecycle': 'idle', 'capabilities': ['bots', 'hidePet'], 'status': '', 'bands': [], 'muted': False}
WALL = 1795935660


def load_broker():
    spec = importlib.util.spec_from_file_location('restore_pets_broker', ROOT / 'dashboard' / 'companion_broker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Child:
    def __init__(self, code=None): self.alive = code is None; self.code = code or 0
    def poll(self): return None if self.alive else self.code
    def terminate(self): self.alive = False
    def wait(self, timeout=None): return 0


def setup():
    module = load_broker()
    now = [1000.0]
    broker = module.Broker(ROOT, clock=lambda: now[0])
    broker.wall = lambda: WALL
    app = FastAPI(); app.include_router(module.make_router(broker))
    client = TestClient(app, client=('127.0.0.1', 50000))
    return module, broker, client, now


def test_expire_records_the_lease_that_lapsed_and_capabilities_shows_it():
    module, broker, client, now = setup()
    try:
        assert 'lastTeardown' not in client.post('/companion/capabilities', json={}).json(), 'nothing to explain yet'
        owner = broker.claim({'profile': 'default', 'connection': 'local'})
        broker.pulse({**owner, 'state': STATE})
        assert broker.last_teardown is None
        now[0] += module.LEASE_SECONDS + 1
        broker.expire()
        assert broker.owner is None, 'the lease ended'
        assert broker.last_teardown == {'at': WALL, 'reason': 'lease-expired', 'connection': 'local', 'profile': 'default'}
        reply = client.post('/companion/capabilities', json={}).json()
        assert reply['lastTeardown'] == broker.last_teardown
        assert reply['rendererHost'] is True and 'desktopWindows' in reply, 'the usual capabilities are unchanged'
    finally:
        broker.close()


def test_capabilities_hands_out_a_copy():
    module, broker, client, now = setup()
    try:
        owner = broker.claim({'profile': 'remote-screen', 'connection': 'local'})
        now[0] += module.LEASE_SECONDS + 1
        broker.expire()
        copy = broker.teardown_info()
        copy['reason'] = 'changed'
        assert broker.last_teardown['reason'] == 'lease-expired'
        assert broker.last_teardown['profile'] == 'remote-screen'
    finally:
        broker.close()


def test_a_fresh_claim_after_a_teardown_works_and_launch_or_release_retire_the_note(monkeypatch, tmp_path):
    module, broker, client, now = setup()
    try:
        old = client.post('/companion/claim', json={'profile': 'default', 'connection': 'local'}).json()
        now[0] += module.LEASE_SECONDS + 1
        # The expiry happens inside the next claim (expire() runs first) and must not get in its way.
        fresh = client.post('/companion/claim', json={'profile': 'default', 'connection': 'local'})
        assert fresh.status_code == 200, fresh.text
        fresh = fresh.json()
        assert broker.last_teardown['reason'] == 'lease-expired'
        assert client.post('/companion/pulse', json={**fresh, 'state': STATE}).status_code == 200
        assert client.post('/companion/release', json=old).status_code == 401, 'the old token is gone'
        assert broker.last_teardown is not None, 'a refused release does not erase the note'
        assert client.post('/companion/release', json=fresh).status_code == 200
        assert broker.last_teardown is None, 'the owner ended its own lease: nothing left to explain'
        assert 'lastTeardown' not in client.post('/companion/capabilities', json={}).json()
    finally:
        broker.close()


def test_a_running_launch_retires_the_note(monkeypatch, tmp_path):
    module = load_broker()
    root = tmp_path / 'plugin'; (root / 'data').mkdir(parents=True)
    broker = module.Broker(root)
    broker.last_teardown = {'at': WALL, 'reason': 'lease-expired', 'connection': 'local', 'profile': 'default'}
    monkeypatch.setattr(broker, 'helper_probe', lambda: {'argv': ['helper'], 'env': {}, 'runtime': 'GTK3/WebKit2/native Wayland'})  # launch() probes via helper_probe (W1)
    class Ready(Child):
        def __init__(self, *args, **kw):
            super().__init__(); self.stdin = self
        def write(self, data): broker.ready.set()
        def close(self): pass
    fake = SimpleNamespace(**vars(subprocess)); fake.Popen = Ready  # only the broker's Popen
    monkeypatch.setattr(module, 'subprocess', fake)
    monkeypatch.setattr(broker, 'watch', lambda generation: None)
    try:
        owner = broker.claim({'profile': 'default', 'connection': 'local'})
        broker.pulse({**owner, 'state': STATE})
        assert broker.launch(owner)['running'] is True
        assert broker.last_teardown is None
    finally:
        broker.close()


@pytest.mark.parametrize('code, expected', [(1, 'helper-exited'), (0, 'helper-exited'), ('user', None)])
def test_watch_notes_a_helper_exit_but_never_the_users_own_close(code, expected):
    module, broker, client, now = setup()
    try:
        owner = broker.claim({'profile': 'default', 'connection': 'local'})
        broker.pulse({**owner, 'state': STATE})
        broker.child = Child(module.USER_CLOSE_EXIT if code == 'user' else code)
        thread = threading.Thread(target=broker.watch, args=(owner['generation'],), daemon=True)
        thread.start(); thread.join(5)
        assert not thread.is_alive()
        assert broker.owner is None
        assert (broker.last_teardown or {}).get('reason') == expected
        if code == 'user':
            with pytest.raises(HTTPException) as error:
                broker.pulse({**owner, 'state': STATE})
            assert error.value.status_code == 410
    finally:
        broker.close()


def test_a_notified_user_close_is_not_a_teardown_either():
    module, broker, client, now = setup()
    try:
        owner = broker.claim({'profile': 'default', 'connection': 'local'})
        broker.pulse({**owner, 'state': STATE})
        broker.child = Child()
        broker.user_closed()
        broker.child.alive = False; broker.child.code = 1  # it exited, but after telling the broker
        thread = threading.Thread(target=broker.watch, args=(owner['generation'],), daemon=True)
        thread.start(); thread.join(5)
        assert broker.last_teardown is None
    finally:
        broker.close()


@pytest.mark.parametrize('how', ['exit-code', 'notified'])
def test_expiry_after_a_known_user_close_is_not_a_lease_expired_teardown(how):
    module, broker, client, now = setup()
    try:
        owner = broker.claim({'profile': 'default', 'connection': 'local'})
        broker.pulse({**owner, 'state': STATE})
        if how == 'exit-code':
            broker.child = Child(module.USER_CLOSE_EXIT)  # the helper already left through the user's X
        else:
            broker.child = Child()
            broker.user_closed()  # the helper told the broker first and is still on its way out
        now[0] += module.LEASE_SECONDS + 1
        broker.expire()
        assert broker.owner is None, 'the lease still ends'
        assert broker.last_teardown is None, 'the user closed it: nothing to explain'
        assert 'lastTeardown' not in client.post('/companion/capabilities', json={}).json()
        with pytest.raises(HTTPException) as error:
            broker.pulse({**owner, 'state': STATE})
        assert error.value.status_code == 410, 'the owner still learns it was the user'
    finally:
        broker.close()


def test_expiry_after_a_user_close_leaves_an_older_explanation_alone():
    module, broker, client, now = setup()
    try:
        broker.last_teardown = {'at': WALL - 60, 'reason': 'helper-exited', 'connection': 'local', 'profile': 'default'}
        broker.claim({'profile': 'default', 'connection': 'local'})
        broker.child = Child(module.USER_CLOSE_EXIT)
        now[0] += module.LEASE_SECONDS + 1
        broker.expire()
        assert broker.last_teardown['at'] == WALL - 60, 'no new lease-expired note over it'
    finally:
        broker.close()
