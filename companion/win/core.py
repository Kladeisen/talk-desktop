"""Platform-neutral logic of the Windows pet-window host (no ctypes, no Win32): tested on Linux.

Units: "CSS px" are what the page reports; "logical px" are the Linux helper's window units
(384x320 pet window, 280x240 bot window at 100 %); "device px" are Win32 physical pixels under
per-monitor-DPI-aware v2 (logical px x the monitor scale, which WebView2 reports as the
controller's RasterizationScale).
"""
import json
import math
import re
import time

PET_WINDOW = (384, 320)          # native_helper.py: set_default_size / set_size_request
BOT_WINDOW = (280, 240)          # native_bots.py
BOT_PET_BOX = (90, 90, 186, 194)  # native_bots.py: the bot's drag/reachability box in its window
MAX_BOTS = 12
KEEP = 40                        # px of the pet that must stay on the desktop (native_platform.py)
MAIN_MARGIN = 80                 # default spot: 80 px from the bottom-left (native_helper.py)
REGION_PAD = 8                   # CSS px around each shape rectangle: the buttons' 8 px shadow
POLL_MS = 200                    # /state about every 200 ms (native_helper.py wake.wait(.2))
OWNER_GRACE = 5.0                # seconds of failed polls before the helper quits (native_helper.py)
HITTEST_POLL_MS = 40
SPRITE_PREFIXES = ('data:image/webp;base64,', 'data:image/png;base64,')
# The page bridge: the views call window.webkit.messageHandlers.companion.postMessage (WebKitGTK);
# WebView2 has chrome.webview.postMessage. One line, inside the nonce'd script.
SHIM = 'window.webkit={messageHandlers:{companion:{postMessage:s=>chrome.webview.postMessage(s)}}};\n'


# ── copies of the Linux helper's GTK-free functions (kept equal by tests/test_win_helper.py) ──

def normalize_regions(rectangles, width=360, height=320):
    """Copy of companion/input_regions.py normalize_regions (Linux helper, read-only source)."""
    if not isinstance(rectangles, list) or len(rectangles) > 8:
        return []
    result = []
    for rect in rectangles:
        if not isinstance(rect, list) or len(rect) != 4 or any(type(v) not in (int, float) or not math.isfinite(v) for v in rect):
            return []
        left, top, w, h = rect
        if w <= 0 or h <= 0:
            continue
        right = min(width, math.ceil(left + w)); bottom = min(height, math.ceil(top + h))
        left = max(0, math.floor(left)); top = max(0, math.floor(top))
        if right > left and bottom > top:
            result.append((left, top, right - left, bottom - top))
    return result


def scaled_window(size):
    """Copy of companion/native_platform.py scaled_window: pop-out (width, height, pet box) in
    logical px for a main-pet size in percent; 100 = 384x320."""
    f = max(50, min(200, size)) / 100
    pet = (140, 80, 140 + 153.6 * f, 80 + 166.4 * f)
    return round(pet[2] + 90.4), round(pet[3] + 73.6), pet


def bot_window(size):
    """Bot window (width, height) and pet box in logical px at botSize percent (native_bots.py)."""
    f = size / 100
    return (round(BOT_WINDOW[0] * f), round(BOT_WINDOW[1] * f)), tuple(v * f for v in BOT_PET_BOX)


def bot_spot(index, size, monitor=None):
    """Linux BotWindow.place(): (left, bottom) margins in logical px for slot `index`; with the
    monitor's logical (width, height), rows wrap to its width and the spot stays on it."""
    f = size / 100; step = round(220 * f); box = (round(280 * f), round(240 * f)); columns = 4
    if monitor:
        columns = max(1, min(4, (monitor[0] - 300 - box[0]) // step + 1))
    spot = (300 + index % columns * step, 80 + index // columns * step)
    if monitor:
        spot = tuple(min(v, max(0, m - s)) for v, m, s in zip(spot, monitor, box))
    return spot


def assign_slots(current, bots):
    """The Linux helper's bot bookkeeping. current: {id: slot}; bots: the state's bot list in order.
    Returns (removed ids, [(id, slot)] to open), slots 0..11, lowest free first."""
    wanted = [bot['id'] for bot in bots if isinstance(bot, dict) and isinstance(bot.get('id'), str)]
    removed = [identity for identity in current if identity not in wanted]
    used = {slot for identity, slot in current.items() if identity in wanted}
    added = []
    for identity in wanted:
        if identity in current or identity in dict(added):
            continue
        free = next((slot for slot in range(MAX_BOTS) if slot not in used), None)
        if free is None:
            break
        used.add(free); added.append((identity, free))
    return removed, added


# ── device-pixel geometry ────────────────────────────────────────────────

def device(value, scale):
    return round(value * scale)


def origin_from_margins(work, margins, window):
    """Top-left (device px) of a window whose LEFT/BOTTOM margins (device px) are measured in `work`
    (left, top, right, bottom): the Linux layer-shell anchor, translated."""
    return (work[0] + margins[0], work[3] - margins[1] - window[1])


def region_rects(css_rects, zoom, scale, window, pad=REGION_PAD):
    """Window region rectangles in device px from the page's shape rectangles (CSS px).

    device = CSS x zoom x scale: zoom is botSize/100 for a bot window (the page is zoomed with
    put_ZoomFactor) and 1 for the main window (petSize scales by CSS); scale is the controller's
    RasterizationScale. Each rectangle grows by `pad` CSS px on every side first, so the region does
    not clip a button's shadow. Then the Linux clamp: at most 8 rectangles, clipped to the window.
    """
    if not isinstance(css_rects, list):
        return []
    factor = zoom * scale
    grown = []
    for rect in css_rects:
        if isinstance(rect, list) and len(rect) == 4 and all(type(v) in (int, float) and math.isfinite(v) for v in rect) and rect[2] > 0 and rect[3] > 0:
            left, top, width, height = rect
            rect = [left - pad, top - pad, width + 2 * pad, height + 2 * pad]
            grown.append([v * factor for v in rect])
        else:
            grown.append(rect)  # normalize_regions rejects the whole list, as on Linux
    return normalize_regions(grown, width=window[0], height=window[1])


def inside(point, rects, origin=(0, 0)):
    x, y = point[0] - origin[0], point[1] - origin[1]
    return any(left <= x < left + w and top <= y < top + h for left, top, w, h in rects)


class PollHitTest:
    """TALK_DESKTOP_WIN_HITTEST=poll: every 40 ms the cursor decides whether the window takes input.

    transparent=True means WS_EX_LAYERED|WS_EX_TRANSPARENT (clicks fall through). The flags change only
    on a change of the answer, and never while the left button is held (a drag or a press that began
    on the pet keeps the window; one that began elsewhere keeps falling through).
    """

    def __init__(self):
        self.transparent = True

    def update(self, cursor, origin, rects, button_down):
        """New transparent value when it must change, else None."""
        if button_down:
            return None
        want = not inside(cursor, rects, origin)
        if want == self.transparent:
            return None
        self.transparent = want
        return want


def clamp_origin(origin, pet, monitors, keep=KEEP):
    """Keep `keep` px of the pet box (device px, window-relative left, top, right, bottom) inside
    the union of the monitor rectangles (device px, left, top, right, bottom). An origin that already
    satisfies one monitor is kept; otherwise the smallest move onto any monitor wins."""
    if not monitors:
        return origin
    px0, py0, px1, py1 = pet
    best = None
    for left, top, right, bottom in monitors:
        x = min(max(origin[0], left + keep - px1), right - keep - px0)
        y = min(max(origin[1], top + keep - py1), bottom - keep - py0)
        cost = abs(x - origin[0]) + abs(y - origin[1])
        if best is None or cost < best[0]:
            best = (cost, (round(x), round(y)))
    return best[1]


# ── bootstrap, owner lineage ─────────────────────────────────────────────

class BootstrapError(ValueError):
    pass


def bootstrap(line, root):
    """The broker's one stdin line {url, token, root}, checked like the Linux helper: root must be
    this plugin root and url must be the broker's loopback server."""
    try:
        data = json.loads(line)
    except (TypeError, ValueError):
        raise BootstrapError('Invalid private bootstrap') from None
    if not isinstance(data, dict) or data.get('root') != str(root):
        raise BootstrapError('Invalid private bootstrap')
    url, token = data.get('url'), data.get('token')
    if not isinstance(url, str) or not re.fullmatch(r'http://127\.0\.0\.1:\d{1,5}', url) or not isinstance(token, str) or not token:
        raise BootstrapError('Invalid private bootstrap')
    return url, token


def lineage(processes, pid, limit=32):
    """Parent chain starting at `pid` (the helper's parent) over {pid: (ppid, image leaf)}."""
    chain = []
    while pid and pid in processes and pid not in chain and len(chain) < limit:
        chain.append(pid)
        pid = processes[pid][0]
    return chain


def select_owner(processes, windows, parent, image='hermes.exe'):
    """The Hermes window that owns this helper, by process ownership only (never the title).

    processes: {pid: (ppid, image leaf)}; windows: [{'hwnd', 'pid', 'visible', 'owner'}] top-level
    windows. The nearest ancestor of the helper that is `image` and has exactly one visible,
    unowned top-level window wins; ambiguity is no answer.
    """
    for pid in lineage(processes, parent):
        if str(processes[pid][1]).lower() != image:
            continue
        matches = [w['hwnd'] for w in windows if w.get('pid') == pid and w.get('visible') and not w.get('owner')]
        if matches:
            return matches[0] if len(matches) == 1 else None
    return None


# ── broker polling (the Linux worker loop, without GLib) ─────────────────

def fetch_sprites(result, sprites, request):
    """Fetch each newly referenced sheet once by id; True when every sheet is present (native_helper.py)."""
    wanted = set()
    state = result.get('state') or {}
    for owner in [state, *(state.get('bots') or [])]:
        ident = ((owner or {}).get('pet') or {}).get('spriteId') if isinstance(owner, dict) else None
        if isinstance(ident, str) and len(ident) == 64:
            wanted.add(ident)
    for ident in list(sprites):
        if ident not in wanted:
            del sprites[ident]
    complete = True
    for ident in sorted(wanted - set(sprites)):
        try:
            data = request('/sprite', {'id': ident}).get('sprite')
        except Exception:
            data = None
        if isinstance(data, str) and data.startswith(SPRITE_PREFIXES):
            sprites[ident] = data
        else:
            complete = False
    return complete


class Poller:
    """POST /command (queued), /state, /sprite; hand results to the UI thread; quit after 5 s of
    failures. request(path, payload) -> dict raises on any failure (HTTP 410, refused, timeout).
    ui(fn, *args) runs fn on the UI thread later. wait(seconds) sleeps or returns early on wake().
    """

    def __init__(self, request, ui, is_ready, sprites, clock=time.monotonic, wait=None):
        self.request, self.ui, self.is_ready, self.sprites, self.clock = request, ui, is_ready, sprites, clock
        self.commands, self.stopping = [], False
        import threading
        self._wake = threading.Event()
        self.wait = wait or (lambda seconds: (self._wake.wait(seconds), self._wake.clear()))

    def send(self, command):
        if len(self.commands) < 32:
            self.commands.append(command)
        self._wake.set()

    def run(self, on_state, on_warning, on_lost):
        last = self.clock(); previous = None; previous_complete = True
        while not self.stopping:
            self.wait(POLL_MS / 1000)
            if self.stopping:
                return
            try:
                while self.commands:
                    command = self.commands.pop(0)
                    try:
                        self.request('/command', command)
                    except Exception:
                        failed = command.get('id') if isinstance(command, dict) else None
                        self.ui(on_warning, {'warning': 'Action unavailable', **({'failed': failed} if isinstance(failed, str) else {})})
                result = self.request('/state', {})
                last = self.clock()
                complete = fetch_sprites(result, self.sprites, self.request)
                if self.is_ready() and (result != previous or complete != previous_complete):
                    self.ui(on_state, result); previous = result; previous_complete = complete
            except Exception:
                previous = None  # a recovered identical state must repaint after an error
                if self.is_ready():
                    self.ui(on_state, {'error': 'Owner disconnected'})
                if self.clock() - last > OWNER_GRACE:
                    self.stopping = True
                    self.ui(on_lost)
                    return


def page_html(template, nonce_marker, script_marker, nonce, shared, view):
    """The Linux helper's page assembly plus the one-line WebView2 bridge shim in the same script."""
    return template.replace(nonce_marker, nonce).replace(script_marker, SHIM + shared + '\n' + view)


def shared_module(plugin_source):
    """desktop/plugin.js between COMPANION_SHARED_BEGIN/END, cut as native_helper.py does."""
    return plugin_source.split('// COMPANION_SHARED_BEGIN', 1)[1].split('\n', 1)[1].split('// COMPANION_SHARED_END', 1)[0]
