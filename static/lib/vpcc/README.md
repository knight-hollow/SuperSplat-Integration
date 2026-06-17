# VPCC WASM Artifacts

This directory contains browser-loadable WASM artifacts served at
`/static/lib/vpcc/...` (rollup copies `static/lib` → `dist/static/lib`).

## Soft-decode (existing)

- `pcc-app-decoder-wasm.js`
- `pcc-app-decoder-wasm.wasm`

Built via `npm run build:vpcc:wasm` from the TMC2 tree.

## GS4 hard-decode (uploaded sequence + file-handler)

- `gs4-reconstruction-wasm.js` / `.wasm` — GS4 reconstruction
- `vpcc-sequence-parser-wasm.js` / `.wasm` — in-browser `sequence.bin` parser

Copy from TMC2 `bin/` into this folder:

```powershell
npm run sync:gs4-wasm
```

Then start dev (sync + watch + serve):

```powershell
npm run gs4:dev:fresh
```

Open `http://localhost:3000/?gs4EnableUploadedSequenceFileHandler=1` and import
`sequence.bin`. No separate WASM server or long URL params required unless you
override with `wasmJsUrl` / `parserWasmJsUrl` query params.
