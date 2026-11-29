"""The one thin Win32 adapter of the Windows pet-window host (ctypes, stdlib only).

Everything that touches user32/kernel32/gdi32/shcore lives here, one small method per call, so the
host logic (helper.py, core.py) runs on Linux against a fake with the same method names
(tests/test_win_helper.py checks the names match). Importing this module on Linux is fine; creating
Win32() there raises wv2.WindowsOnly.
"""
import ctypes
import os
from ctypes import POINTER, Structure, byref, c_int, c_long, c_uint, c_void_p, c_wchar_p, sizeof

import wv2

WS_POPUP = 0x80000000
WS_EX_TOPMOST = 0x00000008
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_LAYERED = 0x00080000
WS_EX_NOREDIRECTIONBITMAP = 0x00200000
WS_EX_NOACTIVATE = 0x08000000
EX_STYLE = WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
GWL_EXSTYLE = -20
SWP_NOSIZE, SWP_NOMOVE, SWP_NOZORDER, SWP_NOACTIVATE, SWP_FRAMECHANGED = 0x1, 0x2, 0x4, 0x10, 0x20
HWND_TOPMOST = -1
SW_HIDE, SW_SHOWNOACTIVATE, SW_RESTORE = 0, 4, 9
WM_DESTROY, WM_SIZE, WM_CLOSE, WM_QUIT, WM_TIMER = 0x0002, 0x0005, 0x0010, 0x0012, 0x0113
WM_MOUSEACTIVATE, WM_DPICHANGED, WM_APP = 0x0021, 0x02E0, 0x8000
MA_NOACTIVATE = 3
VK_LBUTTON, VK_RBUTTON = 0x01, 0x02
SM_SWAPBUTTON = 23
SPI_GETWORKAREA = 0x0030
MONITORINFOF_PRIMARY = 1
MONITOR_DEFAULTTONEAREST = 2
DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
TH32CS_SNAPPROCESS = 0x2
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SYNCHRONIZE = 0x00100000
GW_OWNER = 4
RGN_OR = 2
QS_ALLINPUT = 0x04FF
WAIT_OBJECT_0, INFINITE = 0, 0xFFFFFFFF
PM_REMOVE = 1
COINIT_APARTMENTTHREADED = 0x2
INVALID_HANDLE_VALUE = c_void_p(-1).value

LRESULT = ctypes.c_ssize_t
WPARAM = ctypes.c_size_t
LPARAM = ctypes.c_ssize_t
WNDPROC = wv2.FUNCTYPE(LRESULT, c_void_p, c_uint, WPARAM, LPARAM)
MONITORENUMPROC = wv2.FUNCTYPE(c_int, c_void_p, c_void_p, c_void_p, LPARAM)
WNDENUMPROC = wv2.FUNCTYPE(c_int, c_void_p, LPARAM)


class POINT(Structure):
    _fields_ = [('x', c_long), ('y', c_long)]


class MSG(Structure):
    _fields_ = [('hwnd', c_void_p), ('message', c_uint), ('wParam', WPARAM), ('lParam', LPARAM),
                ('time', ctypes.c_uint32), ('pt', POINT), ('lPrivate', ctypes.c_uint32)]


class WNDCLASSEXW(Structure):
    _fields_ = [('cbSize', c_uint), ('style', c_uint), ('lpfnWndProc', WNDPROC), ('cbClsExtra', c_int),
                ('cbWndExtra', c_int), ('hInstance', c_void_p), ('hIcon', c_void_p), ('hCursor', c_void_p),
                ('hbrBackground', c_void_p), ('lpszMenuName', c_wchar_p), ('lpszClassName', c_wchar_p), ('hIconSm', c_void_p)]


class MONITORINFO(Structure):
    _fields_ = [('cbSize', ctypes.c_uint32), ('rcMonitor', wv2.RECT), ('rcWork', wv2.RECT), ('dwFlags', ctypes.c_uint32)]


class PROCESSENTRY32W(Structure):
    _fields_ = [('dwSize', ctypes.c_uint32), ('cntUsage', ctypes.c_uint32), ('th32ProcessID', ctypes.c_uint32),
                ('th32DefaultHeapID', ctypes.c_size_t), ('th32ModuleID', ctypes.c_uint32), ('cntThreads', ctypes.c_uint32),
                ('th32ParentProcessID', ctypes.c_uint32), ('pcPriClassBase', c_long), ('dwFlags', ctypes.c_uint32),
                ('szExeFile', ctypes.c_wchar * 260)]


def rect_tuple(rect):
    return (rect.left, rect.top, rect.right, rect.bottom)


class Win32:
    CLASS = 'TalkDesktopPetWindow'

    def __init__(self):
        self.user32 = wv2.windll('user32', use_last_error=True)
        self.kernel32 = wv2.windll('kernel32', use_last_error=True)
        self.gdi32 = wv2.windll('gdi32', use_last_error=True)
        self.shcore = wv2.windll('shcore', use_last_error=True)
        self.ole32 = wv2.windll('ole32', use_last_error=True)
        self._declare()
        self._wndproc = None
        self._handler = None

    def _declare(self):
        u, k, g = self.user32, self.kernel32, self.gdi32
        sig = {
            (u, 'SetProcessDpiAwarenessContext'): (c_int, [c_void_p]),
            (u, 'RegisterClassExW'): (ctypes.c_uint16, [POINTER(WNDCLASSEXW)]),
            (u, 'CreateWindowExW'): (c_void_p, [ctypes.c_uint32, c_wchar_p, c_wchar_p, ctypes.c_uint32, c_int, c_int, c_int, c_int, c_void_p, c_void_p, c_void_p, c_void_p]),
            (u, 'DefWindowProcW'): (LRESULT, [c_void_p, c_uint, WPARAM, LPARAM]),
            (u, 'DestroyWindow'): (c_int, [c_void_p]),
            (u, 'ShowWindow'): (c_int, [c_void_p, c_int]),
            (u, 'SetWindowPos'): (c_int, [c_void_p, c_void_p, c_int, c_int, c_int, c_int, c_uint]),
            (u, 'GetWindowRect'): (c_int, [c_void_p, POINTER(wv2.RECT)]),
            (u, 'GetWindowLongPtrW'): (ctypes.c_ssize_t, [c_void_p, c_int]),
            (u, 'SetWindowLongPtrW'): (ctypes.c_ssize_t, [c_void_p, c_int, ctypes.c_ssize_t]),
            (u, 'SetWindowRgn'): (c_int, [c_void_p, c_void_p, c_int]),
            (u, 'GetCursorPos'): (c_int, [POINTER(POINT)]),
            (u, 'GetAsyncKeyState'): (ctypes.c_short, [c_int]),
            (u, 'GetSystemMetrics'): (c_int, [c_int]),
            (u, 'SetTimer'): (ctypes.c_size_t, [c_void_p, ctypes.c_size_t, c_uint, c_void_p]),
            (u, 'KillTimer'): (c_int, [c_void_p, ctypes.c_size_t]),
            (u, 'EnumDisplayMonitors'): (c_int, [c_void_p, c_void_p, MONITORENUMPROC, LPARAM]),
            (u, 'GetMonitorInfoW'): (c_int, [c_void_p, POINTER(MONITORINFO)]),
            (u, 'MonitorFromPoint'): (c_void_p, [POINT, ctypes.c_uint32]),
            (u, 'GetDpiForWindow'): (c_uint, [c_void_p]),
            (u, 'SystemParametersInfoW'): (c_int, [c_uint, c_uint, c_void_p, c_uint]),
            (u, 'SetForegroundWindow'): (c_int, [c_void_p]),
            (u, 'IsIconic'): (c_int, [c_void_p]),
            (u, 'IsWindowVisible'): (c_int, [c_void_p]),
            (u, 'GetWindow'): (c_void_p, [c_void_p, c_uint]),
            (u, 'GetWindowThreadProcessId'): (ctypes.c_uint32, [c_void_p, POINTER(ctypes.c_uint32)]),
            (u, 'EnumWindows'): (c_int, [WNDENUMPROC, LPARAM]),
            (u, 'PostMessageW'): (c_int, [c_void_p, c_uint, WPARAM, LPARAM]),
            (u, 'PostQuitMessage'): (None, [c_int]),
            (u, 'PeekMessageW'): (c_int, [POINTER(MSG), c_void_p, c_uint, c_uint, c_uint]),
            (u, 'TranslateMessage'): (c_int, [POINTER(MSG)]),
            (u, 'DispatchMessageW'): (LRESULT, [POINTER(MSG)]),
            (u, 'MsgWaitForMultipleObjects'): (ctypes.c_uint32, [ctypes.c_uint32, POINTER(c_void_p), c_int, ctypes.c_uint32, ctypes.c_uint32]),
            (k, 'GetModuleHandleW'): (c_void_p, [c_wchar_p]),
            (k, 'CreateToolhelp32Snapshot'): (c_void_p, [ctypes.c_uint32, ctypes.c_uint32]),
            (k, 'Process32FirstW'): (c_int, [c_void_p, POINTER(PROCESSENTRY32W)]),
            (k, 'Process32NextW'): (c_int, [c_void_p, POINTER(PROCESSENTRY32W)]),
            (k, 'OpenProcess'): (c_void_p, [ctypes.c_uint32, c_int, ctypes.c_uint32]),
            (k, 'QueryFullProcessImageNameW'): (c_int, [c_void_p, ctypes.c_uint32, c_wchar_p, POINTER(ctypes.c_uint32)]),
            (k, 'CloseHandle'): (c_int, [c_void_p]),
            (g, 'CreateRectRgn'): (c_void_p, [c_int, c_int, c_int, c_int]),
            (g, 'CombineRgn'): (c_int, [c_void_p, c_void_p, c_void_p, c_int]),
            (g, 'DeleteObject'): (c_int, [c_void_p]),
            (self.shcore, 'GetDpiForMonitor'): (c_long, [c_void_p, c_int, POINTER(c_uint), POINTER(c_uint)]),
            (self.ole32, 'CoInitializeEx'): (c_long, [c_void_p, ctypes.c_uint32]),
        }
        for (dll, name), (restype, argtypes) in sig.items():
            function = getattr(dll, name)
            function.restype, function.argtypes = restype, argtypes

    # ── process setup ──
    def init_process(self):
        """Per-monitor-DPI v2 before any window; the UI thread is an STA (WebView2 requires it)."""
        if not self.user32.SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2):
            raise OSError(ctypes.get_last_error(), 'SetProcessDpiAwarenessContext failed')
        self.ole32.CoInitializeEx(None, COINIT_APARTMENTTHREADED)

    def register_class(self, handler):
        """One window class (no background brush) whose messages go to handler(hwnd, msg, wparam, lparam) -> int|None."""
        self._handler = handler
        def proc(hwnd, msg, wparam, lparam):
            try:
                result = handler(hwnd, msg, wparam, lparam)
            except Exception as error:
                import sys
                print(f'talk-desktop helper: window message {msg:#x}: {type(error).__name__}: {error}', file=sys.stderr)
                result = None
            return self.user32.DefWindowProcW(hwnd, msg, wparam, lparam) if result is None else result
        self._wndproc = WNDPROC(proc)
        cls = WNDCLASSEXW(cbSize=sizeof(WNDCLASSEXW), lpfnWndProc=self._wndproc, hInstance=self.kernel32.GetModuleHandleW(None),
                          lpszClassName=self.CLASS, hbrBackground=None)
        if not self.user32.RegisterClassExW(byref(cls)):
            raise OSError(ctypes.get_last_error(), 'RegisterClassExW failed')

    # ── windows ──
    def create_window(self, x, y, width, height):
        hwnd = self.user32.CreateWindowExW(EX_STYLE, self.CLASS, 'talk-desktop pet', WS_POPUP, x, y, width, height,
                                           None, None, self.kernel32.GetModuleHandleW(None), None)
        if not hwnd:
            raise OSError(ctypes.get_last_error(), 'CreateWindowExW failed')
        return hwnd

    def destroy(self, hwnd):
        self.user32.DestroyWindow(hwnd)

    def show(self, hwnd, visible):
        self.user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE if visible else SW_HIDE)

    def move(self, hwnd, x, y, width=None, height=None):
        flags = SWP_NOACTIVATE | (SWP_NOSIZE if width is None else 0)
        self.user32.SetWindowPos(hwnd, c_void_p(HWND_TOPMOST), x, y, width or 0, height or 0, flags)

    def window_rect(self, hwnd):
        rect = wv2.RECT()
        self.user32.GetWindowRect(hwnd, byref(rect))
        return rect_tuple(rect)

    def ex_style(self, hwnd):
        return self.user32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)

    def set_ex_style(self, hwnd, style):
        self.user32.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style)
        self.user32.SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED)

    def set_region(self, hwnd, rects):
        """SetWindowRgn of the union of (left, top, width, height) device-px rectangles (window-relative)."""
        region = self.gdi32.CreateRectRgn(0, 0, 0, 0)
        for left, top, width, height in rects:
            part = self.gdi32.CreateRectRgn(left, top, left + width, top + height)
            self.gdi32.CombineRgn(region, region, part, RGN_OR)
            self.gdi32.DeleteObject(part)
        if not self.user32.SetWindowRgn(hwnd, region, 1):
            self.gdi32.DeleteObject(region)  # on success the system owns the region

    def clear_region(self, hwnd):
        self.user32.SetWindowRgn(hwnd, None, 1)

    def suggested_rect(self, lparam):
        """WM_DPICHANGED's suggested window rectangle (lParam points at a RECT)."""
        return rect_tuple(wv2.RECT.from_address(lparam))

    def dpi_scale(self, hwnd):
        return (self.user32.GetDpiForWindow(hwnd) or 96) / 96

    def dpi_scale_at(self, x, y):
        monitor = self.user32.MonitorFromPoint(POINT(x, y), MONITOR_DEFAULTTONEAREST)
        dpi_x, dpi_y = c_uint(96), c_uint(96)
        if self.shcore.GetDpiForMonitor(monitor, 0, byref(dpi_x), byref(dpi_y)) < 0:
            return 1.0
        return dpi_x.value / 96

    # ── input ──
    def cursor(self):
        point = POINT()
        self.user32.GetCursorPos(byref(point))
        return (point.x, point.y)

    def primary_button_down(self):
        key = VK_RBUTTON if self.user32.GetSystemMetrics(SM_SWAPBUTTON) else VK_LBUTTON
        return bool(self.user32.GetAsyncKeyState(key) & 0x8000)

    def set_timer(self, hwnd, ident, ms):
        self.user32.SetTimer(hwnd, ident, ms, None)

    def kill_timer(self, hwnd, ident):
        self.user32.KillTimer(hwnd, ident)

    def foreground(self, hwnd):
        if self.user32.IsIconic(hwnd):
            self.user32.ShowWindow(hwnd, SW_RESTORE)
        return bool(self.user32.SetForegroundWindow(hwnd))

    # ── monitors ──
    def monitors(self):
        """[(monitor rect, work rect, primary)] in device px."""
        found = []
        def each(handle, _dc, _rect, _data):
            info = MONITORINFO(cbSize=sizeof(MONITORINFO))
            if self.user32.GetMonitorInfoW(handle, byref(info)):
                found.append((rect_tuple(info.rcMonitor), rect_tuple(info.rcWork), bool(info.dwFlags & MONITORINFOF_PRIMARY)))
            return 1
        self.user32.EnumDisplayMonitors(None, None, MONITORENUMPROC(each), 0)
        return found

    # ── processes and top-level windows (reveal owner) ──
    def processes(self):
        """{pid: (parent pid, image leaf)} from a Toolhelp snapshot."""
        snapshot = self.kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snapshot or snapshot == INVALID_HANDLE_VALUE:
            return {}
        table = {}
        try:
            entry = PROCESSENTRY32W(dwSize=sizeof(PROCESSENTRY32W))
            ok = self.kernel32.Process32FirstW(snapshot, byref(entry))
            while ok:
                table[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile)
                ok = self.kernel32.Process32NextW(snapshot, byref(entry))
        finally:
            self.kernel32.CloseHandle(snapshot)
        return table

    def image_leaf(self, pid):
        """The process's full image path leaf (QueryFullProcessImageNameW), '' when unknown."""
        handle = self.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        if not handle:
            return ''
        try:
            buffer = ctypes.create_unicode_buffer(1024); size = ctypes.c_uint32(1024)
            if not self.kernel32.QueryFullProcessImageNameW(handle, 0, buffer, byref(size)):
                return ''
            return os.path.basename(buffer.value.replace('\\', '/'))
        finally:
            self.kernel32.CloseHandle(handle)

    def top_windows(self):
        found = []
        def each(hwnd, _data):
            pid = ctypes.c_uint32()
            self.user32.GetWindowThreadProcessId(hwnd, byref(pid))
            found.append({'hwnd': hwnd, 'pid': pid.value, 'visible': bool(self.user32.IsWindowVisible(hwnd)),
                          'owner': self.user32.GetWindow(hwnd, GW_OWNER) or 0})
            return 1
        self.user32.EnumWindows(WNDENUMPROC(each), 0)
        return found

    def parent_pid(self):
        return os.getppid()

    def open_process(self, pid):
        """A SYNCHRONIZE handle on `pid` (held: the pid cannot be reused while we hold it); None if gone."""
        return self.kernel32.OpenProcess(SYNCHRONIZE, 0, pid) or None

    # ── message loop ──
    def post(self, hwnd, msg):
        return bool(self.user32.PostMessageW(hwnd, msg, 0, 0))

    def quit(self):
        self.user32.PostQuitMessage(0)

    def run(self, wait_handle=None):
        """Pump messages until WM_QUIT; also return when `wait_handle` (the backend process) is signalled."""
        msg = MSG()
        handles = (c_void_p * 1)(wait_handle) if wait_handle else None
        while True:
            if handles is not None:
                if self.user32.MsgWaitForMultipleObjects(1, handles, 0, INFINITE, QS_ALLINPUT) == WAIT_OBJECT_0:
                    return 'owner-exited'
            while self.user32.PeekMessageW(byref(msg), None, 0, 0, PM_REMOVE):
                if msg.message == WM_QUIT:
                    return 'quit'
                self.user32.TranslateMessage(byref(msg))
                self.user32.DispatchMessageW(byref(msg))
            if handles is None:
                # No owner handle: block in the same call with no objects (QS_ALLINPUT only).
                self.user32.MsgWaitForMultipleObjects(0, None, 0, INFINITE, QS_ALLINPUT)
