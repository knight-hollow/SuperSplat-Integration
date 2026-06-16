type DecodeProbeAttempt = {
    codec: string;
    hardwareAcceleration: HardwareAcceleration;
    optimizeForLatency: boolean;
    isConfigSupported: boolean | null;
    isConfigSupportedError: string | null;
    configure: {
        success: boolean;
        errorName: string | null;
        errorMessage: string | null;
    };
    decode: {
        success: boolean;
        errorName: string | null;
        errorMessage: string | null;
    };
    flush: {
        success: boolean;
        errorName: string | null;
        errorMessage: string | null;
    };
    output: {
        callbackReached: boolean;
        count: number;
        frameInfo: {
            codedWidth: number;
            codedHeight: number;
            displayWidth: number;
            displayHeight: number;
            format: string | null;
        } | null;
        copyTo: {
            success: boolean;
            allocationSize: number | null;
            layouts: Array<{ offset: number; stride: number; rows: number | null }>;
            lumaStats: ReturnType<typeof stats> | null;
            errorName: string | null;
            errorMessage: string | null;
        };
    };
    firstFailureStage: 'support' | 'configure' | 'decode' | 'flush' | 'output' | null;
};

type DecodeProbeReport = {
    ok: boolean;
    browser: {
        userAgent: string;
        videoDecoderExists: boolean;
        encodedVideoChunkExists: boolean;
    };
    stream: {
        name: string;
        gofIndex: number;
        url: string;
        byteLength: number;
        width: number;
        height: number;
    };
    candidates: string[];
    testedHardwareAcceleration: HardwareAcceleration[];
    testedOptimizeForLatency: boolean[];
    attempts: DecodeProbeAttempt[];
    summary: {
        anyConfigureSuccess: boolean;
        anyOutputCallback: boolean;
        anyCopyToSuccess: boolean;
        selectedCodec: string | null;
        firstSuccess: DecodeProbeAttempt | null;
        firstFailurePoint: string | null;
    };
    error?: string;
};

declare global {
    interface Window {
        __gs4DecodeProbe?: DecodeProbeReport;
    }
}

const DEFAULT_API_ROOT = 'http://127.0.0.1:3001/api/vpcc';
const PACKED1_WIDTH = 4096;
const PACKED1_HEIGHT = 9984;

const codecCandidates = [
    'hev1.1.6.L120.90',
    'hvc1.1.6.L120.90',
    'hev1.2.4.L120.90',
    'hvc1.2.4.L120.90'
];

const hardwareAccelerationOptions: HardwareAcceleration[] = [
    'prefer-hardware',
    'prefer-software',
    'no-preference'
];

const optimizeForLatencyOptions = [false, true];

const errorInfo = (error: unknown) => ({
    name: error instanceof Error ? error.name : null,
    message: error instanceof Error ? error.message : String(error)
});

const stats = (values: Uint8Array, limit = 16) => {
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

const testConfig = async (
    segmentBytes: Uint8Array,
    codec: string,
    hardwareAcceleration: HardwareAcceleration,
    optimizeForLatency: boolean
): Promise<DecodeProbeAttempt> => {
    const config: VideoDecoderConfig = {
        codec,
        codedWidth: PACKED1_WIDTH,
        codedHeight: PACKED1_HEIGHT,
        hardwareAcceleration,
        optimizeForLatency
    };

    const attempt: DecodeProbeAttempt = {
        codec,
        hardwareAcceleration,
        optimizeForLatency,
        isConfigSupported: null,
        isConfigSupportedError: null,
        configure: {
            success: false,
            errorName: null,
            errorMessage: null
        },
        decode: {
            success: false,
            errorName: null,
            errorMessage: null
        },
        flush: {
            success: false,
            errorName: null,
            errorMessage: null
        },
        output: {
            callbackReached: false,
            count: 0,
            frameInfo: null,
            copyTo: {
                success: false,
                allocationSize: null,
                layouts: [],
                lumaStats: null,
                errorName: null,
                errorMessage: null
            }
        },
        firstFailureStage: null
    };

    try {
        const support = await VideoDecoder.isConfigSupported(config);
        attempt.isConfigSupported = support.supported;
    } catch (error) {
        const info = errorInfo(error);
        attempt.isConfigSupported = false;
        attempt.isConfigSupportedError = info.message;
        attempt.firstFailureStage = 'support';
        return attempt;
    }

    let outputFrame: VideoFrame | null = null;
    let asyncDecoderError: Error | null = null;
    const decoder = new VideoDecoder({
        output(frame) {
            attempt.output.callbackReached = true;
            attempt.output.count++;
            outputFrame?.close();
            outputFrame = frame;
        },
        error(error) {
            asyncDecoderError = error;
        }
    });
    const closeDecoder = () => {
        try {
            decoder.close();
        } catch {
            // Some WebCodecs failures synchronously close the codec before cleanup runs.
        }
    };

    try {
        decoder.configure(config);
        attempt.configure.success = true;
    } catch (error) {
        const info = errorInfo(error);
        attempt.configure.errorName = info.name;
        attempt.configure.errorMessage = info.message;
        attempt.firstFailureStage = 'configure';
        closeDecoder();
        return attempt;
    }

    try {
        decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: segmentBytes }));
        attempt.decode.success = true;
    } catch (error) {
        const info = errorInfo(error);
        attempt.decode.errorName = info.name;
        attempt.decode.errorMessage = info.message;
        attempt.firstFailureStage = 'decode';
        closeDecoder();
        return attempt;
    }

    try {
        await decoder.flush();
        attempt.flush.success = true;
    } catch (error) {
        const info = errorInfo(error);
        attempt.flush.errorName = info.name;
        attempt.flush.errorMessage = info.message;
        attempt.firstFailureStage = 'flush';
    }
    closeDecoder();

    if (asyncDecoderError && !attempt.firstFailureStage) {
        attempt.firstFailureStage = 'flush';
        attempt.flush.errorName = asyncDecoderError.name;
        attempt.flush.errorMessage = asyncDecoderError.message;
    }

    if (!outputFrame) {
        attempt.firstFailureStage = attempt.firstFailureStage || 'output';
        return attempt;
    }

    attempt.output.frameInfo = {
        codedWidth: outputFrame.codedWidth,
        codedHeight: outputFrame.codedHeight,
        displayWidth: outputFrame.displayWidth,
        displayHeight: outputFrame.displayHeight,
        format: outputFrame.format
    };

    try {
        const allocationSize = outputFrame.allocationSize();
        const copyBuffer = new Uint8Array(allocationSize);
        const layouts = await outputFrame.copyTo(copyBuffer);
        const luma = extractPlane(copyBuffer, layouts[0], PACKED1_WIDTH, PACKED1_HEIGHT);
        attempt.output.copyTo = {
            success: true,
            allocationSize,
            layouts: layouts.map((layout) => ({
                offset: layout.offset,
                stride: layout.stride,
                rows: (layout as PlaneLayout & { rows?: number }).rows ?? null
            })),
            lumaStats: stats(luma),
            errorName: null,
            errorMessage: null
        };
    } catch (error) {
        const info = errorInfo(error);
        attempt.output.copyTo.errorName = info.name;
        attempt.output.copyTo.errorMessage = info.message;
        attempt.firstFailureStage = attempt.firstFailureStage || 'output';
    } finally {
        outputFrame.close();
    }

    return attempt;
};

const postReport = async (reportUrl: string | null, report: DecodeProbeReport) => {
    if (!reportUrl) return;
    await fetch(reportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report)
    });
};

const buildSummary = (attempts: DecodeProbeAttempt[]) => {
    const firstSuccess = attempts.find((attempt) => attempt.output.copyTo.success) ?? null;
    const firstConfigureFailure = attempts.find((attempt) => attempt.firstFailureStage) ?? null;
    return {
        anyConfigureSuccess: attempts.some((attempt) => attempt.configure.success),
        anyOutputCallback: attempts.some((attempt) => attempt.output.callbackReached),
        anyCopyToSuccess: !!firstSuccess,
        selectedCodec: firstSuccess?.codec ?? null,
        firstSuccess,
        firstFailurePoint: firstConfigureFailure
            ? `${firstConfigureFailure.codec} / ${firstConfigureFailure.hardwareAcceleration} / optimizeForLatency=${firstConfigureFailure.optimizeForLatency}: ${firstConfigureFailure.firstFailureStage}`
            : null
    };
};

const runGs4DecodeProbe = async () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4DecodeProbe') !== '1') return;

    const streamName = params.get('stream') || 'packed_1';
    const gofIndex = Number(params.get('gof') ?? 0);
    const reportUrl = params.get('gs4ReportUrl');
    if (streamName !== 'packed_1') {
        throw new Error(`GS4 decode probe currently supports only packed_1, got ${streamName}`);
    }
    if (gofIndex !== 0) {
        throw new Error(`GS4 decode probe currently supports only GOF0, got GOF${gofIndex}`);
    }

    const streamUrl = params.get('streamUrl') || `${DEFAULT_API_ROOT}/gs4-live/packed-1-gof-0`;
    let report: DecodeProbeReport;
    try {
        if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
            throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
        }

        const response = await fetch(streamUrl, { cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`Failed to fetch ${streamUrl}: ${response.status} ${response.statusText}`);
        }
        const segmentBytes = new Uint8Array(await response.arrayBuffer());
        const attempts: DecodeProbeAttempt[] = [];
        for (const codec of codecCandidates) {
            for (const hardwareAcceleration of hardwareAccelerationOptions) {
                for (const optimizeForLatency of optimizeForLatencyOptions) {
                    attempts.push(await testConfig(segmentBytes, codec, hardwareAcceleration, optimizeForLatency));
                }
            }
        }

        report = {
            ok: attempts.some((attempt) => attempt.output.copyTo.success),
            browser: {
                userAgent: window.navigator?.userAgent ?? '',
                videoDecoderExists: 'VideoDecoder' in window,
                encodedVideoChunkExists: 'EncodedVideoChunk' in window
            },
            stream: {
                name: streamName,
                gofIndex,
                url: streamUrl,
                byteLength: segmentBytes.byteLength,
                width: PACKED1_WIDTH,
                height: PACKED1_HEIGHT
            },
            candidates: codecCandidates,
            testedHardwareAcceleration: hardwareAccelerationOptions,
            testedOptimizeForLatency: optimizeForLatencyOptions,
            attempts,
            summary: buildSummary(attempts)
        };
    } catch (error) {
        report = {
            ok: false,
            browser: {
                userAgent: window.navigator?.userAgent ?? '',
                videoDecoderExists: 'VideoDecoder' in window,
                encodedVideoChunkExists: 'EncodedVideoChunk' in window
            },
            stream: {
                name: streamName,
                gofIndex,
                url: streamUrl,
                byteLength: 0,
                width: PACKED1_WIDTH,
                height: PACKED1_HEIGHT
            },
            candidates: codecCandidates,
            testedHardwareAcceleration: hardwareAccelerationOptions,
            testedOptimizeForLatency: optimizeForLatencyOptions,
            attempts: [],
            summary: {
                anyConfigureSuccess: false,
                anyOutputCallback: false,
                anyCopyToSuccess: false,
                selectedCodec: null,
                firstSuccess: null,
                firstFailurePoint: null
            },
            error: error instanceof Error ? error.message : String(error)
        };
    }

    window.__gs4DecodeProbe = report;
    console.log('[GS4 decode probe] packed_1 result', report);
    await postReport(reportUrl, report);
};

export {
    runGs4DecodeProbe
};
