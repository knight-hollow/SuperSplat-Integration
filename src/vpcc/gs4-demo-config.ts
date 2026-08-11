// Central configuration for the public GS4 / V-PCC demo.
//
// The demo intentionally holds *only* asset descriptions: which sequences are
// offered, which rate points exist, and where the bitstreams are hosted. Every
// selected entry is loaded through the normal SuperSplat import path
// (`importFileFromUrl` -> `import` event -> file-handler -> parser WASM ->
// WebCodecs -> reconstruction WASM -> GSplatData), so no decoding knowledge
// lives here.
//
// Changing the hosting location must never require touching decoder or UI code:
//   1. `?gs4DemoAssetBase=<url>`      (per-session override, used for local dev)
//   2. `window.__gs4DemoAssetBaseUrl` (deployment-time override)
//   3. DEFAULT_DEMO_ASSET_BASE_URL    (compiled default below)

type Gs4DemoRate = 'r01' | 'r02';

type Gs4DemoVariant = {
    rate: Gs4DemoRate;
    label: string;
    filename: string;
    // Size of the locally produced bitstream, used only for the "how big is this
    // download" hint. Real progress always comes from the HTTP response.
    approxBytes: number;
};

type Gs4DemoSequence = {
    id: string;
    name: string;
    description: string;
    variants: Gs4DemoVariant[];
};

// The bitstreams live as assets of the `demo-assets-v1` GitHub Release, but a
// release download redirects to a host that sends no `Access-Control-Allow-Origin`,
// so a browser on another origin cannot read it. This base URL is the CORS relay
// in `deploy/gs4-demo-cors-worker`, which streams those same release assets with
// the headers a cross-origin fetch needs. Filenames are flat, as in the release.
const DEFAULT_DEMO_ASSET_BASE_URL = 'https://gs4-demo-assets.knight-hollow.workers.dev';

const gs4DemoSequences: Gs4DemoSequence[] = [
    {
        id: 'anthonin-etape-affichage',
        name: 'anthonin_etape_affichage',
        description: 'TMC2 release-26.1 dynamic Gaussian splat sequence',
        variants: [
            {
                rate: 'r01',
                label: 'R01',
                filename: 'anthonin_etape_affichage_ply_r01.bin',
                approxBytes: 252498162
            },
            {
                rate: 'r02',
                label: 'R02',
                filename: 'anthonin_etape_affichage_ply_r02.bin',
                approxBytes: 356060401
            }
        ]
    },
    {
        id: 'anthonin-introduction2',
        name: 'anthonin_introduction2',
        description: 'TMC2 release-26.1 dynamic Gaussian splat sequence',
        variants: [
            {
                rate: 'r01',
                label: 'R01',
                filename: 'anthonin_introduction2_ply_r01.bin',
                approxBytes: 164063556
            },
            {
                rate: 'r02',
                label: 'R02',
                filename: 'anthonin_introduction2_ply_r02.bin',
                approxBytes: 234990067
            }
        ]
    },
    {
        id: 'daphne-dynamic-03',
        name: 'daphne_dynamic_03',
        description: 'TMC2 release-26.1 dynamic Gaussian splat sequence',
        variants: [
            {
                rate: 'r01',
                label: 'R01',
                filename: 'daphne_dynamic_03_ply_r01.bin',
                approxBytes: 247513562
            },
            {
                rate: 'r02',
                label: 'R02',
                filename: 'daphne_dynamic_03_ply_r02.bin',
                approxBytes: 349574773
            }
        ]
    }
];

const queryParams = (): URLSearchParams => new URLSearchParams(window.location.search);

/** Enabled by default; opt out with `?gs4Demo=0`. */
const isGs4DemoEnabled = (): boolean => {
    const value = queryParams().get('gs4Demo');
    return value !== '0' && value !== 'false';
};

const resolveGs4DemoAssetBaseUrl = (params?: URLSearchParams): string => {
    const override = (params ?? queryParams()).get('gs4DemoAssetBase') ??
        (window as any).__gs4DemoAssetBaseUrl;
    const base = typeof override === 'string' && override.length > 0 ?
        override :
        DEFAULT_DEMO_ASSET_BASE_URL;
    return base.endsWith('/') ? base : `${base}/`;
};

const resolveGs4DemoAssetUrl = (variant: Gs4DemoVariant, params?: URLSearchParams): string => {
    return new URL(variant.filename, resolveGs4DemoAssetBaseUrl(params)).href;
};

const findGs4DemoVariant = (sequenceId: string, rate: string) => {
    const sequence = gs4DemoSequences.find(entry => entry.id === sequenceId);
    const variant = sequence?.variants.find(entry => entry.rate === rate);
    return sequence && variant ? { sequence, variant } : null;
};

export {
    gs4DemoSequences,
    isGs4DemoEnabled,
    resolveGs4DemoAssetBaseUrl,
    resolveGs4DemoAssetUrl,
    findGs4DemoVariant,
    DEFAULT_DEMO_ASSET_BASE_URL
};
export type { Gs4DemoRate, Gs4DemoSequence, Gs4DemoVariant };
