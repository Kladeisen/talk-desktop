"""W3b: the WebView2 ctypes binding, the vendored loader and helper.py --check, tested on Linux.

Nothing here loads a Windows DLL. The vtable table is checked against itself and the SDK layout
rules (no network: regenerating it is the reviewer's job, see THIRD_PARTY.md). The COM call path
(slot lookup, header-derived argtypes, HRESULT checks) runs for real against COM objects built by
wv2.ComObject, and `ctypes.WinDLL` is faked for the loader and --check. What only Windows can prove
(the real loader, runtime, signature) is listed in companion/win/THIRD_PARTY.md and the W3 report.
"""
import ctypes
import hashlib
import importlib.util
import io
import json
import re
import subprocess
import sys
from ctypes import POINTER, c_double, c_int32, c_void_p, c_wchar_p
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
helper = load('talk_desktop_win_helper', WIN/'helper.py')
TABLE = json.loads((WIN/'wv2_vtables.json').read_text())


# ── the generated vtable table ──────────────────────────────────────────

def test_wv2_imports_on_linux_without_loading_a_dll():
    assert wv2.VTABLES['package'] == 'Microsoft.Web.WebView2'
    assert re.fullmatch(r'1\.0\.\d+\.\d+', wv2.VTABLES['version'])
    assert re.fullmatch(r'[0-9a-f]{64}', wv2.VTABLES['header_sha256'])


def test_iunknown_occupies_slots_0_to_2_of_every_interface():
    for name, interface in TABLE['interfaces'].items():
        assert [m[0] for m in interface['methods'][:3]] == ['QueryInterface', 'AddRef', 'Release'], name
        assert interface['methods'][0][1] == ['REFIID', 'void **'] and interface['methods'][1][1] == [] == interface['methods'][2][1]


def test_iids_parse_as_guids_and_are_unique():
    seen = set()
    for name, interface in TABLE['interfaces'].items():
        assert re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', interface['iid']), name
        assert str(wv2.GUID.parse(interface['iid'])) == interface['iid']
        seen.add(interface['iid'])
    assert len(seen) == len(TABLE['interfaces'])
    assert str(wv2.iid('ICoreWebView2')) == '76eceacb-0462-4d94-ac83-423a6793775e'  # the SDK's documented IID


@pytest.mark.parametrize('derived, base', [
    ('ICoreWebView2Controller2', 'ICoreWebView2Controller'),
    ('ICoreWebView2Controller3', 'ICoreWebView2Controller2'),
    ('ICoreWebView2Settings3', 'ICoreWebView2Settings'),
])
def test_derived_interfaces_extend_their_base_vtable(derived, base):
    whole, prefix = TABLE['interfaces'][derived]['methods'], TABLE['interfaces'][base]['methods']
    assert whole[:len(prefix)] == prefix and len(whole) > len(prefix)


def test_every_slot_wv2_uses_resolves_by_name_with_a_mappable_signature():
    assert len(wv2.USED) > 40
    for interface, method in wv2.USED:
        index = wv2.slot(interface, method)
        assert TABLE['interfaces'][interface]['methods'][index][0] == method
        restype, argtypes = wv2.signature(interface, method)
        assert len(argtypes) == len(TABLE['interfaces'][interface]['methods'][index][1])


def test_handlers_bind_invoke_at_slot_3():
    handlers = [n for n in TABLE['interfaces'] if n.endswith('Handler')]
    assert len(handlers) == 9
    for name in handlers:
        assert wv2.slot(name, 'Invoke') == 3 and len(TABLE['interfaces'][name]['methods']) == 4


def test_no_hand_typed_slot_numbers_in_wv2():
    source = (WIN/'wv2.py').read_text()
    assert "vtbl[slot(interface, method)]" in source  # the one place a COM call picks its slot
    assert not re.search(r'vtbl\[\s*\d', source) and not re.search(r'\bslot\s*=\s*\d', source)


def test_known_layout_facts_from_the_header():
    # Spot checks a reviewer can confirm in WebView2.h: setter signatures the binding depends on.
    methods = {m[0]: m[1] for m in TABLE['interfaces']['ICoreWebView2Controller3']['methods']}
    assert methods['put_Bounds'] == ['RECT'] and methods['put_DefaultBackgroundColor'] == ['COREWEBVIEW2_COLOR']
    assert methods['get_RasterizationScale'] == ['double *'] and methods['MoveFocus'] == ['COREWEBVIEW2_MOVE_FOCUS_REASON']
    core = {m[0]: m[1] for m in TABLE['interfaces']['ICoreWebView2']['methods']}
    assert core['ExecuteScript'] == ['LPCWSTR', 'ICoreWebView2ExecuteScriptCompletedHandler *']
    assert core['add_WebMessageReceived'] == ['ICoreWebView2WebMessageReceivedEventHandler *', 'EventRegistrationToken *']


def test_ctype_mapping():
    assert wv2.ctype('BOOL') is wv2.BOOL and wv2.ctype('LPCWSTR') is c_wchar_p and wv2.ctype('RECT') is wv2.RECT
    assert wv2.ctype('ICoreWebView2Settings **')._type_ is c_void_p and wv2.ctype('LPWSTR *')._type_ is c_void_p
    assert wv2.ctype('ICoreWebView2 *') is c_void_p and wv2.ctype('COREWEBVIEW2_MOVE_FOCUS_REASON') is c_int32
    assert wv2.ctype('double *')._type_ is c_double and wv2.ctype('COREWEBVIEW2_PERMISSION_STATE *')._type_ is c_int32
    with pytest.raises(TypeError):
        wv2.ctype('SomethingNew')


# ── vendored loader: hashes, sizes, architecture, pins ───────────────────

def third_party_rows():
    text = (WIN/'THIRD_PARTY.md').read_text()
    rows = re.findall(r'\| `(x64|arm64)/WebView2Loader\.dll` \| `[^`]+` \| (\d+) \| `([0-9a-f]{64})` \|', text)
    nupkg = re.search(r'nupkg sha256 \| `([0-9a-f]{64})`', text).group(1)
    version = re.search(r'version \*\*([0-9.]+)\*\*', text).group(1)
    return {arch: (int(size), sha) for arch, size, sha in rows}, nupkg, version


def test_third_party_hashes_match_the_committed_dll_bytes():
    rows, _nupkg, version = third_party_rows()
    assert set(rows) == {'x64', 'arm64'} and version == TABLE['version']
    for arch, (size, sha) in rows.items():
        data = (WIN/arch/'WebView2Loader.dll').read_bytes()
        assert (len(data), hashlib.sha256(data).hexdigest()) == (size, sha), arch


def test_dlls_are_pe_images_for_their_architecture():
    for arch, machine in (('x64', 0x8664), ('arm64', 0xAA64)):
        data = (WIN/arch/'WebView2Loader.dll').read_bytes()
        pe = int.from_bytes(data[0x3c:0x40], 'little')
        assert data[:2] == b'MZ' and data[pe:pe + 4] == b'PE\0\0'
        assert int.from_bytes(data[pe + 4:pe + 6], 'little') == machine, arch


def test_fetch_script_pins_agree_with_third_party_md():
    rows, nupkg, version = third_party_rows()
    script = (ROOT/'tools'/'fetch-webview2-loader.sh').read_text()
    block = script.split(f'  {version})', 1)[1].split(';;', 1)[0]
    assert f'nupkg_sha={nupkg}' in block and f'x64_sha={rows["x64"][1]}' in block and f'arm64_sha={rows["arm64"][1]}' in block


def test_licence_text_is_carried():
    text = (WIN/'THIRD_PARTY.md').read_text()
    assert 'Redistribution and use in source and binary forms' in text and 'Microsoft Corporation' in text


# ── COM machinery on Linux, against Python-built COM objects ─────────────

class Recorder:
    def __init__(self):
        self.calls = []

    def __call__(self, name, result=None):
        def record(*args):
            self.calls.append((name, args))
            return result
        return record


def fake(interface, impl, extra=None):
    """A COM object for `interface`; QueryInterface also hands out `extra` objects by interface name."""
    obj = wv2.ComObject(interface, impl)
    if extra:
        own = obj._query
        def query(this, riid, out):
            for other in extra:
                if str(riid.contents) == str(wv2.iid(other.interface)):
                    out[0] = other.ptr
                    other._add_ref(None)
                    return wv2.S_OK
            return own(this, riid, out)
        obj._callbacks.append(wv2.FUNCTYPE(*wv2.signature(interface, 'QueryInterface')[:1], c_void_p, *wv2.signature(interface, 'QueryInterface')[1])(query))
        obj._vtbl[0] = ctypes.cast(obj._callbacks[-1], c_void_p).value
    return obj


def test_com_object_refcount_and_query_interface():
    obj = wv2.handler('ICoreWebView2ExecuteScriptCompletedHandler', lambda hresult, result: None)
    com = wv2.Com(obj.ptr, 'ICoreWebView2ExecuteScriptCompletedHandler')
    assert com('AddRef') == 2 and com('Release') == 1
    assert com.query('ICoreWebView2') is None  # E_NOINTERFACE is "not there", not an exception
    same = com.query('ICoreWebView2ExecuteScriptCompletedHandler')
    assert same.ptr == obj.ptr and obj.refs == 2
    same.release()
    assert obj.refs == 1 and obj in wv2._LIVE
    obj.release()
    assert obj not in wv2._LIVE


def test_call_raises_com_error_on_a_failed_hresult_and_a_null_pointer():
    obj = wv2.ComObject('ICoreWebView2Settings', {'put_AreDevToolsEnabled': lambda value: wv2.E_FAIL})
    with pytest.raises(wv2.ComError) as error:
        wv2.call(obj.ptr, 'ICoreWebView2Settings', 'put_AreDevToolsEnabled', 0)
    assert error.value.hresult == wv2.E_FAIL and '0x80004005' in str(error.value)
    with pytest.raises(wv2.ComError):
        wv2.call(0, 'ICoreWebView2Settings', 'put_AreDevToolsEnabled', 0)
    with pytest.raises(TypeError):
        wv2.call(obj.ptr, 'ICoreWebView2Settings', 'put_AreDevToolsEnabled')
    with pytest.raises(KeyError):
        wv2.call(obj.ptr, 'ICoreWebView2Settings', 'put_NotAMethod', 0)


def test_handler_exceptions_become_e_fail_not_a_crash(capsys):
    def boom(hresult, result):
        raise RuntimeError('boom')
    obj = wv2.handler('ICoreWebView2ExecuteScriptCompletedHandler', boom)
    with pytest.raises(wv2.ComError):
        wv2.call(obj.ptr, 'ICoreWebView2ExecuteScriptCompletedHandler', 'Invoke', 0, 'null')
    assert 'boom' in capsys.readouterr().err


@pytest.fixture
def ole32(monkeypatch):
    freed = []
    class Ole32:
        @staticmethod
        def CoTaskMemFree(pointer):
            freed.append(pointer)
    monkeypatch.setattr(wv2, 'windll', lambda name, **kw: Ole32 if name == 'ole32' else pytest.fail(f'unexpected DLL {name}'))
    return freed


def test_webview_lockdown_settings_and_events(ole32):
    rec = Recorder()
    settings_impl = {name: rec(name) for _iface, name, _v in wv2.SETTINGS if _iface == 'ICoreWebView2Settings'}
    settings3 = wv2.ComObject('ICoreWebView2Settings3', {'put_AreBrowserAcceleratorKeysEnabled': rec('put_AreBrowserAcceleratorKeysEnabled')})
    settings = fake('ICoreWebView2Settings', settings_impl, extra=[settings3])
    added = {}
    def add(event):
        def register(handler, token):
            added[event] = handler
            token[0].value = len(added)
        return register
    def get_settings(out):
        settings._add_ref(None)
        out[0] = settings.ptr
    core = wv2.ComObject('ICoreWebView2', {
        'get_Settings': get_settings,
        **{e: add(e) for e in ('add_NavigationStarting', 'add_NewWindowRequested', 'add_PermissionRequested', 'add_WebMessageReceived')},
        'NavigateToString': rec('NavigateToString'), 'PostWebMessageAsJson': rec('PostWebMessageAsJson'),
        'ExecuteScript': lambda script, done: (rec.calls.append(('ExecuteScript', (script,))), wv2.call(done, 'ICoreWebView2ExecuteScriptCompletedHandler', 'Invoke', 0, '42'))[1] and None,
    })
    view = wv2.WebView(wv2.Com(core.ptr, 'ICoreWebView2'))
    view.lockdown()
    want = [(name, (value,)) for _iface, name, value in wv2.SETTINGS]
    assert sorted(rec.calls) == sorted(want)
    assert dict(want)['put_AreDevToolsEnabled'] == (0,) and dict(want)['put_IsWebMessageEnabled'] == (1,)
    assert settings.refs == 1 and settings3.refs == 1  # every reference the binding took was released
    assert set(added) == {'add_NavigationStarting', 'add_NewWindowRequested', 'add_PermissionRequested'}

    # NavigationStarting: the first load passes, every later navigation is cancelled.
    nav = Recorder()
    args = wv2.ComObject('ICoreWebView2NavigationStartingEventArgs', {'put_Cancel': nav('put_Cancel')})
    for _ in range(3):
        wv2.call(added['add_NavigationStarting'], 'ICoreWebView2NavigationStartingEventHandler', 'Invoke', core.ptr, args.ptr)
    assert nav.calls == [('put_Cancel', (1,)), ('put_Cancel', (1,))]
    # New windows are handled (never opened); permissions denied.
    other = Recorder()
    window = wv2.ComObject('ICoreWebView2NewWindowRequestedEventArgs', {'put_Handled': other('put_Handled')})
    wv2.call(added['add_NewWindowRequested'], 'ICoreWebView2NewWindowRequestedEventHandler', 'Invoke', core.ptr, window.ptr)
    permission = wv2.ComObject('ICoreWebView2PermissionRequestedEventArgs', {'put_State': other('put_State')})
    wv2.call(added['add_PermissionRequested'], 'ICoreWebView2PermissionRequestedEventHandler', 'Invoke', core.ptr, permission.ptr)
    assert other.calls == [('put_Handled', (1,)), ('put_State', (wv2.PERMISSION_DENY,))]

    # Web messages: the page's string arrives; the CoTaskMem string is freed.
    got = []
    view.on_web_message(got.append)
    text = ctypes.create_unicode_buffer('{"type":"ready"}')
    def as_string(out):
        out[0] = ctypes.addressof(text)
    message = wv2.ComObject('ICoreWebView2WebMessageReceivedEventArgs', {'TryGetWebMessageAsString': as_string})
    wv2.call(added['add_WebMessageReceived'], 'ICoreWebView2WebMessageReceivedEventHandler', 'Invoke', core.ptr, message.ptr)
    assert got == ['{"type":"ready"}'] and ole32 == [ctypes.addressof(text)]
    not_string = wv2.ComObject('ICoreWebView2WebMessageReceivedEventArgs', {'TryGetWebMessageAsString': lambda out: -0x7FF8FFA9})
    wv2.call(added['add_WebMessageReceived'], 'ICoreWebView2WebMessageReceivedEventHandler', 'Invoke', core.ptr, not_string.ptr)
    assert got == ['{"type":"ready"}']

    view.navigate_to_string('<p>pet</p>')
    view.post_web_message_as_json('{"a":1}')
    results = []
    view.execute_script('1+1', lambda hresult, result: results.append((hresult, result)))
    assert ('NavigateToString', ('<p>pet</p>',)) in rec.calls and ('PostWebMessageAsJson', ('{"a":1}',)) in rec.calls
    assert ('ExecuteScript', ('1+1',)) in rec.calls and results == [(0, '42')]


def test_lockdown_needs_settings3():
    settings = wv2.ComObject('ICoreWebView2Settings', {})
    def get_settings(out):
        settings._add_ref(None)
        out[0] = settings.ptr
    core = wv2.ComObject('ICoreWebView2', {'get_Settings': get_settings})
    with pytest.raises(wv2.ComError) as error:
        wv2.WebView(wv2.Com(core.ptr, 'ICoreWebView2')).lockdown()
    assert 'Settings3' in str(error.value) and settings.refs == 1


def test_controller_calls_pass_header_typed_arguments():
    rec = Recorder()
    c3 = wv2.ComObject('ICoreWebView2Controller3', {
        'get_RasterizationScale': lambda out: out.__setitem__(0, 1.75),
        'put_ShouldDetectMonitorScaleChanges': rec('detect'),
        'add_RasterizationScaleChanged': lambda handler, token: rec.calls.append(('scale-handler', handler)),
    })
    c2 = wv2.ComObject('ICoreWebView2Controller2', {'put_DefaultBackgroundColor': lambda color: rec.calls.append(('color', (color.A, color.R, color.G, color.B)))})
    bounds = []
    controller = fake('ICoreWebView2Controller', {
        'put_Bounds': lambda rect: bounds.append((rect.left, rect.top, rect.right, rect.bottom)),
        'put_IsVisible': rec('visible'), 'put_ZoomFactor': rec('zoom'), 'MoveFocus': rec('focus'), 'Close': rec('close'),
        'get_ZoomFactor': lambda out: out.__setitem__(0, 1.5),
    }, extra=[c2, c3])
    wrapped = wv2.Controller(wv2.Com(controller.ptr, 'ICoreWebView2Controller', add_ref=True))
    wrapped.put_bounds(0, 0, 384, 320)
    wrapped.put_is_visible(True)
    wrapped.put_zoom_factor(0.7)
    wrapped.put_default_background_color(0)
    with pytest.raises(ValueError):
        wrapped.put_default_background_color(128)
    assert wrapped.get_rasterization_scale() == 1.75 and wrapped.get_zoom_factor() == 1.5
    wrapped.put_should_detect_monitor_scale_changes(True)
    wrapped.move_focus_programmatic()
    changed = []
    wrapped.on_rasterization_scale_changed(lambda: changed.append(1))
    handler = [c for c in rec.calls if c[0] == 'scale-handler'][0][1]
    wv2.call(handler, 'ICoreWebView2RasterizationScaleChangedEventHandler', 'Invoke', controller.ptr, None)
    assert changed == [1]
    assert bounds == [(0, 0, 384, 320)]
    assert ('visible', (1,)) in rec.calls and ('zoom', (0.7,)) in rec.calls and ('color', (0, 0, 0, 0)) in rec.calls
    assert ('detect', (1,)) in rec.calls and ('focus', (wv2.MOVE_FOCUS_PROGRAMMATIC,)) in rec.calls
    wrapped.close()
    assert ('close', ()) in rec.calls and controller.refs == 1 and c2.refs == 1 and c3.refs == 1


def test_environment_creates_controllers_through_the_completed_handler():
    made = []
    def create(hwnd, done):
        controller = fake('ICoreWebView2Controller', {}, extra=[wv2.ComObject('ICoreWebView2Controller2', {}), wv2.ComObject('ICoreWebView2Controller3', {})])
        made.append((hwnd, controller))
        wv2.call(done, 'ICoreWebView2CreateCoreWebView2ControllerCompletedHandler', 'Invoke', 0, controller.ptr)
    env = wv2.ComObject('ICoreWebView2Environment', {'CreateCoreWebView2Controller': create})
    got = []
    wv2.Environment(wv2.Com(env.ptr, 'ICoreWebView2Environment')).create_controller(0x1234, lambda c, hr: got.append((c, hr)))
    assert made[0][0] == 0x1234 and got[0][1] == 0 and isinstance(got[0][0], wv2.Controller)
    assert made[0][1].refs == 2  # the wrapper holds its own reference


# ── loader, runtime version, --check (ctypes.WinDLL faked) ──────────────

class FakeWindows:
    """ctypes.WinDLL for the --check path. Flags: loader_fails, no_runtime, no_dpi, no_dwm."""

    def __init__(self, version='131.0.2903.70', **flags):
        self.version, self.flags, self.loaded, self.freed = version, flags, [], []
        self._keep = []

    def __call__(self, name, **kwargs):
        self.loaded.append((name, kwargs))
        if name.endswith('WebView2Loader.dll'):
            if self.flags.get('loader_fails'):
                raise OSError('[WinError 193] %1 is not a valid Win32 application')
            return self.loader()
        if name == 'user32':
            return type('User32', (), {} if self.flags.get('no_dpi') else {'SetProcessDpiAwarenessContext': object()})()
        if name == 'dwmapi':
            if self.flags.get('no_dwm'):
                raise OSError('dwmapi not found')
            return type('Dwm', (), {'DwmGetWindowAttribute': object()})()
        if name == 'ole32':
            fake = self
            return type('Ole32', (), {'CoTaskMemFree': staticmethod(lambda p: fake.freed.append(p))})()
        raise OSError(name)

    def loader(self):
        def version(folder, out):
            if self.flags.get('no_runtime'):
                return -0x7FF8FFFE  # HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)
            buffer = ctypes.create_unicode_buffer(self.version)
            self._keep.append(buffer)
            out[0] = ctypes.addressof(buffer)
            return 0
        function = ctypes.CFUNCTYPE(c_int32, c_wchar_p, POINTER(c_void_p))(version)
        self._keep.append(function)
        return type('Loader', (), {'GetAvailableCoreWebView2BrowserVersionString': function})()


@pytest.fixture
def windows(monkeypatch):
    def install(machine='AMD64', **flags):
        fake = FakeWindows(**flags)
        monkeypatch.setattr(ctypes, 'WinDLL', fake, raising=False)
        import platform
        monkeypatch.setattr(platform, 'machine', lambda: machine)
        return fake
    return install


def run_check():
    out = io.StringIO()
    code = helper.check(out)
    return code, out.getvalue()


def test_check_prints_the_runtime_version(windows):
    fake = windows()
    assert run_check() == (0, 'WebView2 131.0.2903.70\n')
    name, kwargs = fake.loaded[0]
    assert name == str(WIN/'x64'/'WebView2Loader.dll') and Path(name).is_absolute()
    assert kwargs == {'winmode': wv2.LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | wv2.LOAD_LIBRARY_SEARCH_SYSTEM32}
    assert len(fake.freed) == 1  # the version string went back to CoTaskMemFree


def test_check_picks_the_arm64_loader(windows):
    fake = windows('ARM64')
    assert run_check()[0] == 0 and fake.loaded[0][0] == str(WIN/'arm64'/'WebView2Loader.dll')


@pytest.mark.parametrize('flags, reason', [
    ({'loader_fails': True}, 'WebView2Loader.dll will not load'),
    ({'no_runtime': True}, 'Microsoft Edge WebView2 Runtime is not installed'),
    ({'no_dpi': True}, 'SetProcessDpiAwarenessContext'),
    ({'no_dwm': True}, 'dwmapi is missing'),
    ({'machine': 'x86'}, 'No WebView2Loader.dll for this processor architecture'),
])
def test_check_fails_with_one_line_reason(windows, flags, reason):
    flags = dict(flags)
    windows(flags.pop('machine', 'AMD64'), **flags)
    code, out = run_check()
    assert code == 1 and reason in out and out.count('\n') == 1


def test_check_on_linux_says_not_windows(monkeypatch):
    monkeypatch.delattr(ctypes, 'WinDLL', raising=False)
    import platform
    monkeypatch.setattr(platform, 'machine', lambda: 'AMD64')
    code, out = run_check()
    assert code == 1 and out.startswith('Not Windows')


def test_helper_without_check_exits_2_window_host_not_built(capsys):
    assert helper.main([]) == helper.NOT_BUILT == 2
    assert 'window host not built yet' in capsys.readouterr().err
    assert helper.main(['--other']) == 2


def test_helper_runs_isolated_as_the_broker_starts_it():
    # python -I: the script's folder is not on sys.path, so helper.py must find wv2 itself.
    check = subprocess.run([sys.executable, '-I', str(WIN/'helper.py'), '--check'], capture_output=True, text=True, timeout=30)
    assert check.returncode == 1 and check.stdout.count('\n') == 1, (check.stdout, check.stderr)
    assert 'Traceback' not in check.stderr
    bare = subprocess.run([sys.executable, '-I', str(WIN/'helper.py')], capture_output=True, text=True, timeout=30)
    assert bare.returncode == 2 and 'window host not built yet' in bare.stderr


def test_browser_version_none_without_a_runtime(windows):
    fake = windows(no_runtime=True)
    assert wv2.browser_version(fake.loader()) is None


def test_windows_only_calls_raise_on_linux(monkeypatch):
    monkeypatch.delattr(ctypes, 'WinDLL', raising=False)
    with pytest.raises(wv2.WindowsOnly):
        wv2.load_loader(WIN/'x64'/'WebView2Loader.dll')
    with pytest.raises(OSError):
        wv2.load_loader(Path('x64/WebView2Loader.dll'))


def test_user_data_folder_is_under_localappdata(tmp_path):
    folder = wv2.user_data_folder({'LOCALAPPDATA': str(tmp_path)})
    assert folder == tmp_path/'hermes'/'talk-desktop'/'webview2' and folder.is_dir()
    with pytest.raises(OSError):
        wv2.user_data_folder({})


def test_broker_seam_accepts_this_tree(monkeypatch):
    # With helper.py and both DLLs committed, the broker's file check passes on either architecture.
    broker = load('w3b_broker', ROOT/'dashboard'/'companion_broker.py')
    import platform
    for machine in ('AMD64', 'ARM64'):
        monkeypatch.setattr(platform, 'machine', lambda m=machine: m)
        assert broker.windows_helper(ROOT) == [sys.executable, '-I', str(WIN/'helper.py')]
