// Browser-side V-PCC / GS4 uploaded sequence provider.
//
// Wraps the lightweight `vpcc-sequence-parser-wasm` module (built from
// source/app/VpccSequenceParserWasm in the TMC2/GS4 repo). It parses a
// `sequence.bin` byte buffer entirely in the browser and exposes:
//   - frame (GOF) count
//   - stream info (geometry / packed_0 / packed_1 ...)
//   - per-(frame, stream) Annex-B HEVC substream bytes (for a WebCodecs loader)
//   - resolved packed-region metadata
//
// It performs NO reconstruction, NO WebCodecs decode, and NO rendering. All
// data read from the WASM heap is immediately copied into JS-owned arrays; the
// WASM context is the only long-lived owner inside the module and is released
// via `release()` / `destroy()`.

export type VpccStreamName = 'geometry' | 'packed_0' | 'packed_1' | string;

export type VpccStreamInfo = {
    index: number;
    name: VpccStreamName;
    type: string;
    width: number;
    height: number;
    gofCount: number;
};

export type VpccResolvedRegion = {
    gofIndex: number;
    regionIndexInGof: number;
    packedMapIndex: number;
    packedVideoName: string;
    semanticRole: string;
    regionTypeId: number;
    attrIndex: number;
    attrPartitionIndex: number;
    attrTypeId: number;
    packedX: number;
    packedY: number;
    packedWidth: number;
    packedHeight: number;
    unpackX: number;
    unpackY: number;
    packedVideoWidth: number;
    packedVideoHeight: number;
    rotationFlag: boolean;
    constituentFrameIndex: number;
    tileId: number;
    mapIndex: number;
};

type ParserWasmModule = {
    ccall: (name: string, returnType: string | null, argTypes: string[], args: unknown[]) => any;
    _malloc: (size: number) => number;
    _free: (ptr: number) => void;
    HEAPU8: Uint8Array;
};

declare global {
    interface Window {
        VpccSequenceParserModule?: (options?: {
            locateFile?: (path: string, prefix: string) => string;
            print?: (message: string) => void;
            printErr?: (message: string) => void;
        }) => Promise<ParserWasmModule>;
    }
}

// Region integer field identifiers (must match VpccSequenceParserCAPI.h).
const REGION_FIELD = {
    gofIndex: 0,
    regionIndexInGof: 1,
    packedMapIndex: 2,
    regionTypeId: 3,
    attrIndex: 4,
    attrPartitionIndex: 5,
    attrTypeId: 6,
    packedX: 7,
    packedY: 8,
    packedWidth: 9,
    packedHeight: 10,
    unpackX: 11,
    unpackY: 12,
    packedVideoWidth: 13,
    packedVideoHeight: 14,
    rotationFlag: 15,
    constituentFrameIndex: 16,
    tileId: 17,
    mapIndex: 18
} as const;

const loadParserFactory = async (wasmJsUrl: string) => {
    if (typeof window.VpccSequenceParserModule === 'function') return;
    await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.async = true;
        script.src = wasmJsUrl;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Failed to load VPCC parser WASM script from ${wasmJsUrl}`));
        document.head.appendChild(script);
    });
    if (typeof window.VpccSequenceParserModule !== 'function') {
        throw new Error('VpccSequenceParserModule did not register on window');
    }
};

export interface VpccUploadedSequenceProviderLike {
    loadFromBytes(bytes: Uint8Array): Promise<void>;
    getFrameCount(): number;
    getStreamInfo(): VpccStreamInfo[];
    getFrameSegment(frameIndex: number, streamName: VpccStreamName): Uint8Array;
    getResolvedPackedRegions(): VpccResolvedRegion[];
    getFrameUrlsOrBlobs(frameIndex: number): {
        geometry: Blob;
        packed0: Blob;
        packed1: Blob;
        regions: VpccResolvedRegion[];
    };
}

export class VpccUploadedSequenceProvider implements VpccUploadedSequenceProviderLike {
    private module: ParserWasmModule | null = null;

    private handle = 0;

    private loaded = false;

    private frameCount = 0;

    private streams: VpccStreamInfo[] = [];

    private regions: VpccResolvedRegion[] = [];

    private readonly wasmJsUrl: string;

    private readonly wasmWasmUrl: string;

    constructor(options: { wasmJsUrl: string; wasmWasmUrl: string }) {
        this.wasmJsUrl = options.wasmJsUrl;
        this.wasmWasmUrl = options.wasmWasmUrl;
    }

    private async ensureModule(): Promise<ParserWasmModule> {
        if (this.module) return this.module;
        await loadParserFactory(this.wasmJsUrl);
        this.module = await window.VpccSequenceParserModule!({
            locateFile: (file) => (file.endsWith('.wasm') ? this.wasmWasmUrl : file),
            print: (message) => console.log(`[VPCC parser WASM] ${message}`),
            printErr: (message) => console.warn(`[VPCC parser WASM] ${message}`)
        });
        return this.module;
    }

    async loadFromBytes(bytes: Uint8Array): Promise<void> {
        const module = await this.ensureModule();
        if (!this.handle) {
            this.handle = module.ccall('vpcc_parser_create_context', 'number', [], []) as number;
            if (!this.handle) throw new Error('vpcc_parser_create_context returned null');
        }

        // Copy input bytes into the WASM heap; the parser copies them into its
        // own context buffer, so we can free the input immediately after.
        const inputPtr = module._malloc(bytes.byteLength);
        if (!inputPtr) throw new Error('Failed to allocate WASM input buffer for sequence bytes');
        try {
            module.HEAPU8.set(bytes, inputPtr);
            const rc = module.ccall(
                'vpcc_parser_load_from_bytes',
                'number',
                ['number', 'number', 'number'],
                [this.handle, inputPtr, bytes.byteLength]
            ) as number;
            if (rc !== 0) {
                const error = module.ccall('vpcc_parser_get_last_error', 'string', ['number'], [this.handle]) as string;
                throw new Error(`vpcc_parser_load_from_bytes failed (rc=${rc}): ${error}`);
            }
        } finally {
            module._free(inputPtr);
        }

        this.frameCount = module.ccall('vpcc_parser_get_frame_count', 'number', ['number'], [this.handle]) as number;

        const streamCount = module.ccall('vpcc_parser_get_stream_count', 'number', ['number'], [this.handle]) as number;
        this.streams = [];
        for (let i = 0; i < streamCount; i++) {
            this.streams.push({
                index: i,
                name: module.ccall('vpcc_parser_get_stream_name', 'string', ['number', 'number'], [this.handle, i]) as string,
                type: module.ccall('vpcc_parser_get_stream_type', 'string', ['number', 'number'], [this.handle, i]) as string,
                width: module.ccall('vpcc_parser_get_stream_width', 'number', ['number', 'number'], [this.handle, i]) as number,
                height: module.ccall('vpcc_parser_get_stream_height', 'number', ['number', 'number'], [this.handle, i]) as number,
                gofCount: this.frameCount
            });
        }

        const regionCount = module.ccall('vpcc_parser_get_region_count', 'number', ['number'], [this.handle]) as number;
        this.regions = [];
        const field = (regionIndex: number, fieldId: number) =>
            module.ccall('vpcc_parser_get_region_field', 'number', ['number', 'number', 'number'], [this.handle, regionIndex, fieldId]) as number;
        for (let i = 0; i < regionCount; i++) {
            this.regions.push({
                gofIndex: field(i, REGION_FIELD.gofIndex),
                regionIndexInGof: field(i, REGION_FIELD.regionIndexInGof),
                packedMapIndex: field(i, REGION_FIELD.packedMapIndex),
                packedVideoName: module.ccall('vpcc_parser_get_region_packed_video_name', 'string', ['number', 'number'], [this.handle, i]) as string,
                semanticRole: module.ccall('vpcc_parser_get_region_role', 'string', ['number', 'number'], [this.handle, i]) as string,
                regionTypeId: field(i, REGION_FIELD.regionTypeId),
                attrIndex: field(i, REGION_FIELD.attrIndex),
                attrPartitionIndex: field(i, REGION_FIELD.attrPartitionIndex),
                attrTypeId: field(i, REGION_FIELD.attrTypeId),
                packedX: field(i, REGION_FIELD.packedX),
                packedY: field(i, REGION_FIELD.packedY),
                packedWidth: field(i, REGION_FIELD.packedWidth),
                packedHeight: field(i, REGION_FIELD.packedHeight),
                unpackX: field(i, REGION_FIELD.unpackX),
                unpackY: field(i, REGION_FIELD.unpackY),
                packedVideoWidth: field(i, REGION_FIELD.packedVideoWidth),
                packedVideoHeight: field(i, REGION_FIELD.packedVideoHeight),
                rotationFlag: field(i, REGION_FIELD.rotationFlag) !== 0,
                constituentFrameIndex: field(i, REGION_FIELD.constituentFrameIndex),
                tileId: field(i, REGION_FIELD.tileId),
                mapIndex: field(i, REGION_FIELD.mapIndex)
            });
        }

        this.loaded = true;
    }

    getFrameCount(): number {
        this.assertLoaded();
        return this.frameCount;
    }

    getStreamInfo(): VpccStreamInfo[] {
        this.assertLoaded();
        return this.streams.map((stream) => ({ ...stream }));
    }

    getFrameSegment(frameIndex: number, streamName: VpccStreamName): Uint8Array {
        this.assertLoaded();
        const module = this.module!;
        const stream = this.streams.find((s) => s.name === streamName);
        if (!stream) throw new Error(`Unknown stream "${streamName}"`);
        const ptr = module.ccall('vpcc_parser_get_segment_ptr', 'number', ['number', 'number', 'number'], [this.handle, frameIndex, stream.index]) as number;
        const len = module.ccall('vpcc_parser_get_segment_len', 'number', ['number', 'number', 'number'], [this.handle, frameIndex, stream.index]) as number;
        if (!ptr || !len) {
            throw new Error(`No segment for frame ${frameIndex} stream "${streamName}"`);
        }
        // Copy out of the WASM heap into a JS-owned array (re-read HEAPU8 in case
        // memory growth detached the previous view).
        return module.HEAPU8.slice(ptr, ptr + len);
    }

    getResolvedPackedRegions(): VpccResolvedRegion[] {
        this.assertLoaded();
        return this.regions.map((region) => ({ ...region }));
    }

    getFrameUrlsOrBlobs(frameIndex: number): {
        geometry: Blob;
        packed0: Blob;
        packed1: Blob;
        regions: VpccResolvedRegion[];
    } {
        this.assertLoaded();
        const toBlob = (name: VpccStreamName) => {
            const bytes = this.getFrameSegment(frameIndex, name);
            // getFrameSegment returns a JS-owned copy backed by a standalone
            // ArrayBuffer; use it directly as the Blob part.
            return new Blob([bytes.buffer as ArrayBuffer], { type: 'video/H265' });
        };
        return {
            geometry: toBlob('geometry'),
            packed0: toBlob('packed_0'),
            packed1: toBlob('packed_1'),
            regions: this.regions.filter((region) => region.gofIndex === frameIndex)
        };
    }

    release(): void {
        if (this.module && this.handle) {
            this.module.ccall('vpcc_parser_release', null, ['number'], [this.handle]);
        }
        this.loaded = false;
        this.streams = [];
        this.regions = [];
        this.frameCount = 0;
    }

    destroy(): void {
        if (this.module && this.handle) {
            this.module.ccall('vpcc_parser_destroy_context', null, ['number'], [this.handle]);
        }
        this.handle = 0;
        this.loaded = false;
        this.streams = [];
        this.regions = [];
        this.frameCount = 0;
    }

    private assertLoaded() {
        if (!this.loaded) throw new Error('VpccUploadedSequenceProvider: call loadFromBytes() first');
    }
}
