"""The pop-out's X always closes it, even when the owner cannot hide the pet.

View and owner paths run in tools/popout-close-test.mjs (real view.js, real owner transports);
this file runs that suite and covers the helper and broker halves of a local close.
"""
import ast
import importlib.util
import json
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]


def load_broker():
    spec = importlib.util.spec_from_file_location('popout_close_broker', ROOT / 'dashboard' / 'companion_broker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STATE = {'lifecycle': 'idle', 'capabilities': ['bots', 'hidePet'], 'status': '', 'bands': [], 'muted': False}


@pytest.mark.skipif(not shutil.which('node'), reason='node unavailable')
def test_view_and_owner_close_paths():
    result = subprocess.run(['node', '--test', str(ROOT / 'tools' / 'popout-close-test.mjs')], capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout[-4000:] + result.stderr[-2000:]


@pytest.mark.skipif(not shutil.which('node'), reason='node unavailable')
def test_x_takes_clicks_at_output_scale_1_6(tmp_path):
    """MODEL, not compositor evidence. The view's real shape (tools/popout-close-test.mjs, pet sizes
    100/150/200 %) goes through the real normalize_regions, as native_helper.py does before
    input_shape_combine_region. A click on eDP-1 (Legion: 2560x1440 at scale 1.6 = 1600x900 logical)
    lands on a physical pixel; Wayland delivers it surface-local in logical units as wl_fixed (1/256).
    Every physical pixel the X paints must hit the region, for every phase of the surface origin on
    the 1.6 grid (logical origins 0..4 mod 5) and with the origin snapped to whole physical pixels."""
    import math
    sys.path.insert(0, str(ROOT / 'companion'))
    try:
        from input_regions import normalize_regions
    finally:
        sys.path.remove(str(ROOT / 'companion'))
    dump = tmp_path / 'shape.json'
    result = subprocess.run(['node', '--test', '--test-name-pattern=X hit region', str(ROOT / 'tools' / 'popout-close-test.mjs')],
                            capture_output=True, text=True, timeout=120, env={**__import__('os').environ, 'POPOUT_SHAPE_DUMP': str(dump)})
    assert result.returncode == 0, result.stdout[-3000:]
    scale = 1.6
    fixed = lambda value: math.floor(value * 256) / 256  # wl_fixed_t
    cases = json.loads(dump.read_text())
    assert [case['petSize'] for case in cases] == [100, 150, 200]
    for case in cases:
        region = normalize_regions(case['shape'], width=case['width'], height=case['height'])
        assert all(type(v) is int for rect in region for v in rect), 'GTK input regions are whole logical pixels'
        hit = lambda x, y: any(l <= x < l + w and t <= y < t + h for l, t, w, h in region)
        left, top, width, height = case['close']
        for origin_x, origin_y in [(80 + k, 500 + k) for k in range(5)]:
            for snapped in (False, True):
                ox = round(origin_x * scale) / scale if snapped else origin_x
                oy = round(origin_y * scale) / scale if snapped else origin_y
                # Physical pixels whose centre lies on the painted X (its CSS box scaled by 1.6).
                x0, x1 = math.floor((ox + left) * scale), math.ceil((ox + left + width) * scale)
                y0, y1 = math.floor((oy + top) * scale), math.ceil((oy + top + height) * scale)
                painted = [(px, py) for px in range(x0, x1) for py in range(y0, y1)
                           if ox + left <= (px + .5) / scale < ox + left + width and oy + top <= (py + .5) / scale < oy + top + height]
                assert len(painted) >= int(width * scale) * int(height * scale), 'the X covers about 38x38 physical pixels'
                missed = [p for p in painted if not hit(fixed((p[0] + .5) / scale - ox), fixed((p[1] + .5) / scale - oy))]
                assert not missed, (case['petSize'], origin_x, snapped, missed[:4])


# ── Helper (companion/native_helper.py) ───────────────────────────────────
class Win:
    def __init__(self, visible=True): self.visible = visible; self.destroyed = False
    def hide(self): self.visible = False
    def show_all(self): self.visible = True
    def get_visible(self): return self.visible
    def destroy(self): self.destroyed = True


def helper(main_visible=True, bots=('alpha', 'beta')):
    source = ast.parse((ROOT / 'companion' / 'native_helper.py').read_text())
    wanted = {'stop', 'quit_windows', 'close_locally', 'message', 'evaluate'}
    body = [node for node in source.body if isinstance(node, ast.FunctionDef) and node.name in wanted]
    assert {node.name for node in body} == wanted, 'helper close functions missing'
    requests, quits, shown = [], [], []
    win = Win(main_visible)
    web = SimpleNamespace(evaluate_javascript=lambda *args: shown.append(args[0]))
    namespace = dict(
        json=json, threading=SimpleNamespace(Thread=lambda target, daemon: SimpleNamespace(start=target)),
        stopping=threading.Event(), transcript_window=None, win=win, web=web, bot_windows={name: SimpleNamespace(win=Win()) for name in bots},
        request=lambda path, payload: requests.append(path) or {'closed': True},
        GLib=SimpleNamespace(idle_add=lambda fn, *args: fn(*args)), Gtk=SimpleNamespace(main_quit=lambda: quits.append(True)),
        ready=True, sprites={}, main_sprite=None, BotWindow=None, send_bot=None)
    exec(compile(ast.Module(body=body, type_ignores=[]), '<helper-close>', 'exec'), namespace)
    post = lambda value: namespace['message'](None, SimpleNamespace(get_js_value=lambda: SimpleNamespace(to_string=lambda: json.dumps(value))))
    return namespace, post, requests, quits, win


def test_helper_local_close_tells_the_broker_then_quits_once():
    namespace, post, requests, quits, win = helper()
    bots = list(namespace['bot_windows'].values())
    post({'type': 'close'})
    post({'type': 'close'})  # a second X click / replay
    assert requests == ['/closed'], 'the broker learns it was the user, once'
    assert namespace['stopping'].is_set()
    assert not win.visible and win.destroyed and all(bot.win.destroyed for bot in bots)
    assert quits == [True], 'one main-loop exit, no double close'
    namespace['evaluate']({'generation': 'g', 'state': {'petVisible': True}, 'acks': {}})
    assert not win.visible, 'a late presentation cannot map the closed pet again'


def test_helper_local_close_with_only_bot_windows_closes_them():
    namespace, post, requests, quits, win = helper(main_visible=False)
    bots = list(namespace['bot_windows'].values())
    post({'type': 'close'})
    assert requests == ['/closed'] and quits == [True]
    assert all(bot.win.destroyed for bot in bots) and namespace['bot_windows'] == {}


def test_helper_local_close_still_quits_when_the_broker_is_gone():
    namespace, post, requests, quits, win = helper()
    def refuse(path, payload): raise OSError('connection refused')
    namespace['request'] = refuse
    post({'type': 'close'})
    assert quits == [True] and win.destroyed


def test_helper_exit_code_says_user_close_even_if_the_notification_failed():
    """The exit code is the durable signal: a lost /closed POST must not look like an ordinary exit."""
    namespace, post, requests, quits, win = helper()
    namespace['closed_by_user'] = False
    def refuse(path, payload): raise OSError('connection refused')
    namespace['request'] = refuse
    post({'type': 'close'})
    assert namespace['closed_by_user'] is True and quits == [True]
    other, _, _, _, _ = helper()
    other['closed_by_user'] = False
    other['stop']()  # SIGTERM / owner gone: an ordinary exit
    assert other['closed_by_user'] is False
    source = ast.parse((ROOT / 'companion' / 'native_helper.py').read_text())
    assert ast.unparse(source.body[-1]) == 'sys.exit(USER_CLOSE_EXIT if closed_by_user else 0)', 'exit status follows the close'
    constant = next(node.value.value for node in source.body if isinstance(node, ast.Assign) and getattr(node.targets[0], 'id', '') == 'USER_CLOSE_EXIT')
    assert constant == load_broker().USER_CLOSE_EXIT


def test_helper_names_the_refused_command_for_the_view():
    from queue import Queue, Empty
    source = ast.parse((ROOT / 'companion' / 'native_helper.py').read_text())
    worker = next(node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == 'worker')
    stopping = threading.Event(); queue = Queue(); delivered = []; reads = []
    def request(path, payload):
        if path == '/command': raise RuntimeError('409 Action unavailable')
        reads.append(path)
        if len(reads) == 1: queue.put({'id': 'pet-close-1', 'generation': 'g', 'action': 'hidePet'})
        else: stopping.set()
        return {'generation': 'g', 'state': {}}
    namespace = dict(time=time, stopping=stopping, wake=SimpleNamespace(wait=lambda _: None, clear=lambda: None),
                     queue=queue, Empty=Empty, request=request, ready=True, GLib=SimpleNamespace(idle_add=lambda fn, value: fn(value)),
                     evaluate=delivered.append, stop=lambda: None, fetch_sprites=lambda result: True)
    exec(compile(ast.Module(body=[worker], type_ignores=[]), '<helper-worker>', 'exec'), namespace)
    namespace['worker']()
    assert {'warning': 'Action unavailable', 'failed': 'pet-close-1'} in delivered


# ── Broker (dashboard/companion_broker.py) ────────────────────────────────
class Child:
    def __init__(self, code=None): self.alive = code is None; self.code = code or 0
    def poll(self): return None if self.alive else self.code
    def terminate(self): self.alive = False
    def wait(self, timeout=None): return 0


def test_broker_helper_user_close_exit_without_notification_answers_410():
    """/closed never arrived; the helper's USER_CLOSE_EXIT alone makes watch() end the lease as user-closed."""
    module = load_broker()
    broker = module.Broker(ROOT)
    owner = broker.claim({'profile': 'default', 'connection': 'local'})
    broker.pulse({**owner, 'state': STATE})
    broker.child = Child(module.USER_CLOSE_EXIT)
    broker.close()  # what watch() does once the child has exited
    with pytest.raises(HTTPException) as error:
        broker.pulse({**owner, 'state': STATE})
    assert (error.value.status_code, error.value.detail) == (410, 'Pop-out closed by the user')
    fresh = broker.claim({'profile': 'default', 'connection': 'local'})
    broker.pulse({**fresh, 'state': STATE})
    broker.child = Child(1)  # a crash is not a user close
    broker.close()
    with pytest.raises(HTTPException) as error:
        broker.pulse({**fresh, 'state': STATE})
    assert error.value.status_code == 401


@pytest.mark.parametrize('how', ['notified', 'exit-code', 'none'])
def test_release_reports_a_user_close_recorded_before_the_helper_was_reaped(how):
    """Route recovery releases the old lease first; the reply must say the user closed it."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    module = load_broker()
    broker = module.Broker(ROOT)
    app = FastAPI(); app.include_router(module.make_router(broker))
    client = TestClient(app, client=('127.0.0.1', 50000))
    owner = client.post('/companion/claim', json={'profile': 'default', 'connection': 'local'}).json()
    assert client.post('/companion/pulse', json={**owner, 'state': STATE}).status_code == 200
    broker.child = Child(module.USER_CLOSE_EXIT if how == 'exit-code' else None)
    if how == 'notified': broker.user_closed()
    reply = client.post('/companion/release', json=owner)
    assert reply.status_code == 200
    assert reply.json().get('userClosed', False) is (how != 'none'), reply.json()
    again = client.post('/companion/release', json=owner)
    assert again.status_code == (410 if how != 'none' else 401)
    broker.close()


E2E_HELPER = r'''
import json, sys, time, urllib.request, urllib.error
boot = json.loads(sys.stdin.readline())
def post(path, token):
    req = urllib.request.Request(boot['url'] + path, b'{}', headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    return urllib.request.urlopen(req, timeout=2).read()
post('/ready', boot['token'])
time.sleep(1.0)
mode = sys.argv[1]
if mode == 'lost':
    try: post('/closed', 'wrong-token')  # the notification fails (401), like a transient POST failure
    except urllib.error.HTTPError: pass
    sys.exit(3)
sys.exit(0)  # crash: an ordinary exit
'''


@pytest.mark.skipif(not shutil.which('node'), reason='node unavailable')
@pytest.mark.parametrize('mode', ['lost', 'crash'])
def test_owner_reconciles_a_user_close_whose_notification_was_lost(tmp_path, monkeypatch, mode):
    """Real hosted pump (installHostedBots) over HTTP against the real broker router and a fake helper.
    lost: the user closed it, /closed failed, the helper exited USER_CLOSE_EXIT -> the owner stops, no re-claim.
    crash (control): an ordinary exit -> the owner re-claims and relaunches, as before."""
    import http.server
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    module = load_broker()
    script = tmp_path / 'fake_helper.py'
    script.write_text(E2E_HELPER)
    # Only the broker's Popen starts the fake helper; this test still runs node with the real one.
    fake = SimpleNamespace(**vars(subprocess))
    fake.Popen = lambda args, **kw: subprocess.Popen([sys.executable, '-I', str(script), mode], **kw)
    monkeypatch.setattr(module, 'subprocess', fake)
    root = tmp_path / 'plugin'
    (root / 'data').mkdir(parents=True)
    broker = module.Broker(root)
    monkeypatch.setattr(broker, 'helper_probe', lambda: {'argv': ['helper'], 'env': {}, 'runtime': 'GTK3/WebKit2/native Wayland'})  # launch() probes via helper_probe (W1)
    app = FastAPI(); app.include_router(module.make_router(broker))
    client = TestClient(app, client=('127.0.0.1', 50000))
    gate = threading.Lock()
    class Relay(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
            with gate:
                reply = client.post(self.path, content=body, headers={'content-type': 'application/json'})
            self.send_response(reply.status_code); self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(reply.content))); self.end_headers(); self.wfile.write(reply.content)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Relay)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        result = subprocess.run(['node', str(ROOT / 'tools' / 'popout-close-e2e.mjs')], capture_output=True, text=True, timeout=60,
                                env={**__import__('os').environ, 'BROKER_URL': f'http://127.0.0.1:{server.server_port}', 'RUN_MS': '6000'})
        assert result.returncode == 0, result.stderr[-3000:]
        seen = json.loads(result.stdout.strip().splitlines()[-1])
        if mode == 'lost':
            assert seen['claims'] == 1 and seen['launches'] == 1, seen
            assert seen['userClosed'] is True and seen['wantPopOut'] is False and seen['open'] is False, seen
            assert '/companion/pulse 410' in seen['errors'], seen
        else:
            assert seen['claims'] >= 2 and seen['launches'] >= 2, ('control: a crash is relaunched', seen)
            assert seen['userClosed'] is False, seen
    finally:
        server.shutdown(); broker.close()


def test_broker_reports_a_user_close_to_the_owner_and_answers_410_afterwards():
    broker = load_broker().Broker(ROOT)
    owner = broker.claim({'profile': 'default', 'connection': 'local'})
    broker.pulse({**owner, 'state': STATE})
    broker.child = Child()
    assert 'userClosed' not in broker.pulse({**owner, 'state': STATE})
    assert broker.user_closed() == {'closed': True}
    assert broker.pulse({**owner, 'state': STATE})['userClosed'] is True, 'seen before the helper exits'
    broker.close()  # watch() after the helper exited
    with pytest.raises(HTTPException) as error:
        broker.pulse({**owner, 'state': STATE})
    assert (error.value.status_code, error.value.detail) == (410, 'Pop-out closed by the user')
    with pytest.raises(HTTPException) as error:
        broker.pulse({'token': 'someone-else', 'generation': owner['generation'], 'state': STATE})
    assert (error.value.status_code, error.value.detail) == (401, 'Owner unavailable'), 'other tokens are unchanged'
    fresh = broker.claim({'profile': 'default', 'connection': 'local'})
    assert 'userClosed' not in broker.pulse({**fresh, 'state': STATE}), 'an explicit new pop-out is not closed'
    broker.close()


def test_broker_user_close_without_an_owner_is_harmless():
    broker = load_broker().Broker(ROOT)
    assert broker.user_closed() == {'closed': True}
    with pytest.raises(HTTPException) as error:
        broker.pulse({'token': 'x', 'generation': 'y', 'state': STATE})
    assert error.value.status_code == 401
    broker.close()


@pytest.mark.skipif(not sys.platform.startswith('linux'), reason='Linux-only runtime check')
def test_missing_runtime_names_what_the_check_missed(monkeypatch):
    """Legion 01:37-01:41: gtk-layer-shell was really missing; the 503 should say which piece."""
    module = load_broker()
    monkeypatch.setenv('WAYLAND_DISPLAY', 'wayland-1')
    failed = SimpleNamespace(returncode=1, stdout='', stderr='Traceback (most recent call last):\nValueError: Namespace GtkLayerShell not available\n')
    monkeypatch.setattr(module.subprocess, 'run', lambda *args, **kw: failed)
    with pytest.raises(HTTPException) as error:
        module.Broker(ROOT).runtime()
    assert error.value.status_code == 503
    assert error.value.detail.startswith('Missing native runtime: '), 'log searches keep matching'
    assert 'Namespace GtkLayerShell not available' in error.value.detail


FAKE_HELPER = r'''
import json, sys, urllib.request
boot = json.loads(sys.stdin.readline())
def post(path):
    req = urllib.request.Request(boot['url'] + path, b'{}', headers={'Authorization': 'Bearer ' + boot['token'], 'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req, timeout=2).read())
post('/ready')
print(json.dumps(post('/closed')), file=sys.stderr)
'''


def test_broker_helper_endpoint_closed_ends_the_lease_as_user_closed(tmp_path, monkeypatch):
    """End to end over the helper's private HTTP channel: /closed, helper exit, lease over, owner sees 410."""
    module = load_broker()
    script = tmp_path / 'fake_helper.py'
    script.write_text(FAKE_HELPER)
    real = module.subprocess.Popen
    monkeypatch.setattr(module.subprocess, 'Popen', lambda args, **kw: real([sys.executable, '-I', str(script)], **kw))
    root = tmp_path / 'plugin'
    (root / 'data').mkdir(parents=True)
    broker = module.Broker(root)
    monkeypatch.setattr(broker, 'helper_probe', lambda: {'argv': ['helper'], 'env': {}, 'runtime': 'GTK3/WebKit2/native Wayland'})  # launch() probes via helper_probe (W1)
    owner = broker.claim({'profile': 'default', 'connection': 'local'})
    broker.pulse({**owner, 'state': STATE})
    try:
        assert broker.launch(owner)['ready'] is True
        deadline = time.monotonic() + 5
        while broker.owner and time.monotonic() < deadline:
            time.sleep(.1)
        assert broker.owner is None, 'the helper exit ended the lease'
        with pytest.raises(HTTPException) as error:
            broker.pulse({**owner, 'state': STATE})
        assert error.value.status_code == 410
    finally:
        broker.close()
