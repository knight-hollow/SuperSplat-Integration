/**
 * GS4 frame source abstraction.
 *
 * Decouples the Gs4SequenceController/FrameCache from where per-frame inputs
 * come from. A frame source knows the frame count and how to produce a fully
 * loaded `Gs4LiveFrameResult` for a given frame index. Two implementations:
 *
 *   - StaticGs4FrameSource: the legacy fixed-URL path (defaultUrls + the
 *     hardcoded packed-region layout inside loadGs4LiveFrame's buildMaps). Keeps
 *     all existing smoke modes working unchanged.
 *   - UploadedGs4FrameSource: drives loadGs4LiveFrame from a
 *     VpccUploadedSequenceProvider — frame count, per-frame Annex-B HEVC segment
 *     bytes, and the resolved packed-region table all come from the parser. No
 *     static URLs, no hardcoded region constants.
 */

import {
    defaultUrls,
    loadGs4LiveFrame,
    type Gs4LiveFrameResult,
    type Gs4OutputMode
} from './gs4-live-smoke';
import type { ShMode } from './gs4-static-smoke';
import type { VpccStreamName, VpccUploadedSequenceProvider } from './vpcc-uploaded-sequence-provider';

export interface Gs4FrameSource {
    readonly sourceLabel: string;
    getFrameCount(): number;
    loadFrame(frameIndex: number): Promise<Gs4LiveFrameResult>;
    releaseAll?(): void;
}

type CommonOptions = {
    shMode: ShMode;
    outputMode: Gs4OutputMode;
};

// Legacy fixed-URL frame source (test8bit3 has 3 GOFs). Behavior identical to
// the original controller loader.
export class StaticGs4FrameSource implements Gs4FrameSource {
    readonly sourceLabel: string;

    private readonly frameCount: number;

    private readonly apiRoot?: string;

    private readonly shMode: ShMode;

    private readonly outputMode: Gs4OutputMode;

    constructor(options: CommonOptions & { frameCount: number; apiRoot?: string }) {
        this.frameCount = options.frameCount;
        this.apiRoot = options.apiRoot;
        this.shMode = options.shMode;
        this.outputMode = options.outputMode;
        this.sourceLabel = `staticSegments-${options.outputMode}`;
    }

    getFrameCount(): number {
        return this.frameCount;
    }

    loadFrame(frameIndex: number): Promise<Gs4LiveFrameResult> {
        const gofIndex = Math.max(0, Math.min(this.frameCount - 1, Math.floor(frameIndex)));
        return loadGs4LiveFrame(gofIndex, {
            urls: defaultUrls(gofIndex, this.apiRoot),
            shMode: this.shMode,
            outputMode: this.outputMode,
            sourceLabel: `${this.sourceLabel}-frame${frameIndex}`
        });
    }
}

// Uploaded-sequence frame source: everything (frameCount / segments / regions)
// comes from the parsed sequence.bin via the provider. JS-owned bytes only.
export class UploadedGs4FrameSource implements Gs4FrameSource {
    readonly sourceLabel: string;

    private readonly provider: VpccUploadedSequenceProvider;

    private readonly sequenceBytes: Uint8Array;

    private readonly wasmJsUrl: string;

    private readonly wasmWasmUrl: string;

    private readonly shMode: ShMode;

    private readonly outputMode: Gs4OutputMode;

    private readonly dims: Record<VpccStreamName, { width: number; height: number }>;

    constructor(options: CommonOptions & {
        provider: VpccUploadedSequenceProvider;
        sequenceBytes: Uint8Array;
        wasmJsUrl: string;
        wasmWasmUrl: string;
        // Distinguishes the direct-fetch smoke ("uploadedSequence") from the
        // production file-handler path ("fileHandlerUploadedSequence").
        labelPrefix?: string;
    }) {
        this.provider = options.provider;
        this.sequenceBytes = options.sequenceBytes;
        this.wasmJsUrl = options.wasmJsUrl;
        this.wasmWasmUrl = options.wasmWasmUrl;
        this.shMode = options.shMode;
        this.outputMode = options.outputMode;
        this.sourceLabel = `${options.labelPrefix ?? 'uploadedSequence'}-${options.outputMode}`;
        this.dims = {} as Record<VpccStreamName, { width: number; height: number }>;
        for (const stream of options.provider.getStreamInfo()) {
            this.dims[stream.name] = { width: stream.width, height: stream.height };
        }
    }

    getFrameCount(): number {
        return this.provider.getFrameCount();
    }

    loadFrame(frameIndex: number): Promise<Gs4LiveFrameResult> {
        const regions = this.provider
            .getResolvedPackedRegions()
            .filter(region => region.gofIndex === frameIndex);
        const geometry = this.provider.getFrameSegment(frameIndex, 'geometry');
        const packed0 = this.provider.getFrameSegment(frameIndex, 'packed_0');
        const packed1 = this.provider.getFrameSegment(frameIndex, 'packed_1');
        return loadGs4LiveFrame(frameIndex, {
            frameInput: {
                sequenceBytes: this.sequenceBytes,
                geometry: { bytes: geometry, width: this.dims.geometry.width, height: this.dims.geometry.height },
                packed0: { bytes: packed0, width: this.dims.packed_0.width, height: this.dims.packed_0.height },
                packed1: { bytes: packed1, width: this.dims.packed_1.width, height: this.dims.packed_1.height },
                regions
            },
            wasmJsUrl: this.wasmJsUrl,
            wasmWasmUrl: this.wasmWasmUrl,
            shMode: this.shMode,
            outputMode: this.outputMode,
            expectedSplatCount: null,
            expectedPropertyCount: null,
            sourceLabel: `${this.sourceLabel}-frame${frameIndex}`
        });
    }

    releaseAll(): void {
        this.provider.release();
    }
}
