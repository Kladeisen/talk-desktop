# Third-party files in companion/win/

## WebView2Loader.dll (Microsoft WebView2 SDK)

| | |
|---|---|
| Package | `Microsoft.Web.WebView2` (NuGet), version **1.0.4370.26** (latest stable 1.0.x on 2026-11-29, published 2026-11-21) |
| Source | https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/1.0.4370.26 |
| nupkg sha256 | `1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4` |
| Licence | BSD-3-Clause (the package's `LICENSE.txt`, below) |

| File in this repo | From the package | Size (bytes) | sha256 |
|---|---|---|---|
| `x64/WebView2Loader.dll` | `build/native/x64/WebView2Loader.dll` | 195424 | `37996d81f0f3a13e93549f74f722fce25d70b00e93e4a470c34b75d7231bfd1d` |
| `arm64/WebView2Loader.dll` | `build/native/arm64/WebView2Loader.dll` | 180064 | `048df2f5366a771b8b358be6d0180b7f663f0c5fcc5ab61b5c78888e97408d13` |

`wv2_vtables.json` is generated from the same package's `build/native/include/WebView2.h`
(sha256 recorded in the JSON) by `tools/gen-wv2-vtables.py`. Neither the nupkg nor the header is
committed.

Reproduce and check: `bash tools/fetch-webview2-loader.sh 1.0.4370.26 --dest /tmp/wv2 --keep /tmp/wv2`
(fails on any hash mismatch), then `cmp` both DLLs and diff the output of
`python3 -I tools/gen-wv2-vtables.py /tmp/wv2/WebView2.h 1.0.4370.26 /tmp/wv2/wv2_vtables.json`
against `wv2_vtables.json`.

Authenticode: both DLLs carry an embedded signature (PE security directory present, 10080 bytes;
the certificate blob names Microsoft Corporation / Microsoft Code Signing PCA 2024 / Microsoft Root
Certificate Authority 2010). The signature was **not verified** on Linux (no `osslsigncode`); check
on Windows with `Get-AuthenticodeSignature`.

To update: pick the new version, add its four hashes to `tools/fetch-webview2-loader.sh`, run it,
regenerate `wv2_vtables.json`, and update this file (the tests compare these hashes with the DLL
bytes and the script's pins).

### LICENSE.txt (from the package)

```
Copyright (C) Microsoft Corporation. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * The name of Microsoft Corporation, or the names of its contributors
may not be used to endorse or promote products derived from this
software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
