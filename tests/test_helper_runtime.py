"""helper_runtime(): the single probe behind capabilities(), runtime() and launch().

Every platform path is mocked (sys.platform, the Wayland socket, /usr/bin/python, the
Windows helper seam and subprocess), so these run on Linux CI without GTK or Windows.
"""
import importlib.util
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('helper_runtime_under_test', ROOT/'dashboard/companion_broker.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

WIN32_POPOUT = "No Windows desktop helper in this build yet; shift-click the pet for Hermes' own pop-out"


@pytest.fixture
def no_subprocess(monkeypatch):
    calls = []
    def refuse(*args, **kwargs):
        calls.append(args)
        raise AssertionError('no subprocess may start on this path')
    monkeypatch.setattr(module.subprocess, 'run', refuse)
    monkeypatch.setattr(module.subprocess, 'Popen', refuse)
    return calls


def linux(monkeypatch, wayland='wayland-1', python=True):
    monkeypatch.setattr(module.sys, 'platform', 'linux')
    monkeypatch.setattr(module, 'wayland_display', lambda: wayland)
    monkeypatch.setattr(module.os.path, 'exists', lambda path: python and path == '/usr/bin/python')


def owner_broker(tmp_path):
    broker = module.Broker(tmp_path)
    owner = broker.claim({'profile': 'default', 'connection': 'local'})
    broker.pulse({**owner, 'state': {'lifecycle': 'idle', 'capabilities': [], 'status': '', 'bands': [], 'muted': False}})
    return broker, owner


def test_linux_wayland_with_system_python_has_desktop_windows(monkeypatch, no_subprocess):
    linux(monkeypatch)
    assert module.Broker.capabilities() == {'desktopWindows': True, 'rendererHost': True, 'platform': 'linux', 'reason': ''}


def test_linux_reasons_are_unchanged(monkeypatch, no_subprocess):
    linux(monkeypatch, wayland='')
    assert module.Broker.capabilities() == {'desktopWindows': False, 'rendererHost': True, 'platform': 'linux', 'reason': 'Desktop pet windows need a Wayland layer-shell compositor'}
    linux(monkeypatch, python=False)
    assert module.Broker.capabilities() == {'desktopWindows': False, 'rendererHost': True, 'platform': 'linux', 'reason': 'Desktop pet windows need the system Python with GTK'}


def test_linux_runtime_messages_argv_and_env_are_unchanged(tmp_path, monkeypatch):
    linux(monkeypatch, wayland='')
    broker = module.Broker(tmp_path)
    with pytest.raises(module.HTTPException) as error:
        broker.runtime()
    assert (error.value.status_code, error.value.detail) == (503, 'The pop-out pet currently requires Linux Wayland layer-shell')

    linux(monkeypatch)
    monkeypatch.setenv('HYPRLAND_INSTANCE_SIGNATURE', 'fixture')
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture-secret')
    seen = []
    class Done:
        returncode = 0
    def run(argv, **kwargs):
        seen.append((argv, kwargs))
        return Done()
    monkeypatch.setattr(module.subprocess, 'run', run)
    probe = broker.helper_probe()
    helper = str(tmp_path/'companion'/'native_helper.py')
    assert seen[0][0] == ['/usr/bin/python', helper, '--check']
    assert probe['argv'] == ['/usr/bin/python', helper]
    assert probe['runtime'] == 'GTK3/WebKit2/native Wayland'
    env = broker.runtime()
    assert env == probe['env'] == seen[0][1]['env']
    assert env['PATH'] == '/usr/bin:/bin' and env['GDK_BACKEND'] == 'wayland' and env['WAYLAND_DISPLAY'] == 'wayland-1'
    assert env['HYPRLAND_INSTANCE_SIGNATURE'] == 'fixture' and 'OPENAI_API_KEY' not in env

    Done.returncode = 1
    with pytest.raises(module.HTTPException) as error:
        broker.runtime()
    assert error.value.detail == 'Missing native runtime: python-gobject, gtk3, webkit2gtk-4.1, gtk-layer-shell'
    def missing(*args, **kwargs):
        raise FileNotFoundError('/usr/bin/python')
    monkeypatch.setattr(module.subprocess, 'run', missing)
    with pytest.raises(module.HTTPException) as error:
        broker.runtime()
    assert error.value.detail == 'The pop-out pet requires system Python and the GTK runtime'


def test_linux_launch_detaches_with_a_new_session(monkeypatch):
    monkeypatch.setattr(module.os, 'name', 'posix')
    assert module.helper_popen_options() == {'start_new_session': True}


def test_windows_launch_uses_a_new_process_group_without_a_console(monkeypatch):
    monkeypatch.setattr(module.os, 'name', 'nt')
    monkeypatch.setattr(module.subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x200, raising=False)
    monkeypatch.setattr(module.subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)
    assert module.helper_popen_options() == {'creationflags': 0x200 | 0x08000000}


def test_popen_options_follow_the_probe_platform_not_this_os(monkeypatch):
    # The broker passes the probe's platform, so a mocked win32 gets the Windows flags on Linux
    # (literal fallbacks: Linux has no CREATE_* constants) and Linux never gets creationflags.
    monkeypatch.setattr(module.os, 'name', 'posix')
    monkeypatch.delattr(module.subprocess, 'CREATE_NEW_PROCESS_GROUP', raising=False)
    monkeypatch.delattr(module.subprocess, 'CREATE_NO_WINDOW', raising=False)
    assert module.helper_popen_options('win32') == {'creationflags': 0x00000200 | 0x08000000}
    assert module.helper_popen_options('linux') == {'start_new_session': True}
    monkeypatch.setattr(module.os, 'name', 'nt')
    assert module.helper_popen_options('linux') == {'start_new_session': True}


def win32_without_helper(monkeypatch):
    """A Windows backend whose plugin root ships no usable helper (no helper.py or no DLL for its arch)."""
    monkeypatch.setattr(module.sys, 'platform', 'win32')
    monkeypatch.setattr(module, 'windows_helper', lambda root=None: None)
    for name in ('SSH_CONNECTION', 'SSH_CLIENT'):
        monkeypatch.delenv(name, raising=False)


def test_win32_without_a_helper_has_no_desktop_windows(monkeypatch, no_subprocess):
    win32_without_helper(monkeypatch)
    assert module.Broker.capabilities() == {'desktopWindows': False, 'rendererHost': True, 'platform': 'win32', 'reason': 'No Windows desktop helper in this build yet'}


def test_win32_with_a_helper_reports_desktop_windows(tmp_path, monkeypatch, no_subprocess):
    monkeypatch.setattr(module.sys, 'platform', 'win32')
    for name in ('SSH_CONNECTION', 'SSH_CLIENT'):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(module, 'windows_helper', lambda root=None: ['C:\\helper.exe'])
    assert module.Broker.capabilities() == {'desktopWindows': True, 'rendererHost': True, 'platform': 'win32', 'reason': ''}
    probe = module.helper_runtime(tmp_path)
    assert probe['ok'] and probe['argv'] == ['C:\\helper.exe'] and probe['env'] == module.windows_helper_env()


def test_windows_helper_is_file_checks_only(tmp_path, monkeypatch, no_subprocess):
    import platform
    win = tmp_path/'companion'/'win'
    (win/'x64').mkdir(parents=True)
    monkeypatch.setattr(platform, 'machine', lambda: 'AMD64')
    assert module.windows_helper(tmp_path) is None  # no helper.py, no DLL
    (win/'helper.py').write_text('')
    assert module.windows_helper(tmp_path) is None  # no DLL
    (win/'x64'/'WebView2Loader.dll').write_bytes(b'MZ')
    assert module.windows_helper(tmp_path) == [module.sys.executable, '-I', str(win/'helper.py')]
    for machine, ok in (('arm64', False), ('x86', False), ('', False), ('amd64', True)):
        monkeypatch.setattr(platform, 'machine', lambda m=machine: m)
        assert (module.windows_helper(tmp_path) is not None) is ok, machine
    (win/'x64'/'WebView2Loader.dll').unlink(); (win/'x64'/'WebView2Loader.dll').mkdir()
    monkeypatch.setattr(platform, 'machine', lambda: 'AMD64')
    assert module.windows_helper(tmp_path) is None  # a directory is not the DLL


def test_windows_helper_env_is_an_allowlist():
    parent = {'SYSTEMROOT': 'D:\\Win', 'TEMP': 'D:\\t', 'USERNAME': 'u', 'PATH': 'C:\\evil', 'PYTHONHOME': 'x',
              'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS': '--remote-debugging-port=9222', 'SSH_AUTH_SOCK': 'p', 'OPENAI_API_KEY': 'k'}
    assert module.windows_helper_env(parent) == {'SYSTEMROOT': 'D:\\Win', 'TEMP': 'D:\\t', 'USERNAME': 'u',
        'PATH': 'D:\\Win\\System32;D:\\Win', 'WEBVIEW2_DEFAULT_BACKGROUND_COLOR': '00000000'}
    assert module.windows_helper_env({})['PATH'] == 'C:\\Windows\\System32;C:\\Windows'


@pytest.mark.parametrize('stdout, runtime', [
    ('WebView2 131.0.2903.70\n', 'WebView2 131.0.2903.70/Win32'),
    ('\nWebView2 120.0.1 beta\nmore\n', 'WebView2 120.0.1 beta/Win32'),
    ('WebView2 <script>\n', 'WebView2 script/Win32'),
    ('something else\n', 'WebView2/Win32'),
    ('', 'WebView2/Win32'),
])
def test_win32_runtime_label_comes_from_the_check(tmp_path, monkeypatch, stdout, runtime):
    monkeypatch.setattr(module.sys, 'platform', 'win32')
    monkeypatch.setattr(module, 'windows_helper', lambda root=None: ['py', '-I', 'helper.py'])
    for name in ('SSH_CONNECTION', 'SSH_CLIENT'):
        monkeypatch.delenv(name, raising=False)
    class Done:
        returncode = 0
    Done.stdout = stdout
    monkeypatch.setattr(module.subprocess, 'run', lambda argv, **kw: Done())
    assert module.helper_runtime(tmp_path, check=True)['runtime'] == runtime
    assert module.helper_runtime(tmp_path)['runtime'] == 'WebView2/Win32'  # cheap path: no --check


@pytest.mark.parametrize('error', [FileNotFoundError('python.exe'), module.subprocess.TimeoutExpired('helper.py', 10)])
def test_win32_check_that_cannot_run_is_the_webview2_503(tmp_path, monkeypatch, error):
    monkeypatch.setattr(module.sys, 'platform', 'win32')
    monkeypatch.setattr(module, 'windows_helper', lambda root=None: ['py', '-I', 'helper.py'])
    for name in ('SSH_CONNECTION', 'SSH_CLIENT'):
        monkeypatch.delenv(name, raising=False)
    def run(argv, **kwargs):
        raise error
    monkeypatch.setattr(module.subprocess, 'run', run)
    with pytest.raises(module.HTTPException) as caught:
        module.Broker(tmp_path).runtime()
    assert (caught.value.status_code, caught.value.detail) == (503, module.WINDOWS_NO_WEBVIEW2 + module.POPOUT_HINT)


def test_other_platforms_get_the_generic_reason(monkeypatch, no_subprocess):
    monkeypatch.setattr(module.sys, 'platform', 'darwin')
    assert module.Broker.capabilities() == {'desktopWindows': False, 'rendererHost': True, 'platform': 'darwin', 'reason': 'Desktop pet windows are not supported on darwin yet'}


def test_win32_runtime_and_launch_refuse_with_the_popout_hint(tmp_path, monkeypatch, no_subprocess):
    win32_without_helper(monkeypatch)
    broker, owner = owner_broker(tmp_path)
    try:
        for call in (broker.runtime, lambda: broker.launch(owner)):
            with pytest.raises(module.HTTPException) as error:
                call()
            assert (error.value.status_code, error.value.detail) == (503, WIN32_POPOUT)
        assert broker.child is None and no_subprocess == []
    finally:
        broker.close()


def test_capabilities_never_runs_a_subprocess(monkeypatch, no_subprocess):
    for platform in ('linux', 'win32', 'darwin'):
        monkeypatch.setattr(module.sys, 'platform', platform)
        monkeypatch.setattr(module, 'wayland_display', lambda: 'wayland-1')
        monkeypatch.setattr(module.os.path, 'exists', lambda path: True)
        module.Broker.capabilities()
    assert no_subprocess == []


def test_the_probe_is_the_only_platform_check_in_the_broker():
    source = (ROOT/'dashboard/companion_broker.py').read_text()
    lines = [n for n, line in enumerate(source.splitlines(), 1) if 'sys.platform' in line]
    probe = source.split('def helper_runtime(', 1)[1].split('\ndef ', 1)[0]
    assert len(lines) == 1 and 'sys.platform' in probe
    # Windows-only constants are read through getattr with their literal values, in one place.
    options = source.split('def helper_popen_options(', 1)[1].split('\ndef ', 1)[0]
    assert "getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x00000200) | getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000)" in options
    assert source.count('CREATE_NEW_PROCESS_GROUP') == 1 and source.count('CREATE_NO_WINDOW') == 1
    assert "helper_popen_options(probe.get('platform'))" in source  # launch follows the probe, not os.name
