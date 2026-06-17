# VPCC WASM Artifacts

Browser URLs: `/static/lib/vpcc/...` (rollup copies `static/lib` → `dist/static/lib`).

## Soft-decode (existing)

- `pcc-app-decoder-wasm.js` / `.wasm`

Built via `npm run build:vpcc:wasm` from the TMC2 tree.

## GS4 hard-decode (uploaded sequence + file-handler)

These four files are **committed** in this directory so a fresh clone of
SuperSplat-Integration works without a sibling TMC2 repo:

- `gs4-reconstruction-wasm.js` / `.wasm`
- `vpcc-sequence-parser-wasm.js` / `.wasm`

### Fresh clone (no TMC2 required)

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run gs4:dev
```

Open `http://localhost:3000/?gs4EnableUploadedSequenceFileHandler=1` and import
`sequence.bin`.

Headless validation:

```powershell
node scripts/run-gs4-file-handler-uploaded-sequence-browser.mjs
```

### After rebuilding TMC2 WASM

Copy latest artifacts from TMC2 `bin/` into this folder:

```powershell
npm run sync:gs4-wasm
```

Optional env override:

```powershell
$env:TMC2_BIN_DIR = "D:\path\to\mpeg-pcc-tmc2\bin"
npm run sync:gs4-wasm
```

`gs4:dev:fresh` runs sync with `--optional`: syncs when TMC2 exists, otherwise
uses committed static files.

Query overrides (`wasmJsUrl`, `parserWasmJsUrl`, etc.) still work when present.
