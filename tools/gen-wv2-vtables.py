#!/usr/bin/env python3
"""Generate companion/win/wv2_vtables.json from the WebView2 SDK header.

Usage: python3 -I tools/gen-wv2-vtables.py <WebView2.h> <package version> [out.json]

The header is build/native/include/WebView2.h from the Microsoft.Web.WebView2 NuGet package that
tools/fetch-webview2-loader.sh pins (`--keep DIR` keeps it). MIDL writes a C vtable struct for every
interface (`typedef struct <Name>Vtbl { ... } <Name>Vtbl;`) whose function pointers are in slot
order, inherited IUnknown and parent-interface slots included; this reads exactly those, so
companion/win/wv2.py never carries a hand-typed slot number. Stdlib only; the output is
deterministic (re-run and diff to review).
"""
import hashlib
import json
import re
import sys
from pathlib import Path

PACKAGE = 'Microsoft.Web.WebView2'

# Only what companion/win/wv2.py binds (the window host's needs). Keep in sync with wv2.INTERFACES.
INTERFACES = (
    'ICoreWebView2Environment',
    'ICoreWebView2Controller',
    'ICoreWebView2Controller2',   # DefaultBackgroundColor
    'ICoreWebView2Controller3',   # RasterizationScale, ShouldDetectMonitorScaleChanges, RasterizationScaleChanged
    'ICoreWebView2',
    'ICoreWebView2Settings',
    'ICoreWebView2Settings3',     # AreBrowserAcceleratorKeysEnabled
    'ICoreWebView2WebMessageReceivedEventArgs',
    'ICoreWebView2NavigationStartingEventArgs',
    'ICoreWebView2NewWindowRequestedEventArgs',
    'ICoreWebView2PermissionRequestedEventArgs',
    'ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler',
    'ICoreWebView2CreateCoreWebView2ControllerCompletedHandler',
    'ICoreWebView2WebMessageReceivedEventHandler',
    'ICoreWebView2NavigationStartingEventHandler',
    'ICoreWebView2NewWindowRequestedEventHandler',
    'ICoreWebView2PermissionRequestedEventHandler',
    'ICoreWebView2ExecuteScriptCompletedHandler',
    'ICoreWebView2RasterizationScaleChangedEventHandler',
    'ICoreWebView2ZoomFactorChangedEventHandler',
)

COMMENT = re.compile(r'/\*.*?\*/', re.S)
METHOD = re.compile(r'\(\s*STDMETHODCALLTYPE\s*\*\s*(\w+)\s*\)\s*\((.*?)\)\s*;', re.S)
IID = re.compile(r'const IID IID_(\w+) = \{(0x[0-9a-fA-F]+),(0x[0-9a-fA-F]+),(0x[0-9a-fA-F]+),\{((?:0x[0-9a-fA-F]+,?){8})\}\};')


def guid(parts):
    d1, d2, d3, rest = parts
    b = [int(x, 16) for x in rest.split(',')]
    return f'{int(d1, 16):08x}-{int(d2, 16):04x}-{int(d3, 16):04x}-{b[0]:02x}{b[1]:02x}-' + ''.join(f'{x:02x}' for x in b[2:])


def param_type(param):
    """'_In_  LPCWSTR javaScript' -> 'LPCWSTR'; 'ICoreWebView2 **webView' -> 'ICoreWebView2 **'."""
    param = re.sub(r'\b_[A-Za-z]\w*_(?:\([^)]*\))?', ' ', param)  # SAL annotations
    param = re.sub(r'\s+', ' ', param).strip()
    match = re.fullmatch(r'(.*?)\s*(\**)\s*(\w+)', param)
    if not match:
        raise SystemExit(f'cannot parse parameter {param!r}')
    return f'{match.group(1)} {match.group(2)}'.strip()


def parse(text):
    text = text.replace('\r\n', '\n')
    iids = {m.group(1): guid(m.groups()[1:]) for m in IID.finditer(text)}
    midl = {name: uuid.lower() for uuid, name in re.findall(r'MIDL_INTERFACE\("([0-9a-fA-F-]+)"\)\s*\n\s*(\w+)\s*:', text)}
    out = {}
    for name in INTERFACES:
        body = re.search(r'typedef struct %sVtbl\s*\{(.*?)\}\s*%sVtbl;' % (name, name), text, re.S)
        if not body:
            raise SystemExit(f'{name}: no C vtable in the header')
        methods = []
        for method, params in METHOD.findall(COMMENT.sub('', body.group(1))):
            args = [p.strip() for p in params.split(',')]
            if not args or not re.search(r'\b%s\s*\*\s*This$' % name, args[0]):
                raise SystemExit(f'{name}.{method}: first parameter is not This')
            methods.append([method, [param_type(a) for a in args[1:]]])
        if [m[0] for m in methods[:3]] != ['QueryInterface', 'AddRef', 'Release']:
            raise SystemExit(f'{name}: IUnknown does not occupy slots 0-2')
        if name not in iids or midl.get(name) != iids[name]:
            raise SystemExit(f'{name}: IID missing or inconsistent ({iids.get(name)} vs {midl.get(name)})')
        out[name] = {'iid': iids[name], 'methods': methods}
    return out


def main(argv):
    if len(argv) not in (3, 4):
        raise SystemExit(__doc__)
    header, version = Path(argv[1]), argv[2]
    raw = header.read_bytes()
    data = {
        'package': PACKAGE, 'version': version, 'header': 'build/native/include/WebView2.h',
        'header_sha256': hashlib.sha256(raw).hexdigest(),
        'generator': 'tools/gen-wv2-vtables.py',
        'interfaces': parse(raw.decode('utf-8', 'replace')),
    }
    out = Path(argv[3]) if len(argv) == 4 else Path(__file__).resolve().parent.parent/'companion'/'win'/'wv2_vtables.json'
    out.write_text(json.dumps(data, indent=1, sort_keys=True) + '\n')
    print(f'{out}: {len(data["interfaces"])} interfaces from {PACKAGE} {version}')


if __name__ == '__main__':
    main(sys.argv)
