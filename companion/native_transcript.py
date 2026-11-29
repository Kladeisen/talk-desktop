"""Pop-out live transcript: one more layer-shell window of the native helper, sharing the main pet's
WebKit process (like the bot windows). Presentation only: Hang up, Dock and Close go through the
helper's /command path to the owner, which runs them on its own call controller."""
import json
import secrets

WIDTH, HEIGHT, MARGIN = 320, 420, 24
# The header is the drag handle; the drag clamp keeps 40 px of it on screen.
HEADER = (0, 0, WIDTH, 44)


class TranscriptWindow:
    def __init__(self, runtime, send):
        self.runtime, self.send = runtime, send
        self.current = None      # last value for the page: {generation, state, acks} or {error}
        self.generation = ''
        self.closing = None      # id of the local Close/Dock (transcriptIn) the owner has not acknowledged
        self.ready = False
        self.placed = False
        self.drag = None
        self.monitor = None      # where the last drag dropped it; None = where it opened
        Gtk, layer, webkit = (runtime[k] for k in ('Gtk', 'GtkLayerShell', 'WebKit2'))
        self.win = Gtk.Window()
        self.win.set_default_size(WIDTH, HEIGHT)
        self.win.set_decorated(False); self.win.set_app_paintable(True)
        visual = self.win.get_screen().get_rgba_visual()
        if visual: self.win.set_visual(visual)
        layer.init_for_window(self.win)
        layer.set_namespace(self.win, 'talk-desktop-transcript')
        # Above windows, below the pet and bots (OVERLAY), so it never covers them.
        layer.set_layer(self.win, layer.Layer.TOP)
        # LEFT/BOTTOM anchors, like every helper window, so the shared drag helpers apply; place()
        # puts it bottom-right of its monitor once the monitor is known.
        for edge in (layer.Edge.LEFT, layer.Edge.BOTTOM): layer.set_anchor(self.win, edge, True)
        layer.set_margin(self.win, layer.Edge.LEFT, MARGIN)
        layer.set_margin(self.win, layer.Edge.BOTTOM, MARGIN)
        layer.set_keyboard_mode(self.win, layer.KeyboardMode.NONE)
        layer.set_exclusive_zone(self.win, -1)
        self.manager = webkit.UserContentManager()
        self.manager.register_script_message_handler('companion')
        self.web = webkit.WebView(related_view=runtime['web'], user_content_manager=self.manager)
        self.web.set_size_request(WIDTH, HEIGHT)
        settings = self.web.get_settings()
        settings.set_enable_media_stream(False); settings.set_enable_html5_local_storage(False)
        settings.set_enable_developer_extras(False)
        settings.set_hardware_acceleration_policy(webkit.HardwareAccelerationPolicy.NEVER)
        self.web.connect('permission-request', lambda view, request: (request.deny(), True)[1])
        self.web.connect('create', lambda *args: None)
        self.initial_navigation = True

        def navigation(view, decision, kind):
            if kind == webkit.PolicyDecisionType.NAVIGATION_ACTION:
                uri = decision.get_navigation_action().get_request().get_uri()
                if self.initial_navigation and uri in {'about:blank', 'file://' + str(runtime['root'] / 'companion') + '/'}:
                    self.initial_navigation = False; decision.use()
                else: decision.ignore()
                return True
            return False
        self.web.connect('decide-policy', navigation)
        rgba = runtime['Gdk'].RGBA(); rgba.parse('rgba(0,0,0,0)'); self.web.set_background_color(rgba)
        self.manager.connect('script-message-received::companion', self.message)
        root = runtime['root'] / 'companion'
        nonce = secrets.token_urlsafe(24)
        html = (root / 'transcriptview.html').read_text().replace('TRANSCRIPT_NONCE', nonce).replace('TRANSCRIPT_SCRIPT', runtime['shared'] + '\n' + (root / 'transcriptview.js').read_text())
        self.web.load_html(html, 'file://' + str(root) + '/')
        self.win.add(self.web)

    # ── visibility ───────────────────────────────────────────────────────
    def visible(self):
        return bool(self.win.get_visible())

    def show(self):
        if self.visible(): return  # never re-present a mapped layer surface (it blinks)
        self.win.show_all()
        if not self.placed and self.win.get_window():
            self.place(); self.placed = True

    def hide(self):
        if self.visible(): self.win.hide()

    def place(self):
        """Bottom-right of its monitor, MARGIN px from both edges."""
        gdk = self.runtime['Gdk']; layer = self.runtime['GtkLayerShell']
        target = self.runtime['current_monitor'](gdk, self.win, self.monitor) if self.monitor is not None else gdk.Display.get_default().get_monitor_at_window(self.win.get_window())
        geometry = target.get_geometry()
        layer.set_margin(self.win, layer.Edge.LEFT, max(0, geometry.width - WIDTH - MARGIN))
        layer.set_margin(self.win, layer.Edge.BOTTOM, MARGIN)

    # ── owner state ──────────────────────────────────────────────────────
    def update(self, value):
        """A /state answer: show while the owner says transcriptOut, unless a local close waits for its ack."""
        self.generation = value.get('generation') or self.generation
        state = value.get('state') or {}
        acks = value.get('acks') or {}
        if self.closing and self.closing in acks:
            self.closing = None
        if state.get('transcriptOut') is True and self.closing is None: self.show()
        else: self.hide()
        self.current = {'generation': self.generation, 'acks': acks, 'state': {key: state[key] for key in ('lifecycle', 'status', 'muted', 'capabilities', 'theme', 'transcript') if key in state}}
        self.push()

    def disconnected(self, error):
        """The owner is unreachable: say so (Hang up disables itself). True while a local close is pending."""
        self.current = {'error': error}
        self.push()
        return self.closing is not None

    def failed(self, ident):
        """A command could not reach the owner. True when it was this window's Close/Dock."""
        return isinstance(ident, str) and ident == self.closing

    def push(self):
        if self.ready and self.current is not None:
            self.web.evaluate_javascript('window.transcriptReceive(' + json.dumps(self.current, separators=(',', ':')) + ')', -1, None, None, None, None, None)

    # ── page messages ────────────────────────────────────────────────────
    def message(self, manager, result):
        try: self.dispatch(json.loads(result.get_js_value().to_string()))
        except (ValueError, TypeError, KeyError): pass

    def close_locally(self, dock=False):
        """X and Dock: hide at once, then tell the owner (transcriptIn). Without an owner presentation
        there is nobody to tell; the helper decides whether anything is left to show."""
        self.hide()
        if self.closing: return
        ident = 'tr-close-' + secrets.token_hex(6)
        if self.generation:
            self.closing = ident
            self.send({'id': ident, 'generation': self.generation, 'action': 'transcriptIn', **({'dock': True} if dock else {})})
        else:
            self.runtime['transcript_closed'](ident, True)
        if dock:
            try: self.runtime['reveal_owner']()
            except Exception: pass  # compositor focus failure is not owner loss

    def dispatch(self, data):
        kind = data.get('type')
        if kind == 'ready':
            self.ready = True
            self.push()
        elif kind == 'close': self.close_locally(False)
        elif kind == 'dock': self.close_locally(True)
        elif kind == 'command':
            command = data.get('command') or {}
            # Hang up is the only call control here; the owner runs it as its own stop.
            if isinstance(command, dict) and command.get('action') == 'stop' and set(command) <= {'id', 'generation', 'action'}:
                self.send(command)
        elif kind == 'drag':
            runtime = self.runtime; layer = runtime['GtkLayerShell']; phase = data.get('phase')
            if phase == 'start': self.drag = runtime['drag_begin'](layer, runtime['Gdk'], self.win, self.monitor)
            elif phase == 'move' and self.drag: runtime['drag_follow'](layer, self.win, self.drag, HEADER)
            elif phase == 'end' and self.drag:
                try: self.monitor = runtime['drag_drop'](layer, runtime['Gdk'], self.win, self.drag, HEADER)
                finally: self.drag = None
