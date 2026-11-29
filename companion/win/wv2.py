"""ctypes binding for the parts of Microsoft WebView2 the Windows pet-window host uses.

Stdlib only (no comtypes, no pywin32). The vendored WebView2Loader.dll (companion/win/<arch>/) is
loaded by absolute path; every COM call goes through a vtable slot looked up BY NAME in
wv2_vtables.json, which tools/gen-wv2-vtables.py generates from the SDK header of the same pinned
package, and every argument type comes from that header's signature too. No slot number or
signature is typed by hand here.

The module imports on any OS. Windows DLLs load lazily inside functions; calling one of those on
another OS raises WindowsOnly. The COM call and COM object machinery itself is plain ctypes, so the
tests drive it on Linux against COM objects built by ComObject.
"""
import ctypes
import json
import os
import sys
from ctypes import POINTER, Structure, byref, c_double, c_int, c_int32, c_int64, c_ubyte, c_uint16, c_uint32, c_uint64, c_void_p, c_wchar_p
from pathlib import Path

HERE = Path(__file__).resolve().parent
VTABLES = json.loads((HERE/'wv2_vtables.json').read_text(encoding='utf-8'))
INTERFACES = VTABLES['interfaces']

S_OK = 0
E_NOINTERFACE = -0x7FFFBFFE  # 0x80004002
E_POINTER = -0x7FFFBFFD      # 0x80004003
E_FAIL = -0x7FFFBFFB         # 0x80004005
LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR = 0x00000100
LOAD_LIBRARY_SEARCH_SYSTEM32 = 0x00000800
ARCH = {'AMD64': 'x64', 'ARM64': 'arm64'}
IID_IUNKNOWN = '00000000-0000-0000-c000-000000000046'
MOVE_FOCUS_PROGRAMMATIC = 0  # COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC
PERMISSION_DENY = 2          # COREWEBVIEW2_PERMISSION_STATE_DENY

HRESULT = c_int32
BOOL = c_int32
# stdcall on 32-bit Windows; x64/arm64 have one convention, so CFUNCTYPE is the same call there.
FUNCTYPE = getattr(ctypes, 'WINFUNCTYPE', ctypes.CFUNCTYPE)


class WindowsOnly(RuntimeError):
    """A Windows-only call on another OS."""


class ComError(OSError):
    def __init__(self, hresult, where):
        self.hresult = hresult
        super().__init__(f'{where} failed: HRESULT 0x{hresult & 0xFFFFFFFF:08X}')


class GUID(Structure):
    _fields_ = [('Data1', c_uint32), ('Data2', c_uint16), ('Data3', c_uint16), ('Data4', c_ubyte * 8)]

    @classmethod
    def parse(cls, text):
        parts = text.split('-')
        if [len(p) for p in parts] != [8, 4, 4, 4, 12]:
            raise ValueError(f'not a GUID: {text!r}')
        tail = bytes.fromhex(parts[3] + parts[4])
        return cls(int(parts[0], 16), int(parts[1], 16), int(parts[2], 16), (c_ubyte * 8)(*tail))

    def __str__(self):
        tail = bytes(self.Data4).hex()
        return f'{self.Data1:08x}-{self.Data2:04x}-{self.Data3:04x}-{tail[:4]}-{tail[4:]}'


class RECT(Structure):
    _fields_ = [('left', c_int32), ('top', c_int32), ('right', c_int32), ('bottom', c_int32)]


class COLOR(Structure):  # COREWEBVIEW2_COLOR, field order from the header: A, R, G, B
    _fields_ = [('A', c_ubyte), ('R', c_ubyte), ('G', c_ubyte), ('B', c_ubyte)]


class Token(Structure):  # EventRegistrationToken
    _fields_ = [('value', c_int64)]


SCALARS = {
    'HRESULT': HRESULT, 'BOOL': BOOL, 'int': c_int, 'double': c_double, 'UINT32': c_uint32, 'UINT64': c_uint64,
    'HWND': c_void_p, 'LPCWSTR': c_wchar_p, 'RECT': RECT, 'COREWEBVIEW2_COLOR': COLOR,
    'EventRegistrationToken': Token, 'REFIID': POINTER(GUID),
}


def ctype(header_type):
    """The ctypes type for one parameter type as written in WebView2.h."""
    name = header_type.removeprefix('const ').strip()
    if name in SCALARS:
        return SCALARS[name]
    if name.endswith('**') or name == 'LPWSTR *':
        return POINTER(c_void_p)           # out-pointer to an interface or a CoTaskMem string
    base = name[:-1].strip() if name.endswith('*') else None
    if base is not None and (base.startswith('I') or base in ('VARIANT', 'void')):
        return c_void_p                    # an interface pointer (or opaque)
    if base is None and name.startswith('COREWEBVIEW2_'):
        return c_int32                     # an enum
    if base is not None:
        return POINTER(ctype(base))        # an out-pointer (to a scalar, struct or enum)
    raise TypeError(f'no ctypes mapping for WebView2 type {header_type!r}')


def methods(interface):
    try:
        return INTERFACES[interface]['methods']
    except KeyError:
        raise KeyError(f'{interface} is not in wv2_vtables.json (add it to tools/gen-wv2-vtables.py)') from None


def slot(interface, method):
    """Vtable index of interface::method, by name from the generated table."""
    for index, (name, _params) in enumerate(methods(interface)):
        if name == method:
            return index
    raise KeyError(f'{interface}::{method} is not in wv2_vtables.json')


def signature(interface, method):
    """(restype, argtypes after This) from the header's own signature."""
    params = methods(interface)[slot(interface, method)][1]
    restype = c_uint32 if method in ('AddRef', 'Release') else HRESULT
    return restype, [ctype(p) for p in params]


def iid(interface):
    return GUID.parse(IID_IUNKNOWN if interface == 'IUnknown' else INTERFACES[interface]['iid'])


def address(value):
    return value.value if isinstance(value, c_void_p) else int(value or 0)


def call(this, interface, method, *args):
    """interface::method(this, *args) through the object's vtable; a failed HRESULT raises ComError."""
    this = address(this)
    if not this:
        raise ComError(E_POINTER, f'{interface}::{method}')
    restype, argtypes = signature(interface, method)
    if len(args) != len(argtypes):
        raise TypeError(f'{interface}::{method} takes {len(argtypes)} arguments, got {len(args)}')
    vtbl = ctypes.cast(c_void_p(this), POINTER(POINTER(c_void_p)))[0]
    function = FUNCTYPE(restype, c_void_p, *argtypes)(vtbl[slot(interface, method)])
    result = function(this, *args)
    if restype is HRESULT and result < 0:
        raise ComError(result, f'{interface}::{method}')
    return result


def take_string(pointer):
    """A CoTaskMem-allocated wide string (an LPWSTR out-parameter): its text, then the memory is freed."""
    if not pointer:
        return None
    try:
        return ctypes.wstring_at(pointer)
    finally:
        co_task_mem_free(pointer)


def co_task_mem_free(pointer):
    ole32 = windll('ole32')
    ole32.CoTaskMemFree.argtypes = (c_void_p,)
    ole32.CoTaskMemFree.restype = None
    ole32.CoTaskMemFree(pointer)


class Com:
    """A COM interface pointer this side holds a reference to (released by release())."""

    def __init__(self, pointer, interface, add_ref=False):
        self.ptr, self.interface = address(pointer), interface
        if not self.ptr:
            raise ComError(E_POINTER, interface)
        if add_ref:
            self('AddRef')

    def __call__(self, method, *args):
        return call(self.ptr, self.interface, method, *args)

    def get(self, method, out_type):
        """A propget / out-parameter call: returns the value it wrote."""
        value = out_type()
        self(method, byref(value))
        return value

    def get_interface(self, method, interface):
        out = c_void_p()
        self(method, byref(out))
        return Com(out, interface)  # the callee AddRef'd it for us

    def get_string(self, method):
        out = c_void_p()
        self(method, byref(out))
        return take_string(out.value)

    def query(self, interface):
        """QueryInterface; None when the runtime lacks that interface (an older WebView2)."""
        out = c_void_p()
        try:
            self('QueryInterface', byref(iid(interface)), byref(out))
        except ComError as error:
            if error.hresult == E_NOINTERFACE:
                return None
            raise
        return Com(out, interface)

    def release(self):
        if self.ptr:
            pointer, self.ptr = self.ptr, 0
            call(pointer, self.interface, 'Release')


_LIVE = set()  # ComObjects with outstanding references: ctypes callbacks must outlive their callers


class ComObject:
    """A COM object implemented in Python: IUnknown plus `interface`'s own methods from `impl`.

    impl maps method name -> callable(*args after This) returning an HRESULT (None means S_OK).
    Used for WebView2's completed/event handlers; the tests also use it to stand in for WebView2.
    Starts with one reference, owned by the creator (release() drops it).
    """

    def __init__(self, interface, impl):
        self.interface, self.impl, self.refs = interface, dict(impl), 1
        self.iids = {str(iid('IUnknown')), str(iid(interface))}
        table = methods(interface)
        self._callbacks = []
        self._vtbl = (c_void_p * len(table))()
        for index, (name, _params) in enumerate(table):
            restype, argtypes = signature(interface, name)
            target = {'QueryInterface': self._query, 'AddRef': self._add_ref, 'Release': self._release}.get(name) or self._method(name)
            callback = FUNCTYPE(restype, c_void_p, *argtypes)(target)
            self._callbacks.append(callback)
            self._vtbl[index] = ctypes.cast(callback, c_void_p).value
        self._object = c_void_p(ctypes.addressof(self._vtbl))
        self.ptr = ctypes.addressof(self._object)
        _LIVE.add(self)

    def _method(self, name):
        def invoke(_this, *args):
            fn = self.impl.get(name)
            if fn is None:
                return E_FAIL
            try:
                result = fn(*args)
            except Exception as error:  # an exception must never unwind into WebView2's frames
                print(f'talk-desktop helper: {self.interface}::{name}: {type(error).__name__}: {error}', file=sys.stderr)
                return E_FAIL
            return S_OK if result is None else int(result)
        return invoke

    def _query(self, _this, riid, out):
        if not out:
            return E_POINTER
        if riid and str(riid.contents) in self.iids:
            out[0] = self.ptr
            self._add_ref(None)
            return S_OK
        out[0] = None
        return E_NOINTERFACE

    def _add_ref(self, _this):
        self.refs += 1
        return self.refs

    def _release(self, _this):
        self.refs -= 1
        if self.refs <= 0:
            _LIVE.discard(self)
        return max(self.refs, 0)

    def release(self):
        return self._release(None)


def handler(interface, invoke):
    """A completed/event handler object whose Invoke calls invoke(*args)."""
    return ComObject(interface, {'Invoke': invoke})


# ── Windows-only entry points (lazy DLL loads) ──────────────────────────

def windll(name, **kwargs):
    if not hasattr(ctypes, 'WinDLL'):
        raise WindowsOnly(f'{name} is a Windows DLL; this is {sys.platform}')
    return ctypes.WinDLL(name, **kwargs)


def loader_path(root=None, machine=None):
    """companion/win/<x64|arm64>/WebView2Loader.dll for this machine; None for another architecture."""
    import platform
    arch = ARCH.get((machine if machine is not None else platform.machine()).upper())
    return (Path(root) if root else HERE)/arch/'WebView2Loader.dll' if arch else None


def load_loader(path=None):
    """The vendored loader, by absolute path, resolving its own imports from its folder and System32 only."""
    path = Path(path) if path else loader_path()
    if path is None:
        raise OSError('No WebView2Loader.dll for this architecture')
    if not path.is_absolute():
        raise OSError(f'WebView2Loader.dll path must be absolute: {path}')
    return windll(str(path), winmode=LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32)


def browser_version(loader):
    """The installed WebView2 Runtime's version string, or None when no runtime is installed."""
    function = loader.GetAvailableCoreWebView2BrowserVersionString
    function.restype = HRESULT
    function.argtypes = (c_wchar_p, POINTER(c_void_p))
    out = c_void_p()
    if function(None, byref(out)) < 0:
        return None
    return take_string(out.value) or None


def user_data_folder(environ=None):
    """%LOCALAPPDATA%\\hermes\\talk-desktop\\webview2 (created): never next to python.exe or the plugin."""
    environ = os.environ if environ is None else environ
    base = environ.get('LOCALAPPDATA', '').strip()
    if not base:
        raise OSError('LOCALAPPDATA is not set')
    folder = Path(base)/'hermes'/'talk-desktop'/'webview2'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def create_environment(loader, user_data_dir, on_ready):
    """CreateCoreWebView2EnvironmentWithOptions(NULL, udf, NULL, handler): on_ready(Environment|None, hresult)
    runs later on this (STA, message-pumping) thread. Returns the handler, which the caller keeps."""
    def done(hresult, environment):
        on_ready(Environment(Com(environment, 'ICoreWebView2Environment', add_ref=True)) if hresult >= 0 and environment else None, hresult)
    callback = handler('ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler', done)
    function = loader.CreateCoreWebView2EnvironmentWithOptions
    function.restype = HRESULT
    function.argtypes = (c_wchar_p, c_wchar_p, c_void_p, c_void_p)
    hresult = function(None, str(user_data_dir), None, callback.ptr)
    if hresult < 0:
        callback.release()
        raise ComError(hresult, 'CreateCoreWebView2EnvironmentWithOptions')
    return callback


class Environment:
    def __init__(self, com):
        self.com = com

    def create_controller(self, hwnd, on_ready):
        """One controller per window; on_ready(Controller|None, hresult). Returns the handler to keep."""
        def done(hresult, controller):
            on_ready(Controller(Com(controller, 'ICoreWebView2Controller', add_ref=True)) if hresult >= 0 and controller else None, hresult)
        callback = handler('ICoreWebView2CreateCoreWebView2ControllerCompletedHandler', done)
        self.com('CreateCoreWebView2Controller', hwnd, callback.ptr)
        return callback


class Events:
    """Keeps event handler objects alive for as long as their source."""

    def __init__(self):
        self.handlers = []

    def add(self, com, event, interface, invoke):
        callback = handler(interface, invoke)
        token = Token()
        com(event, callback.ptr, byref(token))
        self.handlers.append((callback, token))
        return token


class Controller:
    def __init__(self, com):
        self.com, self.events = com, Events()
        self.com2 = com.query('ICoreWebView2Controller2')  # DefaultBackgroundColor
        self.com3 = com.query('ICoreWebView2Controller3')  # RasterizationScale
        if self.com2 is None or self.com3 is None:
            raise ComError(E_NOINTERFACE, 'ICoreWebView2Controller2/3 (WebView2 Runtime too old)')
        self._webview = None

    @property
    def webview(self):
        if self._webview is None:
            self._webview = WebView(self.com.get_interface('get_CoreWebView2', 'ICoreWebView2'))
        return self._webview

    def put_bounds(self, left, top, right, bottom):
        self.com('put_Bounds', RECT(left, top, right, bottom))

    def put_is_visible(self, visible):
        self.com('put_IsVisible', 1 if visible else 0)

    def put_zoom_factor(self, factor):
        self.com('put_ZoomFactor', float(factor))

    def get_zoom_factor(self):
        return self.com.get('get_ZoomFactor', c_double).value

    def put_default_background_color(self, a=0, r=0, g=0, b=0):
        if a not in (0, 255):
            raise ValueError('WebView2 accepts background alpha 0 or 255 only')
        self.com2('put_DefaultBackgroundColor', COLOR(a, r, g, b))

    def get_rasterization_scale(self):
        return self.com3.get('get_RasterizationScale', c_double).value

    def put_should_detect_monitor_scale_changes(self, detect):
        self.com3('put_ShouldDetectMonitorScaleChanges', 1 if detect else 0)

    def on_rasterization_scale_changed(self, callback):
        return self.events.add(self.com3, 'add_RasterizationScaleChanged', 'ICoreWebView2RasterizationScaleChangedEventHandler', lambda sender, args: callback())

    def on_zoom_factor_changed(self, callback):
        return self.events.add(self.com, 'add_ZoomFactorChanged', 'ICoreWebView2ZoomFactorChangedEventHandler', lambda sender, args: callback())

    def move_focus_programmatic(self):
        self.com('MoveFocus', MOVE_FOCUS_PROGRAMMATIC)

    def close(self):
        try:
            self.com('Close')
        finally:
            for com in (self._webview.com if self._webview else None, self.com3, self.com2, self.com):
                if com is not None:
                    try:
                        com.release()
                    except ComError:
                        pass


# Settings the pet views run with (lockdown parity with the Linux helper's WebKit settings).
SETTINGS = (
    ('ICoreWebView2Settings', 'put_IsScriptEnabled', 1),
    ('ICoreWebView2Settings', 'put_IsWebMessageEnabled', 1),
    ('ICoreWebView2Settings', 'put_AreDevToolsEnabled', 0),
    ('ICoreWebView2Settings', 'put_AreDefaultContextMenusEnabled', 0),
    ('ICoreWebView2Settings', 'put_IsStatusBarEnabled', 0),
    ('ICoreWebView2Settings', 'put_IsZoomControlEnabled', 0),
    ('ICoreWebView2Settings', 'put_AreDefaultScriptDialogsEnabled', 0),
    ('ICoreWebView2Settings', 'put_IsBuiltInErrorPageEnabled', 0),
    ('ICoreWebView2Settings3', 'put_AreBrowserAcceleratorKeysEnabled', 0),
)


class WebView:
    def __init__(self, com):
        self.com, self.events = com, Events()
        self.navigations = 0

    def lockdown(self):
        """Settings off/on as SETTINGS; one navigation only; no new windows; every permission denied."""
        settings = self.com.get_interface('get_Settings', 'ICoreWebView2Settings')
        try:
            settings3 = settings.query('ICoreWebView2Settings3')
            if settings3 is None:
                raise ComError(E_NOINTERFACE, 'ICoreWebView2Settings3 (WebView2 Runtime too old)')
            try:
                for interface, method, value in SETTINGS:
                    (settings3 if interface == 'ICoreWebView2Settings3' else settings)(method, value)
            finally:
                settings3.release()
        finally:
            settings.release()
        self.events.add(self.com, 'add_NavigationStarting', 'ICoreWebView2NavigationStartingEventHandler', self._navigation_starting)
        self.events.add(self.com, 'add_NewWindowRequested', 'ICoreWebView2NewWindowRequestedEventHandler',
                        lambda sender, args: call(args, 'ICoreWebView2NewWindowRequestedEventArgs', 'put_Handled', 1))
        self.events.add(self.com, 'add_PermissionRequested', 'ICoreWebView2PermissionRequestedEventHandler',
                        lambda sender, args: call(args, 'ICoreWebView2PermissionRequestedEventArgs', 'put_State', PERMISSION_DENY))

    def _navigation_starting(self, sender, args):
        # The one NavigateToString load is allowed; anything after it (links, location changes) is cancelled.
        self.navigations += 1
        if self.navigations > 1:
            call(args, 'ICoreWebView2NavigationStartingEventArgs', 'put_Cancel', 1)

    def navigate_to_string(self, html):
        self.com('NavigateToString', html)

    def execute_script(self, script, done=None):
        callback = handler('ICoreWebView2ExecuteScriptCompletedHandler', lambda hresult, result: (done(hresult, result) if done else None))
        try:
            self.com('ExecuteScript', script, callback.ptr)
        finally:
            callback.release()  # WebView2 holds its own reference until it completes

    def post_web_message_as_json(self, text):
        self.com('PostWebMessageAsJson', text)

    def on_web_message(self, callback):
        """callback(text) for every chrome.webview.postMessage(string) from the page."""
        def received(sender, args):
            out = c_void_p()
            try:
                call(args, 'ICoreWebView2WebMessageReceivedEventArgs', 'TryGetWebMessageAsString', byref(out))
            except ComError:
                return S_OK  # not a string: the pages only post strings, ignore anything else
            text = take_string(out.value)
            if text is not None:
                callback(text)
        return self.events.add(self.com, 'add_WebMessageReceived', 'ICoreWebView2WebMessageReceivedEventHandler', received)


# (interface, method) pairs this module calls; the tests check each one resolves in wv2_vtables.json.
USED = (
    ('ICoreWebView2Environment', 'CreateCoreWebView2Controller'),
    *(('ICoreWebView2Controller', m) for m in ('QueryInterface', 'AddRef', 'Release', 'get_CoreWebView2', 'put_Bounds', 'put_IsVisible',
                                                'put_ZoomFactor', 'get_ZoomFactor', 'add_ZoomFactorChanged', 'MoveFocus', 'Close')),
    ('ICoreWebView2Controller2', 'put_DefaultBackgroundColor'),
    *(('ICoreWebView2Controller3', m) for m in ('get_RasterizationScale', 'put_ShouldDetectMonitorScaleChanges', 'add_RasterizationScaleChanged')),
    *(('ICoreWebView2', m) for m in ('get_Settings', 'NavigateToString', 'ExecuteScript', 'PostWebMessageAsJson', 'add_WebMessageReceived',
                                     'add_NavigationStarting', 'add_NewWindowRequested', 'add_PermissionRequested')),
    *((interface, method) for interface, method, _value in SETTINGS),
    ('ICoreWebView2Settings', 'QueryInterface'),
    ('ICoreWebView2WebMessageReceivedEventArgs', 'TryGetWebMessageAsString'),
    ('ICoreWebView2NavigationStartingEventArgs', 'put_Cancel'),
    ('ICoreWebView2NewWindowRequestedEventArgs', 'put_Handled'),
    ('ICoreWebView2PermissionRequestedEventArgs', 'put_State'),
    *((name, 'Invoke') for name in INTERFACES if name.endswith('Handler')),
)
