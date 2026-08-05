// Production file-handler integration for uploaded VPCC/GS4 sequences.
//
// DEFAULT-ON: active unless `?gs4DisableUploadedSequenceFileHandler=1`. A `.bin` /
// `.v3c` file dropped/selected through the normal SuperSplat
// import pipeline is *probed* with VpccUploadedSequenceProvider; only if the
// parser succeeds AND the structure looks like a GS4 sequence (frameCount > 0,
// geometry + packed_0 + packed_1 streams, resolved regions) is the file taken
// over and rendered through the existing Gs4SequenceController + Gs4FrameCache
// via an UploadedGs4FrameSource. Otherwise the loader reports `handled = false`
// so the caller falls back to the existing VPCC decode path.
//
// Non-GS4 `.bin` files still fall back to the existing VPCC decode path after probe.
// It does not implement
// autoplay, preload-all, packed_1 split, or deep memory optimization. It reuses
// the validated reconstruction / crop-unpack / SH conversion math unchanged and
// does not use offline `.hevc` segments, hardcoded regions, or native maps.

import { UploadedGs4FrameSource } from './gs4-frame-source';
import { resolveGs4WasmUrls, type Gs4WasmUrls } from './gs4-wasm-urls';
import { createGs4SequenceController, type Gs4SequenceControllerHandle } from './gs4-sequence-controller';
import type { Gs4OutputMode } from './gs4-live-smoke';
import type { ShMode } from './gs4-static-smoke';
import { VpccUploadedSequenceProvider } from './vpcc-uploaded-sequence-provider';
import type { Events } from '../events';
import type { Scene } from '../scene';

const REQUIRED_STREAMS = ['geometry', 'packed_0', 'packed_1'] as const;

export type Gs4FileHandlerResult = {
    handled: boolean;
    parserOk: boolean;
    inputLooksLikeV3cSampleStream: boolean;
    detectedAsGs4Sequence: boolean;
    filename: string;
    sequenceBytes: number;
    frameCount: number;
    streamCount: number;
    streams: Array<{ name: string; width: number; height: number }>;
    segmentCount: number;
    resolvedRegionCount: number;
    regionsPerGof: number | null;
    sourceLabel: string | null;
    outputMode: Gs4OutputMode;
    shMode: ShMode;
    cacheRadius: number;
    usedStaticSegmentUrls: false;
    usedHardcodedRegions: false;
    parseTimingMs: number;
    resolvedWasmUrls?: Gs4WasmUrls;
    error?: string;
};

type FileHandlerInfo = Gs4FileHandlerResult & { currentFrame: number | null; active: boolean };

declare global {
    interface Window {
        __gs4FileHandlerUsed?: boolean;
        __gs4FileHandlerUploadedSequenceInfo?: FileHandlerInfo;
    }
}

const queryFlagEnabled = (params: URLSearchParams, name: string): boolean => {
    const value = params.get(name);
    return value === '1' || value === 'true';
};

export const isGs4UploadedSequenceFileHandlerDisabled = (): boolean =>
    queryFlagEnabled(new URLSearchParams(window.location.search), 'gs4DisableUploadedSequenceFileHandler');

/** Enabled by default; opt out with `?gs4DisableUploadedSequenceFileHandler=1`. */
export const isGs4UploadedSequenceFileHandlerEnabled = (): boolean =>
    !isGs4UploadedSequenceFileHandlerDisabled();

const isVpccStreamFilename = (filename: string): boolean =>
    ['.bin', '.v3c'].some(ext => filename.toLowerCase().endsWith(ext));

const looksLikeV3cSampleStream = (bytes: Uint8Array): boolean => {
    if (bytes.byteLength < 3) return false;
    const unitSizeBytes = (bytes[0] >> 5) + 1;
    const firstUnitOffset = 1 + unitSizeBytes;
    if (firstUnitOffset >= bytes.byteLength) return false;
    return (bytes[firstUnitOffset] >> 3) === 0;
};

// Module-level handle to the active file-handler sequence so a subsequent import
// (VPCC or not) can tear it down completely.
let activeController: Gs4SequenceControllerHandle | null = null;

export const disposeActiveGs4UploadedSequence = (): void => {
    if (!activeController) return;
    try {
        activeController.dispose();
    } catch (error) {
        console.warn('[GS4 file-handler] dispose failed', error);
    }
    activeController = null;
    if (window.__gs4FileHandlerUploadedSequenceInfo) {
        window.__gs4FileHandlerUploadedSequenceInfo.active = false;
        window.__gs4FileHandlerUploadedSequenceInfo.currentFrame = null;
    }
    window.__gs4FileHandlerUsed = false;
};

const resolveUrls = () => {
    const params = new URLSearchParams(window.location.search);
    const wasm = resolveGs4WasmUrls(params);
    return {
        parserWasmJsUrl: wasm.parserWasmJsUrl,
        parserWasmWasmUrl: wasm.parserWasmWasmUrl,
        gs4WasmJsUrl: wasm.wasmJsUrl,
        gs4WasmWasmUrl: wasm.wasmWasmUrl,
        resolvedWasmUrls: wasm,
        shMode: (params.get('gs4ShMode') === 'channel-major' ? 'channel-major' : 'as-emitted') as ShMode,
        // directProps is the default ONLY for this file-handler path; the global
        // loadGs4LiveFrame default is unchanged.
        outputMode: (params.get('gs4OutputMode') === 'binary' ? 'binary' : 'directProps') as Gs4OutputMode,
        cacheRadiusParam: params.get('gs4CacheRadius')
    };
};

export const tryLoadGs4UploadedSequenceFile = async (
    scene: Scene,
    events: Events,
    file: File
): Promise<Gs4FileHandlerResult> => {
    const cfg = resolveUrls();
    const result: Gs4FileHandlerResult = {
        handled: false,
        parserOk: false,
        inputLooksLikeV3cSampleStream: false,
        detectedAsGs4Sequence: false,
        filename: file.name,
        sequenceBytes: 0,
        frameCount: 0,
        streamCount: 0,
        streams: [],
        segmentCount: 0,
        resolvedRegionCount: 0,
        regionsPerGof: null,
        sourceLabel: null,
        outputMode: cfg.outputMode,
        shMode: cfg.shMode,
        cacheRadius: 2,
        usedStaticSegmentUrls: false,
        usedHardcodedRegions: false,
        parseTimingMs: 0
    };

    if (!isVpccStreamFilename(file.name)) {
        return result;
    }
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        result.error = 'VideoDecoder/EncodedVideoChunk unavailable';
        return result;
    }

    const provider = new VpccUploadedSequenceProvider({
        wasmJsUrl: cfg.parserWasmJsUrl,
        wasmWasmUrl: cfg.parserWasmWasmUrl
    });

    let providerOwned = true;
    try {
        const sequenceBytes = new Uint8Array(await file.arrayBuffer());
        result.sequenceBytes = sequenceBytes.byteLength;
        result.inputLooksLikeV3cSampleStream = looksLikeV3cSampleStream(sequenceBytes);

        // Probe: parse the bytes. A non-GS4 `.bin` typically throws here, in
        // which case we leave `handled = false` and let the caller fall back.
        const parseStart = performance.now();
        await provider.loadFromBytes(sequenceBytes);
        result.parseTimingMs = Math.round((performance.now() - parseStart) * 100) / 100;
        result.parserOk = true;

        const frameCount = provider.getFrameCount();
        const streams = provider.getStreamInfo();
        const regions = provider.getResolvedPackedRegions();
        result.frameCount = frameCount;
        result.streamCount = streams.length;
        result.streams = streams.map(s => ({ name: s.name, width: s.width, height: s.height }));
        result.segmentCount = frameCount * streams.length;
        result.resolvedRegionCount = regions.length;
        result.regionsPerGof = frameCount > 0 ? regions.length / frameCount : null;

        const streamNames = new Set(streams.map(s => s.name));
        const hasRequiredStreams = REQUIRED_STREAMS.every(name => streamNames.has(name));
        const structureOk = frameCount > 0 && hasRequiredStreams && regions.length > 0;
        result.detectedAsGs4Sequence = structureOk;

        if (!structureOk) {
            // Parsed, but not a GS4 sequence we can render: do not take over.
            result.error = `Not a renderable GS4 sequence (frameCount=${frameCount}, streams=[${[...streamNames].join(',')}], regions=${regions.length})`;
            return result;
        }

        const radiusParam = parseInt(cfg.cacheRadiusParam ?? '2', 10);
        const cacheRadius = Number.isFinite(radiusParam) ? Math.max(0, Math.min(frameCount, radiusParam)) : 2;
        result.cacheRadius = cacheRadius;

        // Tear down any previous file-handler sequence before installing the new one.
        disposeActiveGs4UploadedSequence();

        const frameSource = new UploadedGs4FrameSource({
            provider,
            sequenceBytes,
            wasmJsUrl: cfg.gs4WasmJsUrl,
            wasmWasmUrl: cfg.gs4WasmWasmUrl,
            shMode: cfg.shMode,
            outputMode: cfg.outputMode,
            labelPrefix: 'fileHandlerUploadedSequence'
        });
        // The frame source now owns the provider's lifetime (released on dispose).
        providerOwned = false;
        result.sourceLabel = frameSource.sourceLabel;
        result.resolvedWasmUrls = cfg.resolvedWasmUrls;

        activeController = createGs4SequenceController(scene, events, {
            frameSource,
            frameCount,
            cacheRadius,
            shMode: cfg.shMode,
            outputMode: cfg.outputMode,
            directPropsPreviouslyValidated: cfg.outputMode === 'directProps',
            expectedSplatCount: null,
            expectedPropertyCount: null,
            reportUrl: null,
            panelTitle: 'GS4 file-handler sequence',
            panelId: 'gs4-file-handler-uploaded-sequence-status',
            globalKeys: {
                report: '__gs4FileHandlerUploadedSequence',
                setFrame: '__gs4FileHandlerUploadedSequenceSetFrame',
                status: '__gs4FileHandlerUploadedSequenceStatus',
                cache: '__gs4FileHandlerUploadedSequenceCache'
            }
        });

        result.handled = true;
        window.__gs4FileHandlerUsed = true;
        window.__gs4FileHandlerUploadedSequenceInfo = { ...result, currentFrame: 0, active: true };

        console.log('[GS4 file-handler] uploaded sequence installed', {
            filename: file.name, frameCount, streamCount: streams.length, regionCount: regions.length, cacheRadius
        });
        return result;
    } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
        window.__gs4FileHandlerUploadedSequenceInfo = { ...result, currentFrame: null, active: false };
        return result;
    } finally {
        // If we did not hand the provider over to a frame source, release it so we
        // never leave a half-initialized parser context behind.
        if (providerOwned) {
            try {
                provider.destroy();
            } catch {
                // best-effort
            }
        }
    }
};
