"""talk-desktop Windows desktop-pet helper (started by dashboard/companion_broker.py on win32).

`python -I helper.py --check`: loads the vendored WebView2Loader.dll, confirms the per-monitor-DPI
and DWM entry points, prints `WebView2 <version>` and exits 0; otherwise prints one line saying why
and exits 1, and the broker keeps the in-app pets.

Without --check this is the window host, the Windows twin of companion/native_helper.py (which is
the behavioural spec): one stdin bootstrap line {url, token, root}; transparent, borderless,
always-on-top WebView2 windows for the pet (view.html) and up to 12 bot pets (botview.html) on one
shared environment; the pages run unchanged behind a one-line bridge shim; POST /state about every
200 ms, /sprite once per sheet id, /command, /ready, /closed; click-through outside the page's shape
(window region, or TALK_DESKTOP_WIN_HITTEST=poll); drag with a 40 px keep-on-desktop clamp; keyboard
only while the quick reply is open; reveal the owning Hermes window by process lineage; exit 5 s after
the owner is gone, at once when the backend process dies, and with 3 when the user closed the pet.

All Win32 calls go through win32.Win32 and all WebView2 calls through wv2, so the host logic runs on
Linux against fakes (tests/test_win_helper.py).
"""
import json
import secrets
import sys
import threading
from pathlib import Path
from queue import Empty, SimpleQueue

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))  # -I leaves the script's folder off sys.path; only our own modules live here

import core  # noqa: E402
import wv2  # noqa: E402

NOT_BUILT = 2  # kept for the broker's history: a helper that cannot host exits non-zero before /ready
USER_CLOSE_EXIT = 3  # dashboard/companion_broker.py USER_CLOSE_EXIT
WM_SIZE, WM_CLOSE, WM_DESTROY, WM_TIMER = 0x0005, 0x0010, 0x0002, 0x0113
WM_MOUSEACTIVATE, WM_DPICHANGED, WM_APP = 0x0021, 0x02E0, 0x8000
MA_NOACTIVATE = 3
WS_EX_TRANSPARENT, WS_EX_LAYERED, WS_EX_NOACTIVATE = 0x00000020, 0x00080000, 0x08000000
HITTEST_TIMER = 1


def check(out=sys.stdout):
    """0 and `WebView2 <version>` when this machine can host the pet windows, else 1 and the reason."""
    def fail(reason):
        print(reason, file=out)
        return 1
    try:
        path = wv2.loader_path()
        if path is None:
            return fail('No WebView2Loader.dll for this processor architecture')
        loader = wv2.load_loader(path)
    except wv2.WindowsOnly as error:
        return fail(f'Not Windows: {error}')
    except OSError as error:
        return fail(f'WebView2Loader.dll will not load: {error}')
    try:
        getattr(wv2.windll('user32'), 'SetProcessDpiAwarenessContext')
    except (OSError, AttributeError):
        return fail('user32.SetProcessDpiAwarenessContext is missing (Windows 10 1703 or later needed)')
    try:
        getattr(wv2.windll('dwmapi'), 'DwmGetWindowAttribute')
    except (OSError, AttributeError):
        return fail('dwmapi is missing')
    try:
        version = wv2.browser_version(loader)
    except (OSError, AttributeError) as error:
        return fail(f'WebView2 runtime query failed: {error}')
    if not version:
        return fail('Microsoft Edge WebView2 Runtime is not installed')
    print(f'WebView2 {version}', file=out)
    return 0


def broker_request(url, token):
    """POST to the broker's loopback helper channel, never through a proxy (urllib reads the
    Windows registry proxy otherwise)."""
    import urllib.request
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def request(path, payload):
        req = urllib.request.Request(url + path, json.dumps(payload).encode(),
                                     headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with opener.open(req, timeout=2) as response:
            return json.loads(response.read(18 * 1048576))  # twelve bounded 1 MiB avatars, base64
    return request


class Surface:
    """One native window: the pet ('pet') or one bot pet ('bot')."""

    def __init__(self, kind, identity=None, slot=0, size=100):
        self.kind, self.identity, self.slot, self.size = kind, identity, slot, size
        self.hwnd = self.controller = None
        self.shape = None          # last page shape in CSS px; recomputed on size/scale/zoom changes
        self.rects = []            # current hit rectangles, device px, window-relative
        self.ready = False
        self.sent_sprite = None    # bot: sheet id this page already holds
        self.current = None        # bot: last value, replayed on ready
        self.drag = None
        self.keyboard = False
        self.visible = kind == 'bot'
        self.hit = core.PollHitTest()
        self.closed = False
        self.pet_box = core.scaled_window(100)[2] if kind == 'pet' else core.bot_window(size)[1]
        self.logical = core.PET_WINDOW if kind == 'pet' else core.bot_window(size)[0]

    @property
    def zoom(self):
        return self.size / 100 if self.kind == 'bot' else 1.0


class Host:
    def __init__(self, api, root, request, environ=None, wv=wv2, html=None):
        self.api, self.root, self.request, self.wv = api, Path(root), request, wv
        self.environ = environ if environ is not None else {}
        self.mode = 'poll' if self.environ.get('TALK_DESKTOP_WIN_HITTEST') == 'poll' else 'region'
        self.main = Surface('pet')
        self.bots = {}             # identity -> Surface
        self.by_hwnd = {}
        self.sprites = {}
        self.main_sprite = None
        self.main_size = None
        self.bot_reset = None
        self.environment = None
        self.pending = []          # surfaces waiting for the shared environment
        self.keep = []             # handler objects that must outlive their calls
        self.queue = SimpleQueue()
        self.stopping = False
        self.closed_by_user = False
        self.poller = core.Poller(request, self.ui, lambda: self.main.ready, self.sprites)
        self.html = html or self.load_pages()

    # ── pages ──
    def load_pages(self):
        shared = core.shared_module((self.root/'desktop'/'plugin.js').read_text(encoding='utf-8'))
        companion = self.root/'companion'
        pages = {}
        for kind, page, script, marks in (('pet', 'view.html', 'view.js', ('PET_NONCE', 'PET_SCRIPT')),
                                           ('bot', 'botview.html', 'botview.js', ('BOT_NONCE', 'BOT_SCRIPT'))):
            template, view = (companion/page).read_text(encoding='utf-8'), (companion/script).read_text(encoding='utf-8')
            pages[kind] = (template, marks, shared, view)
        return pages

    def page(self, kind):
        template, (nonce_mark, script_mark), shared, view = self.html[kind]
        return core.page_html(template, nonce_mark, script_mark, secrets.token_urlsafe(24), shared, view)

    # ── lifecycle ──
    def start(self):
        """Process setup, the main window, the shared WebView2 environment and the poll thread."""
        self.api.init_process()
        self.api.register_class(self.on_message)
        self.open(self.main)
        loader = self.wv.load_loader(self.wv.loader_path())
        self.keep.append(self.wv.create_environment(loader, self.wv.user_data_folder(self.environ), self.environment_ready))
        if self.mode == 'poll':
            self.api.set_timer(self.main.hwnd, HITTEST_TIMER, core.HITTEST_POLL_MS)
        threading.Thread(target=self.poller.run, args=(self.evaluate, self.evaluate, self.stop), daemon=True).start()

    def run(self):
        parent = self.api.open_process(self.api.parent_pid())
        how = self.api.run(parent)
        if how == 'owner-exited':
            self.stop()
        return USER_CLOSE_EXIT if self.closed_by_user else 0

    def ui(self, fn, *args):
        """Run fn on the UI thread (the Linux helper's GLib.idle_add)."""
        self.queue.put((fn, args))
        if self.main.hwnd:
            self.api.post(self.main.hwnd, WM_APP)

    def drain(self):
        while True:
            try:
                fn, args = self.queue.get_nowait()
            except Empty:
                return
            fn(*args)

    def stop(self, *_args):
        if self.stopping and not self.by_hwnd:
            return
        self.stopping = True
        self.poller.stopping = True
        for surface in [*self.bots.values(), self.main]:
            self.close_surface(surface)
        self.bots.clear()
        self.api.quit()

    def close_locally(self):
        """The view's X when the owner cannot hide the pet: vanish now, tell the broker it was the user
        (so the owner does not relaunch), then quit with USER_CLOSE_EXIT (native_helper.py close_locally)."""
        if self.stopping:
            return
        self.stopping = self.closed_by_user = True
        self.poller.stopping = True
        for surface in [self.main, *self.bots.values()]:
            if surface.hwnd:
                self.api.show(surface.hwnd, False)
        def report():
            try:
                self.request('/closed', {})
            except Exception:
                pass
            self.ui(self.stop)
        threading.Thread(target=report, daemon=True).start()

    # ── windows ──
    def window_size(self, surface, scale):
        return (core.device(surface.logical[0], scale), core.device(surface.logical[1], scale))

    def primary(self):
        monitors = self.api.monitors()
        for monitor, work, primary in monitors:
            if primary:
                return monitor, work
        return monitors[0][:2] if monitors else ((0, 0, 1920, 1080), (0, 0, 1920, 1040))

    def default_origin(self, surface, scale):
        _monitor, work = self.primary()
        window = self.window_size(surface, scale)
        if surface.kind == 'pet':
            margins = (core.MAIN_MARGIN, core.MAIN_MARGIN)
        else:
            margins = core.bot_spot(surface.slot, surface.size, ((work[2] - work[0]) / scale, (work[3] - work[1]) / scale))
        return core.origin_from_margins(work, (core.device(margins[0], scale), core.device(margins[1], scale)), window)

    def open(self, surface):
        _monitor, work = self.primary()
        scale = self.api.dpi_scale_at(work[0] + 1, work[3] - 1)
        x, y = self.default_origin(surface, scale)
        width, height = self.window_size(surface, scale)
        surface.hwnd = self.api.create_window(x, y, width, height)
        self.by_hwnd[surface.hwnd] = surface
        if self.mode == 'poll':
            self.api.set_ex_style(surface.hwnd, self.api.ex_style(surface.hwnd) | WS_EX_LAYERED | WS_EX_TRANSPARENT)
        else:
            self.default_region(surface, scale)
        if self.environment is not None:
            self.attach(surface)
        else:
            self.pending.append(surface)
        return surface

    def default_region(self, surface, scale):
        """Until the page reports its shape, only the pet box takes input."""
        px0, py0, px1, py1 = surface.pet_box
        surface.rects = core.region_rects([[px0, py0, px1 - px0, py1 - py0]], 1.0, scale, self.window_size(surface, scale), pad=0)
        if self.mode == 'region' and surface.rects:
            self.api.set_region(surface.hwnd, surface.rects)

    def environment_ready(self, environment, hresult):
        if environment is None:
            print(f'talk-desktop helper: WebView2 environment failed (HRESULT 0x{hresult & 0xFFFFFFFF:08X})', file=sys.stderr)
            self.stop()
            return
        self.environment = environment
        pending, self.pending = self.pending, []
        for surface in pending:
            self.attach(surface)

    def attach(self, surface):
        self.keep.append(self.environment.create_controller(surface.hwnd, lambda controller, hresult: self.controller_ready(surface, controller, hresult)))

    def controller_ready(self, surface, controller, hresult):
        if surface.closed or self.stopping:
            if controller is not None:
                controller.close()
            return
        if controller is None:
            print(f'talk-desktop helper: WebView2 controller failed (HRESULT 0x{hresult & 0xFFFFFFFF:08X})', file=sys.stderr)
            if surface is self.main:
                self.stop()
            else:
                self.close_surface(surface)
            return
        surface.controller = controller
        controller.put_default_background_color(0)
        controller.put_zoom_factor(surface.zoom)
        self.bounds(surface)
        controller.on_rasterization_scale_changed(lambda: self.reshape(surface))
        controller.on_zoom_factor_changed(lambda: self.reshape(surface))
        webview = controller.webview
        webview.lockdown()
        webview.on_web_message(lambda text: self.message(surface, text))
        webview.navigate_to_string(self.page(surface.kind))
        controller.put_is_visible(True)
        if surface.visible:
            self.api.show(surface.hwnd, True)

    def bounds(self, surface):
        left, top, right, bottom = self.api.window_rect(surface.hwnd)
        if surface.controller is not None:
            surface.controller.put_bounds(0, 0, right - left, bottom - top)

    def scale(self, surface):
        if surface.controller is not None:
            try:
                return surface.controller.get_rasterization_scale()
            except OSError:
                pass
        return self.api.dpi_scale(surface.hwnd)

    def reshape(self, surface):
        """Recompute the hit rectangles from the cached CSS shape (new shape, size, DPI or zoom change)."""
        if surface.hwnd is None or surface.shape is None:
            return
        left, top, right, bottom = self.api.window_rect(surface.hwnd)
        rects = core.region_rects(surface.shape, surface.zoom, self.scale(surface), (right - left, bottom - top))
        if not rects:
            return  # as on Linux: an invalid or empty shape keeps the last good one
        surface.rects = rects
        if self.mode == 'region':
            self.api.set_region(surface.hwnd, rects)

    def resize(self, surface, logical, pet_box, zoom=None):
        """New logical size: keep the bottom-left corner (the Linux layer-shell anchor), refit the
        controller, the zoom, the region, and the 40 px reachability."""
        surface.logical, surface.pet_box = logical, pet_box
        if surface.hwnd is None:
            return
        scale = self.scale(surface)
        left, top, right, bottom = self.api.window_rect(surface.hwnd)
        width, height = self.window_size(surface, scale)
        x, y = core.clamp_origin((left, bottom - height), self.device_box(surface, scale), [m[0] for m in self.api.monitors()], keep=core.device(core.KEEP, scale))
        self.api.move(surface.hwnd, x, y, width, height)
        if surface.controller is not None and zoom is not None:
            surface.controller.put_zoom_factor(zoom)
        self.bounds(surface)
        if surface.shape is not None:
            self.reshape(surface)
        else:
            self.default_region(surface, scale)

    def device_box(self, surface, scale):
        return tuple(v * scale for v in surface.pet_box)

    def close_surface(self, surface):
        if surface.closed:
            return
        surface.closed = True
        if surface.controller is not None:
            try:
                surface.controller.close()
            except OSError:
                pass
            surface.controller = None
        if surface.hwnd is not None:
            self.by_hwnd.pop(surface.hwnd, None)
            self.api.destroy(surface.hwnd)
        if surface in self.pending:
            self.pending.remove(surface)

    # ── page -> helper ──
    def message(self, surface, text):
        try:
            data = json.loads(text)
            if not isinstance(data, dict):
                return
            kind = data.get('type')
            if kind == 'ready':
                surface.ready = True
                surface.sent_sprite = None  # a (re)loaded page has no sheet yet
                if surface is self.main:
                    self.main_sprite = None
                    threading.Thread(target=self._ready, daemon=True).start()
                elif surface.current:
                    self.receive_bot(surface, surface.current)
            elif kind == 'close' and surface is self.main:
                self.close_locally()
            elif kind == 'keyboard' and surface is self.main:
                self.keyboard(surface, data.get('on') is True)
            elif kind == 'shape':
                surface.shape = data.get('rectangles')
                self.reshape(surface)
            elif kind == 'reveal':
                self.reveal(surface)
            elif kind == 'drag':
                self.drag(surface, data.get('phase'))
            elif kind == 'command' and isinstance(data.get('command'), dict):
                command = data['command']
                if surface is self.main:
                    self.poller.send(command)
                elif command.get('bot') == surface.identity and command.get('action') in {'botChat', 'botDismiss'}:
                    self.poller.send(command)
        except (ValueError, TypeError, OverflowError, KeyError):
            pass

    def _ready(self):
        try:
            self.request('/ready', {})
        except Exception:
            pass

    def keyboard(self, surface, on):
        """Keyboard only while the quick-reply field is open; never steal focus otherwise."""
        surface.keyboard = on
        style = self.api.ex_style(surface.hwnd)
        self.api.set_ex_style(surface.hwnd, style & ~WS_EX_NOACTIVATE if on else style | WS_EX_NOACTIVATE)
        if on:
            self.api.foreground(surface.hwnd)
            if surface.controller is not None:
                surface.controller.move_focus_programmatic()

    def owner_window(self):
        processes = self.api.processes()
        chain = core.lineage(processes, self.api.parent_pid())
        # The snapshot's exe name is a hint; the image path of each ancestor is what counts.
        table = {pid: (processes[pid][0], self.api.image_leaf(pid)) for pid in chain}
        return core.select_owner(table, self.api.top_windows(), self.api.parent_pid())

    def reveal(self, surface):
        try:
            owner = self.owner_window()
            if not owner or not self.api.foreground(owner):
                raise RuntimeError('Owning Hermes window unavailable')
        except Exception:
            if surface is self.main:
                self.script(self.main, 'window.petReceive(' + json.dumps({'warning': 'Could not reveal owning Hermes window'}) + ')')

    def drag(self, surface, phase):
        if phase == 'start':
            left, top, _right, _bottom = self.api.window_rect(surface.hwnd)
            surface.drag = {'cursor': self.api.cursor(), 'origin': (left, top)}
        elif phase in ('move', 'end') and surface.drag:
            cursor = self.api.cursor()
            start = surface.drag
            origin = (start['origin'][0] + cursor[0] - start['cursor'][0], start['origin'][1] + cursor[1] - start['cursor'][1])
            scale = self.scale(surface)
            x, y = core.clamp_origin(origin, self.device_box(surface, scale), [m[0] for m in self.api.monitors()], keep=core.device(core.KEEP, scale))
            self.api.move(surface.hwnd, x, y)
            if phase == 'end':
                surface.drag = None

    # ── helper -> page ──
    def script(self, surface, text):
        if surface.controller is not None and not self.stopping:
            surface.controller.webview.execute_script(text)

    def evaluate(self, value):
        """A /state result (or a warning/error) for the pages: the Linux helper's evaluate()."""
        if self.stopping:
            return
        if value.get('warning'):
            self.script(self.main, 'window.petReceive(' + json.dumps(value) + ')')
            return
        state = value.get('state', {}) or {}
        bots = state.get('bots', []) or []
        removed, added = core.assign_slots({k: s.slot for k, s in self.bots.items()}, bots)
        for identity in removed:
            self.close_surface(self.bots.pop(identity))
        for identity, slot in added:
            self.bots[identity] = self.open(Surface('bot', identity, slot, state.get('botSize', 100)))
        for bot in bots:
            surface = self.bots.get(bot.get('id')) if isinstance(bot, dict) else None
            if surface is not None:
                self.receive_bot(surface, {'generation': value.get('generation'), 'bot': bot, 'acks': value.get('acks', {})})
        if {'petSize', 'botSize', 'botReset'} & set(state):
            self.resize_all(state)
        if 'state' in value:
            visible = bool(state.get('petVisible', True))
            if visible != self.main.visible:
                self.main.visible = visible
                if self.main.controller is not None:
                    self.api.show(self.main.hwnd, visible)
        pet = state.get('pet')
        if self.main.ready and isinstance(pet, dict) and pet.get('spriteId') != self.main_sprite and self.sprites.get(pet.get('spriteId')):
            value = {**value, 'state': {**state, 'pet': {**pet, 'sprite': self.sprites[pet['spriteId']]}}}
            self.main_sprite = pet['spriteId']
        self.script(self.main, 'window.petReceive(' + json.dumps(value, separators=(',', ':')) + ')')

    def resize_all(self, state):
        """Pets panel sizes: the pop-out grows with its pet; every bot window follows one size."""
        size = state.get('petSize', 100)
        if size != self.main_size:
            self.main_size = size
            width, height, box = core.scaled_window(size)
            self.resize(self.main, (width, height), box)
        bot_size = state.get('botSize', 100)
        for surface in self.bots.values():
            if surface.size != bot_size:
                surface.size = bot_size
                logical, box = core.bot_window(bot_size)
                self.resize(surface, logical, box, zoom=surface.zoom)
        if self.bot_reset is not None and state.get('botReset', 0) != self.bot_reset:
            for surface in self.bots.values():
                if surface.hwnd is not None:
                    scale = self.scale(surface)
                    self.api.move(surface.hwnd, *self.default_origin(surface, scale))
        self.bot_reset = state.get('botReset', 0)

    def receive_bot(self, surface, value):
        surface.current = value
        pet = (value.get('bot') or {}).get('pet')
        ident = pet.get('spriteId') if isinstance(pet, dict) else None
        if ident != surface.sent_sprite:
            # The page keeps a sheet only while snapshots name it (native_bots.py receive).
            data = self.sprites.get(ident) if surface.ready and ident else None
            if data:
                value = {**value, 'bot': {**value['bot'], 'pet': {**pet, 'sprite': data}}}
            surface.sent_sprite = ident if data else None
        self.script(surface, 'window.botReceive(' + json.dumps(value) + ')')

    # ── window messages ──
    def on_message(self, hwnd, msg, wparam, lparam):
        surface = self.by_hwnd.get(hwnd)
        if msg == WM_APP:
            self.drain()
            return 0
        if msg == WM_TIMER and wparam == HITTEST_TIMER:
            self.poll_hits()
            return 0
        if msg == WM_DPICHANGED and surface is not None:
            x, y, right, bottom = self.api.suggested_rect(lparam)
            self.api.move(hwnd, x, y, right - x, bottom - y)
            self.bounds(surface)
            self.reshape(surface)
            return 0
        if msg == WM_MOUSEACTIVATE and surface is not None and not surface.keyboard:
            return MA_NOACTIVATE
        if msg == WM_CLOSE:
            if surface is self.main:
                self.stop()
            return 0
        if msg == WM_DESTROY:
            return 0
        return None

    def poll_hits(self):
        """TALK_DESKTOP_WIN_HITTEST=poll: toggle WS_EX_LAYERED|WS_EX_TRANSPARENT per window on change only."""
        cursor = self.api.cursor()
        held = self.api.primary_button_down()
        for surface in [self.main, *self.bots.values()]:
            if surface.hwnd is None or surface.closed:
                continue
            left, top, _r, _b = self.api.window_rect(surface.hwnd)
            change = surface.hit.update(cursor, (left, top), surface.rects, held)
            if change is not None:
                style = self.api.ex_style(surface.hwnd)
                flags = WS_EX_LAYERED | WS_EX_TRANSPARENT
                self.api.set_ex_style(surface.hwnd, style | flags if change else style & ~flags)


def host_main(stdin=sys.stdin, environ=None):
    import os
    root = HERE.parent.parent
    try:
        url, token = core.bootstrap(stdin.readline(4096), root)
    except core.BootstrapError as error:
        print(error, file=sys.stderr)
        return 1
    import win32
    host = Host(win32.Win32(), root, broker_request(url, token), dict(os.environ) if environ is None else environ)
    host.start()
    return host.run()


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv == ['--check']:
        return check()
    if argv:
        print(f'talk-desktop Windows helper: unknown arguments {argv}', file=sys.stderr)
        return NOT_BUILT
    try:
        return host_main()
    except wv2.WindowsOnly as error:
        print(f'talk-desktop Windows helper: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
