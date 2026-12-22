# Third-party software

Stayember's own code is under the licence in [LICENSE](LICENSE). It uses the software below, which keeps its own licences.

## Included in this repository

| What | Where | Licence |
| --- | --- | --- |
| marked | `public/vendor/marked.esm.js` | MIT, full text in `public/vendor/marked-LICENSE.txt` |

## Downloaded when you install or use Stayember

These are not in this repository. npm, Stayember's installer or Stayember itself downloads them to your computer from their own publishers.

- **ffmpeg** (through `ffmpeg-static`): GPL-3.0-or-later. Stayember runs it as a separate program to read audio and video.
- **7-Zip** (through `7z-wasm`): LGPL with the unRAR restriction. Its RAR code may not be used to develop a RAR (WinRAR) compatible archiver.
- **libheif** (through `libheif-js`): LGPL-3.0. Reads HEIC photos.
- **Whisper** speech model, converted for `sherpa-onnx`: MIT. Downloaded the first time you attach a recording.
- **Ollama** (MIT) and the model it downloads, only if you set up the model on this computer. Each model has its own licence, shown on its page at ollama.com.
- **Claude Code**, only if you connect a Claude plan: Anthropic's own terms.

If you share a package that includes these downloads, for example a ready-made installer with `node_modules` inside, you must also meet their licences. For ffmpeg that includes offering its source code.

## npm packages

| Package | Version | Licence | Used directly |
| --- | --- | --- | --- |
| @anthropic-ai/sdk | 1.20.0 | Apache-2.0 | yes |
| @babel/runtime | 7.29.19 | MIT |  |
| @derhuerst/http-basic | 8.2.4 | MIT |  |
| @e965/xlsx | 0.20.3 | Apache-2.0 | yes |
| @kenjiuno/decompressrtf | 0.1.4 | BSD-2-Clause |  |
| @kenjiuno/msgreader | 1.29.0 | Apache-2.0 | yes |
| @napi-rs/canvas | 1.2.1 | MIT | yes |
| @napi-rs/canvas-android-arm64 | 1.2.1 | MIT |  |
| @napi-rs/canvas-darwin-arm64 | 1.2.1 | MIT |  |
| @napi-rs/canvas-darwin-x64 | 1.2.1 | MIT |  |
| @napi-rs/canvas-linux-arm-gnueabihf | 1.2.1 | MIT |  |
| @napi-rs/canvas-linux-arm64-gnu | 1.2.1 | MIT |  |
| @napi-rs/canvas-linux-arm64-musl | 1.2.1 | MIT |  |
| @napi-rs/canvas-linux-riscv64-gnu | 1.2.1 | MIT |  |
| @napi-rs/canvas-linux-x64-gnu | 1.2.1 | MIT |  |
| @napi-rs/canvas-linux-x64-musl | 1.2.1 | MIT |  |
| @napi-rs/canvas-win32-arm64-msvc | 1.2.1 | MIT |  |
| @napi-rs/canvas-win32-x64-msvc | 1.2.1 | MIT |  |
| @opentelemetry/api | 1.10.0 | Apache-2.0 |  |
| @stablelib/base64 | 1.0.1 | MIT |  |
| @tesseract.js-data/eng | 1.0.0 | MIT | yes |
| @tesseract.js-data/hin | 1.0.0 | MIT | yes |
| @types/node | 10.17.60 | MIT |  |
| 7z-wasm | 1.2.0 | LGPL-2.1-or-later with the unRAR restriction | yes |
| agent-base | 6.0.2 | MIT |  |
| bmp-js | 0.1.0 | MIT |  |
| buffer-crc32 | 0.2.13 | MIT |  |
| buffer-from | 1.1.2 | MIT |  |
| caseless | 0.12.0 | Apache-2.0 |  |
| concat-stream | 2.0.0 | MIT |  |
| debug | 4.4.3 | MIT |  |
| env-paths | 2.2.1 | MIT |  |
| fast-sha256 | 1.3.0 | Unlicense |  |
| fd-slicer | 1.1.0 | MIT |  |
| ffmpeg-static | 5.3.0 | GPL-3.0-or-later | yes |
| fzstd | 0.1.1 | MIT |  |
| heic-decode | 2.1.0 | ISC | yes |
| http-response-object | 3.0.2 | MIT |  |
| https-proxy-agent | 5.0.1 | MIT |  |
| hyparquet | 1.35.3 | MIT | yes |
| hyparquet-compressors | 1.1.5 | MIT | yes |
| hysnappy | 1.1.1 | MIT |  |
| iconv-lite | 0.6.3 | MIT |  |
| idb-keyval | 6.3.0 | Apache-2.0 |  |
| inherits | 2.0.4 | ISC |  |
| is-url | 1.2.4 | MIT |  |
| json-schema-to-ts | 3.1.1 | MIT |  |
| libheif-js | 1.23.7 | LGPL-3.0 |  |
| ms | 2.1.3 | MIT |  |
| node-fetch | 2.7.0 | MIT |  |
| opencollective-postinstall | 2.0.3 | MIT |  |
| pako | 1.0.11 | (MIT AND Zlib) |  |
| parse-cache-control | 1.0.1 | BSD-3-Clause |  |
| pdfjs-dist | 6.5.438 | Apache-2.0 | yes |
| pend | 1.2.0 | MIT |  |
| postal-mime | 4.2.2 | MIT-0 | yes |
| progress | 2.0.3 | MIT |  |
| readable-stream | 3.6.2 | MIT |  |
| readline-sync | 1.4.10 | MIT |  |
| regenerator-runtime | 0.13.11 | MIT |  |
| safe-buffer | 5.2.1 | MIT |  |
| safer-buffer | 2.1.2 | MIT |  |
| saxes | 5.0.1 | ISC |  |
| sherpa-onnx-darwin-arm64 | 2.0.4 | Apache-2.0 |  |
| sherpa-onnx-darwin-x64 | 2.0.4 | Apache-2.0 |  |
| sherpa-onnx-linux-arm64 | 2.0.4 | Apache-2.0 |  |
| sherpa-onnx-linux-x64 | 2.0.4 | Apache-2.0 |  |
| sherpa-onnx-node | 2.0.4 | Apache-2.0 | yes |
| sherpa-onnx-win-arm64 | 2.0.4 | Apache-2.0 |  |
| sherpa-onnx-win-ia32 | 2.0.4 | Apache-2.0 |  |
| sherpa-onnx-win-x64 | 2.0.4 | Apache-2.0 |  |
| standardwebhooks | 1.3.0 | MIT |  |
| string_decoder | 1.4.0 | MIT |  |
| tesseract.js | 7.0.0 | Apache-2.0 | yes |
| tesseract.js-core | 7.0.0 | Apache-2.0 |  |
| tr46 | 0.0.3 | MIT |  |
| ts-algebra | 2.0.0 | MIT |  |
| typedarray | 0.0.6 | MIT |  |
| utif2 | 4.1.0 | MIT | yes |
| util-deprecate | 1.0.2 | MIT |  |
| wasm-feature-detect | 1.10.1 | Apache-2.0 |  |
| webidl-conversions | 3.0.1 | BSD-2-Clause |  |
| whatwg-url | 5.0.0 | MIT |  |
| word-extractor | 1.0.4 | MIT | yes |
| xmlchars | 2.2.0 | MIT |  |
| yauzl | 2.10.0 | MIT |  |
| zlibjs | 0.3.1 | MIT |  |
