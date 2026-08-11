import type { GSplatData } from 'playcanvas';

import type { Events } from '../events';
import type { Scene } from '../scene';
import { buildGSplatDataFromBundle, parseVpccDecodedPly, type VpccDecodedBundle } from './attribute-map';
import {
    compareDirectVsParsed,
    directPropertiesToBundle,
    readDirectProperties,
    type DirectComparison
} from './gs4-direct-props';
import {
    buildReport,
    reorderSHCoeffMajorRGBToChannelMajor,
    validateBundle,
    type Gs4StaticSmokeReport,
    type ShMode
} from './gs4-static-smoke';
import type { VpccResolvedRegion } from './vpcc-uploaded-sequence-provider';

type SourceBytes = {
    name: string;
    url: string;
    bytes: Uint8Array;
};

type StreamDef = {
    name: 'geometry' | 'packed_0' | 'packed_1';
    width: number;
    height: number;
};

type DecodedStream = {
    name: string;
    url: string;
    segmentBytes: number;
    selectedCodec: string;
    supportTable: Array<{ codec: string; supported: boolean; error: string | null }>;
    decodeAttempts: Array<{ codec: string; result: string; error?: string }>;
    decodeMs: number;
    copyTo: {
        success: boolean;
        allocationSize: number;
        copyMs: number;
        layouts: Array<{ offset: number; stride: number; rows: number | null }>;
        yPlane: {
            width: number;
            height: number;
            byteLength: number;
            stats: ReturnType<typeof stats> | null;
        };
    };
    y?: Uint8Array;
};

type DecodedMap = {
    name: string;
    semanticRole: number;
    attrIndex: number;
    attrPartitionIndex: number;
    width: number;
    height: number;
    strideSamples: number;
    bitDepth: number;
    containerType: number;
    sourceStream: string;
    cropRect: { x: number; y: number; width: number; height: number };
    data: Uint16Array;
    stats: ReturnType<typeof stats> | null;
};

type PackedMaps = {
    slab: Uint16Array;
    descs: Array<{
        semanticRole: number;
        attrIndex: number;
        attrPartitionIndex: number;
        width: number;
        height: number;
        strideSamples: number;
        bitDepth: number;
        containerType: number;
        dataOffsetBytes: number;
        dataLengthBytes: number;
        name: string;
    }>;
};

type WasmModule = {
    HEAPU8: Uint8Array;
    HEAPF32: Float32Array;
    FS: {
        mkdirTree: (path: string) => void;
        analyzePath: (path: string) => { exists: boolean };
        readFile: (path: string) => Uint8Array;
    };
    cwrap: (name: string, returnType: string | null, argTypes: string[]) => (...args: any[]) => any;
    _malloc: (size: number) => number;
    _free: (ptr: number) => void;
    UTF8ToString: (ptr: number) => string;
};

// Output mode for the GS4 reconstruction read-back path:
//  - 'binary'      : existing baseline (write PCCPointSetGS binary to MEMFS, parse it)
//  - 'directProps' : additive direct WASM property-buffer export (no binary written)
//  - 'both'        : write binary AND export direct props, used by the validation harness
type Gs4OutputMode = 'binary' | 'directProps';
type Gs4ReconstructMode = 'binary' | 'directProps' | 'both';

type TimingSummary = Record<string, number>;

type MemorySnapshot = {
    label: string;
    memoryAvailable: boolean;
    timestampMs: number;
    usedJSHeapSize?: number;
    totalJSHeapSize?: number;
    jsHeapSizeLimit?: number;
};

type Gs4LiveSmokeReport = {
    ok: boolean;
    mode: string;
    browser: {
        userAgent: string;
        videoDecoderExists: boolean;
        encodedVideoChunkExists: boolean;
    };
    inputs: {
        gofIndex: number;
        sequenceUrl: string;
        referenceUrl: string;
        geometryUrl: string;
        packed0Url: string;
        packed1Url: string;
        wasmJsUrl: string;
        wasmWasmUrl: string;
    };
    streams: DecodedStream[];
    cropUnpack: {
        status: 'success' | 'failed';
        mapCount: number;
        mapWidth: number;
        mapHeight: number;
        channelPolicy: string;
        container: string;
    };
    maps: Array<{
        index: number;
        name: string;
        semanticRole: number;
        attrIndex: number;
        attrPartitionIndex: number;
        sourceStream: string;
        cropRect: { x: number; y: number; width: number; height: number };
        width: number;
        height: number;
        byteLength: number;
        stats: ReturnType<typeof stats> | null;
    }>;
    wasm: {
        metadataLoadReturnCode: number;
        reconstructionReturnCode: number;
        descriptorCount: number;
        slabByteLength: number;
        splatCount: number;
        outputByteLength: number;
        referenceByteLength: number;
        byteCompare: ReturnType<typeof compareBytes>;
        lastError: string;
        outputPath: string;
    };
    adapter: Gs4StaticSmokeReport;
    summary: {
        exact: boolean;
        maps: number;
        descriptors: number;
        slabByteLength: number;
        splatCount: number;
        outputByteLength: number;
        referenceByteLength: number;
        byteCompare: 'exact' | 'mismatch';
        maxAbsError: number | null;
        meanAbsError: number | null;
        mismatchCount: number | null;
        firstMismatchOffset: number | null;
        renderLoaded: boolean;
        cameraFocused: boolean;
        totalTimingMs: number;
    };
    timings: TimingSummary;
    memory: {
        snapshots: MemorySnapshot[];
    };
    diagnostics?: unknown;
    error?: string;
};

// Uploaded-sequence path: segment bytes + resolved regions provided directly
// (no fixed URLs, no hardcoded packed-region constants). geometry/packed_0/
// packed_1 are Annex-B HEVC bytes produced by VpccUploadedSequenceProvider; the
// regions are the parser's resolved packed-region table for THIS frame's GOF.
type Gs4FrameInput = {
    sequenceBytes: Uint8Array;
    geometry: { bytes: Uint8Array; width: number; height: number };
    packed0: { bytes: Uint8Array; width: number; height: number };
    packed1: { bytes: Uint8Array; width: number; height: number };
    regions: VpccResolvedRegion[];
};

type Gs4LiveFrameOptions = {
    // Static path: fetch sequence/segments/reference/wasm from fixed URLs.
    urls?: ReturnType<typeof defaultUrls>;
    // Uploaded path: bytes + resolved regions supplied directly by the provider.
    frameInput?: Gs4FrameInput;
    // GS4 reconstruction WASM URLs (required when using frameInput; otherwise
    // taken from urls).
    wasmJsUrl?: string;
    wasmWasmUrl?: string;
    shMode: ShMode;
    sourceLabel?: string;
    // Which reconstruction read-back path feeds GSplatData (default 'binary').
    outputMode?: Gs4OutputMode;
    // Static smoke keeps the original bartender test8bit3 expected counts.
    // Uploaded file-handler sequences can be different datasets, so callers can
    // pass null to validate structure/properties without hardcoding splat count.
    expectedSplatCount?: number | null;
    expectedPropertyCount?: number | null;
    // When true, reconstruct in 'both' mode and compare the direct property
    // buffers against the parsed binary output (Phase 4 validation harness).
    validateDirectAgainstBinary?: boolean;
    debugStats?: boolean;
    validateProps?: boolean;
    timingDetail?: boolean;
};

type Gs4LiveFrameResult = {
    gofIndex: number;
    gsplatData: GSplatData;
    report: Gs4LiveSmokeReport;
    propertySource: Gs4OutputMode;
    directComparison?: DirectComparison;
};

type Gs4TimelineSmokeReport = {
    ok: boolean;
    mode: 'webcodecs-to-wasm-timeline-smoke';
    browser: Gs4LiveSmokeReport['browser'];
    frames: Gs4LiveSmokeReport[];
    currentGofIndex: number | null;
    error?: string;
};

type Gs4FrameSwitchReport = {
    ok: boolean;
    mode: 'webcodecs-to-wasm-frame-switch';
    browser: Gs4LiveSmokeReport['browser'];
    requestedFrameIndex: number;
    currentFrameIndex: number | null;
    loading: boolean;
    buttonsDisabledDuringLoad: boolean;
    concurrentLoadPrevented: boolean;
    frame?: Gs4LiveSmokeReport;
    summary?: {
        gofIndex: number;
        decodeSuccess: boolean;
        wasmReturnCode: number;
        byteCompare: 'exact' | 'mismatch';
        mismatchCount: number | null;
        splatCount: number;
        renderLoaded: boolean;
        renderFocused: boolean;
        totalTimingMs: number;
        afterRenderHeap: number | null;
    };
    error?: string;
};

type Gs4DirectPropsValidateReport = {
    ok: boolean;
    mode: 'gs4-direct-props-validate';
    browser: Gs4LiveSmokeReport['browser'];
    gofs: Array<{
        gofIndex: number;
        ok: boolean;
        comparison?: DirectComparison;
        splatCount: number;
        propertyCount: number;
        timings: TimingSummary;
        error?: string;
    }>;
    error?: string;
};

type Gs4DirectPropsSmokeReport = {
    ok: boolean;
    mode: 'gs4-direct-props-smoke';
    browser: Gs4LiveSmokeReport['browser'];
    gofIndex: number;
    propertySource: Gs4OutputMode;
    splatCount: number;
    propertyCount: number;
    directExportReturnCode: number;
    adapter: Gs4StaticSmokeReport;
    renderLoaded: boolean;
    renderFocused: boolean;
    timings: TimingSummary;
    memory: { snapshots: MemorySnapshot[] };
    error?: string;
};

declare global {
    interface Window {
        GS4ReconstructionModule?: (options?: {
            locateFile?: (path: string, prefix: string) => string;
            print?: (message: string) => void;
            printErr?: (message: string) => void;
        }) => Promise<WasmModule>;
        __gs4LiveSmoke?: Gs4LiveSmokeReport;
        __gs4TimelineSmoke?: Gs4TimelineSmokeReport;
        __gs4TimelineLoadGof?: (gofIndex: number) => Promise<Gs4TimelineSmokeReport>;
        __gs4FrameSwitch?: Gs4FrameSwitchReport;
        __gs4FrameSwitchLoadFrame?: (frameIndex: number) => Promise<Gs4FrameSwitchReport>;
        __gs4DirectPropsSmoke?: Gs4DirectPropsSmokeReport;
        __gs4DirectPropsValidate?: Gs4DirectPropsValidateReport;
        gc?: () => void;
    }
}

const WIDTH = 1024;
const HEIGHT = 2496;
const FRAME_INDEX_IN_GOF = 0;
const DEFAULT_GOF_INDEX = 0;

const GS4_SEMANTIC_GEOMETRY = 1;
const GS4_SEMANTIC_OPACITY = 2;
const GS4_SEMANTIC_SCALE = 3;
const GS4_SEMANTIC_ROTATION = 4;
const GS4_SEMANTIC_SPHERICAL_HARMONIC = 5;
const GS4_CONTAINER_UINT16_LE = 1;

const codecCandidates = [
    'hev1.1.6.L120.90',
    'hvc1.1.6.L120.90',
    'hev1.2.4.L120.90',
    'hvc1.2.4.L120.90',
    'hev1.1.6.L153.90',
    'hvc1.1.6.L153.90',
    'hev1.2.4.L153.90',
    'hvc1.2.4.L153.90',
    'hev1.1.6.L186.90',
    'hvc1.1.6.L186.90',
    'hev1.2.4.L186.90',
    'hvc1.2.4.L186.90'
];

const streamDefs = {
    geometry: { name: 'geometry', width: 1024, height: 2496 } satisfies StreamDef,
    packed0: { name: 'packed_0', width: 4096, height: 2496 } satisfies StreamDef,
    packed1: { name: 'packed_1', width: 4096, height: 9984 } satisfies StreamDef
};

const DEFAULT_API_ROOT = 'http://127.0.0.1:3001/api/vpcc';

const stats = (values: Uint8Array | Uint16Array, limit = 16) => {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        if (value < min) min = value;
        if (value > max) max = value;
        sum += value;
    }
    return {
        count: values.length,
        min,
        max,
        mean: values.length ? Number((sum / values.length).toFixed(6)) : null,
        first: Array.from(values.slice(0, limit))
    };
};

const roundMs = (value: number) => Number(value.toFixed(3));

const markDuration = (timings: TimingSummary, label: string, start: number) => {
    timings[label] = roundMs(performance.now() - start);
};

const queryFlagEnabled = (name: string): boolean => {
    const value = new URLSearchParams(window.location.search).get(name);
    return value === '1' || value === 'true';
};

const memorySnapshot = (label: string): MemorySnapshot => {
    const memory = (performance as Performance & {
        memory?: {
            usedJSHeapSize: number;
            totalJSHeapSize: number;
            jsHeapSizeLimit: number;
        };
    }).memory;

    if (!memory) {
        return {
            label,
            memoryAvailable: false,
            timestampMs: roundMs(performance.now())
        };
    }

    return {
        label,
        memoryAvailable: true,
        timestampMs: roundMs(performance.now()),
        usedJSHeapSize: memory.usedJSHeapSize,
        totalJSHeapSize: memory.totalJSHeapSize,
        jsHeapSizeLimit: memory.jsHeapSizeLimit
    };
};

const emptyAdapterReport = (gofIndex: number, error?: string): Gs4StaticSmokeReport => ({
    ok: false,
    sourceUrl: `webcodecs-to-wasm-live-gof${gofIndex}`,
    shMode: 'channel-major',
    byteLength: 0,
    parse: {
        vertexCount: 0,
        propertyCount: 0,
        propertyOrder: [],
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
    error
});

const readUrlBytes = async (url: string): Promise<SourceBytes> => {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`${url} returned ${response.status} ${response.statusText}`);
    }
    return {
        name: url.split('/').pop() || url,
        url,
        bytes: new Uint8Array(await response.arrayBuffer())
    };
};

const extractPlane = (
    buffer: Uint8Array,
    layout: PlaneLayout,
    width: number,
    height: number
) => {
    const output = new Uint8Array(width * height);
    for (let row = 0; row < height; row++) {
        const srcOffset = layout.offset + row * layout.stride;
        output.set(buffer.subarray(srcOffset, srcOffset + width), row * width);
    }
    return output;
};

const cropU8 = (
    src: Uint8Array,
    srcWidth: number,
    srcHeight: number,
    x: number,
    y: number,
    width: number,
    height: number
) => {
    if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > srcWidth || y + height > srcHeight) {
        throw new Error(`Crop ${x},${y} ${width}x${height} exceeds source ${srcWidth}x${srcHeight}`);
    }
    const output = new Uint8Array(width * height);
    for (let row = 0; row < height; row++) {
        const srcStart = (y + row) * srcWidth + x;
        output.set(src.subarray(srcStart, srcStart + width), row * width);
    }
    return output;
};

const u8ToU16 = (u8: Uint8Array) => {
    const u16 = new Uint16Array(u8.length);
    for (let i = 0; i < u8.length; i++) u16[i] = u8[i];
    return u16;
};

const supportTable = async (width: number, height: number) => {
    const table: Array<{ codec: string; supported: boolean; error: string | null }> = [];
    for (const codec of codecCandidates) {
        const config = { codec, codedWidth: width, codedHeight: height };
        try {
            const supported = await VideoDecoder.isConfigSupported(config);
            table.push({ codec, supported: supported.supported, error: null });
        } catch (error) {
            table.push({ codec, supported: false, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return table;
};

const decodeFrame = async (segmentBytes: Uint8Array, config: VideoDecoderConfig) => {
    let outputFrame: VideoFrame | null = null;
    let decodeError: Error | null = null;
    const start = performance.now();
    const decoder = new VideoDecoder({
        output(frame) {
            outputFrame = frame;
        },
        error(error) {
            decodeError = error;
        }
    });
    decoder.configure(config);
    decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: segmentBytes }));
    await decoder.flush();
    decoder.close();
    if (decodeError) throw decodeError;
    if (!outputFrame) throw new Error('Decoder produced no VideoFrame');
    return { frame: outputFrame, decodeMs: performance.now() - start };
};

const decodeStream = async (def: StreamDef, source: SourceBytes, collectStats = false): Promise<DecodedStream> => {
    const support = await supportTable(def.width, def.height);
    const attempts: DecodedStream['decodeAttempts'] = [];
    let decoded: Awaited<ReturnType<typeof decodeFrame>> | null = null;
    let selectedCodec = '';

    for (const entry of support.filter((item) => item.supported)) {
        try {
            decoded = await decodeFrame(source.bytes, {
                codec: entry.codec,
                codedWidth: def.width,
                codedHeight: def.height
            });
            selectedCodec = entry.codec;
            attempts.push({ codec: entry.codec, result: 'success' });
            break;
        } catch (error) {
            attempts.push({ codec: entry.codec, result: 'failed', error: error instanceof Error ? error.message : String(error) });
        }
    }
    if (!decoded) {
        const error = new Error(`No codec candidate decoded ${def.name}`);
        (error as Error & { diagnostics?: unknown }).diagnostics = {
            stream: def.name,
            supportTable: support,
            decodeAttempts: attempts
        };
        throw error;
    }

    const { frame, decodeMs } = decoded;
    const allocationSize = frame.allocationSize();
    const copyBuffer = new Uint8Array(allocationSize);
    const copyStart = performance.now();
    const layouts = await frame.copyTo(copyBuffer);
    const copyMs = performance.now() - copyStart;
    if (frame.format !== 'NV12' || layouts.length < 2) {
        frame.close();
        throw new Error(`Expected NV12 with two layouts for ${def.name}, got format=${frame.format} layouts=${layouts.length}`);
    }
    const y = extractPlane(copyBuffer, layouts[0], def.width, def.height);
    frame.close();

    return {
        name: def.name,
        url: source.url,
        segmentBytes: source.bytes.byteLength,
        selectedCodec,
        supportTable: support,
        decodeAttempts: attempts,
        decodeMs: Number(decodeMs.toFixed(3)),
        copyTo: {
            success: true,
            allocationSize,
            copyMs: Number(copyMs.toFixed(3)),
            layouts: layouts.map((layout) => ({
                offset: layout.offset,
                stride: layout.stride,
                rows: (layout as PlaneLayout & { rows?: number }).rows ?? null
            })),
            yPlane: {
                width: def.width,
                height: def.height,
                byteLength: y.byteLength,
                stats: collectStats ? stats(y) : null
            }
        },
        y
    };
};

const buildMaps = (decoded: { geometry: DecodedStream; packed0: DecodedStream; packed1: DecodedStream }, collectStats = false) => {
    if (!decoded.geometry.y || !decoded.packed0.y || !decoded.packed1.y) {
        throw new Error('Cannot build maps without decoded luma planes');
    }

    const maps: DecodedMap[] = [];
    const addMap = (
        name: string,
        semanticRole: number,
        attrIndex: number,
        attrPartitionIndex: number,
        u8: Uint8Array,
        cropRect: { x: number; y: number; width: number; height: number },
        sourceStream: string
    ) => {
        maps.push({
            name,
            semanticRole,
            attrIndex,
            attrPartitionIndex,
            width: WIDTH,
            height: HEIGHT,
            strideSamples: WIDTH,
            bitDepth: 8,
            containerType: GS4_CONTAINER_UINT16_LE,
            sourceStream,
            cropRect,
            data: u8ToU16(u8),
            stats: collectStats ? stats(u8) : null
        });
    };

    addMap('geometry', GS4_SEMANTIC_GEOMETRY, -1, -1, decoded.geometry.y, { x: 0, y: 0, width: WIDTH, height: HEIGHT }, 'geometry');

    const packed0 = decoded.packed0.y;
    addMap('opacity', GS4_SEMANTIC_OPACITY, 0, 0, cropU8(packed0, 4096, 2496, 0, 0, WIDTH, HEIGHT), { x: 0, y: 0, width: WIDTH, height: HEIGHT }, 'packed_0');
    addMap('scale', GS4_SEMANTIC_SCALE, 2, 0, cropU8(packed0, 4096, 2496, 1024, 0, WIDTH, HEIGHT), { x: 1024, y: 0, width: WIDTH, height: HEIGHT }, 'packed_0');
    addMap('rotation_part_0', GS4_SEMANTIC_ROTATION, 3, 0, cropU8(packed0, 4096, 2496, 2048, 0, WIDTH, HEIGHT), { x: 2048, y: 0, width: WIDTH, height: HEIGHT }, 'packed_0');
    addMap('rotation_part_1', GS4_SEMANTIC_ROTATION, 3, 1, cropU8(packed0, 4096, 2496, 3072, 0, WIDTH, HEIGHT), { x: 3072, y: 0, width: WIDTH, height: HEIGHT }, 'packed_0');

    const packed1 = decoded.packed1.y;
    for (let p = 0; p < 16; p++) {
        const x = (p % 4) * WIDTH;
        const y = Math.floor(p / 4) * HEIGHT;
        addMap(
            `spherical_harmonic_part_${p}`,
            GS4_SEMANTIC_SPHERICAL_HARMONIC,
            1,
            p,
            cropU8(packed1, 4096, 9984, x, y, WIDTH, HEIGHT),
            { x, y, width: WIDTH, height: HEIGHT },
            'packed_1'
        );
    }
    return maps;
};

// Maps a parser semanticRole string to the GS4 reconstruction semantic id.
const roleToSemantic: Record<string, number> = {
    geometry: GS4_SEMANTIC_GEOMETRY,
    opacity: GS4_SEMANTIC_OPACITY,
    scale: GS4_SEMANTIC_SCALE,
    rotation: GS4_SEMANTIC_ROTATION,
    sphericalHarmonic: GS4_SEMANTIC_SPHERICAL_HARMONIC
};

// Dynamic, region-driven map builder for the uploaded-sequence path. Uses the
// parser's resolved packed-region table (crop rects, semantic role, attr/
// partition indices) instead of the hardcoded test8bit3 constants. The crop /
// unpack math itself is unchanged (same cropU8 + luma policy as buildMaps); only
// the region geometry is now sourced dynamically. Maps are sorted into the
// canonical (semanticRole, attrIndex, attrPartitionIndex) order so the descriptor
// table matches the validated static path exactly.
const buildMapsFromRegions = (
    decoded: { geometry: DecodedStream; packed0: DecodedStream; packed1: DecodedStream },
    regions: VpccResolvedRegion[],
    dims: { geometry: { width: number; height: number }; packed0: { width: number; height: number }; packed1: { width: number; height: number } },
    collectStats = false
): DecodedMap[] => {
    if (!decoded.geometry.y || !decoded.packed0.y || !decoded.packed1.y) {
        throw new Error('Cannot build maps without decoded luma planes');
    }

    const maps: DecodedMap[] = [];
    const pushMap = (
        name: string,
        semanticRole: number,
        attrIndex: number,
        attrPartitionIndex: number,
        u8: Uint8Array,
        cropRect: { x: number; y: number; width: number; height: number },
        sourceStream: string
    ) => {
        maps.push({
            name,
            semanticRole,
            attrIndex,
            attrPartitionIndex,
            width: cropRect.width,
            height: cropRect.height,
            strideSamples: cropRect.width,
            bitDepth: 8,
            containerType: GS4_CONTAINER_UINT16_LE,
            sourceStream,
            cropRect,
            data: u8ToU16(u8),
            stats: collectStats ? stats(u8) : null
        });
    };

    // Geometry is a non-packed stream (one full-plane map), not in the region table.
    pushMap(
        'geometry',
        GS4_SEMANTIC_GEOMETRY,
        -1,
        -1,
        decoded.geometry.y,
        { x: 0, y: 0, width: dims.geometry.width, height: dims.geometry.height },
        'geometry'
    );

    for (const region of regions) {
        const semanticRole = roleToSemantic[region.semanticRole];
        if (semanticRole === undefined) {
            throw new Error(`Unknown resolved-region semanticRole "${region.semanticRole}"`);
        }
        if (region.rotationFlag) {
            throw new Error('Rotated packed regions are not supported by the live crop/unpack path');
        }
        const isPacked0 = region.packedVideoName === 'packed_0';
        const source = isPacked0 ? decoded.packed0.y! : decoded.packed1.y!;
        const srcDims = isPacked0 ? dims.packed0 : dims.packed1;
        const crop = cropU8(
            source,
            srcDims.width,
            srcDims.height,
            region.packedX,
            region.packedY,
            region.packedWidth,
            region.packedHeight
        );
        pushMap(
            `${region.semanticRole}_attr${region.attrIndex}_part${region.attrPartitionIndex}`,
            semanticRole,
            region.attrIndex,
            region.attrPartitionIndex,
            crop,
            { x: region.packedX, y: region.packedY, width: region.packedWidth, height: region.packedHeight },
            region.packedVideoName
        );
    }

    maps.sort((a, b) =>
        a.semanticRole - b.semanticRole ||
        a.attrIndex - b.attrIndex ||
        a.attrPartitionIndex - b.attrPartitionIndex);
    return maps;
};

const packMaps = (maps: DecodedMap[]): PackedMaps => {
    const totalSamples = maps.reduce((sum, map) => sum + map.data.length, 0);
    const slab = new Uint16Array(totalSamples);
    const descs: PackedMaps['descs'] = [];
    let sampleOffset = 0;
    for (const map of maps) {
        slab.set(map.data, sampleOffset);
        const dataOffsetBytes = sampleOffset * 2;
        descs.push({
            semanticRole: map.semanticRole,
            attrIndex: map.attrIndex,
            attrPartitionIndex: map.attrPartitionIndex,
            width: map.width,
            height: map.height,
            strideSamples: map.strideSamples,
            bitDepth: map.bitDepth,
            containerType: map.containerType,
            dataOffsetBytes,
            dataLengthBytes: map.data.byteLength,
            name: map.name
        });
        sampleOffset += map.data.length;
    }
    return { slab, descs };
};

const writeDescTable = (module: WasmModule, ptr: number, descs: PackedMaps['descs']) => {
    const view = new DataView(module.HEAPU8.buffer, ptr, descs.length * 40);
    for (let i = 0; i < descs.length; i++) {
        const base = i * 40;
        const desc = descs[i];
        view.setUint32(base + 0, desc.semanticRole, true);
        view.setInt32(base + 4, desc.attrIndex, true);
        view.setInt32(base + 8, desc.attrPartitionIndex, true);
        view.setUint32(base + 12, desc.width, true);
        view.setUint32(base + 16, desc.height, true);
        view.setUint32(base + 20, desc.strideSamples, true);
        view.setUint32(base + 24, desc.bitDepth, true);
        view.setUint32(base + 28, desc.containerType, true);
        view.setUint32(base + 32, desc.dataOffsetBytes, true);
        view.setUint32(base + 36, desc.dataLengthBytes, true);
    }
};

const compareBytes = (actual: Uint8Array, reference: Uint8Array) => {
    const maxLength = Math.max(actual.byteLength, reference.byteLength);
    let mismatchCount = 0;
    let maxAbsError = 0;
    let sumAbsError = 0;
    let firstMismatchOffset: number | null = null;
    for (let i = 0; i < maxLength; i++) {
        const a = i < actual.byteLength ? actual[i] : 0;
        const b = i < reference.byteLength ? reference[i] : 0;
        const error = Math.abs(a - b);
        if (error !== 0) {
            mismatchCount++;
            if (firstMismatchOffset === null) firstMismatchOffset = i;
        }
        if (error > maxAbsError) maxAbsError = error;
        sumAbsError += error;
    }
    return {
        comparedBytes: maxLength,
        maxAbsError,
        meanAbsError: maxLength ? sumAbsError / maxLength : 0,
        mismatchCount,
        firstMismatchOffset,
        exact: actual.byteLength === reference.byteLength && mismatchCount === 0
    };
};

const loadWasmFactory = async (wasmJsUrl: string) => {
    if (typeof window.GS4ReconstructionModule === 'function') return;

    await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.async = true;
        script.src = wasmJsUrl;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Failed to load GS4 WASM script from ${wasmJsUrl}`));
        document.head.appendChild(script);
    });

    if (typeof window.GS4ReconstructionModule !== 'function') {
        throw new Error('GS4ReconstructionModule did not register on window');
    }
};

const reconstructWithWasm = async (
    sequenceBytes: Uint8Array,
    maps: DecodedMap[],
    referenceBytes: Uint8Array,
    gofIndex: number,
    wasmJsUrl: string,
    wasmWasmUrl: string,
    reconstructMode: Gs4ReconstructMode = 'binary',
    timingDetail = false
) => {
    const wantBinary = reconstructMode === 'binary' || reconstructMode === 'both';
    const wantDirect = reconstructMode === 'directProps' || reconstructMode === 'both';
    const timings: TimingSummary = {};
    const wasmTotalStart = performance.now();
    const factoryStart = performance.now();
    await loadWasmFactory(wasmJsUrl);
    markDuration(timings, 'wasmFactoryLoadMs', factoryStart);

    const moduleStart = performance.now();
    const module = await window.GS4ReconstructionModule!({
        locateFile: (file) => file.endsWith('.wasm') ? wasmWasmUrl : file,
        print: (message) => console.log(`[GS4 WASM] ${message}`),
        printErr: (message) => console.warn(`[GS4 WASM] ${message}`)
    });
    markDuration(timings, 'wasmModuleCreateMs', moduleStart);

    const create = module.cwrap('gs4_create_decoder_context', 'number', []);
    const destroy = module.cwrap('gs4_destroy_decoder_context', null, ['number']);
    const loadMetadata = module.cwrap('gs4_load_sequence_metadata_from_bytes', 'number', ['number', 'number', 'number']);
    const reconstruct = module.cwrap(
        'gs4_reconstruct_from_decoded_maps_slab_cached_metadata',
        'number',
        ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'string', 'string', 'number', 'number']
    );
    const getSplatCount = module.cwrap('gs4_get_output_splat_count', 'number', ['number']);
    const getLastError = module.cwrap('gs4_get_last_error', 'number', ['number']);
    const setDirectExportEnabled = module.cwrap('gs4_set_direct_property_export_enabled', null, ['number', 'number']);
    const releaseDirectProps = module.cwrap('gs4_release_reconstructed_property_buffers', null, ['number']);

    // In directProps-only mode no binary is written to MEMFS: passing an empty
    // output path makes the reconstruction core skip the ~185 MB PLY write.
    const outputPath = wantBinary ? `/out/frame_${String(gofIndex).padStart(4, '0')}.reconstructed.bin` : '';
    if (wantBinary) module.FS.mkdirTree('/out');
    const handle = create();
    if (!handle) throw new Error('Could not create GS4 decoder context');

    let metadataRc = -100;
    let reconstructionRc = -100;
    let outputBytes = new Uint8Array();
    let splatCount = 0;
    let lastError = '';
    let descPtr = 0;
    let slabPtr = 0;
    let sequencePtr = 0;
    let directProps: ReturnType<typeof readDirectProperties>['direct'] | null = null;
    let directExportReturnCode = wantDirect ? -100 : 0;
    let directSplatCount = 0;

    const packStart = performance.now();
    const { slab, descs } = packMaps(maps);
    markDuration(timings, 'descriptorSlabPackingMs', packStart);

    try {
        sequencePtr = module._malloc(sequenceBytes.byteLength);
        module.HEAPU8.set(sequenceBytes, sequencePtr);
        const metadataStart = performance.now();
        metadataRc = loadMetadata(handle, sequencePtr, sequenceBytes.byteLength);
        markDuration(timings, 'wasmMetadataLoadMs', metadataStart);
        module._free(sequencePtr);
        sequencePtr = 0;

        if (metadataRc === 0) {
            descPtr = module._malloc(descs.length * 40);
            const slabBytes = new Uint8Array(slab.buffer, slab.byteOffset, slab.byteLength);
            slabPtr = module._malloc(slabBytes.byteLength);
            writeDescTable(module, descPtr, descs);
            module.HEAPU8.set(slabBytes, slabPtr);

            // Direct property export must be enabled BEFORE reconstruction because
            // the reconstructed PCCPointSetGS is destroyed when the call returns.
            if (wantDirect) setDirectExportEnabled(handle, 1);

            const reconstructionStart = performance.now();
            reconstructionRc = reconstruct(
                handle,
                gofIndex,
                FRAME_INDEX_IN_GOF,
                descPtr,
                descs.length,
                slabPtr,
                slabBytes.byteLength,
                outputPath,
                '',
                0,
                1e-6
            );
            markDuration(timings, 'wasmReconstructionMs', reconstructionStart);
        }

        splatCount = getSplatCount(handle);

        if (wantBinary) {
            const outputReadStart = performance.now();
            if (outputPath && module.FS.analyzePath(outputPath).exists) {
                outputBytes = new Uint8Array(module.FS.readFile(outputPath));
            }
            markDuration(timings, 'memfsOutputReadMs', outputReadStart);
        }

        if (wantDirect && reconstructionRc === 0) {
            const directResult = readDirectProperties(module, handle);
            directProps = directResult.direct;
            directExportReturnCode = directResult.exportReturnCode;
            directSplatCount = directResult.direct.splatCount;
            timings.directPropertyExportMs = roundMs(directResult.exportMs);
            timings.directPropertyReadMs = roundMs(directResult.readMs);
            if (timingDetail) {
                timings.directPropertyMetadataMs = roundMs(directResult.metadataMs);
                timings.directPropertyCopyMs = roundMs(directResult.copyMs);
            }
            // Free the C++ flat buffers now that they have been copied into JS.
            releaseDirectProps(handle);
        }

        const errorPtr = getLastError(handle);
        if (errorPtr) lastError = module.UTF8ToString(errorPtr);
    } finally {
        if (slabPtr) module._free(slabPtr);
        if (descPtr) module._free(descPtr);
        if (sequencePtr) module._free(sequencePtr);
        destroy(handle);
    }

    const compareStart = performance.now();
    const byteCompare = wantBinary && metadataRc === 0 && reconstructionRc === 0
        ? compareBytes(outputBytes, referenceBytes)
        : {
            comparedBytes: 0,
            maxAbsError: null,
            meanAbsError: null,
            mismatchCount: null,
            firstMismatchOffset: null,
            exact: false
        };
    if (wantBinary) markDuration(timings, 'jsByteCompareMs', compareStart);
    markDuration(timings, 'wasmTotalMs', wasmTotalStart);

    return {
        metadataLoadReturnCode: metadataRc,
        reconstructionReturnCode: reconstructionRc,
        descriptorCount: descs.length,
        slabByteLength: slab.byteLength,
        splatCount,
        outputByteLength: outputBytes.byteLength,
        referenceByteLength: referenceBytes.byteLength,
        byteCompare,
        lastError,
        outputPath,
        outputBytes,
        directProps,
        directExportReturnCode,
        directSplatCount,
        timings
    };
};

const defaultUrls = (gofIndex: number, apiRoot = DEFAULT_API_ROOT) => ({
    sequence: `${apiRoot}/gs4-live/sequence`,
    reference: `${apiRoot}/gs4-live/reference`,
    geometry: `${apiRoot}/gs4-live/geometry-gof-${gofIndex}`,
    packed0: `${apiRoot}/gs4-live/packed-0-gof-${gofIndex}`,
    packed1: `${apiRoot}/gs4-live/packed-1-gof-${gofIndex}`,
    wasmJs: `${apiRoot}/gs4-wasm-js`,
    wasmWasm: `${apiRoot}/gs4-wasm-wasm`
});

const postReport = async (reportUrl: string | null, report: Gs4LiveSmokeReport) => {
    if (!reportUrl) return;
    await fetch(reportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report)
    });
};

const summarizeStream = (stream: DecodedStream) => {
    const { y, ...summary } = stream;
    return summary;
};

const withRenderStatus = (
    report: Gs4LiveSmokeReport,
    loaded: boolean,
    focused: boolean,
    extraTimings: TimingSummary = {},
    extraMemorySnapshots: MemorySnapshot[] = []
): Gs4LiveSmokeReport => ({
    ...report,
    ok: report.summary.exact && loaded && focused,
    adapter: {
        ...report.adapter,
        ok: loaded,
        render: {
            loaded,
            focused
        }
    },
    summary: {
        ...report.summary,
        renderLoaded: loaded,
        cameraFocused: focused
    },
    timings: {
        ...report.timings,
        ...extraTimings
    },
    memory: {
        snapshots: [
            ...report.memory.snapshots,
            ...extraMemorySnapshots
        ]
    }
});

const loadGs4LiveFrame = async (
    gofIndex: number,
    options: Gs4LiveFrameOptions
): Promise<Gs4LiveFrameResult> => {
    const urls = options.urls;
    const frameInput = options.frameInput;
    const useFrameInput = !!frameInput;
    if (!urls && !frameInput) {
        throw new Error('loadGs4LiveFrame requires either options.urls or options.frameInput');
    }
    const shMode = options.shMode;
    const reconstructMode: Gs4ReconstructMode = options.validateDirectAgainstBinary
        ? 'both'
        : (options.outputMode ?? 'binary');
    const wantBinary = reconstructMode === 'binary' || reconstructMode === 'both';
    const wantDirect = reconstructMode === 'directProps' || reconstructMode === 'both';
    const debugStats = options.debugStats ?? queryFlagEnabled('gs4DebugStats');
    const validateProps = options.validateProps ?? queryFlagEnabled('gs4ValidateProps');
    const timingDetail = options.timingDetail ?? queryFlagEnabled('gs4TimingDetail');
    // The 185 MB native reference is only needed for the binary byte-compare and
    // only exists on the static URL path; the uploaded path has no reference.
    const needReference = wantBinary && !useFrameInput && !!urls;
    const wasmJs = options.wasmJsUrl ?? urls?.wasmJs;
    const wasmWasm = options.wasmWasmUrl ?? urls?.wasmWasm;
    if (!wasmJs || !wasmWasm) {
        throw new Error('loadGs4LiveFrame requires GS4 reconstruction WASM URLs (urls or wasmJsUrl/wasmWasmUrl)');
    }
    const dims = frameInput
        ? {
            geometry: { width: frameInput.geometry.width, height: frameInput.geometry.height },
            packed0: { width: frameInput.packed0.width, height: frameInput.packed0.height },
            packed1: { width: frameInput.packed1.width, height: frameInput.packed1.height }
        }
        : { geometry: streamDefs.geometry, packed0: streamDefs.packed0, packed1: streamDefs.packed1 };
    const start = performance.now();
    const timings: TimingSummary = {};
    if (timingDetail) timings.timingDetailEnabled = 1;
    const memorySnapshots: MemorySnapshot[] = [
        memorySnapshot('before frame load')
    ];

    console.log(`[GS4 live frame] acquiring GOF${gofIndex} sources (mode=${reconstructMode}, ${useFrameInput ? 'uploaded' : 'urls'})`);
    const fetchStart = performance.now();
    let sequenceSource: SourceBytes;
    let geometrySource: SourceBytes;
    let packed0Source: SourceBytes;
    let packed1Source: SourceBytes;
    let referenceSource: SourceBytes;
    if (frameInput) {
        sequenceSource = { name: 'uploaded-sequence', url: 'uploaded:sequence', bytes: frameInput.sequenceBytes };
        geometrySource = { name: 'uploaded-geometry', url: 'uploaded:geometry', bytes: frameInput.geometry.bytes };
        packed0Source = { name: 'uploaded-packed_0', url: 'uploaded:packed_0', bytes: frameInput.packed0.bytes };
        packed1Source = { name: 'uploaded-packed_1', url: 'uploaded:packed_1', bytes: frameInput.packed1.bytes };
        referenceSource = { name: 'reference (uploaded path: none)', url: 'uploaded:reference', bytes: new Uint8Array() };
    } else {
        [sequenceSource, geometrySource, packed0Source, packed1Source] = await Promise.all([
            readUrlBytes(urls!.sequence),
            readUrlBytes(urls!.geometry),
            readUrlBytes(urls!.packed0),
            readUrlBytes(urls!.packed1)
        ]);
        referenceSource = needReference
            ? await readUrlBytes(urls!.reference)
            : { name: 'reference (skipped)', url: urls!.reference, bytes: new Uint8Array() };
    }
    markDuration(timings, 'fetchSegmentsMs', fetchStart);

    const geometryDef: StreamDef = { name: 'geometry', width: dims.geometry.width, height: dims.geometry.height };
    const packed0Def: StreamDef = { name: 'packed_0', width: dims.packed0.width, height: dims.packed0.height };
    const packed1Def: StreamDef = { name: 'packed_1', width: dims.packed1.width, height: dims.packed1.height };

    console.log(`[GS4 live frame] decoding GOF${gofIndex} geometry`);
    const geometryDecodeStart = performance.now();
    const geometry = await decodeStream(geometryDef, geometrySource, debugStats);
    markDuration(timings, 'webcodecsDecodeGeometryMs', geometryDecodeStart);
    console.log(`[GS4 live frame] decoding GOF${gofIndex} packed_0`);
    const packed0DecodeStart = performance.now();
    const packed0 = await decodeStream(packed0Def, packed0Source, debugStats);
    markDuration(timings, 'webcodecsDecodePacked0Ms', packed0DecodeStart);
    console.log(`[GS4 live frame] decoding GOF${gofIndex} packed_1`);
    const packed1DecodeStart = performance.now();
    const packed1 = await decodeStream(packed1Def, packed1Source, debugStats);
    markDuration(timings, 'webcodecsDecodePacked1Ms', packed1DecodeStart);

    console.log(`[GS4 live frame] cropping and packing GOF${gofIndex} maps`);
    const cropUnpackStart = performance.now();
    const maps = frameInput
        ? buildMapsFromRegions({ geometry, packed0, packed1 }, frameInput.regions, dims, debugStats)
        : buildMaps({ geometry, packed0, packed1 }, debugStats);
    markDuration(timings, 'lumaCropUnpackMs', cropUnpackStart);
    memorySnapshots.push(memorySnapshot('after WebCodecs decode/crop/unpack'));
    const mapSummaries = maps.map((map, index) => ({
        index,
        name: map.name,
        semanticRole: map.semanticRole,
        attrIndex: map.attrIndex,
        attrPartitionIndex: map.attrPartitionIndex,
        sourceStream: map.sourceStream,
        cropRect: map.cropRect,
        width: map.width,
        height: map.height,
        byteLength: map.data.byteLength,
        stats: map.stats
    }));

    console.log(`[GS4 live frame] reconstructing GOF${gofIndex} via GS4 WASM (mode=${reconstructMode})`);
    const wasmResult = await reconstructWithWasm(
        sequenceSource.bytes,
        maps,
        referenceSource.bytes,
        gofIndex,
        wasmJs,
        wasmWasm,
        reconstructMode,
        timingDetail
    );
    memorySnapshots.push(memorySnapshot('after WASM reconstruction/output read'));

    // In directProps-only mode there is no native reference comparison; success is
    // signalled by a successful direct export and the expected splat count instead.
    const directOk = wasmResult.directExportReturnCode === 0 && wasmResult.directSplatCount > 0;
    const effectiveByteCompare = wantBinary
        ? wasmResult.byteCompare
        : {
            comparedBytes: 0,
            maxAbsError: directOk ? 0 : null,
            meanAbsError: directOk ? 0 : null,
            mismatchCount: directOk ? 0 : null,
            firstMismatchOffset: null,
            exact: directOk
        };

    const wasm = {
        metadataLoadReturnCode: wasmResult.metadataLoadReturnCode,
        reconstructionReturnCode: wasmResult.reconstructionReturnCode,
        descriptorCount: wasmResult.descriptorCount,
        slabByteLength: wasmResult.slabByteLength,
        splatCount: wasmResult.splatCount,
        outputByteLength: wasmResult.outputByteLength,
        referenceByteLength: wasmResult.referenceByteLength,
        byteCompare: effectiveByteCompare,
        lastError: wasmResult.lastError,
        outputPath: wasmResult.outputPath
    };
    Object.assign(timings, wasmResult.timings);

    if (wantBinary && !wasmResult.byteCompare.exact) {
        throw new Error(`WASM output did not match reference; mismatches=${wasmResult.byteCompare.mismatchCount}`);
    }
    if (wantDirect && wasmResult.directExportReturnCode !== 0) {
        throw new Error(`Direct property export failed; rc=${wasmResult.directExportReturnCode}; lastError=${wasmResult.lastError}`);
    }

    // Build the raw (coefficient-major) bundle from the selected read-back path.
    let parsedBundle: VpccDecodedBundle | null = null;
    let directBundle: VpccDecodedBundle | null = null;
    if (wantBinary) {
        console.log(`[GS4 live frame] parsing GOF${gofIndex} reconstructed binary output`);
        const plyParseStart = performance.now();
        parsedBundle = parseVpccDecodedPly(wasmResult.outputBytes);
        markDuration(timings, 'plyParseMs', plyParseStart);
    }
    if (wantDirect && wasmResult.directProps) {
        const directBundleStart = performance.now();
        directBundle = directPropertiesToBundle(wasmResult.directProps);
        markDuration(timings, 'directPropertyBundleMs', directBundleStart);
    }

    // Phase 4 validation: direct buffers must exactly match the parsed binary.
    let directComparison: DirectComparison | undefined;
    if (reconstructMode === 'both' && wasmResult.directProps && parsedBundle) {
        const compareDirectStart = performance.now();
        directComparison = compareDirectVsParsed(wasmResult.directProps, parsedBundle);
        markDuration(timings, 'directVsBinaryCompareMs', compareDirectStart);
        if (!directComparison.ok) {
            throw new Error(
                `Direct property buffers do not match parsed binary; mismatches=${directComparison.totalMismatchCount}` +
                ` maxAbsError=${directComparison.maxAbsError}` +
                ` firstMismatch=${directComparison.firstMismatch ? `${directComparison.firstMismatch.property}@${directComparison.firstMismatch.offset}` : 'null'}`
            );
        }
    }

    // The downstream adapter (SH channel-major conversion, validation, GSplatData)
    // is identical regardless of source; pick directProps when that is the mode.
    const propertySource: Gs4OutputMode = reconstructMode === 'directProps' ? 'directProps' : 'binary';
    const sourceBundle = propertySource === 'directProps' ? directBundle! : parsedBundle!;
    const sourceByteLength = propertySource === 'directProps'
        ? wasmResult.directSplatCount * sourceBundle.propertyOrder.length * 4
        : wasmResult.outputBytes.byteLength;

    const shStart = performance.now();
    const bundle = shMode === 'channel-major' ? reorderSHCoeffMajorRGBToChannelMajor(sourceBundle) : sourceBundle;
    markDuration(timings, 'shChannelMajorConversionMs', shStart);

    const validationStart = performance.now();
    const validation = validateBundle(bundle, sourceByteLength, {
        expectedVertexCount: options.expectedSplatCount,
        expectedPropertyCount: options.expectedPropertyCount,
        validateProps,
        debugStats
    });
    markDuration(timings, 'propertyValidationMs', validationStart);
    if (validation.nonFiniteCount !== 0) {
        throw new Error(`Parsed properties contain ${validation.nonFiniteCount} non-finite values`);
    }

    const gsplatStart = performance.now();
    const gsplatData = buildGSplatDataFromBundle(bundle);
    markDuration(timings, 'gsplatDataCreationMs', gsplatStart);
    memorySnapshots.push(memorySnapshot('after parser/GSplatData creation'));
    const adapter = buildReport(
        options.sourceLabel ?? `webcodecs-to-wasm-live-gof${gofIndex}`,
        shMode,
        sourceByteLength,
        bundle,
        validation,
        gsplatData,
        false,
        false
    );

    for (const stream of [geometry, packed0, packed1]) delete stream.y;

    const exact = wasm.byteCompare.exact === true;
    const report: Gs4LiveSmokeReport = {
        ok: false,
        mode: options.sourceLabel ?? `webcodecs-to-wasm-live-gof${gofIndex}`,
        browser: {
            userAgent: navigator.userAgent,
            videoDecoderExists: 'VideoDecoder' in window,
            encodedVideoChunkExists: 'EncodedVideoChunk' in window
        },
        inputs: {
            gofIndex,
            sequenceUrl: sequenceSource.url,
            referenceUrl: referenceSource.url,
            geometryUrl: geometrySource.url,
            packed0Url: packed0Source.url,
            packed1Url: packed1Source.url,
            wasmJsUrl: wasmJs,
            wasmWasmUrl: wasmWasm
        },
        streams: [geometry, packed0, packed1].map(summarizeStream),
        cropUnpack: {
            status: maps.length === 21 ? 'success' : 'failed',
            mapCount: maps.length,
            mapWidth: WIDTH,
            mapHeight: HEIGHT,
            channelPolicy: 'luma only',
            container: 'uint16le with 8-bit values'
        },
        maps: mapSummaries,
        wasm,
        adapter,
        summary: {
            exact,
            maps: maps.length,
            descriptors: wasm.descriptorCount,
            slabByteLength: wasm.slabByteLength,
            splatCount: wasm.splatCount,
            outputByteLength: wasm.outputByteLength,
            referenceByteLength: wasm.referenceByteLength,
            byteCompare: exact ? 'exact' : 'mismatch',
            maxAbsError: wasm.byteCompare.maxAbsError,
            meanAbsError: wasm.byteCompare.meanAbsError,
            mismatchCount: wasm.byteCompare.mismatchCount,
            firstMismatchOffset: wasm.byteCompare.firstMismatchOffset,
            renderLoaded: false,
            cameraFocused: false,
            totalTimingMs: Number((performance.now() - start).toFixed(3))
        },
        timings,
        memory: {
            snapshots: memorySnapshots
        }
    };

    return {
        gofIndex,
        gsplatData,
        report,
        propertySource,
        directComparison
    };
};

const reportFailure = async (
    reportUrl: string | null,
    urls: ReturnType<typeof defaultUrls>,
    gofIndex: number,
    error: unknown,
    partialStreams: DecodedStream[] = [],
    partialMaps: Gs4LiveSmokeReport['maps'] = []
) => {
    const message = error instanceof Error ? error.message : String(error);
    const diagnostics = error && typeof error === 'object' && 'diagnostics' in error
        ? (error as { diagnostics?: unknown }).diagnostics
        : undefined;
    const report: Gs4LiveSmokeReport = {
        ok: false,
        mode: `webcodecs-to-wasm-live-gof${gofIndex}`,
        browser: {
            userAgent: navigator.userAgent,
            videoDecoderExists: 'VideoDecoder' in window,
            encodedVideoChunkExists: 'EncodedVideoChunk' in window
        },
        inputs: {
            gofIndex,
            sequenceUrl: urls.sequence,
            referenceUrl: urls.reference,
            geometryUrl: urls.geometry,
            packed0Url: urls.packed0,
            packed1Url: urls.packed1,
            wasmJsUrl: urls.wasmJs,
            wasmWasmUrl: urls.wasmWasm
        },
        streams: partialStreams.map(summarizeStream),
        cropUnpack: {
            status: partialMaps.length === 21 ? 'success' : 'failed',
            mapCount: partialMaps.length,
            mapWidth: WIDTH,
            mapHeight: HEIGHT,
            channelPolicy: 'luma only',
            container: 'uint16le with 8-bit values'
        },
        maps: partialMaps,
        wasm: {
            metadataLoadReturnCode: -1,
            reconstructionReturnCode: -1,
            descriptorCount: 0,
            slabByteLength: 0,
            splatCount: 0,
            outputByteLength: 0,
            referenceByteLength: 0,
            byteCompare: {
                comparedBytes: 0,
                maxAbsError: null,
                meanAbsError: null,
                mismatchCount: null,
                firstMismatchOffset: null,
                exact: false
            },
            lastError: '',
            outputPath: ''
        },
        adapter: emptyAdapterReport(gofIndex, message),
        summary: {
            exact: false,
            maps: 0,
            descriptors: 0,
            slabByteLength: 0,
            splatCount: 0,
            outputByteLength: 0,
            referenceByteLength: 0,
            byteCompare: 'mismatch',
            maxAbsError: null,
            meanAbsError: null,
            mismatchCount: null,
            firstMismatchOffset: null,
            renderLoaded: false,
            cameraFocused: false,
            totalTimingMs: 0
        },
        timings: {},
        memory: {
            snapshots: [
                memorySnapshot('failure')
            ]
        },
        diagnostics,
        error: message
    };
    window.__gs4LiveSmoke = report;
    await postReport(reportUrl, report);
    return report;
};

const runGs4LiveSmokeTest = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4LiveSmoke') !== '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const gofIndex = Number(params.get('gof') ?? DEFAULT_GOF_INDEX);
    if (!Number.isInteger(gofIndex) || gofIndex < 0 || gofIndex > 2) {
        throw new Error(`GS4 live smoke currently supports GOF0..2, got GOF${gofIndex}`);
    }

    const urls = defaultUrls(gofIndex);
    urls.sequence = params.get('sequenceUrl') || urls.sequence;
    urls.reference = params.get('referenceUrl') || urls.reference;
    urls.geometry = params.get('geometryUrl') || urls.geometry;
    urls.packed0 = params.get('packed0Url') || urls.packed0;
    urls.packed1 = params.get('packed1Url') || urls.packed1;
    urls.wasmJs = params.get('wasmJsUrl') || urls.wasmJs;
    urls.wasmWasm = params.get('wasmWasmUrl') || urls.wasmWasm;

    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const reportUrl = params.get('gs4ReportUrl');
    const outputMode: Gs4OutputMode = params.get('gs4OutputMode') === 'directProps' ? 'directProps' : 'binary';
    const validateDirectAgainstBinary = params.get('gs4DirectPropsValidate') === '1';

    try {
        const frame = await loadGs4LiveFrame(gofIndex as 0 | 1 | 2, {
            urls,
            shMode,
            sourceLabel: `webcodecs-to-wasm-live-gof${gofIndex}`,
            outputMode,
            validateDirectAgainstBinary
        });
        if (frame.directComparison) {
            console.log(`[GS4 live smoke] direct-vs-binary comparison GOF${gofIndex}`, frame.directComparison);
        }

        const sceneTimings: TimingSummary = {};
        const sceneMemory: MemorySnapshot[] = [];
        const sceneClearStart = performance.now();
        scene.clear();
        markDuration(sceneTimings, 'sceneClearMs', sceneClearStart);
        window.gc?.();
        sceneMemory.push(memorySnapshot('after scene.clear before loading new frame'));

        const sceneLoadStart = performance.now();
        const splat = scene.assetLoader.loadFromGSplatData(`gs4-gof${gofIndex}-live-smoke.ply`, frame.gsplatData, false);
        await scene.add(splat);
        markDuration(sceneTimings, 'sceneLoadRenderHandoffMs', sceneLoadStart);
        scene.forceRender = true;
        const focusStart = performance.now();
        events.fire('camera.focus');
        markDuration(sceneTimings, 'cameraFocusMs', focusStart);
        sceneMemory.push(memorySnapshot('after render loaded/focused'));

        const report = withRenderStatus(frame.report, true, true, sceneTimings, sceneMemory);
        window.__gs4LiveSmoke = report;
        console.log(`[GS4 live smoke] GOF${gofIndex} live path loaded`, report);
        await postReport(reportUrl, report);
    } catch (error) {
        const failure = await reportFailure(reportUrl, urls, gofIndex, error);
        console.error('[GS4 live smoke] failed', failure);
        throw error;
    }
};

const createTimelineSmokeControls = (loadGof: (gofIndex: 0 | 1 | 2) => Promise<unknown>) => {
    const panel = document.createElement('div');
    panel.id = 'gs4-timeline-smoke-controls';
    panel.style.position = 'fixed';
    panel.style.left = '12px';
    panel.style.bottom = '12px';
    panel.style.zIndex = '10000';
    panel.style.display = 'flex';
    panel.style.gap = '8px';
    panel.style.padding = '8px';
    panel.style.background = 'rgba(10, 12, 16, 0.82)';
    panel.style.border = '1px solid rgba(255, 255, 255, 0.22)';
    panel.style.borderRadius = '6px';

    for (const gofIndex of [0, 1, 2] as const) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = `Load GOF${gofIndex}`;
        button.dataset.gof = String(gofIndex);
        button.style.padding = '6px 10px';
        button.style.border = '1px solid rgba(255, 255, 255, 0.28)';
        button.style.borderRadius = '4px';
        button.style.background = '#222831';
        button.style.color = '#ffffff';
        button.style.cursor = 'pointer';
        button.addEventListener('click', () => {
            loadGof(gofIndex).catch((error) => {
                console.error(`[GS4 timeline smoke] GOF${gofIndex} failed`, error);
            });
        });
        panel.appendChild(button);
    }

    document.body.appendChild(panel);
    return panel;
};

const createFrameSwitchControls = (
    loadFrame: (frameIndex: 0 | 1 | 2) => Promise<unknown>
) => {
    const panel = document.createElement('div');
    panel.id = 'gs4-frame-switch-controls';
    panel.style.position = 'fixed';
    panel.style.left = '12px';
    panel.style.bottom = '12px';
    panel.style.zIndex = '10000';
    panel.style.width = '360px';
    panel.style.display = 'grid';
    panel.style.gap = '8px';
    panel.style.padding = '10px';
    panel.style.background = 'rgba(10, 12, 16, 0.88)';
    panel.style.border = '1px solid rgba(255, 255, 255, 0.22)';
    panel.style.borderRadius = '6px';
    panel.style.color = '#ffffff';
    panel.style.font = '12px/1.4 system-ui, sans-serif';

    const current = document.createElement('div');
    current.dataset.role = 'current-frame';
    current.textContent = 'Current frame: none';
    panel.appendChild(current);

    const row = document.createElement('div');
    row.style.display = 'flex';
    row.style.flexWrap = 'wrap';
    row.style.gap = '6px';
    panel.appendChild(row);

    const makeButton = (label: string, action: () => Promise<unknown>, testId: string) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.dataset.gs4FrameSwitchButton = testId;
        button.style.padding = '6px 9px';
        button.style.border = '1px solid rgba(255, 255, 255, 0.28)';
        button.style.borderRadius = '4px';
        button.style.background = '#222831';
        button.style.color = '#ffffff';
        button.style.cursor = 'pointer';
        button.addEventListener('click', () => {
            action().catch((error) => {
                console.error(`[GS4 frame switch] ${label} failed`, error);
            });
        });
        row.appendChild(button);
        return button;
    };

    const previous = makeButton('Previous', () => {
        const currentIndex = Number(current.dataset.frameIndex ?? 0);
        return loadFrame(Math.max(0, currentIndex - 1) as 0 | 1 | 2);
    }, 'previous');
    const next = makeButton('Next', () => {
        const currentIndex = Number(current.dataset.frameIndex ?? -1);
        return loadFrame(Math.min(2, currentIndex + 1) as 0 | 1 | 2);
    }, 'next');
    const frame0 = makeButton('Load frame 0', () => loadFrame(0), 'frame-0');
    const frame1 = makeButton('Load frame 1', () => loadFrame(1), 'frame-1');
    const frame2 = makeButton('Load frame 2', () => loadFrame(2), 'frame-2');
    const buttons = [previous, next, frame0, frame1, frame2];

    const status = document.createElement('div');
    status.dataset.role = 'loading-state';
    status.textContent = 'Idle';
    panel.appendChild(status);

    const summary = document.createElement('pre');
    summary.dataset.role = 'validation-summary';
    summary.style.margin = '0';
    summary.style.whiteSpace = 'pre-wrap';
    summary.style.maxHeight = '180px';
    summary.style.overflow = 'auto';
    summary.textContent = 'No frame loaded';
    panel.appendChild(summary);

    document.body.appendChild(panel);

    const setDisabled = (disabled: boolean) => {
        for (const button of buttons) {
            button.disabled = disabled;
            button.style.opacity = disabled ? '0.55' : '1';
            button.style.cursor = disabled ? 'wait' : 'pointer';
        }
    };

    return {
        panel,
        current,
        status,
        summary,
        setDisabled
    };
};

const afterRenderHeap = (report: Gs4LiveSmokeReport) => {
    const snapshot = report.memory.snapshots.find((item) => item.label === 'after render loaded/focused');
    return snapshot?.usedJSHeapSize ?? null;
};

const buildFrameSwitchReport = (
    requestedFrameIndex: number,
    currentFrameIndex: number | null,
    loading: boolean,
    buttonsDisabledDuringLoad: boolean,
    concurrentLoadPrevented: boolean,
    frame?: Gs4LiveSmokeReport,
    error?: string
): Gs4FrameSwitchReport => {
    const decodeSuccess = frame ? frame.streams.every((stream) => stream.copyTo.success) : false;
    return {
        ok: !!frame?.ok && frame.summary.exact && !error,
        mode: 'webcodecs-to-wasm-frame-switch',
        browser: {
            userAgent: navigator.userAgent,
            videoDecoderExists: 'VideoDecoder' in window,
            encodedVideoChunkExists: 'EncodedVideoChunk' in window
        },
        requestedFrameIndex,
        currentFrameIndex,
        loading,
        buttonsDisabledDuringLoad,
        concurrentLoadPrevented,
        frame,
        summary: frame ? {
            gofIndex: frame.inputs.gofIndex,
            decodeSuccess,
            wasmReturnCode: frame.wasm.reconstructionReturnCode,
            byteCompare: frame.summary.byteCompare,
            mismatchCount: frame.summary.mismatchCount,
            splatCount: frame.summary.splatCount,
            renderLoaded: frame.summary.renderLoaded,
            renderFocused: frame.summary.cameraFocused,
            totalTimingMs: frame.summary.totalTimingMs,
            afterRenderHeap: afterRenderHeap(frame)
        } : undefined,
        error
    };
};

const runGs4TimelineSmokeTest = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4TimelineSmoke') !== '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const apiRoot = params.get('gs4ApiRoot') || DEFAULT_API_ROOT;
    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const reportUrl = params.get('gs4TimelineReportUrl') || params.get('gs4ReportUrl');
    const frames: Gs4LiveSmokeReport[] = [];
    let currentGofIndex: number | null = null;
    let loading = false;

    const buildTimelineReport = (error?: string): Gs4TimelineSmokeReport => ({
        ok: frames.length > 0 && frames.every((frame) => frame.ok && frame.summary.exact),
        mode: 'webcodecs-to-wasm-timeline-smoke',
        browser: {
            userAgent: navigator.userAgent,
            videoDecoderExists: 'VideoDecoder' in window,
            encodedVideoChunkExists: 'EncodedVideoChunk' in window
        },
        frames,
        currentGofIndex,
        error
    });

    const postTimelineReport = async (report: Gs4TimelineSmokeReport) => {
        window.__gs4TimelineSmoke = report;
        if (!reportUrl) return;
        await fetch(reportUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(report)
        });
    };

    const loadGof = async (gofIndex: 0 | 1 | 2): Promise<Gs4TimelineSmokeReport> => {
        if (loading) {
            throw new Error(`GOF${currentGofIndex ?? '?'} is still loading`);
        }
        loading = true;
        const urls = defaultUrls(gofIndex, apiRoot);

        try {
            const frame = await loadGs4LiveFrame(gofIndex, {
                urls,
                shMode,
                sourceLabel: `webcodecs-to-wasm-timeline-gof${gofIndex}`
            });

            const sceneTimings: TimingSummary = {};
            const sceneMemory: MemorySnapshot[] = [];
            const sceneClearStart = performance.now();
            scene.clear();
            markDuration(sceneTimings, 'sceneClearMs', sceneClearStart);
            window.gc?.();
            sceneMemory.push(memorySnapshot('after scene.clear before loading new frame'));

            const sceneLoadStart = performance.now();
            const splat = scene.assetLoader.loadFromGSplatData(`gs4-gof${gofIndex}-timeline-smoke.ply`, frame.gsplatData, false);
            await scene.add(splat);
            markDuration(sceneTimings, 'sceneLoadRenderHandoffMs', sceneLoadStart);
            scene.forceRender = true;
            const focusStart = performance.now();
            events.fire('camera.focus');
            markDuration(sceneTimings, 'cameraFocusMs', focusStart);
            sceneMemory.push(memorySnapshot('after render loaded/focused'));

            const report = withRenderStatus(frame.report, true, true, sceneTimings, sceneMemory);
            currentGofIndex = gofIndex;
            const previousIndex = frames.findIndex((item) => item.inputs.gofIndex === gofIndex);
            if (previousIndex >= 0) {
                frames[previousIndex] = report;
            } else {
                frames.push(report);
            }
            frames.sort((a, b) => a.inputs.gofIndex - b.inputs.gofIndex);

            console.log(`[GS4 timeline smoke] GOF${gofIndex} loaded`, report);
            const timelineReport = buildTimelineReport();
            await postTimelineReport(timelineReport);
            return timelineReport;
        } catch (error) {
            const failure = await reportFailure(null, urls, gofIndex, error);
            currentGofIndex = gofIndex;
            const previousIndex = frames.findIndex((item) => item.inputs.gofIndex === gofIndex);
            if (previousIndex >= 0) {
                frames[previousIndex] = failure;
            } else {
                frames.push(failure);
            }
            await postTimelineReport(buildTimelineReport(error instanceof Error ? error.message : String(error)));
            throw error;
        } finally {
            loading = false;
        }
    };

    window.__gs4TimelineLoadGof = async (gofIndex: number) => {
        if (!Number.isInteger(gofIndex) || gofIndex < 0 || gofIndex > 2) {
            throw new Error(`GS4 timeline smoke currently supports GOF0..2, got GOF${gofIndex}`);
        }
        return loadGof(gofIndex as 0 | 1 | 2);
    };
    createTimelineSmokeControls(loadGof);
    window.__gs4TimelineSmoke = buildTimelineReport();
};

const runGs4FrameSwitchTest = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4FrameSwitch') !== '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const apiRoot = params.get('gs4ApiRoot') || DEFAULT_API_ROOT;
    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const reportUrl = params.get('gs4FrameSwitchReportUrl') || params.get('gs4ReportUrl');
    let currentFrameIndex: number | null = null;
    let currentReport: Gs4FrameSwitchReport | undefined;
    let loading = false;
    let controls: ReturnType<typeof createFrameSwitchControls>;

    const postFrameSwitchReport = async (report: Gs4FrameSwitchReport) => {
        window.__gs4FrameSwitch = report;
        if (!reportUrl) return;
        await fetch(reportUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(report)
        });
    };

    const renderSummary = (report: Gs4FrameSwitchReport) => {
        controls.current.dataset.frameIndex = report.currentFrameIndex === null ? '' : String(report.currentFrameIndex);
        controls.current.textContent = `Current frame: ${report.currentFrameIndex === null ? 'none' : report.currentFrameIndex}`;
        controls.status.textContent = report.loading ? `Loading frame ${report.requestedFrameIndex}` : 'Idle';
        if (report.error) {
            controls.summary.textContent = `Error: ${report.error}`;
            return;
        }
        if (!report.summary) {
            controls.summary.textContent = 'No frame loaded';
            return;
        }
        controls.summary.textContent = [
            `GOF: ${report.summary.gofIndex}`,
            `decode: ${report.summary.decodeSuccess ? 'success' : 'failed'}`,
            `WASM rc: ${report.summary.wasmReturnCode}`,
            `byte compare: ${report.summary.byteCompare}`,
            `mismatches: ${report.summary.mismatchCount}`,
            `splats: ${report.summary.splatCount}`,
            `render: ${report.summary.renderLoaded && report.summary.renderFocused ? 'loaded/focused' : 'not ready'}`,
            `total ms: ${report.summary.totalTimingMs}`,
            `after-render heap: ${report.summary.afterRenderHeap ?? 'unavailable'}`
        ].join('\n');
    };

    const loadFrame = async (frameIndex: 0 | 1 | 2): Promise<Gs4FrameSwitchReport> => {
        if (loading) {
            const report = buildFrameSwitchReport(
                frameIndex,
                currentFrameIndex,
                true,
                true,
                true,
                currentReport?.frame,
                `Frame ${currentFrameIndex ?? '?'} is still loading`
            );
            renderSummary(report);
            await postFrameSwitchReport(report);
            return report;
        }

        loading = true;
        controls.setDisabled(true);
        const loadingReport = buildFrameSwitchReport(frameIndex, currentFrameIndex, true, true, false, currentReport?.frame);
        renderSummary(loadingReport);

        const urls = defaultUrls(frameIndex, apiRoot);
        try {
            const frame = await loadGs4LiveFrame(frameIndex, {
                urls,
                shMode,
                sourceLabel: `webcodecs-to-wasm-frame-switch-gof${frameIndex}`
            });

            const sceneTimings: TimingSummary = {};
            const sceneMemory: MemorySnapshot[] = [];
            const sceneClearStart = performance.now();
            scene.clear();
            markDuration(sceneTimings, 'sceneClearMs', sceneClearStart);
            window.gc?.();
            sceneMemory.push(memorySnapshot('after scene.clear before loading new frame'));

            const sceneLoadStart = performance.now();
            const splat = scene.assetLoader.loadFromGSplatData(`gs4-gof${frameIndex}-frame-switch.ply`, frame.gsplatData, false);
            await scene.add(splat);
            markDuration(sceneTimings, 'sceneLoadRenderHandoffMs', sceneLoadStart);
            scene.forceRender = true;
            const focusStart = performance.now();
            events.fire('camera.focus');
            markDuration(sceneTimings, 'cameraFocusMs', focusStart);
            sceneMemory.push(memorySnapshot('after render loaded/focused'));

            const liveReport = withRenderStatus(frame.report, true, true, sceneTimings, sceneMemory);
            currentFrameIndex = frameIndex;
            currentReport = buildFrameSwitchReport(frameIndex, currentFrameIndex, false, true, false, liveReport);
            renderSummary(currentReport);
            console.log(`[GS4 frame switch] frame ${frameIndex} loaded`, currentReport);
            await postFrameSwitchReport(currentReport);
            return currentReport;
        } catch (error) {
            const failure = await reportFailure(null, urls, frameIndex, error);
            currentReport = buildFrameSwitchReport(
                frameIndex,
                currentFrameIndex,
                false,
                true,
                false,
                failure,
                error instanceof Error ? error.message : String(error)
            );
            renderSummary(currentReport);
            await postFrameSwitchReport(currentReport);
            throw error;
        } finally {
            loading = false;
            controls.setDisabled(false);
            if (currentReport) {
                renderSummary({
                    ...currentReport,
                    loading: false
                });
            }
        }
    };

    controls = createFrameSwitchControls(loadFrame);
    currentReport = buildFrameSwitchReport(0, currentFrameIndex, false, false, false);
    renderSummary(currentReport);
    window.__gs4FrameSwitch = currentReport;
    window.__gs4FrameSwitchLoadFrame = async (frameIndex: number) => {
        if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex > 2) {
            throw new Error(`GS4 frame switch currently supports frame 0..2, got ${frameIndex}`);
        }
        return loadFrame(frameIndex as 0 | 1 | 2);
    };
};

const browserInfo = () => ({
    userAgent: navigator.userAgent,
    videoDecoderExists: 'VideoDecoder' in window,
    encodedVideoChunkExists: 'EncodedVideoChunk' in window
});

const postJson = async (reportUrl: string | null, report: unknown) => {
    if (!reportUrl) return;
    await fetch(reportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report)
    });
};

// Phase 4: isolated direct-property validation harness. Runs the validated
// WebCodecs -> WASM reconstruction in 'both' mode (binary + direct), parses the
// binary with the existing parser, reads the direct buffers, and compares them
// item-by-item. Default-off via ?gs4DirectPropsValidate=1 (standalone; when
// combined with gs4LiveSmoke=1 the live smoke drives validation instead).
const runGs4DirectPropsValidate = async (_scene: Scene, _events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4DirectPropsValidate') !== '1' || params.get('gs4LiveSmoke') === '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const apiRoot = params.get('gs4ApiRoot') || DEFAULT_API_ROOT;
    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const reportUrl = params.get('gs4ReportUrl');
    const gofParam = params.get('gof');
    const gofs = gofParam !== null ? [Number(gofParam)] : [0, 1, 2];

    const report: Gs4DirectPropsValidateReport = {
        ok: false,
        mode: 'gs4-direct-props-validate',
        browser: browserInfo(),
        gofs: []
    };

    try {
        for (const candidate of gofs) {
            if (!Number.isInteger(candidate) || candidate < 0 || candidate > 2) {
                throw new Error(`GS4 direct props validate supports GOF0..2, got GOF${candidate}`);
            }
            const gofIndex = candidate as 0 | 1 | 2;
            const urls = defaultUrls(gofIndex, apiRoot);
            try {
                console.log(`[GS4 direct props validate] GOF${gofIndex} start`);
                const frame = await loadGs4LiveFrame(gofIndex, {
                    urls,
                    shMode,
                    sourceLabel: `gs4-direct-props-validate-gof${gofIndex}`,
                    validateDirectAgainstBinary: true
                });
                report.gofs.push({
                    gofIndex,
                    ok: frame.directComparison?.ok ?? false,
                    comparison: frame.directComparison,
                    splatCount: frame.gsplatData.numSplats,
                    propertyCount: frame.report.adapter.parse.propertyCount,
                    timings: frame.report.timings
                });
                console.log(`[GS4 direct props validate] GOF${gofIndex} comparison`, frame.directComparison);
            } catch (error) {
                report.gofs.push({
                    gofIndex,
                    ok: false,
                    splatCount: 0,
                    propertyCount: 0,
                    timings: {},
                    error: error instanceof Error ? error.message : String(error)
                });
            }
            window.gc?.();
        }
        report.ok = report.gofs.length > 0 && report.gofs.every(g => g.ok);
        window.__gs4DirectPropsValidate = report;
        console.log('[GS4 direct props validate] done', report);
        await postJson(reportUrl, report);
    } catch (error) {
        report.error = error instanceof Error ? error.message : String(error);
        window.__gs4DirectPropsValidate = report;
        console.error('[GS4 direct props validate] failed', report);
        await postJson(reportUrl, report);
        throw error;
    }
};

// Phase 5: direct-property SuperSplat smoke. Builds GSplatData directly from the
// WASM property buffers (no binary written), applies the existing SH
// channel-major conversion, and renders. Default-off via
// ?gs4DirectPropsSmoke=1&gof=N&gs4ShMode=channel-major.
const runGs4DirectPropsSmoke = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4DirectPropsSmoke') !== '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const gofIndex = Number(params.get('gof') ?? DEFAULT_GOF_INDEX);
    if (!Number.isInteger(gofIndex) || gofIndex < 0 || gofIndex > 2) {
        throw new Error(`GS4 direct props smoke supports GOF0..2, got GOF${gofIndex}`);
    }

    const apiRoot = params.get('gs4ApiRoot') || DEFAULT_API_ROOT;
    const urls = defaultUrls(gofIndex, apiRoot);
    urls.sequence = params.get('sequenceUrl') || urls.sequence;
    urls.geometry = params.get('geometryUrl') || urls.geometry;
    urls.packed0 = params.get('packed0Url') || urls.packed0;
    urls.packed1 = params.get('packed1Url') || urls.packed1;
    urls.wasmJs = params.get('wasmJsUrl') || urls.wasmJs;
    urls.wasmWasm = params.get('wasmWasmUrl') || urls.wasmWasm;

    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const reportUrl = params.get('gs4ReportUrl');

    try {
        const frame = await loadGs4LiveFrame(gofIndex as 0 | 1 | 2, {
            urls,
            shMode,
            sourceLabel: `gs4-direct-props-smoke-gof${gofIndex}`,
            outputMode: 'directProps'
        });

        const sceneTimings: TimingSummary = {};
        const sceneMemory: MemorySnapshot[] = [];
        const sceneClearStart = performance.now();
        scene.clear();
        markDuration(sceneTimings, 'sceneClearMs', sceneClearStart);
        window.gc?.();

        const sceneLoadStart = performance.now();
        const splat = scene.assetLoader.loadFromGSplatData(`gs4-gof${gofIndex}-direct-props-smoke.ply`, frame.gsplatData, false);
        await scene.add(splat);
        markDuration(sceneTimings, 'sceneLoadRenderHandoffMs', sceneLoadStart);
        scene.forceRender = true;
        const focusStart = performance.now();
        events.fire('camera.focus');
        markDuration(sceneTimings, 'cameraFocusMs', focusStart);
        sceneMemory.push(memorySnapshot('after render loaded/focused'));

        const renderLoaded = true;
        const renderFocused = true;
        const report: Gs4DirectPropsSmokeReport = {
            ok: renderLoaded && renderFocused && frame.report.adapter.validation.nonFiniteCount === 0,
            mode: 'gs4-direct-props-smoke',
            browser: browserInfo(),
            gofIndex,
            propertySource: frame.propertySource,
            splatCount: frame.gsplatData.numSplats,
            propertyCount: frame.report.adapter.parse.propertyCount,
            directExportReturnCode: 0,
            adapter: frame.report.adapter,
            renderLoaded,
            renderFocused,
            timings: { ...frame.report.timings, ...sceneTimings },
            memory: { snapshots: [...frame.report.memory.snapshots, ...sceneMemory] }
        };
        window.__gs4DirectPropsSmoke = report;
        console.log(`[GS4 direct props smoke] GOF${gofIndex} loaded`, report);
        await postJson(reportUrl, report);
    } catch (error) {
        const report: Gs4DirectPropsSmokeReport = {
            ok: false,
            mode: 'gs4-direct-props-smoke',
            browser: browserInfo(),
            gofIndex,
            propertySource: 'directProps',
            splatCount: 0,
            propertyCount: 0,
            directExportReturnCode: -1,
            adapter: emptyAdapterReport(gofIndex, error instanceof Error ? error.message : String(error)),
            renderLoaded: false,
            renderFocused: false,
            timings: {},
            memory: { snapshots: [memorySnapshot('failure')] },
            error: error instanceof Error ? error.message : String(error)
        };
        window.__gs4DirectPropsSmoke = report;
        console.error('[GS4 direct props smoke] failed', report);
        await postJson(reportUrl, report);
        throw error;
    }
};

export {
    codecCandidates,
    loadGs4LiveFrame,
    defaultUrls,
    runGs4LiveSmokeTest,
    runGs4FrameSwitchTest,
    runGs4TimelineSmokeTest,
    runGs4DirectPropsSmoke,
    runGs4DirectPropsValidate
};
export type { Gs4OutputMode, Gs4LiveFrameResult, Gs4LiveSmokeReport, Gs4FrameInput, Gs4LiveFrameOptions };
