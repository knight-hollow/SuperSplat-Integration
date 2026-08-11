# GS4 / V-PCC web demo: assets and deployment

The demo adds a sequence selector on top of the existing GS4 / V-PCC browser
pipeline. Selecting an entry fetches a hosted `.bin` and pushes it through the
normal SuperSplat import path:

```
demo selector
  -> importFileFromUrl (src/url-import.ts)
  -> events.invoke('import', [{ filename, contents: File }])
  -> file-handler (.bin/.v3c route)
  -> tryLoadGs4UploadedSequenceFile
  -> V3C parser WASM -> WebCodecs HEVC -> reconstruction WASM
  -> directProps -> GSplatData -> PlayCanvas renderer
```

No second decoder exists: the selector only resolves a URL.

## Demo entries

`src/vpcc/gs4-demo-config.ts` is the only place that describes the demo assets:
sequence ids, display names, the R01/R02 filenames and the asset base URL.

| Sequence | Rate | Filename |
| --- | --- | --- |
| anthonin_etape_affichage | R01 | `anthonin_etape_affichage_ply_r01.bin` |
| anthonin_etape_affichage | R02 | `anthonin_etape_affichage_ply_r02.bin` |
| anthonin_introduction2 | R01 | `anthonin_introduction2_ply_r01.bin` |
| anthonin_introduction2 | R02 | `anthonin_introduction2_ply_r02.bin` |
| daphne_dynamic_03 | R01 | `daphne_dynamic_03_ply_r01.bin` |
| daphne_dynamic_03 | R02 | `daphne_dynamic_03_ply_r02.bin` |

Asset base URL resolution order:

1. `?gs4DemoAssetBase=<url>` query parameter (used for local development)
2. `window.__gs4DemoAssetBaseUrl` (deployment-time override)
3. `DEFAULT_DEMO_ASSET_BASE_URL` in `src/vpcc/gs4-demo-config.ts`

Every variant URL is `<base>/<filename>`, so moving the assets to another CDN or
server only requires changing the base URL. Decoder and UI code are unaffected.

## Local development

The bitstreams are never copied into the repository. Serve them from wherever
they already are:

```powershell
# terminal 1: serve the local dataset (indexed recursively, served by basename)
npm run demo:assets -- --dir <path-to>\Result26.1

# terminal 2: development server
npm run gs4:dev
```

Then open the development URL with the asset base pointed at the asset server:

```
http://localhost:3000/?gs4DemoAssetBase=http://127.0.0.1:5174/
```

To exercise a production build the way GitHub Pages serves a project page:

```powershell
$env:BASE_HREF = "/SuperSplat-Integration/"
npm run build
npm run demo:serve -- --base /SuperSplat-Integration/
# http://127.0.0.1:5173/SuperSplat-Integration/?gs4DemoAssetBase=http://127.0.0.1:5174/
```

Automated end-to-end validation of the demo (build, sub-path hosting,
cross-origin assets, all six variants, representative frames, screenshots):

```powershell
node scripts/run-gs4-demo-browser.mjs
# subset / lifecycle:
$env:GS4_DEMO_VARIANTS = "daphne-dynamic-03:r01"
$env:GS4_DEMO_PLY_FILE = "<path-to>\some.ply"
node scripts/run-gs4-demo-browser.mjs
```

## Production assets (GitHub Release)

The six files total roughly 1.6 GB, so they must not be committed. Upload them
once as assets of a GitHub Release; Release assets are flat, which matches the
`<base>/<filename>` scheme used by the demo configuration.

1. Create a Release on `knight-hollow/SuperSplat-Integration` with tag
   `demo-assets-v1` (any tag works; it only has to match the configured base URL).
2. Attach the six `.bin` files, keeping their exact filenames:
   - `anthonin_etape_affichage_ply_r01.bin` (252,498,162 bytes)
   - `anthonin_etape_affichage_ply_r02.bin` (356,060,401 bytes)
   - `anthonin_introduction2_ply_r01.bin` (164,063,556 bytes)
   - `anthonin_introduction2_ply_r02.bin` (234,990,067 bytes)
   - `daphne_dynamic_03_ply_r01.bin` (247,513,562 bytes)
   - `daphne_dynamic_03_ply_r02.bin` (349,574,773 bytes)
3. The resulting download URLs are
   `https://github.com/<owner>/<repo>/releases/download/demo-assets-v1/<filename>`,
   which is exactly `DEFAULT_DEMO_ASSET_BASE_URL`. If you use a different owner,
   repository or tag, update that constant (or set `window.__gs4DemoAssetBaseUrl`).

Release assets have a 2 GB per-file limit, which all six files are below.

### The release cannot be fetched directly by the browser

A `github.com/.../releases/download/...` request answers `302` and redirects to
`release-assets.githubusercontent.com`, which does **not** send
`Access-Control-Allow-Origin`. The redirect target is therefore unreadable by a
page on another origin, and a demo hosted on GitHub Pages fails with
`MissingAllowOriginHeader` / `TypeError: Failed to fetch`. Requesting the asset
through `api.github.com/repos/.../releases/assets/<id>` does not help: that hop
does send CORS headers, but the redirect target still does not, and a CORS
request must pass the check on every response in the redirect chain.

`deploy/gs4-demo-cors-worker` closes that gap. It is a Cloudflare Worker that
relays exactly the six demo filenames from the release and adds the CORS headers,
including `access-control-expose-headers` for `content-length` and
`content-range`, so byte-accurate progress and range requests keep working. The
release stays the only copy of the data.

```powershell
cd deploy/gs4-demo-cors-worker
npx wrangler login
npx wrangler deploy
```

The deployed URL is what `DEFAULT_DEMO_ASSET_BASE_URL` points at; for this
repository it is `https://gs4-demo-assets.knight-hollow.workers.dev`. Any other
host that serves the six filenames with CORS (object storage with a CORS policy,
a dataset host, an institutional server) works the same way; only that constant
changes.

`GET /index.json` on the worker lists the relayed filenames, which is also what
the local asset server exposes, so the same readiness check works for both.

## GitHub Pages

`.github/workflows/pages.yml` builds the app and publishes `dist` on every push
to `gs4-web-demo`. Two repository settings have to be in place:

1. *Settings -> Pages -> Build and deployment -> Source* set to **GitHub
   Actions**, and
2. the `github-pages` environment must allow deployments from `gs4-web-demo`
   (*Settings -> Environments -> github-pages -> Deployment branches*). Enabling
   Pages seeds that list with the default branch only, so a deploy from any other
   branch is rejected with "Branch ... is not allowed to deploy to github-pages
   due to environment protection rules".

The workflow can also be started manually with *Actions -> Deploy demo to
GitHub Pages -> Run workflow*.

The service worker caches the app shell, and its cache name carries the deployed
commit (`GITHUB_SHA`), so a deploy invalidates it: a returning visitor gets the
new build after one reload instead of keeping the previously cached one.

Expected URL structure for a project page:

```
https://<owner>.github.io/<repository>/
```

Base-path handling: `src/index.html` contains `<base href="__BASE_HREF__">`,
which `rollup.config.mjs` replaces with the `BASE_HREF` environment variable. The
workflow sets `BASE_HREF=/<repository>/`. All runtime assets resolve relative to
that base:

- bundles, CSS, manifest, service worker: `./` relative in `src/index.html`
- `static/lib/vpcc/*` parser and reconstruction WASM: resolved against
  `document.baseURI` in `src/vpcc/gs4-wasm-urls.ts`
- legacy `pcc-app-decoder-wasm.js`: resolved against `document.baseURI` in
  `src/vpcc/wasm-decoder.ts`
- lodepng / webp WASM: already resolved against `document.baseURI`

No TMC2, Emscripten or native decoder is needed to build or deploy: the
release-26.1 parser and reconstruction WASM artifacts are committed under
`static/lib/vpcc`.

## Browser support

The pipeline needs WebCodecs with HEVC. The demo probes
`VideoDecoder.isConfigSupported` before downloading: a missing `VideoDecoder`
blocks the load with a message, and a failed HEVC probe shows a warning but still
allows the attempt (the real decode re-probes with the actual stream
dimensions). Hardware acceleration is never promised, and there is no silent
fallback to the legacy CPU decoder. Chrome is the validated browser.
