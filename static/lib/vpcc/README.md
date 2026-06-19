# VPCC / GS4 Browser WASM Artifacts

Browser URLs: `/static/lib/vpcc/...` (Rollup copies `static/lib` to
`dist/static/lib` during `npm run build`).

## Runtime WASM Artifacts

This directory contains the static browser runtime artifacts needed by the
GS4/V-PCC uploaded sequence path:

- `gs4-reconstruction-wasm.js`
- `gs4-reconstruction-wasm.wasm`
- `vpcc-sequence-parser-wasm.js`
- `vpcc-sequence-parser-wasm.wasm`

These files are committed so a fresh clone of SuperSplat-Integration can build
and run the browser decoder without a local TMC2 checkout. TMC2 is only needed
when rebuilding or resyncing these WASM artifacts.

The existing soft-decode artifacts are also kept here:

- `pcc-app-decoder-wasm.js`
- `pcc-app-decoder-wasm.wasm`

## Default-On Uploaded Sequence File Handler

The GS4 uploaded sequence file-handler is enabled by default. Start the dev
server and open the normal localhost URL:

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run gs4:dev
```

Then open:

```text
http://localhost:<PORT>
```

You can drag a GS4/V-PCC `sequence.bin` directly into SuperSplat. The older
compatibility flag still works, but is no longer required:

```text
?gs4EnableUploadedSequenceFileHandler=1
```

To disable the GS4 uploaded sequence file-handler and use the fallback path:

```text
?gs4DisableUploadedSequenceFileHandler=1
```

or:

```text
?gs4DisableUploadedSequenceFileHandler=true
```

If both enable and disable flags are present, disable takes priority.

## WASM URL Overrides

Normal browser runs do not need WASM URL parameters. The default same-origin
URLs are:

```text
/static/lib/vpcc/gs4-reconstruction-wasm.js
/static/lib/vpcc/gs4-reconstruction-wasm.wasm
/static/lib/vpcc/vpcc-sequence-parser-wasm.js
/static/lib/vpcc/vpcc-sequence-parser-wasm.wasm
```

These query parameters are still available for debugging or custom hosting:

```text
wasmJsUrl
wasmWasmUrl
parserWasmJsUrl
parserWasmWasmUrl
```

## Browser-Compatible cols8 Layout

The older GS4 packing layout:

```text
packedMapColumnsCount : 4,4
packed_1 = 4096 x 9984
```

has failed on some Chrome / WebCodecs / GPU / HEVC paths with errors such as:

```text
No codec candidate decoded packed_1
```

The recommended browser-compatible layout is:

```text
packedMapColumnsCount : 4,8
```

which produces:

```text
geometry = 1024 x 2496
packed_0 = 4096 x 2496
packed_1 = 8192 x 4992
```

This is a layout-only change:

- It does not reduce SH dimensionality.
- It does not change quantization.
- It does not change GS4 reconstruction math.
- It does not change directProps.
- It only rearranges the same SH maps spatially into a wider, shorter packed
  video.

## Headless Validation

Use the cols8 `sequence.bin` and the file-handler runner to validate the
default-on path:

```powershell
$env:GS4_SEQUENCE_FILE="D:\Internship\VPCC\Result\bartender_semitracked\test8bit3_test\sequence.bin"
node scripts/run-gs4-file-handler-uploaded-sequence-browser.mjs
```

Expected result:

```text
ok: true
pageUrl has no ?gs4EnableUploadedSequenceFileHandler=1
fileHandlerUsed: true
handled: true
parserOk: true
detectedAsGs4Sequence: true
packed_1: 8192 x 4992
splatCount: 784455
propertyCount: 59
propertySource: directProps
frame 0/1/2/1 ok
```

## After Rebuilding TMC2 WASM

Copy latest artifacts from TMC2 `bin/` into this folder:

```powershell
npm run sync:gs4-wasm
```

Optional env override:

```powershell
$env:TMC2_BIN_DIR = "D:\path\to\mpeg-pcc-tmc2\bin"
npm run sync:gs4-wasm
```

`gs4:dev:fresh` runs sync with `--optional`: it syncs when TMC2 exists, otherwise
uses the committed static files.
