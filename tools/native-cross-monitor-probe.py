"""Real cross-monitor drag of an isolated pop-out helper (fixture owner, no audio, no live pet).

Usage: /usr/bin/python tools/native-cross-monitor-probe.py <seconds>
Opens the helper on the first monitor that is not the one GDK lists first, prints its layer
geometry, then waits <seconds> while something else (a person, or a uinput mouse) drags the pet.
Prints the final layer monitor and position as JSON. Needs Hyprland with two or more monitors."""
import io, json, runpy, inspect, sys, threading, subprocess
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

root = Path(__file__).resolve().parents[1]; sys.path.insert(0, str(root / 'companion'))
seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 10


class Owner(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        body = json.dumps({'generation': 'probe', 'state': {'status': '', 'lifecycle': 'idle', 'capabilities': []}, 'acks': {}}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)


server = ThreadingHTTPServer(('127.0.0.1', 0), Owner); threading.Thread(target=server.serve_forever, daemon=True).start()
sys.stdin = io.StringIO(json.dumps({'root': str(root), 'url': f'http://127.0.0.1:{server.server_port}', 'token': 'fixture'}) + '\n')
original = Gtk.main


def layer():
    for name, value in json.loads(subprocess.check_output(['hyprctl', '-j', 'layers'])).items():
        for items in value['levels'].values():
            for item in items:
                if item['namespace'] == 'talk-desktop-pet' and item['pid'] == __import__('os').getpid():
                    return {'monitor': name, 'x': item['x'], 'y': item['y'], 'w': item['w'], 'h': item['h']}


def main():
    g = inspect.currentframe().f_back.f_globals
    win, L, Gdk = g['win'], g['GtkLayerShell'], g['Gdk']
    display = Gdk.Display.get_default()
    start = next(display.get_monitor(i) for i in range(display.get_n_monitors()) if display.get_monitor(i).get_model() != 'LG ULTRAGEAR') \
        if display.get_n_monitors() > 1 else display.get_monitor(0)
    calls = g.setdefault('probe_calls', [])
    for name in ('drag_begin', 'drag_follow', 'drag_drop'):
        def wrap(*args, _f=g[name], _n=name):
            try: return _f(*args)
            except Exception as error: calls.append((_n, repr(error))); raise
            finally: calls.append(_n)
        g[name] = wrap
    L.set_monitor(win, start); L.set_margin(win, L.Edge.LEFT, 1000); L.set_margin(win, L.Edge.BOTTOM, 200)
    def ready():
        # Whole-window input region, so a press anywhere on the pet box reaches the page.
        win.get_window().input_shape_combine_region(g['cairo'].Region(g['cairo'].RectangleInt(0, 0, 384, 320)), 0, 0)
        g['web'].evaluate_javascript("window.pev=[];for(const t of ['pointerdown','pointerup','pointercancel','lostpointercapture','mouseup','mouseleave','blur'])window.addEventListener(t,e=>pev.push(t+':'+(e.target&&e.target.id||e.target&&e.target.tagName||'')),true)",-1,None,None,None,None,None)
        print(json.dumps({'before': layer(), 'pet_box': g['PET_BOX']}), flush=True); return False
    def done():
        def got(view, result, *a):
            print(json.dumps({'page_events': view.evaluate_javascript_finish(result).to_string()}), flush=True)
        g['web'].evaluate_javascript('JSON.stringify(pev)', -1, None, None, None, got, None)
        GLib.timeout_add(300, finish); return False
    def finish():
        print(json.dumps({'after': layer(), 'main_monitor': g['main_monitor'] and g['main_monitor'].get_model(), 'calls': sorted(set(map(str, g['probe_calls'])))}), flush=True)
        g['stop'](); return False
    GLib.timeout_add(1200, ready); GLib.timeout_add(int(seconds * 1000), done); original()


Gtk.main = main
try: runpy.run_path(str(root / 'companion/native_helper.py'), run_name='__main__')
finally: server.shutdown()
