// Default-off uploaded-sequence parser smoke.
//
// Enabled via `?gs4UploadedSequenceSmoke=1`. It fetches a `sequence.bin` byte
// buffer (served by the runner's local server), parses it entirely in the
// browser via VpccUploadedSequenceProvider, and reports the extracted
// metadata (frameCount, streams, per-frame segments + sizes/SHA, resolved
// packed regions). It performs NO WebCodecs decode, NO reconstruction, and NO
// SuperSplat render. It does not add anything to the scene.

import { VpccUploadedSequenceProvider } from './vpcc-uploaded-sequence-provider';
import type { VpccResolvedRegion, VpccStreamInfo } from './vpcc-uploaded-sequence-provider';

const DEFAULT_API_ROOT = 'http://127.0.0.1:3001/api/vpcc';

type SegmentSummary = {
    frameIndex: number;
    stream: string;
    byteLength: number;
    sha256: string;
};

type UploadedSequenceSmokeReport = {
    ok: boolean;
    mode: 'gs4-uploaded-sequence-parser-smoke';
    sequenceUrl: string;
    sequenceExists: boolean;
    sequenceBytes: number;
    frameCount: number;
    streamCount: number;
    streams: VpccStreamInfo[];
    segmentCount: number;
    segments: SegmentSummary[];
    perFrameSegments: Record<number, Record<string, number>>;
    resolvedRegionCount: number;
    regionsPerGof: number | null;
    mapsPerGof: number | null;
    packed0Roles: string[];
    packed1Roles: string[];
    regions: VpccResolvedRegion[];
    parseTimingMs: number;
    error?: string;
};

declare global {
    interface Window {
        __gs4UploadedSequenceSmoke?: UploadedSequenceSmokeReport;
        __gs4RunUploadedSequenceParserSmoke?: (sequenceUrl?: string) => Promise<UploadedSequenceSmokeReport>;
    }
}

const toHex = (buffer: ArrayBuffer) => {
    const bytes = new Uint8Array(buffer);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
};

const sha256Hex = async (data: Uint8Array): Promise<string> => {
    // crypto.subtle requires a standalone ArrayBuffer view.
    const copy = data.slice();
    const digest = await crypto.subtle.digest('SHA-256', copy);
    return toHex(digest);
};

const postJson = async (reportUrl: string | null, report: UploadedSequenceSmokeReport) => {
    if (!reportUrl) return;
    try {
        await fetch(reportUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(report)
        });
    } catch {
        // best-effort reporting only
    }
};

export const runGs4UploadedSequenceParserSmoke = async () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4UploadedSequenceSmoke') !== '1') return;

    const apiRoot = params.get('gs4ApiRoot') || DEFAULT_API_ROOT;
    const reportUrl = params.get('gs4ReportUrl');
    const defaultSequenceUrl = params.get('sequenceUrl') || `${apiRoot}/gs4-live/sequence`;
    const wasmJsUrl = params.get('parserWasmJsUrl') || `${apiRoot}/vpcc-parser-wasm-js`;
    const wasmWasmUrl = params.get('parserWasmWasmUrl') || `${apiRoot}/vpcc-parser-wasm-wasm`;

    const run = async (sequenceUrl: string): Promise<UploadedSequenceSmokeReport> => {
        const report: UploadedSequenceSmokeReport = {
            ok: false,
            mode: 'gs4-uploaded-sequence-parser-smoke',
            sequenceUrl,
            sequenceExists: false,
            sequenceBytes: 0,
            frameCount: 0,
            streamCount: 0,
            streams: [],
            segmentCount: 0,
            segments: [],
            perFrameSegments: {},
            resolvedRegionCount: 0,
            regionsPerGof: null,
            mapsPerGof: null,
            packed0Roles: [],
            packed1Roles: [],
            regions: [],
            parseTimingMs: 0
        };

        const provider = new VpccUploadedSequenceProvider({ wasmJsUrl, wasmWasmUrl });
        try {
            const response = await fetch(sequenceUrl);
            if (!response.ok) throw new Error(`Failed to fetch sequence: ${response.status} ${sequenceUrl}`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            report.sequenceExists = bytes.byteLength > 0;
            report.sequenceBytes = bytes.byteLength;

            const start = performance.now();
            await provider.loadFromBytes(bytes);
            report.parseTimingMs = Math.round((performance.now() - start) * 100) / 100;

            report.frameCount = provider.getFrameCount();
            report.streams = provider.getStreamInfo();
            report.streamCount = report.streams.length;

            for (let frame = 0; frame < report.frameCount; frame++) {
                report.perFrameSegments[frame] = {};
                for (const stream of report.streams) {
                    const segment = provider.getFrameSegment(frame, stream.name);
                    report.segments.push({
                        frameIndex: frame,
                        stream: stream.name,
                        byteLength: segment.byteLength,
                        sha256: await sha256Hex(segment)
                    });
                    report.perFrameSegments[frame][stream.name] = segment.byteLength;
                }
            }
            report.segmentCount = report.segments.length;

            const regions = provider.getResolvedPackedRegions();
            report.regions = regions;
            report.resolvedRegionCount = regions.length;
            report.regionsPerGof = report.frameCount > 0 ? regions.length / report.frameCount : null;
            // maps per GOF: 1 geometry map + one attribute map per packed region.
            report.mapsPerGof = report.regionsPerGof !== null ? report.regionsPerGof + 1 : null;

            const rolesFor = (videoName: string) =>
                [...new Set(regions.filter((r) => r.gofIndex === 0 && r.packedVideoName === videoName).map((r) => r.semanticRole))].sort();
            report.packed0Roles = rolesFor('packed_0');
            report.packed1Roles = rolesFor('packed_1');

            report.ok = report.sequenceExists && report.frameCount > 0 && report.streamCount > 0 && report.resolvedRegionCount > 0;
        } catch (error) {
            report.error = error instanceof Error ? error.message : String(error);
            report.ok = false;
        } finally {
            provider.destroy();
        }

        window.__gs4UploadedSequenceSmoke = report;
        await postJson(reportUrl, report);
        return report;
    };

    window.__gs4RunUploadedSequenceParserSmoke = (sequenceUrl?: string) => run(sequenceUrl || defaultSequenceUrl);

    try {
        const report = await run(defaultSequenceUrl);
        console.log('[GS4 uploaded sequence parser smoke] done', report);
    } catch (error) {
        console.error('[GS4 uploaded sequence parser smoke] failed', error);
    }
};
