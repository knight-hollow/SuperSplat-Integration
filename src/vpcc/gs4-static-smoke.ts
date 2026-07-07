import type { GSplatData } from 'playcanvas';

import type { Events } from '../events';
import type { Scene } from '../scene';
import { buildGSplatDataFromBundle, parseVpccDecodedPly, type VpccDecodedBundle } from './attribute-map';

type ShMode = 'as-emitted' | 'channel-major';

type Range = {
    min: number;
    max: number;
    mean: number;
};

type Gs4StaticSmokeReport = {
    ok: boolean;
    sourceUrl: string;
    shMode: ShMode;
    byteLength: number;
    parse: {
        vertexCount: number;
        propertyCount: number;
        propertyOrder: string[];
        headerBytesEstimate: number;
        bodyBytes: number;
    };
    validation: {
        requiredPropertiesPresent: boolean;
        allPropertyLengthsMatch: boolean;
        nonFiniteCount: number;
        nonFiniteChecked?: boolean;
        position: {
            x: Range;
            y: Range;
            z: Range;
        } | null;
        opacity: Range | null;
        alpha: Range | null;
        scale: {
            scale_0: Range;
            scale_1: Range;
            scale_2: Range;
        } | null;
        expScale: {
            scale_0: Range;
            scale_1: Range;
            scale_2: Range;
        } | null;
        quaternionNorm: Range | null;
        selectedProperties?: Record<string, Range & { first: number[] }>;
        debugStatsCollected?: boolean;
    };
    gsplatData: {
        created: boolean;
        numSplats: number;
        shBands: number;
    };
    render: {
        loaded: boolean;
        focused: boolean;
    };
    error?: string;
};

declare global {
    interface Window {
        __gs4StaticSmoke?: Gs4StaticSmokeReport;
    }
}

const EXPECTED_VERTEX_COUNT = 784455;
const EXPECTED_PROPERTY_COUNT = 59;
const DEFAULT_SOURCE_URL = 'http://127.0.0.1:3001/api/vpcc/gs4-static-gof0';

const requiredProperties = [
    'x', 'y', 'z',
    'opacity',
    'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3',
    'f_dc_0', 'f_dc_1', 'f_dc_2'
];

const stableSigmoid = (value: number) => {
    if (value > 0) {
        return 1 / (1 + Math.exp(-value));
    }
    const t = Math.exp(value);
    return t / (1 + t);
};

const calcRange = (values: Float32Array, transform?: (value: number) => number): Range => {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
        const value = transform ? transform(values[i]) : values[i];
        if (value < min) min = value;
        if (value > max) max = value;
        sum += value;
    }
    return {
        min,
        max,
        mean: values.length ? sum / values.length : 0
    };
};

const selectedPropertyStats = (bundle: VpccDecodedBundle) => {
    const names = [
        'f_dc_0', 'f_dc_1', 'f_dc_2',
        'f_rest_0', 'f_rest_1', 'f_rest_2',
        'f_rest_3', 'f_rest_4', 'f_rest_5'
    ];
    return Object.fromEntries(
        names
        .filter(name => !!bundle.attrs[name])
        .map(name => [name, {
            ...calcRange(bundle.attrs[name]),
            first: Array.from(bundle.attrs[name].slice(0, 5))
        }])
    );
};

const countNonFinite = (bundle: VpccDecodedBundle) => {
    let count = 0;
    for (const name of bundle.propertyOrder) {
        const values = bundle.attrs[name];
        for (let i = 0; i < values.length; i++) {
            if (!Number.isFinite(values[i])) count++;
        }
    }
    return count;
};

const calcQuaternionNormRange = (bundle: VpccDecodedBundle): Range => {
    const rw = bundle.attrs.rot_0;
    const rx = bundle.attrs.rot_1;
    const ry = bundle.attrs.rot_2;
    const rz = bundle.attrs.rot_3;
    const norms = new Float32Array(bundle.numSplats);
    for (let i = 0; i < bundle.numSplats; i++) {
        norms[i] = Math.sqrt(rw[i] * rw[i] + rx[i] * rx[i] + ry[i] * ry[i] + rz[i] * rz[i]);
    }
    return calcRange(norms);
};

const allPropertyLengthsMatch = (bundle: VpccDecodedBundle) => {
    return bundle.propertyOrder.every((name) => bundle.attrs[name]?.length === bundle.numSplats);
};

const reorderSHCoeffMajorRGBToChannelMajor = (bundle: VpccDecodedBundle): VpccDecodedBundle => {
    const attrs: Record<string, Float32Array> = { ...bundle.attrs };

    for (let coeff = 0; coeff < 15; coeff++) {
        for (let channel = 0; channel < 3; channel++) {
            const inputIndex = coeff * 3 + channel;
            const outputIndex = channel * 15 + coeff;
            const input = bundle.attrs[`f_rest_${inputIndex}`];
            if (!input) {
                throw new Error(`Missing SH property f_rest_${inputIndex}`);
            }
            attrs[`f_rest_${outputIndex}`] = input;
        }
    }

    return {
        ...bundle,
        attrs,
        byIndex: () => undefined
    };
};

type BundleValidationOptions = {
    expectedVertexCount?: number | null;
    expectedPropertyCount?: number | null;
    validateProps?: boolean;
    debugStats?: boolean;
};

const validateBundle = (bundle: VpccDecodedBundle, byteLength: number, options: BundleValidationOptions = {}) => {
    const expectedVertexCount = options.expectedVertexCount === undefined ? EXPECTED_VERTEX_COUNT : options.expectedVertexCount;
    const expectedPropertyCount = options.expectedPropertyCount === undefined ? EXPECTED_PROPERTY_COUNT : options.expectedPropertyCount;
    const validateProps = options.validateProps === true;
    const debugStats = options.debugStats === true;
    const propCount = bundle.propertyOrder.length;
    const bodyBytes = bundle.numSplats * propCount * 4;
    const missing = requiredProperties.filter((name) => !bundle.attrs[name]);
    if (missing.length > 0) {
        throw new Error(`Missing required GSplatData properties: ${missing.join(', ')}`);
    }
    if (expectedVertexCount !== null && bundle.numSplats !== expectedVertexCount) {
        throw new Error(`Unexpected vertex count ${bundle.numSplats}; expected ${expectedVertexCount}`);
    }
    if (expectedPropertyCount !== null && propCount !== expectedPropertyCount) {
        throw new Error(`Unexpected property count ${propCount}; expected ${expectedPropertyCount}`);
    }
    if (!allPropertyLengthsMatch(bundle)) {
        throw new Error('At least one property array length does not match vertex count');
    }

    return {
        requiredPropertiesPresent: true,
        allPropertyLengthsMatch: true,
        nonFiniteCount: validateProps ? countNonFinite(bundle) : 0,
        nonFiniteChecked: validateProps,
        position: validateProps ? {
            x: calcRange(bundle.attrs.x),
            y: calcRange(bundle.attrs.y),
            z: calcRange(bundle.attrs.z)
        } : null,
        opacity: validateProps ? calcRange(bundle.attrs.opacity) : null,
        alpha: validateProps ? calcRange(bundle.attrs.opacity, stableSigmoid) : null,
        scale: validateProps ? {
            scale_0: calcRange(bundle.attrs.scale_0),
            scale_1: calcRange(bundle.attrs.scale_1),
            scale_2: calcRange(bundle.attrs.scale_2)
        } : null,
        expScale: validateProps ? {
            scale_0: calcRange(bundle.attrs.scale_0, Math.exp),
            scale_1: calcRange(bundle.attrs.scale_1, Math.exp),
            scale_2: calcRange(bundle.attrs.scale_2, Math.exp)
        } : null,
        quaternionNorm: validateProps ? calcQuaternionNormRange(bundle) : null,
        selectedProperties: debugStats ? selectedPropertyStats(bundle) : undefined,
        debugStatsCollected: debugStats,
        bodyBytes,
        headerBytesEstimate: byteLength - bodyBytes
    };
};

const shBandsFromBundle = (bundle: VpccDecodedBundle) => {
    let shRest = 0;
    for (const name of bundle.propertyOrder) {
        if (name.startsWith('f_rest_')) shRest++;
    }
    if (shRest >= 45) return 3;
    if (shRest >= 24) return 2;
    if (shRest >= 9) return 1;
    return 0;
};

const buildReport = (
    sourceUrl: string,
    shMode: ShMode,
    byteLength: number,
    bundle: VpccDecodedBundle,
    validation: ReturnType<typeof validateBundle>,
    gsplatData?: GSplatData,
    loaded = false,
    focused = false
): Gs4StaticSmokeReport => ({
    ok: loaded,
    sourceUrl,
    shMode,
    byteLength,
    parse: {
        vertexCount: bundle.numSplats,
        propertyCount: bundle.propertyOrder.length,
        propertyOrder: bundle.propertyOrder,
        headerBytesEstimate: validation.headerBytesEstimate,
        bodyBytes: validation.bodyBytes
    },
    validation: {
        requiredPropertiesPresent: validation.requiredPropertiesPresent,
        allPropertyLengthsMatch: validation.allPropertyLengthsMatch,
        nonFiniteCount: validation.nonFiniteCount,
        nonFiniteChecked: validation.nonFiniteChecked,
        position: validation.position,
        opacity: validation.opacity,
        alpha: validation.alpha,
        scale: validation.scale,
        expScale: validation.expScale,
        quaternionNorm: validation.quaternionNorm,
        selectedProperties: validation.selectedProperties,
        debugStatsCollected: validation.debugStatsCollected
    },
    gsplatData: {
        created: !!gsplatData,
        numSplats: gsplatData?.numSplats ?? 0,
        shBands: gsplatData ? gsplatData.shBands : shBandsFromBundle(bundle)
    },
    render: {
        loaded,
        focused
    }
});

const runGs4StaticSmokeTest = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4StaticSmoke') !== '1') return;

    const sourceUrl = params.get('gs4Url') || DEFAULT_SOURCE_URL;
    const reportUrl = params.get('gs4ReportUrl');
    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const postReport = async (report: Gs4StaticSmokeReport) => {
        if (!reportUrl) return;
        await fetch(reportUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(report)
        });
    };

    try {
        console.log('[GS4 static smoke] fetching reconstructed GOF0 binary', { sourceUrl, shMode });
        const response = await fetch(sourceUrl, { cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`Failed to fetch GS4 smoke fixture: ${response.status} ${response.statusText}`);
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        const parsed = parseVpccDecodedPly(bytes);
        const bundle = shMode === 'channel-major' ? reorderSHCoeffMajorRGBToChannelMajor(parsed) : parsed;
        const validation = validateBundle(bundle, bytes.byteLength);

        if (validation.nonFiniteCount !== 0) {
            throw new Error(`Parsed properties contain ${validation.nonFiniteCount} non-finite values`);
        }

        const gsplatData = buildGSplatDataFromBundle(bundle);
        const report = buildReport(sourceUrl, shMode, bytes.byteLength, bundle, validation, gsplatData);
        window.__gs4StaticSmoke = report;
        console.log('[GS4 static smoke] parser validation passed', report);

        scene.clear();
        const splat = scene.assetLoader.loadFromGSplatData('gs4-gof0-static-smoke.ply', gsplatData, false);
        await scene.add(splat);
        scene.forceRender = true;
        events.fire('camera.focus');

        const loadedReport = buildReport(sourceUrl, shMode, bytes.byteLength, bundle, validation, gsplatData, true, true);
        window.__gs4StaticSmoke = loadedReport;
        console.log('[GS4 static smoke] static GOF0 loaded', loadedReport);
        await postReport(loadedReport);
    } catch (error) {
        const report = {
            ok: false,
            sourceUrl,
            shMode,
            byteLength: 0,
            parse: {
                vertexCount: 0,
                propertyCount: 0,
                propertyOrder: [] as string[],
                headerBytesEstimate: 0,
                bodyBytes: 0
            },
            validation: {
                requiredPropertiesPresent: false,
                allPropertyLengthsMatch: false,
                nonFiniteCount: 0,
                position: {
                    x: { min: 0, max: 0, mean: 0 },
                    y: { min: 0, max: 0, mean: 0 },
                    z: { min: 0, max: 0, mean: 0 }
                },
                opacity: { min: 0, max: 0, mean: 0 },
                alpha: { min: 0, max: 0, mean: 0 },
                scale: {
                    scale_0: { min: 0, max: 0, mean: 0 },
                    scale_1: { min: 0, max: 0, mean: 0 },
                    scale_2: { min: 0, max: 0, mean: 0 }
                },
                expScale: {
                    scale_0: { min: 0, max: 0, mean: 0 },
                    scale_1: { min: 0, max: 0, mean: 0 },
                    scale_2: { min: 0, max: 0, mean: 0 }
                },
                quaternionNorm: { min: 0, max: 0, mean: 0 }
            },
            gsplatData: {
                created: false,
                numSplats: 0,
                shBands: 0
            },
            render: {
                loaded: false,
                focused: false
            },
            error: error instanceof Error ? error.message : String(error)
        } satisfies Gs4StaticSmokeReport;
        window.__gs4StaticSmoke = report;
        console.error('[GS4 static smoke] failed', report);
        await postReport(report);
        throw error;
    }
};

export {
    buildReport,
    reorderSHCoeffMajorRGBToChannelMajor,
    validateBundle,
    runGs4StaticSmokeTest
};
export type { Gs4StaticSmokeReport, ShMode };
