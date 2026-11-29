"""talk-desktop Windows desktop-pet helper (started by dashboard/companion_broker.py on win32).

The broker runs `python -I helper.py --check` before a launch: it loads the vendored
WebView2Loader.dll, confirms the per-monitor-DPI and DWM entry points, prints `WebView2 <version>`
and exits 0; otherwise it prints one line saying why and exits 1, and the in-app pets stay.

The window host itself is not built yet: without --check this exits 2, so a launch fails cleanly
(the broker sees the exit before /ready) and the in-app pets stay.
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))  # -I leaves the script's folder off sys.path; only our own modules live here

import wv2  # noqa: E402

NOT_BUILT = 2


def check(out=sys.stdout):
    """0 and `WebView2 <version>` when this machine can host the pet windows, else 1 and the reason."""
    def fail(reason):
        print(reason, file=out)
        return 1
    try:
        path = wv2.loader_path()
        if path is None:
            return fail('No WebView2Loader.dll for this processor architecture')
        loader = wv2.load_loader(path)
    except wv2.WindowsOnly as error:
        return fail(f'Not Windows: {error}')
    except OSError as error:
        return fail(f'WebView2Loader.dll will not load: {error}')
    try:
        getattr(wv2.windll('user32'), 'SetProcessDpiAwarenessContext')
    except (OSError, AttributeError):
        return fail('user32.SetProcessDpiAwarenessContext is missing (Windows 10 1703 or later needed)')
    try:
        getattr(wv2.windll('dwmapi'), 'DwmGetWindowAttribute')
    except (OSError, AttributeError):
        return fail('dwmapi is missing')
    try:
        version = wv2.browser_version(loader)
    except (OSError, AttributeError) as error:
        return fail(f'WebView2 runtime query failed: {error}')
    if not version:
        return fail('Microsoft Edge WebView2 Runtime is not installed')
    print(f'WebView2 {version}', file=out)
    return 0


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv == ['--check']:
        return check()
    print('talk-desktop Windows helper: window host not built yet', file=sys.stderr)
    return NOT_BUILT


if __name__ == '__main__':
    sys.exit(main())
