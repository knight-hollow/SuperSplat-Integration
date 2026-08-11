/**
 * Default same-origin GS4 / VPCC parser WASM URLs under SuperSplat static assets.
 *
 * Rollup copies `static/lib` → `dist/static/lib`. URLs are resolved against
 * `document.baseURI` (driven by `<base href>` / the `BASE_HREF` build variable,
 * same convention as `main.ts` and `png-compressor.ts`), so the app keeps
 * working when it is hosted under a sub-path such as a GitHub project page
 * `/<repository>/` instead of the origin root.
 *
 * Query-param overrides (when present, always win):
 *   wasmJsUrl, wasmWasmUrl, parserWasmJsUrl, parserWasmWasmUrl
 */

export const GS4_STATIC_VPCC_LIB = 'static/lib/vpcc';

const staticLibUrl = (): URL => new URL(`${GS4_STATIC_VPCC_LIB}/`, document.baseURI);

const staticUrl = (filename: string): string => new URL(filename, staticLibUrl()).href;

export const defaultGs4ReconstructionWasmJs = (): string => staticUrl('gs4-reconstruction-wasm.js');

export const defaultGs4ReconstructionWasmWasm = (): string => staticUrl('gs4-reconstruction-wasm.wasm');

export const defaultVpccSequenceParserWasmJs = (): string => staticUrl('vpcc-sequence-parser-wasm.js');

export const defaultVpccSequenceParserWasmWasm = (): string => staticUrl('vpcc-sequence-parser-wasm.wasm');

export type Gs4WasmUrls = {
    wasmJsUrl: string;
    wasmWasmUrl: string;
    parserWasmJsUrl: string;
    parserWasmWasmUrl: string;
};

/** Resolve WASM URLs: explicit query params override static same-origin defaults. */
export const resolveGs4WasmUrls = (params?: URLSearchParams): Gs4WasmUrls => {
    const p = params ?? new URLSearchParams(window.location.search);
    return {
        wasmJsUrl: p.get('wasmJsUrl') || defaultGs4ReconstructionWasmJs(),
        wasmWasmUrl: p.get('wasmWasmUrl') || defaultGs4ReconstructionWasmWasm(),
        parserWasmJsUrl: p.get('parserWasmJsUrl') || defaultVpccSequenceParserWasmJs(),
        parserWasmWasmUrl: p.get('parserWasmWasmUrl') || defaultVpccSequenceParserWasmWasm()
    };
};

export const isSameOriginStaticVpccWasmUrl = (url: string): boolean => {
    try {
        const base = staticLibUrl();
        const parsed = new URL(url, document.baseURI);
        return parsed.origin === base.origin && parsed.pathname.startsWith(base.pathname);
    } catch {
        return false;
    }
};
