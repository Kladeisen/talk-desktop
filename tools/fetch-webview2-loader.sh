#!/usr/bin/env bash
# Reproduce the vendored WebView2Loader.dll files from Microsoft's NuGet package, checking every hash.
#
#   tools/fetch-webview2-loader.sh <version> [--dest DIR] [--keep DIR]
#
# Downloads https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/<version> (nothing else),
# checks the .nupkg's sha256 against the pin below, and writes build/native/{x64,arm64}/WebView2Loader.dll
# to DIR/{x64,arm64}/ (default companion/win), each checked against its pinned sha256. Exits 1 on any
# mismatch, an unknown version or a download failure, and leaves DIR untouched then.
# --keep DIR also keeps the package's include/WebView2.h, LICENSE.txt and NOTICE.txt there, so
#   python3 -I tools/gen-wv2-vtables.py DIR/WebView2.h <version> /tmp/wv2_vtables.json
# can be diffed against companion/win/wv2_vtables.json. Neither the .nupkg nor the header is committed.
# Pins live here and in companion/win/THIRD_PARTY.md (tests/test_win_wv2.py checks they agree).
set -euo pipefail
cd "$(dirname "$0")/.." || exit 2

version="${1:-}"; shift || true
dest="companion/win"; keep=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest) dest="$2"; shift 2 ;;
    --keep) keep="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$version" in
  1.0.4370.26)
    nupkg_sha=1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4
    x64_sha=37996d81f0f3a13e93549f74f722fce25d70b00e93e4a470c34b75d7231bfd1d
    arm64_sha=048df2f5366a771b8b358be6d0180b7f663f0c5fcc5ab61b5c78888e97408d13
    ;;
  *) echo "no pinned hashes for Microsoft.Web.WebView2 '$version' (pinned: 1.0.4370.26)" >&2; exit 1 ;;
esac

work="$(mktemp -d "${TMPDIR:-/tmp}/wv2-loader.XXXXXX")"
trap 'rm -rf "$work"' EXIT
url="https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/$version"
curl -fsSL --proto '=https' --tlsv1.2 -o "$work/pkg.nupkg" "$url" || { echo "download failed: $url" >&2; exit 1; }

check() {  # check <file> <sha256> <label>
  local got; got="$(sha256sum "$1" | cut -d' ' -f1)"
  if [[ "$got" != "$2" ]]; then echo "sha256 mismatch for $3: got $got, pinned $2" >&2; exit 1; fi
  echo "ok  $3  $got"
}
check "$work/pkg.nupkg" "$nupkg_sha" "Microsoft.Web.WebView2.$version.nupkg"

# The nupkg is a zip; extract only the members needed, with the interpreter isolated (-I) and run
# from outside the download folder.
python3 -I - "$work/pkg.nupkg" "$work/x" <<'PY'
import sys, zipfile
names = ['build/native/x64/WebView2Loader.dll', 'build/native/arm64/WebView2Loader.dll',
         'build/native/include/WebView2.h', 'LICENSE.txt', 'NOTICE.txt']
with zipfile.ZipFile(sys.argv[1]) as z:
    for name in names:
        z.extract(name, sys.argv[2])
PY
check "$work/x/build/native/x64/WebView2Loader.dll" "$x64_sha" "x64/WebView2Loader.dll"
check "$work/x/build/native/arm64/WebView2Loader.dll" "$arm64_sha" "arm64/WebView2Loader.dll"

for arch in x64 arm64; do
  mkdir -p "$dest/$arch"
  cp "$work/x/build/native/$arch/WebView2Loader.dll" "$dest/$arch/WebView2Loader.dll"
done
echo "wrote $dest/x64/WebView2Loader.dll and $dest/arm64/WebView2Loader.dll"
if [[ -n "$keep" ]]; then
  mkdir -p "$keep"
  cp "$work/x/build/native/include/WebView2.h" "$work/x/LICENSE.txt" "$work/x/NOTICE.txt" "$keep/"
  echo "kept WebView2.h, LICENSE.txt, NOTICE.txt in $keep"
fi
