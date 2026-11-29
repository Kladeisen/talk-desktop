"""Pop-out live transcript: broker validation, helper reconcile and the native window with fakes.
GTK is not exercised headless; native_transcript.TranscriptWindow runs against fake Gtk/WebKit/layer-shell."""
import ast
import importlib.util
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def broker_fixture():
    m = load('transcript_broker_test', 'dashboard/companion_broker.py')
    broker = m.Broker(ROOT)
    owner = broker.claim({'profile': 'default', 'connection': 'local'})
    state = {'lifecycle': 'connected', 'capabilities': ['stop', 'transcriptIn'], 'status': '', 'bands': [], 'muted': False}
    return m, broker, owner, state


def transcript(items=None, **extra):
    items = [{'role': 'user', 'text': 'Hello', 'done': True}, {'role': 'bot', 'text': 'Hi there', 'done': False}] if items is None else items
    return {'rev': 3, 'speaker': 'Hermes', 'items': items, **extra}


def test_actions_include_the_transcript_window_commands():
    m = load('transcript_broker_actions', 'dashboard/companion_broker.py')
    assert {'transcriptOut', 'transcriptIn'} <= m.ACTIONS


def test_broker_accepts_a_valid_transcript_and_serves_it_to_the_helper():
    m, broker, owner, state = broker_fixture()
    broker.pulse({**owner, 'state': {**state, 'transcriptOut': True, 'transcript': transcript()}})
    assert broker.state['transcriptOut'] is True
    assert broker.state['transcript'] == transcript()
    broker.pulse({**owner, 'state': {**state, 'transcriptOut': False}})
    assert broker.state['transcriptOut'] is False and 'transcript' not in broker.state
    broker.pulse({**owner, 'state': state})  # omitted = not out
    assert 'transcriptOut' not in broker.state
    # Exactly 40 items of exactly 600 characters pass.
    full = [{'role': role, 'text': 'x' * 600, 'done': True} for role in ['user', 'bot', 'tool', 'sys'] * 10]
    broker.pulse({**owner, 'state': {**state, 'transcriptOut': True, 'transcript': transcript(full)}})
    assert len(broker.state['transcript']['items']) == 40
    broker.close()


@pytest.mark.parametrize('bad', [
    {'transcriptOut': True, 'transcript': transcript([{'role': 'assistant', 'text': 'x', 'done': True}])},  # bad role
    {'transcriptOut': True, 'transcript': transcript([{'role': 'bot', 'text': 'x' * 601, 'done': True}])},  # oversize text
    {'transcriptOut': True, 'transcript': transcript([{'role': 'bot', 'text': 'x', 'done': True}] * 41)},  # > 40 items
    {'transcriptOut': True, 'transcript': transcript(extra='key')},  # unknown transcript key
    {'transcriptOut': True, 'transcript': transcript([{'role': 'bot', 'text': 'x', 'done': True, 'at': 1}])},  # unknown item key
    {'transcriptOut': True, 'transcript': transcript([{'role': 'bot', 'text': 'x', 'done': 'yes'}])},
    {'transcriptOut': True, 'transcript': {**transcript(), 'speaker': 'x' * 61}},
    {'transcriptOut': True, 'transcript': {**transcript(), 'rev': -1}},
    {'transcriptOut': True},  # out without a transcript
    {'transcriptOut': 'yes', 'transcript': transcript()},
    {'transcript': transcript()},  # a transcript while not out
    {'transcriptOut': False, 'transcript': transcript()},
])
def test_broker_rejects_invalid_transcripts(bad):
    m, broker, owner, state = broker_fixture()
    with pytest.raises(HTTPException) as error:
        broker.pulse({**owner, 'state': {**state, **bad}})
    assert error.value.status_code == 400
    broker.close()


def test_broker_dock_flag_only_rides_transcript_in():
    m, broker, owner, state = broker_fixture()
    broker.pulse({**owner, 'state': {**state, 'transcriptOut': True, 'transcript': transcript()}})
    assert broker.command({'id': 'tr-close-0001', 'generation': owner['generation'], 'action': 'transcriptIn', 'dock': True})['pending']
    for command in [{'id': 'tr-close-0002', 'generation': owner['generation'], 'action': 'stop', 'dock': True},
                    {'id': 'tr-close-0003', 'generation': owner['generation'], 'action': 'transcriptIn', 'dock': 'yes'}]:
        with pytest.raises(HTTPException) as error:
            broker.command(command)
        assert error.value.status_code == 400
    broker.close()


# ── helper: native_helper.evaluate with a fake transcript window ─────────────

class Widget:
    def __init__(self, **kwargs):
        self.kwargs = kwargs; self.visible = False; self.signals = {}; self.destroyed = False; self.scripts = []
    def connect(self, name, callback): self.signals[name] = callback
    def get_screen(self): return self
    def get_rgba_visual(self): return None
    def get_settings(self): return self
    def show_all(self): self.visible = True
    def hide(self): self.visible = False
    def get_visible(self): return self.visible
    def destroy(self): self.destroyed = True
    def evaluate_javascript(self, script, *args): self.scripts.append(script)
    def __getattr__(self, name): return lambda *args, **kwargs: None


def helper_namespace(TranscriptWindow, pet_visible=False):
    source = ast.parse((ROOT / 'companion/native_helper.py').read_text())
    wanted = {'evaluate', 'transcript_closed'}
    body = [node for node in source.body if isinstance(node, ast.FunctionDef) and node.name in wanted]
    stops = []
    win = Widget(); win.visible = pet_visible
    namespace = dict(stopping=threading.Event(), web=Widget(), win=win, bot_windows={}, BotWindow=None, json=json,
                     send_bot=lambda value: None, ready=True, sprites={}, main_sprite=None, transcript_window=None,
                     TranscriptWindow=TranscriptWindow, stop=lambda *a: stops.append(True),
                     GLib=SimpleNamespace(idle_add=lambda fn, *args: fn(*args)))
    exec(compile(ast.Module(body=body, type_ignores=[]), '<helper-transcript>', 'exec'), namespace)
    return namespace, stops


def window_class(created):
    module = load('native_transcript_helper', 'companion/native_transcript.py')

    class Fake(module.TranscriptWindow):
        def __init__(self, runtime, send):  # no GTK: the logic only
            self.runtime, self.send = runtime, send
            self.current = None; self.generation = ''; self.closing = None; self.ready = True
            self.placed = True; self.drag = None; self.monitor = None
            self.win = Widget(); self.web = Widget()
            created.append(self)
    return Fake


def out(flag, generation='g1', acks=None, pet=False):
    state = {'lifecycle': 'connected', 'capabilities': ['stop', 'transcriptIn'], 'petVisible': pet, 'muted': False}
    if flag: state.update(transcriptOut=True, transcript=transcript())
    return {'generation': generation, 'state': state, 'acks': acks or {}}


def test_helper_creates_and_shows_the_window_then_hides_it():
    created = []
    ns, stops = helper_namespace(window_class(created))
    ns['evaluate'](out(False))
    assert created == [], 'no window until the owner pops one out'
    ns['evaluate'](out(True))
    assert len(created) == 1 and created[0].win.visible
    assert 'Hello' in created[0].web.scripts[-1]
    ns['evaluate'](out(True))
    assert len(created) == 1, 'one window, reused'
    ns['evaluate'](out(False))
    assert not created[0].win.visible
    ns['evaluate'](out(True))
    assert created[0].win.visible
    assert stops == []


def test_local_close_with_an_unreachable_owner_and_nothing_else_up_stops_the_helper():
    created, sent = [], []
    ns, stops = helper_namespace(window_class(created))
    ns['send_bot'] = sent.append
    ns['evaluate'](out(True))
    window = created[0]; window.send = sent.append; window.runtime = ns
    window.dispatch({'type': 'close'})
    assert not window.win.visible, 'hidden at once, before the owner answers'
    assert sent == [{'id': window.closing, 'generation': 'g1', 'action': 'transcriptIn'}]
    # The /command POST failed (owner unreachable): the helper's warning names the command.
    ns['evaluate']({'warning': 'Action unavailable', 'failed': window.closing})
    assert stops == [True]


def test_owner_disconnect_after_a_local_close_stops_only_when_nothing_else_is_visible():
    created = []
    ns, stops = helper_namespace(window_class(created), pet_visible=True)
    ns['evaluate'](out(True, pet=True))
    window = created[0]; window.runtime = ns; window.send = lambda c: None
    window.dispatch({'type': 'close'})
    ns['evaluate']({'error': 'Owner disconnected'})
    assert stops == [], 'the pet is still up: the helper keeps running'
    assert '"error":"Owner disconnected"' in window.web.scripts[-1]
    ns['win'].visible = False
    ns['evaluate']({'error': 'Owner disconnected'})
    assert stops == [True]


def test_a_stale_transcript_out_before_the_ack_does_not_reopen_the_window():
    created = []
    ns, stops = helper_namespace(window_class(created))
    ns['evaluate'](out(True))
    window = created[0]; window.runtime = ns; sent = []; window.send = sent.append
    window.dispatch({'type': 'dock'})
    ident = sent[0]['id']
    assert sent[0]['dock'] is True
    ns['evaluate'](out(True))  # the owner has not seen the command yet
    assert not window.win.visible
    ns['evaluate'](out(False, acks={ident: {'ok': True}}))
    assert not window.win.visible and window.closing is None
    ns['evaluate'](out(True))  # a later explicit pop-out shows it again
    assert window.win.visible


def test_disconnected_window_shows_the_error_and_the_owner_answer_clears_it():
    created = []
    ns, stops = helper_namespace(window_class(created))
    ns['evaluate'](out(True))
    ns['evaluate']({'error': 'Owner disconnected'})
    assert created[0].win.visible, 'an open window stays (the 5 s self-stop still applies)'
    assert stops == []


# ── native_transcript.TranscriptWindow against fake GTK ──────────────────────

def gtk_runtime():
    margins, revealed = [], []
    layer = Widget(); layer.Layer = SimpleNamespace(OVERLAY=1, TOP=2); layer.Edge = SimpleNamespace(LEFT=1, BOTTOM=2)
    layer.KeyboardMode = SimpleNamespace(NONE=0)
    calls = {}
    layer.set_layer = lambda win, value: calls.setdefault('layer', value)
    layer.set_keyboard_mode = lambda win, value: calls.setdefault('keyboard', value)
    layer.set_margin = lambda win, edge, value: margins.append((edge, value))
    webkit = SimpleNamespace(UserContentManager=Widget, WebView=Widget, HardwareAccelerationPolicy=SimpleNamespace(NEVER=0), PolicyDecisionType=SimpleNamespace(NAVIGATION_ACTION=0))
    geometry = SimpleNamespace(width=1920, height=1080)
    gdk = SimpleNamespace(RGBA=Widget, Display=SimpleNamespace(get_default=lambda: SimpleNamespace(get_monitor_at_window=lambda w: SimpleNamespace(get_geometry=lambda: geometry))))
    runtime = dict(Gtk=SimpleNamespace(Window=Widget), GtkLayerShell=layer, WebKit2=webkit, Gdk=gdk, root=ROOT, shared='/*shared*/', web=Widget(),
                   reveal_owner=lambda: revealed.append(True), transcript_closed=lambda ident, unreachable: None)
    return runtime, margins, revealed, calls


def test_native_window_is_a_top_layer_keyboardless_related_view_placed_bottom_right():
    module = load('native_transcript_gtk', 'companion/native_transcript.py')
    runtime, margins, revealed, calls = gtk_runtime()
    sent = []
    window = module.TranscriptWindow(runtime, sent.append)
    assert window.web.kwargs['related_view'] is runtime['web']
    assert calls == {'layer': 2, 'keyboard': 0}, 'Layer.TOP (not OVERLAY), KeyboardMode.NONE'
    window.win.get_window = lambda: object()
    window.update(out(True))
    assert window.win.visible
    assert margins[-2:] == [(1, 1920 - 320 - 24), (2, 24)], 'bottom-right with a margin'
    window.dispatch({'type': 'ready'})
    assert 'window.transcriptReceive(' in window.web.scripts[-1]
    # Only Hang up (stop) is forwarded as call control.
    window.dispatch({'type': 'command', 'command': {'id': 'tr-1234567', 'generation': 'g1', 'action': 'stop'}})
    window.dispatch({'type': 'command', 'command': {'id': 'tr-1234568', 'generation': 'g1', 'action': 'start'}})
    window.dispatch({'type': 'command', 'command': {'id': 'tr-1234569', 'generation': 'g1', 'action': 'stop', 'text': 'x'}})
    assert [c['action'] for c in sent] == ['stop']
    window.dispatch({'type': 'dock'})
    assert sent[-1]['action'] == 'transcriptIn' and sent[-1]['dock'] is True and revealed == [True]
    assert not window.win.visible
