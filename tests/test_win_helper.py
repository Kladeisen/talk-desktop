"""W3c: the Windows pet-window host (companion/win/helper.py, core.py), tested on Linux.

Win32 is replaced by FakeApi (the same method names as win32.Win32, checked below) and WebView2 by
fake environment/controller/webview objects, so this covers the host's logic: bootstrap, polling and
exit, page bridge, shape -> region math and its recompute triggers, poll-mode click-through, drag
clamp over mixed-DPI monitors, keyboard, reveal-owner selection, bot slots and sizes against the
Linux helper. It cannot prove anything about real windows: see the W3 report's live-check list.
"""
import importlib.util
import inspect
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
WIN = ROOT/'companion'/'win'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


wv2 = load('wv2', WIN/'wv2.py')
core = load('core', WIN/'core.py')
win32 = load('win32', WIN/'win32.py')
helper = load('talk_desktop_win_helper_host', WIN/'helper.py')
linux_regions = load('input_regions', ROOT/'companion'/'input_regions.py')
linux_platform = load('native_platform', ROOT/'companion'/'native_platform.py')
linux_bots = load('native_bots', ROOT/'companion'/'native_bots.py')


# ── fakes ────────────────────────────────────────────────────────────────

class FakeApi:
    """win32.Win32 stand-in: windows are dicts; monitors and processes are fixtures."""

    def __init__(self, monitors=None, scale=1.0):
        self.windows, self.calls, self.next = {}, [], 0x100
        self.monitor_list = monitors or [((0, 0, 1920, 1080), (0, 0, 1920, 1040), True)]
        self.scale_value = scale
        self.cursor_pos, self.button = (0, 0), False
        self.process_table, self.images, self.window_table = {}, {}, []
        self.parent, self.foreground_ok = 500, True
        self.posted, self.quit_called, self.timers = [], False, []

    def init_process(self): self.calls.append(('init',))
    def register_class(self, handler): self.handler = handler

    def create_window(self, x, y, width, height):
        self.next += 1
        self.windows[self.next] = {'rect': [x, y, x + width, y + height], 'style': win32.EX_STYLE, 'region': None, 'visible': False}
        return self.next

    def destroy(self, hwnd): self.windows[hwnd]['destroyed'] = True
    def show(self, hwnd, visible): self.windows[hwnd]['visible'] = visible

    def move(self, hwnd, x, y, width=None, height=None):
        r = self.windows[hwnd]['rect']
        w, h = (r[2] - r[0], r[3] - r[1]) if width is None else (width, height)
        self.windows[hwnd]['rect'] = [x, y, x + w, y + h]

    def window_rect(self, hwnd): return tuple(self.windows[hwnd]['rect'])
    def ex_style(self, hwnd): return self.windows[hwnd]['style']
    def set_ex_style(self, hwnd, style): self.windows[hwnd]['style'] = style; self.calls.append(('style', hwnd, style))
    def set_region(self, hwnd, rects): self.windows[hwnd]['region'] = list(rects)
    def clear_region(self, hwnd): self.windows[hwnd]['region'] = None
    def suggested_rect(self, lparam): return lparam  # tests pass the RECT tuple itself
    def dpi_scale(self, hwnd): return self.scale_value
    def dpi_scale_at(self, x, y): return self.scale_value
    def cursor(self): return self.cursor_pos
    def primary_button_down(self): return self.button
    def set_timer(self, hwnd, ident, ms): self.timers.append((hwnd, ident, ms))
    def kill_timer(self, hwnd, ident): pass
    def foreground(self, hwnd): self.calls.append(('foreground', hwnd)); return self.foreground_ok
    def monitors(self): return self.monitor_list
    def processes(self): return self.process_table
    def image_leaf(self, pid): return self.images.get(pid, '')
    def top_windows(self): return self.window_table
    def parent_pid(self): return self.parent
    def open_process(self, pid): return 77
    def post(self, hwnd, msg): self.posted.append((hwnd, msg)); return True
    def quit(self): self.quit_called = True
    def run(self, wait_handle=None): return 'quit'


class FakeWebView:
    def __init__(self):
        self.scripts, self.html, self.locked, self.listener = [], None, False, None

    def lockdown(self): self.locked = True
    def on_web_message(self, callback): self.listener = callback
    def navigate_to_string(self, html): self.html = html
    def execute_script(self, script, done=None): self.scripts.append(script)


class FakeController:
    def __init__(self, scale=1.0):
        self.webview, self.scale, self.calls = FakeWebView(), scale, []
        self.scale_changed = self.zoom_changed = None
        self.closed = False

    def put_default_background_color(self, a=0, r=0, g=0, b=0): self.calls.append(('background', a))
    def put_zoom_factor(self, factor): self.calls.append(('zoom', factor))
    def put_bounds(self, left, top, right, bottom): self.calls.append(('bounds', (left, top, right, bottom)))
    def put_is_visible(self, visible): self.calls.append(('visible', visible))
    def get_rasterization_scale(self): return self.scale
    def on_rasterization_scale_changed(self, callback): self.scale_changed = callback
    def on_zoom_factor_changed(self, callback): self.zoom_changed = callback
    def move_focus_programmatic(self): self.calls.append(('focus',))
    def close(self): self.closed = True


class FakeEnvironment:
    def __init__(self, scale=1.0):
        self.scale, self.controllers = scale, {}

    def create_controller(self, hwnd, on_ready):
        controller = FakeController(self.scale)
        self.controllers[hwnd] = controller
        on_ready(controller, 0)
        return object()


class FakeWv:
    def __init__(self, scale=1.0):
        self.environment = FakeEnvironment(scale)
        self.ready = None

    def loader_path(self): return Path('C:/plugin/companion/win/x64/WebView2Loader.dll')
    def load_loader(self, path): return 'loader'
    def user_data_folder(self, environ): return Path('C:/fake-local-appdata/hermes/talk-desktop/webview2')

    def create_environment(self, loader, folder, on_ready):
        self.ready = on_ready
        return object()


PAGES = {'pet': ('<script nonce="PET_NONCE">PET_SCRIPT</script>', ('PET_NONCE', 'PET_SCRIPT'), 'SHARED', 'VIEW'),
         'bot': ('<script nonce="BOT_NONCE">BOT_SCRIPT</script>', ('BOT_NONCE', 'BOT_SCRIPT'), 'SHARED', 'BOTVIEW')}


class Broker:
    def __init__(self):
        self.posts, self.fail = [], False

    def __call__(self, path, payload):
        self.posts.append((path, payload))
        if self.fail:
            raise OSError('refused')
        return {}


def make_host(monitors=None, scale=1.0, mode=None, start=True):
    api, wv, broker = FakeApi(monitors, scale), FakeWv(scale), Broker()
    environ = {'TALK_DESKTOP_WIN_HITTEST': mode} if mode else {}
    host = helper.Host(api, ROOT, broker, environ, wv=wv, html=PAGES)
    if start:
        host.api.init_process(); host.api.register_class(host.on_message)
        host.open(host.main)
        wv.create_environment('loader', None, host.environment_ready)
        if host.mode == 'poll':
            api.set_timer(host.main.hwnd, helper.HITTEST_TIMER, core.HITTEST_POLL_MS)
        wv.ready(wv.environment, 0)
    return host, api, wv, broker


def controller(host, surface):
    return host.wv.environment.controllers[surface.hwnd]


def say(host, surface, **data):
    host.message(surface, json.dumps(data))


# ── bootstrap ────────────────────────────────────────────────────────────

@pytest.mark.parametrize('line', [
    '', 'not json', '[]', json.dumps({'url': 'http://127.0.0.1:5000', 'token': 't', 'root': '/elsewhere'}),
    json.dumps({'url': 'http://127.0.0.2:5000', 'token': 't', 'root': '{root}'}),
    json.dumps({'url': 'https://127.0.0.1:5000', 'token': 't', 'root': '{root}'}),
    json.dumps({'url': 'http://127.0.0.1:5000@evil.example', 'token': 't', 'root': '{root}'}),
    json.dumps({'url': 'http://127.0.0.1:5000/x', 'token': 't', 'root': '{root}'}),
    json.dumps({'url': 'http://127.0.0.1:5000', 'token': '', 'root': '{root}'}),
    json.dumps({'url': 'http://127.0.0.1:5000', 'root': '{root}'}),
])
def test_bootstrap_refuses(line):
    with pytest.raises(core.BootstrapError):
        core.bootstrap(line.replace('{root}', str(ROOT).replace('\\', '\\\\')), ROOT)


def test_bootstrap_accepts_the_broker_line():
    line = json.dumps({'url': 'http://127.0.0.1:49152', 'token': 'abc', 'root': str(ROOT)}) + '\n'
    assert core.bootstrap(line, ROOT) == ('http://127.0.0.1:49152', 'abc')


def test_helper_refuses_a_bad_bootstrap_when_run_isolated():
    run = subprocess.run([sys.executable, '-I', str(WIN/'helper.py')], input='{"url":"http://example.com"}\n', capture_output=True, text=True, timeout=30)
    assert run.returncode == 1 and 'Invalid private bootstrap' in run.stderr and 'Traceback' not in run.stderr


# ── copies of the Linux helper's pure functions stay equal ───────────────

REGION_INPUTS = [
    [[10, 20, 30, 40]], [[-5, -5, 50, 50], [370, 300, 40, 40]], [[0, 0, 0, 10], [1.5, 2.5, 3.2, 4.7]],
    [[1, 1, 1, 1]] * 8, [[1, 1, 1, 1]] * 9, [[1, 2, 3]], [[1, 2, 3, float('nan')]], 'nope', [[True, 1, 2, 3]],
]


@pytest.mark.parametrize('rects', REGION_INPUTS)
@pytest.mark.parametrize('box', [(360, 320), (384, 320), (280, 240), (196, 168)])
def test_normalize_regions_equals_linux(rects, box):
    assert core.normalize_regions(rects, *box) == linux_regions.normalize_regions(rects, *box)


@pytest.mark.parametrize('size', [10, 50, 70, 100, 133, 150, 200, 400])
def test_scaled_window_equals_linux(size):
    assert core.scaled_window(size) == linux_platform.scaled_window(size)


# ── region math ──────────────────────────────────────────────────────────

def linux_bot_shape(rects, size):
    """native_bots.py dispatch('shape') l.97-104, without GTK."""
    f = size / 100
    if isinstance(rects, list):
        rects = [[v * f for v in r] if isinstance(r, list) and all(type(v) in (int, float) for v in r) else r for r in rects]
    return linux_regions.normalize_regions(rects, width=round(280 * f), height=round(240 * f))


@pytest.mark.parametrize('rects', [r for r in REGION_INPUTS if r != [[1, 2, 3, float('nan')]]])
@pytest.mark.parametrize('size', [70, 100, 150])
def test_bot_region_at_scale_1_without_padding_equals_linux(rects, size):
    f = size / 100
    assert core.region_rects(rects, f, 1.0, (round(280 * f), round(240 * f)), pad=0) == linux_bot_shape(rects, size)


def test_region_is_css_times_zoom_times_scale_with_padding():
    # A 20x20 CSS button at (100, 50): padded 8 CSS px -> (92, 42, 36, 36); zoom 1.5 x scale 1.25 = 1.875.
    assert core.region_rects([[100, 50, 20, 20]], 1.5, 1.25, (1000, 1000)) == [(172, 78, 68, 69)]  # floor/ceil outward, as normalize_regions
    # Main window: zoom 1 at 150 % DPI.
    assert core.region_rects([[100, 50, 20, 20]], 1.0, 1.5, (1000, 1000)) == [(138, 63, 54, 54)]
    # Clipped to the window; padding never goes negative.
    assert core.region_rects([[0, 0, 10, 10]], 1.0, 1.0, (12, 12)) == [(0, 0, 12, 12)]
    # Nine rectangles: refused as a whole, like Linux.
    assert core.region_rects([[0, 0, 1, 1]] * 9, 1.0, 1.0, (100, 100)) == []


def test_shape_sets_the_window_region_and_recomputes_on_every_trigger():
    host, api, wv, broker = make_host(scale=1.0)
    main = host.main
    say(host, main, type='shape', rectangles=[[140, 80, 154, 166]])
    assert api.windows[main.hwnd]['region'] == [(132, 72, 170, 182)]
    # RasterizationScaleChanged (monitor move / DPI change): the cached CSS rects are rescaled.
    ctl = controller(host, main); ctl.scale = 1.5
    api.windows[main.hwnd]['rect'] = [0, 0, 576, 480]
    ctl.scale_changed()
    assert api.windows[main.hwnd]['region'] == [(198, 108, 255, 273)]
    # WM_DPICHANGED: the suggested rect is applied, bounds refit, region recomputed.
    ctl.scale = 2.0
    assert host.on_message(main.hwnd, helper.WM_DPICHANGED, 0, (10, 20, 778, 660)) == 0
    assert api.window_rect(main.hwnd) == (10, 20, 778, 660) and ('bounds', (0, 0, 768, 640)) in ctl.calls
    assert api.windows[main.hwnd]['region'] == [(264, 144, 340, 364)]
    # ZoomFactorChanged (defensive): same recompute.
    api.windows[main.hwnd]['region'] = None; ctl.zoom_changed()
    assert api.windows[main.hwnd]['region'] == [(264, 144, 340, 364)]
    # An invalid shape keeps the last good one.
    say(host, main, type='shape', rectangles=[[1, 2, 3]])
    assert api.windows[main.hwnd]['region'] == [(264, 144, 340, 364)]


def test_bot_size_change_rezooms_resizes_and_recomputes_the_region():
    host, api, wv, broker = make_host()
    host.evaluate({'generation': 1, 'state': {'bots': [{'id': 'alpha'}], 'botSize': 100}})
    bot = host.bots['alpha']
    say(host, bot, type='shape', rectangles=[[90, 90, 96, 104]])
    assert api.windows[bot.hwnd]['region'] == [(82, 82, 112, 120)]
    host.evaluate({'generation': 2, 'state': {'bots': [{'id': 'alpha'}], 'botSize': 150}})
    left, top, right, bottom = api.window_rect(bot.hwnd)
    assert (right - left, bottom - top) == (420, 360)
    assert ('zoom', 1.5) in controller(host, bot).calls
    assert api.windows[bot.hwnd]['region'] == [(123, 123, 168, 180)]


def test_default_region_is_the_pet_box_until_the_page_reports_its_shape():
    host, api, *_ = make_host(scale=1.5)
    assert api.windows[host.main.hwnd]['region'] == [(210, 120, 231, 250)]


# ── poll-mode click-through ──────────────────────────────────────────────

def test_poll_hit_test_toggles_only_on_change_and_holds_while_the_button_is_down():
    hit = core.PollHitTest()
    rects = [(10, 10, 20, 20)]
    assert hit.transparent is True
    assert hit.update((5, 5), (0, 0), rects, False) is None          # outside, already transparent
    assert hit.update((15, 15), (0, 0), rects, False) is False       # over the pet: take input
    assert hit.update((16, 16), (0, 0), rects, False) is None        # no change, no style write
    assert hit.update((100, 100), (0, 0), rects, True) is None       # dragging out: held
    assert hit.update((100, 100), (0, 0), rects, False) is True      # released outside: fall through
    assert hit.update((15, 15), (0, 0), rects, True) is None         # a press that began elsewhere: held
    assert hit.update((1015, 515), (1000, 500), rects, False) is False  # window origin respected


def test_poll_mode_host_starts_click_through_and_toggles_layered_transparent():
    host, api, *_ = make_host(mode='poll')
    hwnd = host.main.hwnd
    flags = helper.WS_EX_LAYERED | helper.WS_EX_TRANSPARENT
    assert api.windows[hwnd]['style'] & flags == flags and api.windows[hwnd]['region'] is None
    assert api.timers == [(hwnd, helper.HITTEST_TIMER, 40)]
    x, y = api.window_rect(hwnd)[:2]
    say(host, host.main, type='shape', rectangles=[[140, 80, 154, 166]])
    assert api.windows[hwnd]['region'] is None  # poll mode never sets a region
    api.cursor_pos = (x + 200, y + 150)
    host.on_message(hwnd, helper.WM_TIMER, helper.HITTEST_TIMER, 0)
    assert api.windows[hwnd]['style'] & flags == 0
    writes = len([c for c in api.calls if c[0] == 'style'])
    host.on_message(hwnd, helper.WM_TIMER, helper.HITTEST_TIMER, 0)
    assert len([c for c in api.calls if c[0] == 'style']) == writes
    api.cursor_pos, api.button = (x + 5, y + 5), True
    host.on_message(hwnd, helper.WM_TIMER, helper.HITTEST_TIMER, 0)
    assert api.windows[hwnd]['style'] & flags == 0
    api.button = False
    host.on_message(hwnd, helper.WM_TIMER, helper.HITTEST_TIMER, 0)
    assert api.windows[hwnd]['style'] & flags == flags


def test_broker_passes_the_hittest_mode_through():
    broker = load('w3c_broker', ROOT/'dashboard'/'companion_broker.py')
    env = broker.windows_helper_env({'TALK_DESKTOP_WIN_HITTEST': 'poll', 'TALK_DESKTOP_OTHER': 'x', 'SYSTEMROOT': 'C:\\Windows'})
    assert env['TALK_DESKTOP_WIN_HITTEST'] == 'poll' and 'TALK_DESKTOP_OTHER' not in env


# ── drag ─────────────────────────────────────────────────────────────────

# Left: 1920x1080 at 100 %; right: 2560x1440 at 150 %, top-aligned (device px under PMv2).
TWO = [((0, 0, 1920, 1080), (0, 0, 1920, 1040), True), ((1920, 0, 4480, 1440), (1920, 0, 4480, 1400), False)]


def test_clamp_keeps_40px_of_the_pet_on_the_union_of_monitors():
    rects = [m[0] for m in TWO]
    pet = (140, 80, 294, 246)
    assert core.clamp_origin((100, 100), pet, rects) == (100, 100)
    assert core.clamp_origin((-1000, 500), pet, rects) == (-254, 500)    # left edge: 40 px of the pet stay
    assert core.clamp_origin((4800, 500), pet, rects) == (4300, 500)     # right edge of the 150 % monitor
    # Below the shorter left monitor (the gap under it is off-desktop): pushed up onto it, not onto the right one.
    assert core.clamp_origin((500, 1300), pet, rects) == (500, 960)
    # Same spot on the taller right monitor is fine.
    assert core.clamp_origin((2500, 1300), pet, rects) == (2500, 1300)
    # Pet box at 150 % on the right monitor: keep scales too.
    assert core.clamp_origin((4800, 500), tuple(v * 1.5 for v in pet), rects, keep=60) == (4210, 500)


def test_drag_moves_by_the_cursor_delta_and_clamps():
    host, api, *_ = make_host(monitors=TWO)
    hwnd = host.main.hwnd
    x0, y0 = api.window_rect(hwnd)[:2]
    api.cursor_pos = (300, 900)
    say(host, host.main, type='drag', phase='start')
    api.cursor_pos = (350, 880)
    say(host, host.main, type='drag', phase='move')
    assert api.window_rect(hwnd)[:2] == (x0 + 50, y0 - 20)
    api.cursor_pos = (300 - 5000, 900)
    say(host, host.main, type='drag', phase='end')
    assert api.window_rect(hwnd)[0] == 40 - 294 and host.main.drag is None
    say(host, host.main, type='drag', phase='move')  # no drag in progress: ignored
    assert api.window_rect(hwnd)[0] == 40 - 294


# ── page messages: routing, keyboard, close, reveal ──────────────────────

def test_page_bridge_shim_sits_inside_the_nonced_script():
    host, api, wv, broker = make_host()
    html = controller(host, host.main).webview.html
    assert html.startswith('<script nonce="') and 'PET_NONCE' not in html and 'PET_SCRIPT' not in html
    assert html.split('">', 1)[1].startswith(core.SHIM + 'SHARED\nVIEW')
    assert 'chrome.webview.postMessage' in core.SHIM and 'window.webkit' in core.SHIM


def test_controller_setup_matches_the_spec():
    host, api, wv, broker = make_host()
    calls = controller(host, host.main).calls
    assert ('background', 0) in calls and ('zoom', 1.0) in calls and ('visible', True) in calls
    assert controller(host, host.main).webview.locked
    assert ('bounds', (0, 0, 384, 320)) in calls


def test_main_window_default_spot_is_80px_from_the_work_area_bottom_left():
    host, api, *_ = make_host(scale=1.5)
    assert api.window_rect(host.main.hwnd) == (120, 1040 - 120 - 480, 120 + 576, 1040 - 120)


def test_commands_route_to_the_broker_queue_and_bots_only_send_their_own():
    host, api, wv, broker = make_host()
    say(host, host.main, type='command', command={'action': 'start', 'id': 'c1'})
    host.evaluate({'generation': 1, 'state': {'bots': [{'id': 'alpha'}, {'id': 'beta'}]}})
    alpha = host.bots['alpha']
    say(host, alpha, type='command', command={'action': 'botChat', 'bot': 'alpha'})
    say(host, alpha, type='command', command={'action': 'botChat', 'bot': 'beta'})   # not its own bot
    say(host, alpha, type='command', command={'action': 'start', 'bot': 'alpha'})    # not a bot action
    say(host, alpha, type='close')                                                   # bots have no close
    say(host, alpha, type='keyboard', on=True)                                       # nor keyboard
    assert host.poller.commands == [{'action': 'start', 'id': 'c1'}, {'action': 'botChat', 'bot': 'alpha'}]
    assert not host.stopping and api.windows[alpha.hwnd]['style'] & helper.WS_EX_NOACTIVATE
    host.message(host.main, 'not json'); host.message(host.main, '[1]'); say(host, host.main, type='unknown')


def test_keyboard_on_clears_noactivate_focuses_and_off_restores():
    host, api, *_ = make_host()
    hwnd = host.main.hwnd
    say(host, host.main, type='keyboard', on=True)
    assert not api.windows[hwnd]['style'] & helper.WS_EX_NOACTIVATE
    assert ('foreground', hwnd) in api.calls and ('focus',) in controller(host, host.main).calls
    assert host.on_message(hwnd, helper.WM_MOUSEACTIVATE, 0, 0) is None
    say(host, host.main, type='keyboard', on=False)
    assert api.windows[hwnd]['style'] & helper.WS_EX_NOACTIVATE
    assert host.on_message(hwnd, helper.WM_MOUSEACTIVATE, 0, 0) == helper.MA_NOACTIVATE


def test_ready_posts_once_and_close_reports_closed_then_exits_3():
    host, api, wv, broker = make_host()
    say(host, host.main, type='ready')
    import time
    for _ in range(50):
        if broker.posts:
            break
        time.sleep(0.01)
    assert broker.posts == [('/ready', {})] and host.main.ready
    say(host, host.main, type='close')
    for _ in range(50):
        if ('/closed', {}) in broker.posts and not host.queue.empty():
            break
        time.sleep(0.01)
    assert api.windows[host.main.hwnd]['visible'] is False and ('/closed', {}) in broker.posts
    host.drain()
    assert api.quit_called and host.closed_by_user and host.run() == helper.USER_CLOSE_EXIT


def processes():
    # 500 python (backend) <- 400 Hermes.exe <- 300 explorer; 900 a spoofer named like Hermes.
    return {500: (400, 'python.exe'), 400: (300, 'Hermes.exe'), 300: (4, 'explorer.exe'), 900: (300, 'Hermes.exe')}


def test_select_owner_by_lineage_not_title():
    windows = [{'hwnd': 1, 'pid': 900, 'visible': True, 'owner': 0, 'title': 'Hermes'},     # spoofed title, wrong process
               {'hwnd': 2, 'pid': 400, 'visible': False, 'owner': 0, 'title': 'Hermes'},    # hidden
               {'hwnd': 3, 'pid': 400, 'visible': True, 'owner': 0, 'title': 'anything'},   # the owner
               {'hwnd': 4, 'pid': 400, 'visible': True, 'owner': 3, 'title': 'Hermes'}]     # owned popup
    assert core.select_owner(processes(), windows, 500) == 3
    assert core.select_owner(processes(), windows[:2], 500) is None
    assert core.select_owner(processes(), windows + [{'hwnd': 5, 'pid': 400, 'visible': True, 'owner': 0}], 500) is None  # ambiguous
    table = {**processes(), 400: (300, 'NotHermes.exe')}
    assert core.select_owner(table, windows, 500) is None
    assert core.lineage({1: (2, 'a'), 2: (1, 'b')}, 1) == [1, 2]  # a cycle ends


def test_reveal_uses_the_image_path_and_foregrounds_or_warns():
    host, api, *_ = make_host()
    api.process_table = processes()
    api.images = {500: 'python.exe', 400: 'Hermes.exe', 300: 'explorer.exe'}
    api.window_table = [{'hwnd': 3, 'pid': 400, 'visible': True, 'owner': 0}]
    say(host, host.main, type='reveal')
    assert ('foreground', 3) in api.calls
    api.images[400] = 'evil.exe'  # the snapshot says Hermes.exe, the image path does not
    say(host, host.main, type='reveal')
    assert 'Could not reveal owning Hermes window' in controller(host, host.main).webview.scripts[-1]


# ── bots: slots, sizes, sheets ───────────────────────────────────────────

def linux_slots(states):
    """native_helper.py evaluate(): the bot bookkeeping, verbatim apart from the window objects."""
    windows, history = {}, []
    for bots in states:
        wanted = {bot['id'] for bot in bots}
        for identity in list(windows):
            if identity not in wanted:
                windows.pop(identity)
        for bot in bots:
            identity = bot['id']
            if identity not in windows:
                used = set(windows.values())
                windows[identity] = next(slot for slot in range(12) if slot not in used)
        history.append(dict(windows))
    return history


def test_bot_slots_match_linux():
    states = [[{'id': 'a'}, {'id': 'b'}, {'id': 'c'}], [{'id': 'a'}, {'id': 'c'}], [{'id': 'd'}, {'id': 'a'}, {'id': 'c'}, {'id': 'e'}],
              [], [{'id': n} for n in 'abcdefghijkl']]
    host, api, *_ = make_host()
    for bots, expected in zip(states, linux_slots(states)):
        host.evaluate({'generation': 1, 'state': {'bots': bots}})
        assert {k: s.slot for k, s in host.bots.items()} == expected
    assert len(host.bots) == 12
    closed = [w for w in api.windows.values() if w.get('destroyed')]
    assert len(closed) == 5  # b, then a, c, d, e when the roster emptied


class FakeLayer:
    class Edge:
        LEFT, BOTTOM = 'left', 'bottom'

    class Layer:
        OVERLAY = 'overlay'

    class KeyboardMode:
        NONE = 'none'

    def __init__(self):
        self.margins = {}

    def init_for_window(self, win): pass
    def set_namespace(self, win, name): pass
    def set_layer(self, win, layer): pass
    def set_anchor(self, win, edge, on): pass
    def set_keyboard_mode(self, win, mode): pass
    def set_exclusive_zone(self, win, zone): pass
    def set_margin(self, win, edge, value): self.margins[edge] = value
    def get_margin(self, win, edge): return self.margins.get(edge, 0)


def linux_bot(index, size, monitor=None):
    """A real native_bots.BotWindow on fake GTK: its window size, zoom and default margins."""
    record = {}

    class Thing:
        def __init__(self, *a, **k): pass
        def __getattr__(self, name): return lambda *a, **k: None

    class Window(Thing):
        def get_screen(self): return Thing()
        def resize(self, w, h): record['size'] = (w, h)
        def get_window(self): return object() if monitor else None

    class WebView(Thing):
        def set_size_request(self, w, h): record['request'] = (w, h)
        def set_zoom_level(self, z): record['zoom'] = z
        def get_settings(self): return Thing()

    class Geometry:
        width, height = monitor or (0, 0)

    class Display:
        @staticmethod
        def get_default():
            return type('D', (), {'get_monitor_at_window': lambda self, w: type('M', (), {'get_geometry': lambda s: Geometry()})()})()

    Gtk = type('Gtk', (), {'Window': Window})
    Gdk = type('Gdk', (), {'RGBA': Thing, 'Display': Display})
    WebKit2 = type('WebKit2', (), {'UserContentManager': Thing, 'WebView': WebView, 'HardwareAccelerationPolicy': Thing(), 'PolicyDecisionType': Thing()})
    layer = FakeLayer()
    companion = ROOT/'companion'
    linux_bots.BotWindow({'Gtk': Gtk, 'Gdk': Gdk, 'WebKit2': WebKit2, 'GtkLayerShell': layer, 'root': ROOT, 'shared': '', 'web': None,
                          'keep_reachable': lambda *a: None, 'current_monitor': None}, 'x', index, None, size)
    assert companion.is_dir()
    return record, (layer.margins['left'], layer.margins['bottom'])


@pytest.mark.parametrize('size', [70, 100, 150])
@pytest.mark.parametrize('index', [0, 3, 4, 11])
def test_bot_sizes_and_spots_match_linux(size, index):
    record, margins = linux_bot(index, size)
    (width, height), box = core.bot_window(size)
    assert record.get('request', (280, 240)) == (width, height)
    assert core.bot_spot(index, size) == margins
    record, margins = linux_bot(index, size, monitor=(1280, 800))
    assert core.bot_spot(index, size, (1280, 800)) == margins


def test_bot_window_device_size_and_spot_on_a_150_percent_primary():
    host, api, *_ = make_host(scale=1.5)
    host.evaluate({'generation': 1, 'state': {'bots': [{'id': 'a'}], 'botSize': 100}})
    bot = host.bots['a']
    left, top, right, bottom = api.window_rect(bot.hwnd)
    assert (right - left, bottom - top) == (420, 360)
    work_logical = (1920 / 1.5, 1040 / 1.5)
    margin = core.bot_spot(0, 100, work_logical)
    assert (left, 1040 - bottom) == (round(margin[0] * 1.5), round(margin[1] * 1.5))
    assert ('zoom', 1.0) in controller(host, bot).calls


def test_sheets_travel_once_per_page_and_pet_visibility_follows_state():
    host, api, *_ = make_host()
    sheet = 'f' * 64
    host.sprites[sheet] = 'data:image/png;base64,AAAA'
    host.main.ready = True
    state = {'generation': 1, 'state': {'pet': {'spriteId': sheet}, 'petVisible': True, 'bots': [{'id': 'a', 'pet': {'spriteId': sheet}}]}}
    host.evaluate(state)
    bot = host.bots['a']
    say(host, bot, type='ready')
    main_scripts, bot_scripts = controller(host, host.main).webview.scripts, controller(host, bot).webview.scripts
    assert 'data:image/png' in main_scripts[-1] and 'data:image/png' in bot_scripts[-1]
    host.evaluate(state)
    assert 'data:image/png' not in main_scripts[-1] and 'data:image/png' not in bot_scripts[-1]
    assert api.windows[host.main.hwnd]['visible'] is True
    host.evaluate({'generation': 2, 'state': {'petVisible': False}})
    assert api.windows[host.main.hwnd]['visible'] is False and not host.bots


def test_pet_size_change_keeps_the_bottom_left_corner():
    host, api, *_ = make_host()
    left, top, right, bottom = api.window_rect(host.main.hwnd)
    host.evaluate({'generation': 1, 'state': {'petSize': 150}})
    width, height, _box = core.scaled_window(150)
    assert api.window_rect(host.main.hwnd) == (left, bottom - height, left + width, bottom)


def test_bot_reset_moves_bots_back_to_their_slots():
    host, api, *_ = make_host()
    host.evaluate({'generation': 1, 'state': {'bots': [{'id': 'a'}], 'botReset': 1}})
    bot = host.bots['a']
    home = api.window_rect(bot.hwnd)
    api.move(bot.hwnd, 5, 5)
    host.evaluate({'generation': 2, 'state': {'bots': [{'id': 'a'}], 'botReset': 2}})
    assert api.window_rect(bot.hwnd) == home


# ── polling and exit ─────────────────────────────────────────────────────

def test_poller_quits_after_5s_of_failed_polls_with_a_fake_clock():
    now = [0.0]
    def wait(seconds):
        now[0] += seconds
    ui_calls = []
    lost = []
    def request(path, payload):
        if now[0] >= 1.0:
            raise OSError('connection refused')
        return {'state': {}, 'generation': 1}
    poller = core.Poller(request, lambda fn, *a: (ui_calls.append((fn, a)), fn(*a)), lambda: True, {}, clock=lambda: now[0], wait=wait)
    poller.run(lambda v: None, lambda v: None, lambda: lost.append(now[0]))
    assert lost and 5.8 <= lost[0] <= 6.1  # last success at 0.8 s; quits once 5 s have passed without one
    errors = [a[0] for fn, a in ui_calls if a and a[0] == {'error': 'Owner disconnected'}]
    assert len(errors) >= 20
    assert poller.stopping


def test_poller_sends_commands_first_and_names_a_failed_one():
    posts, ui_calls = [], []
    def request(path, payload):
        posts.append(path)
        if path == '/command':
            raise OSError('410')
        return {'state': {}}
    poller = core.Poller(request, lambda fn, *a: ui_calls.append(a), lambda: False, {}, clock=lambda: 0.0, wait=lambda s: None)
    poller.send({'id': 'x1', 'action': 'start'})
    def stop_after_one(*_a):
        poller.stopping = True
    poller.request = lambda path, payload: (stop_after_one() if path == '/state' else None, request(path, payload))[1]
    poller.run(lambda v: None, lambda v: None, lambda: None)
    assert posts[:2] == ['/command', '/state'] and ui_calls[0] == ({'warning': 'Action unavailable', 'failed': 'x1'},)


def test_fetch_sprites_fetches_each_sheet_once_and_drops_unused():
    sheet = 'a' * 64
    calls = []
    def request(path, payload):
        calls.append(payload['id'])
        return {'sprite': 'data:image/webp;base64,AAAA'}
    sprites = {'b' * 64: 'old'}
    assert core.fetch_sprites({'state': {'pet': {'spriteId': sheet}, 'bots': [{'pet': {'spriteId': sheet}}]}}, sprites, request)
    assert core.fetch_sprites({'state': {'pet': {'spriteId': sheet}}}, sprites, request)
    assert calls == [sheet] and list(sprites) == [sheet]
    assert not core.fetch_sprites({'state': {'pet': {'spriteId': 'c' * 64}}}, sprites, lambda p, d: {'sprite': 'javascript:alert(1)'})


def test_owner_process_exit_stops_the_host():
    host, api, *_ = make_host()
    api.run = lambda handle: 'owner-exited' if handle == 77 else 'quit'
    assert host.run() == 0 and host.stopping and api.quit_called
    assert all(w.get('destroyed') for w in api.windows.values())


def test_wm_close_on_the_main_window_stops_everything():
    host, api, *_ = make_host()
    host.evaluate({'generation': 1, 'state': {'bots': [{'id': 'a'}]}})
    assert host.on_message(host.main.hwnd, helper.WM_CLOSE, 0, 0) == 0
    assert host.stopping and api.quit_called and all(w.get('destroyed') for w in api.windows.values())
    assert all(c.closed for c in host.wv.environment.controllers.values())


def test_ui_queue_wakes_the_ui_thread_and_runs_in_order():
    host, api, *_ = make_host()
    seen = []
    host.ui(seen.append, 1); host.ui(seen.append, 2)
    assert api.posted[-2:] == [(host.main.hwnd, helper.WM_APP)] * 2
    assert host.on_message(host.main.hwnd, helper.WM_APP, 0, 0) == 0 and seen == [1, 2]


def test_environment_failure_stops_the_helper():
    host, api, wv, broker = make_host(start=False)
    host.api.register_class(host.on_message)
    host.open(host.main)
    host.environment_ready(None, -2147024894)
    assert host.stopping and api.quit_called


# ── the adapter itself ───────────────────────────────────────────────────

def test_win32_adapter_imports_on_linux_and_refuses_to_start(monkeypatch):
    monkeypatch.delattr(__import__('ctypes'), 'WinDLL', raising=False)
    with pytest.raises(wv2.WindowsOnly):
        win32.Win32()


def test_fake_api_has_exactly_the_adapters_methods():
    public = lambda cls: {n for n, v in inspect.getmembers(cls, inspect.isfunction) if not n.startswith('_')}
    assert public(FakeApi) == public(win32.Win32)
    for name in public(FakeApi):
        assert list(inspect.signature(getattr(FakeApi, name)).parameters) == list(inspect.signature(getattr(win32.Win32, name)).parameters), name


def test_window_styles_follow_the_spec():
    assert win32.EX_STYLE == win32.WS_EX_NOREDIRECTIONBITMAP | win32.WS_EX_TOPMOST | win32.WS_EX_TOOLWINDOW | win32.WS_EX_NOACTIVATE
    source = (WIN/'win32.py').read_text() + (WIN/'helper.py').read_text()
    assert 'SetLayeredWindowAttributes' not in source.replace('never call SetLayeredWindowAttributes', '')
    assert 'hbrBackground=None' in source and 'DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4' in source


def test_only_our_win_modules_are_imported_by_the_helper():
    imports = {line.split()[1] for line in (WIN/'helper.py').read_text().splitlines() if line.startswith(('import ', 'from '))}
    assert imports <= {'json', 'secrets', 'sys', 'threading', 'pathlib', 'queue', 'core', 'wv2'}
