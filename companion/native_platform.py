"""Hyprland adapter: logical cursor coordinates and ancestry-bound window focus."""
import json
import os
from pathlib import Path
import re
import subprocess


_SIGNATURE = 'HYPRLAND_INSTANCE_SIGNATURE'
# (inherited signature, WAYLAND_DISPLAY) -> live signature resolved for that pair. Kept
# until a call with it fails, so dragging does not spawn `hyprctl instances` per call.
_resolved = {}


def _instances():
    found = subprocess.run(['hyprctl', '-j', 'instances'], capture_output=True,
                           text=True, timeout=1, check=True)
    return json.loads(found.stdout)


def _owning_signature(instances, display):
    # A systemd-owned gateway may have the Wayland socket but not the shell's
    # compositor signature. Bind to that exact display, never the first instance.
    if not display:
        raise RuntimeError('Wayland display unavailable')
    matches = []
    for instance in instances if isinstance(instances, list) else []:
        if not isinstance(instance, dict) or instance.get('wl_socket') != display:
            continue
        signature, pid = instance.get('instance'), instance.get('pid')
        if not isinstance(signature, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', signature):
            continue
        if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1:
            continue
        try:
            if Path('/proc', str(pid)).stat().st_uid != os.getuid():
                continue
        except OSError:
            continue
        matches.append(signature)
    if len(matches) != 1:
        raise RuntimeError('Cannot identify the owning Wayland compositor')
    return matches[0]


def _run(args, env):
    return subprocess.run(['hyprctl', *args], capture_output=True, text=True,
                          timeout=1, check=True, env=env).stdout


def hypr(*args):
    env = os.environ.copy()
    inherited = env.get(_SIGNATURE) or None
    display = env.get('WAYLAND_DISPLAY')
    key = (inherited, display)
    if key in _resolved:
        env[_SIGNATURE] = _resolved[key]
    elif inherited is None:
        if not display:
            raise RuntimeError('Wayland display unavailable')
        env[_SIGNATURE] = _resolved[key] = _owning_signature(_instances(), display)
    try:
        return _run(args, env)
    except subprocess.CalledProcessError as failure:
        # After a Hyprland restart a long-lived gateway keeps the dead instance's
        # signature and every hyprctl call (cursor position, so dragging) fails.
        # Only then check the signature against the live instances and re-resolve.
        try:
            live = _instances()
        except (OSError, subprocess.SubprocessError, ValueError):
            raise failure from None
        names = {i.get('instance') for i in live if isinstance(i, dict)} if isinstance(live, list) else None
        if names is None or env[_SIGNATURE] in names:
            raise  # signature is live (or liveness unknown): a genuine command failure
        _resolved.pop(key, None)
        env[_SIGNATURE] = _resolved[key] = _owning_signature(live, display)
        return _run(args, env)


def ancestors(pid=None):
    pid = os.getppid() if pid is None else pid
    result = []
    while pid > 1 and pid not in result and len(result) < 32:
        path = Path('/proc') / str(pid)
        if path.stat().st_uid != os.getuid():
            break
        result.append(pid)
        # comm can contain spaces/parentheses; parse after its final closing ')'.
        pid = int((path / 'stat').read_text().rsplit(')', 1)[1].split()[1])
    return result


def owner_window(clients, lineage):
    for pid in lineage:
        matches = [c for c in clients if c.get('pid') == pid and c.get('mapped') is True
                   and c.get('class') == 'com.nousresearch.hermes']
        if matches:
            address = matches[0].get('address', '')
            return address if len(matches) == 1 and re.fullmatch(r'0x[0-9a-fA-F]+', address) else None
    return None


def reveal_owner():
    lineage = ancestors()
    address = owner_window(json.loads(hypr('-j', 'clients')), lineage)
    if not address:
        raise RuntimeError('Owning Hermes window unavailable')
    # Match process ownership, not the title or first app window. The helper is
    # launched by the exact local desktop backend; its lease already pins profile.
    owner = next(c for c in json.loads(hypr('-j', 'clients')) if c.get('address') == address)
    if owner.get('pid') not in lineage or Path('/proc', str(owner['pid']), 'exe').resolve().name != 'Hermes':
        raise RuntimeError('Owning desktop process unavailable')
    provider = 'configProvider: lua' in hypr('systeminfo')
    args = ('dispatch', f'hl.dsp.focus({{window="address:{address}"}})') if provider else ('dispatch', 'focuswindow', 'address:' + address)
    hypr(*args)
    active = json.loads(hypr('-j', 'activewindow'))
    if active.get('address') != address:
        raise RuntimeError('Hermes window was not revealed')
    return {'address': address, 'workspace': active['workspace']['id'], 'pid': active['pid']}


def cursor_position():
    position = json.loads(hypr('-j', 'cursorpos'))
    return float(position['x']), float(position['y'])


def scaled_window(size):
    """Pop-out (width, height, pet box) for a main-pet size in percent; 100 = 384x320.
    The pet grows from its top-left; the room right of it (rail) and below it (bubble) stays."""
    f = max(50, min(200, size)) / 100
    pet = (140, 80, 140 + 153.6 * f, 80 + 166.4 * f)
    return round(pet[2] + 90.4), round(pet[3] + 73.6), pet


def keep_reachable(layer, gdk, win, window, pet, chosen=None):
    """After a resize, pull a LEFT/BOTTOM-anchored layer window back so the drag clamp's 40 px of its pet stay on screen."""
    if not win.get_window():
        return
    geometry = current_monitor(gdk, win, chosen).get_geometry()
    margins = (layer.get_margin(win, layer.Edge.LEFT), layer.get_margin(win, layer.Edge.BOTTOM))
    left, bottom = drag_margins(margins, (0, 0), (0, 0), (geometry.width, geometry.height), window, pet)
    layer.set_margin(win, layer.Edge.LEFT, left)
    layer.set_margin(win, layer.Edge.BOTTOM, bottom)


def drag_margins(initial, start, current, monitor, window, pet=None, keep=40):
    # Both frames are compositor logical pixels. Never apply GDK's integer buffer
    # scale or Hyprland's fractional output scale to this displacement again.
    # pet=(left, top, right, bottom) of the pet inside the window. When given, the
    # window may go anywhere, even past the screen edges, as long as `keep` px of
    # the pet stay on screen so it can always be grabbed again.
    left = initial[0] + current[0] - start[0]
    bottom = initial[1] - current[1] + start[1]
    if pet is None:
        return (round(max(0, min(max(0, monitor[0] - window[0]), left))),
                round(max(0, min(max(0, monitor[1] - window[1]), bottom))))
    px0, py0, px1, py1 = pet
    left = max(keep - px1, min(monitor[0] - keep - px0, left))
    bottom = max(keep - (window[1] - py0), min(monitor[1] - keep - (window[1] - py1), bottom))
    return (round(left), round(bottom))


# ── Dragging between monitors ────────────────────────────────────────────────
# A layer surface lives on one output, and Hyprland draws none of it on another.
# Moving it with set_monitor() while the button is held remaps the surface, and
# the compositor ends the press at once, so the pet would stop at the edge. The
# surface therefore stays on its monitor for the whole drag (the implicit grab
# keeps sending motion while the cursor is on another output) and moves to the
# monitor under the cursor when the button is released.

def monitors(gdk):
    display = gdk.Display.get_default()
    return [display.get_monitor(i) for i in range(display.get_n_monitors())]


def current_monitor(gdk, win, chosen=None):
    """The monitor a drop picked, while it is still connected; else where the window is."""
    if chosen is not None and chosen in monitors(gdk):
        return chosen
    return gdk.Display.get_default().get_monitor_at_window(win.get_window())


def monitor_rect(monitor):
    g = monitor.get_geometry()
    return (g.x, g.y, g.width, g.height)


def desktop_box(rects):
    return (min(r[0] for r in rects), min(r[1] for r in rects),
            max(r[0] + r[2] for r in rects), max(r[1] + r[3] for r in rects))


def follow_margins(rect, margins, start, current, window, pet, desktop, keep=40):
    """Margins on the pressed monitor `rect` that put the window where the cursor took it,
    plus its global top-left. The window may leave that monitor; only `keep` px of the pet
    must stay inside the desktop's bounding box. All values are compositor logical pixels."""
    x, y, _, h = rect
    ox = x + margins[0] + current[0] - start[0]
    oy = y + h - margins[1] - window[1] + current[1] - start[1]
    px0, py0, px1, py1 = pet
    ox = max(desktop[0] + keep - px1, min(desktop[2] - keep - px0, ox))
    oy = max(desktop[1] + keep - py1, min(desktop[3] - keep - py0, oy))
    return (round(ox - x), round(y + h - oy - window[1])), (ox, oy)


def drop_margins(rect, origin, window, pet, keep=40):
    """Margins on the drop monitor for a window whose global top-left is `origin`."""
    x, y, w, h = rect
    margins = (origin[0] - x, y + h - origin[1] - window[1])
    return drag_margins(margins, (0, 0), (0, 0), (w, h), window, pet, keep)


def drag_begin(layer, gdk, win, chosen=None):
    monitor = current_monitor(gdk, win, chosen)
    return {'monitor': monitor, 'rect': monitor_rect(monitor),
            'margins': (layer.get_margin(win, layer.Edge.LEFT), layer.get_margin(win, layer.Edge.BOTTOM)),
            'cursor': cursor_position(), 'window': (win.get_allocated_width(), win.get_allocated_height()),
            'desktop': desktop_box([monitor_rect(m) for m in monitors(gdk)])}


def drag_follow(layer, win, drag, pet):
    (left, bottom), _ = follow_margins(drag['rect'], drag['margins'], drag['cursor'], cursor_position(),
                                       drag['window'], pet, drag['desktop'])
    layer.set_margin(win, layer.Edge.LEFT, left)
    layer.set_margin(win, layer.Edge.BOTTOM, bottom)


def drag_drop(layer, gdk, win, drag, pet):
    """Finish a drag on the monitor under the cursor; returns that monitor."""
    current = cursor_position()
    _, origin = follow_margins(drag['rect'], drag['margins'], drag['cursor'], current,
                               drag['window'], pet, drag['desktop'])
    target = gdk.Display.get_default().get_monitor_at_point(int(current[0]), int(current[1]))
    if target is None or target not in monitors(gdk):
        target = drag['monitor']
    if target != drag['monitor']:
        layer.set_monitor(win, target)
    left, bottom = drop_margins(monitor_rect(target), origin, drag['window'], pet)
    layer.set_margin(win, layer.Edge.LEFT, left)
    layer.set_margin(win, layer.Edge.BOTTOM, bottom)
    return target
