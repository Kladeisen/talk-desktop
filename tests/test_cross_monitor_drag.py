"""Dragging a native pet between monitors: it follows the cursor off its own output and,
on release, moves to the monitor under the cursor at the same desktop position.
Example dual-monitor layout: laptop panel 1600x900 at (0,270), external 2560x1440 at (1600,0)."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('xmon_platform', ROOT / 'companion/native_platform.py')
platform = importlib.util.module_from_spec(spec); spec.loader.exec_module(platform)

PANEL = (0, 270, 1600, 900)
EXTERNAL = (1600, 0, 2560, 1440)
WINDOW = (384, 320)
PET = (140, 80, 293.6, 246.4)
DESKTOP = platform.desktop_box([PANEL, EXTERNAL])


class Monitor:
    def __init__(self, rect): self.rect = rect
    def get_geometry(self): return SimpleNamespace(x=self.rect[0], y=self.rect[1], width=self.rect[2], height=self.rect[3])


class Layer:
    Edge = SimpleNamespace(LEFT=1, BOTTOM=2)
    def __init__(self, monitor, left, bottom): self.monitor, self.margins, self.moves = monitor, {1: left, 2: bottom}, []
    def get_margin(self, win, edge): return self.margins[edge]
    def set_margin(self, win, edge, value): self.margins[edge] = value
    def set_monitor(self, win, monitor): self.monitor = monitor; self.moves.append(monitor)


def gdk(monitors, opened_on):
    def at_point(x, y):
        return next((m for m in monitors if m.rect[0] <= x < m.rect[0] + m.rect[2] and m.rect[1] <= y < m.rect[1] + m.rect[3]), None)
    display = SimpleNamespace(get_n_monitors=lambda: len(monitors), get_monitor=lambda i: monitors[i],
                              get_monitor_at_window=lambda window: opened_on, get_monitor_at_point=at_point)
    return SimpleNamespace(Display=SimpleNamespace(get_default=lambda: display))


def origin(layer):
    """Global top-left of the window from its monitor and margins."""
    x, y, _, h = layer.monitor.rect
    return (x + layer.margins[1], y + h - layer.margins[2] - WINDOW[1])


def drag(cursor_path, start_margins=(1000, 200)):
    panel, external = Monitor(PANEL), Monitor(EXTERNAL)
    fake = gdk([panel, external], panel)
    layer = Layer(panel, *start_margins)
    win = SimpleNamespace(get_window=lambda: object(), get_allocated_width=lambda: WINDOW[0], get_allocated_height=lambda: WINDOW[1])
    cursor = iter(cursor_path)
    platform.cursor_position = lambda: next(cursor)
    state = platform.drag_begin(layer, fake, win)
    before = origin(layer)
    seen = []
    for _ in cursor_path[1:-1]:
        platform.drag_follow(layer, win, state, PET)
        seen.append(origin(layer))
    dropped = platform.drag_drop(layer, fake, win, state, PET)
    return layer, dropped, before, seen, panel, external


def test_dragging_onto_the_external_monitor_moves_the_pet_there_on_release():
    path = [(1200, 900), (1500, 800), (1800, 700), (2400, 500), (2400, 500)]
    layer, dropped, before, seen, panel, external = drag(path)
    assert seen[-1] == (before[0] + 1200, before[1] - 400), 'follows the cursor past the panel edge during the drag'
    assert layer.moves == [external] and dropped is external, 'set_monitor only on release'
    assert origin(layer) == (before[0] + 1200, before[1] - 400), 'lands where it was dropped'
    assert 0 <= layer.margins[1] and 0 <= layer.margins[2], 'margins are relative to the new monitor'


def test_dragging_back_to_the_panel_returns_it():
    path = [(2400, 500), (1500, 800), (800, 800), (800, 800)]
    panel, external = Monitor(PANEL), Monitor(EXTERNAL)
    fake = gdk([panel, external], external)
    layer = Layer(external, 700, 700)
    win = SimpleNamespace(get_window=lambda: object(), get_allocated_width=lambda: WINDOW[0], get_allocated_height=lambda: WINDOW[1])
    cursor = iter(path)
    platform.cursor_position = lambda: next(cursor)
    state = platform.drag_begin(layer, fake, win, external)
    before = origin(layer)
    platform.drag_follow(layer, win, state, PET); platform.drag_follow(layer, win, state, PET)
    assert platform.drag_drop(layer, fake, win, state, PET) is panel and layer.moves == [panel]
    assert origin(layer) == (before[0] - 1600, before[1] + 300)


def test_a_drag_within_one_monitor_never_switches():
    layer, dropped, before, seen, panel, _ = drag([(500, 900), (600, 950), (700, 1000), (700, 1000)], (200, 100))
    assert layer.moves == [] and dropped is panel
    assert origin(layer) == (before[0] + 200, before[1] + 100)


def test_dropping_in_the_dead_corner_above_the_panel_keeps_the_pet_on_its_monitor_and_reachable():
    # (100, 50) is in the desktop's bounding box but on no monitor: nothing would draw the pet there.
    layer, dropped, *_ , panel, _ = drag([(1200, 900), (100, 50), (100, 50)])
    assert dropped is panel and layer.moves == []
    x, y, w, h = PANEL
    top = y + h - layer.margins[2] - WINDOW[1]
    assert min(x + w, x + layer.margins[1] + PET[2]) - max(x, x + layer.margins[1] + PET[0]) >= 39.5
    assert min(y + h, top + PET[3]) - max(y, top + PET[1]) >= 39.5


@pytest.mark.parametrize('cursor', [(-10000, 0), (10000, 0), (0, -10000), (0, 10000)])
def test_the_follow_clamp_keeps_part_of_the_pet_inside_the_desktop(cursor):
    _, origin_ = platform.follow_margins(PANEL, (1000, 200), (0, 0), cursor, WINDOW, PET, DESKTOP)
    assert DESKTOP[0] + 39.5 <= origin_[0] + PET[2] and origin_[0] + PET[0] <= DESKTOP[2] - 39.5
    assert DESKTOP[1] + 39.5 <= origin_[1] + PET[3] and origin_[1] + PET[1] <= DESKTOP[3] - 39.5


def test_single_monitor_follow_matches_the_old_clamp():
    """On one monitor the new path and drag_margins agree, so laptops without a second screen behave as before."""
    only = (0, 0, 1536, 864)
    for cursor in [(160, 225), (10000, -10000), (-10000, 10000)]:
        new, _ = platform.follow_margins(only, (80, 80), (100, 200), cursor, WINDOW, PET, platform.desktop_box([only]))
        assert new == platform.drag_margins((80, 80), (100, 200), cursor, (1536, 864), WINDOW, PET)


def test_a_drop_monitor_that_was_unplugged_is_forgotten():
    panel, external = Monitor(PANEL), Monitor(EXTERNAL)
    fake = gdk([panel], panel)
    assert platform.current_monitor(fake, SimpleNamespace(get_window=lambda: object()), external) is panel
