// Default-off uploaded-sequence -> controller/cache/render smoke.
//
// Enabled via:
//   ?gs4UploadedSequenceControllerSmoke=1&gs4OutputMode=directProps&gs4ShMode=channel-major&gs4CacheRadius=2
//
// Flow: fetch sequence.bin -> VpccUploadedSequenceProvider.loadFromBytes ->
// frameCount/per-frame segment bytes/resolved regions from the parser ->
// events.fire('timeline.setFrames', frameCount) (inside the controller) -> the
// real timeline (0/1/2/1) drives the SAME Gs4SequenceController + Gs4FrameCache
// via an UploadedGs4FrameSource -> WebCodecs decode -> crop/unpack (dynamic
// regions) -> GS4 WASM reconstruction -> directProps -> GSplatData -> render.
//
// This path uses NO static segment URLs and NO hardcoded packed-region
// constants and NO hardcoded GOF count. It does not implement a production
// file-handler, autoplay, or preload-all, and is not wired as a global default.

import { createGs4SequenceController } from './gs4-sequence-controller';
import { UploadedGs4FrameSource } from './gs4-frame-source';
import type { Gs4OutputMode } from './gs4-live-smoke';
import type { ShMode } from './gs4-static-smoke';
import { VpccUploadedSequenceProvider } from './vpcc-uploaded-sequence-provider';
import type { Events } from '../events';
import type { Scene } from '../scene';

const DEFAULT_API_ROOT = 'http://127.0.0.1:3001/api/vpcc';

type UploadedControllerParserInfo = {
    sourceLabel: string;
    sequenceUrl: string;
    sequenceBytes: number;
    frameCount: number;
    streamCount: number;
    streams: Array<{ name: string; width: number; height: number }>;
    segmentCount: number;
    resolvedRegionCount: number;
    regionsPerGof: number | null;
    usedStaticSegmentUrls: false;
    usedHardcodedRegions: false;
    parseTimingMs: number;
    error?: string;
};

declare global {
    interface Window {
        __gs4UploadedSequenceControllerParserInfo?: UploadedControllerParserInfo;
    }
}

export const runGs4UploadedSequenceControllerSmoke = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4UploadedSequenceControllerSmoke') !== '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const apiRoot = params.get('gs4ApiRoot') || DEFAULT_API_ROOT;
    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    const outputMode: Gs4OutputMode = params.get('gs4OutputMode') === 'binary' ? 'binary' : 'directProps';
    const reportUrl = params.get('gs4ReportUrl');

    const sequenceUrl = params.get('sequenceUrl') || `${apiRoot}/gs4-live/sequence`;
    const parserWasmJsUrl = params.get('parserWasmJsUrl') || `${apiRoot}/vpcc-parser-wasm-js`;
    const parserWasmWasmUrl = params.get('parserWasmWasmUrl') || `${apiRoot}/vpcc-parser-wasm-wasm`;
    const gs4WasmJsUrl = params.get('wasmJsUrl') || `${apiRoot}/gs4-wasm-js`;
    const gs4WasmWasmUrl = params.get('wasmWasmUrl') || `${apiRoot}/gs4-wasm-wasm`;

    const provider = new VpccUploadedSequenceProvider({ wasmJsUrl: parserWasmJsUrl, wasmWasmUrl: parserWasmWasmUrl });

    const parserInfo: UploadedControllerParserInfo = {
        sourceLabel: `uploadedSequence-${outputMode}`,
        sequenceUrl,
        sequenceBytes: 0,
        frameCount: 0,
        streamCount: 0,
        streams: [],
        segmentCount: 0,
        resolvedRegionCount: 0,
        regionsPerGof: null,
        usedStaticSegmentUrls: false,
        usedHardcodedRegions: false,
        parseTimingMs: 0
    };

    try {
        const response = await fetch(sequenceUrl);
        if (!response.ok) throw new Error(`Failed to fetch sequence: ${response.status} ${sequenceUrl}`);
        const sequenceBytes = new Uint8Array(await response.arrayBuffer());
        parserInfo.sequenceBytes = sequenceBytes.byteLength;

        const parseStart = performance.now();
        await provider.loadFromBytes(sequenceBytes);
        parserInfo.parseTimingMs = Math.round((performance.now() - parseStart) * 100) / 100;

        const frameCount = provider.getFrameCount();
        const streams = provider.getStreamInfo();
        const regions = provider.getResolvedPackedRegions();
        parserInfo.frameCount = frameCount;
        parserInfo.streamCount = streams.length;
        parserInfo.streams = streams.map(s => ({ name: s.name, width: s.width, height: s.height }));
        parserInfo.segmentCount = frameCount * streams.length;
        parserInfo.resolvedRegionCount = regions.length;
        parserInfo.regionsPerGof = frameCount > 0 ? regions.length / frameCount : null;
        window.__gs4UploadedSequenceControllerParserInfo = parserInfo;

        if (frameCount <= 0) throw new Error('Parser reported zero frames');

        const radiusParam = parseInt(params.get('gs4CacheRadius') ?? '2', 10);
        const cacheRadius = Number.isFinite(radiusParam) ? Math.max(0, Math.min(frameCount, radiusParam)) : 2;

        const frameSource = new UploadedGs4FrameSource({
            provider,
            sequenceBytes,
            wasmJsUrl: gs4WasmJsUrl,
            wasmWasmUrl: gs4WasmWasmUrl,
            shMode,
            outputMode
        });

        createGs4SequenceController(scene, events, {
            frameSource,
            frameCount,
            cacheRadius,
            shMode,
            outputMode,
            directPropsPreviouslyValidated: outputMode === 'directProps',
            reportUrl,
            panelTitle: 'GS4 uploaded-sequence controller',
            panelId: 'gs4-uploaded-sequence-controller-status',
            globalKeys: {
                report: '__gs4UploadedSequenceController',
                setFrame: '__gs4UploadedSequenceControllerSetFrame',
                status: '__gs4UploadedSequenceControllerStatus',
                cache: '__gs4UploadedSequenceControllerCache'
            }
        });

        console.log('[GS4 uploaded sequence controller smoke] active', {
            frameCount, streamCount: streams.length, regionCount: regions.length, cacheRadius, outputMode, shMode
        });
    } catch (error) {
        parserInfo.error = error instanceof Error ? error.message : String(error);
        window.__gs4UploadedSequenceControllerParserInfo = parserInfo;
        provider.destroy();
        console.error('[GS4 uploaded sequence controller smoke] failed', error);
    }
};
