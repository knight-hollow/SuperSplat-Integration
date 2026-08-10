/**
 * GS4 sequence controller (default-off) with a limited frame cache window.
 *
 * Wires the validated WebCodecs -> WASM reconstruction path
 * (loadGs4LiveFrame(..., outputMode='directProps')) onto SuperSplat's real
 * timeline/frame control. It listens to the real `timeline.frame` event and
 * loads the matching frame on demand, keeping ONLY the current frame in the scene
 * (current-frame-only), while a Gs4FrameCache retains a k-radius..k+radius
 * window of prepared frame data in memory and evicts everything outside it.
 *
 * The frame inputs are supplied through a Gs4FrameSource abstraction, so the same
 * controller core drives both:
 *   - the legacy fixed-URL path (?gs4SequenceController=1, StaticGs4FrameSource);
 *   - the uploaded sequence path (UploadedGs4FrameSource), where frame count,
 *     segment bytes and the resolved packed-region table all come from the
 *     in-browser parser.
 *
 * Enabled via (static path):
 *   ?gs4SequenceController=1&gs4ShMode=channel-major&gs4OutputMode=directProps&gs4CacheRadius=2
 *
 * Reporting honesty: in directProps mode the controller does NOT run a native
 * reference byte comparison at runtime. The exact byte-for-byte equality of the
 * direct property buffers vs the binary parser path was validated separately in
 * the direct property validation phase. At runtime this controller reports
 * directPropsPreviouslyValidated + runtimeChecks (rc/splat/property/render),
 * and byteCompare is only 'exact'/'mismatch' when the binary fallback path
 * actually executed a reference comparison.
 *
 * Hard constraints (unchanged elsewhere): reconstruction math, WebCodecs
 * crop/unpack, and SH channel-major conversion are reused as-is; packed_1 is not
 * bypassed; the binary path stays available as a fallback (gs4OutputMode=binary).
 *
 * Out of scope (intentionally not implemented here): preload-all, autoplay,
 * production file-handler, holding multiple Splats in the scene.
 */

import { Gs4FrameCache, PRIORITY, type FrameState, type FrameCacheDebugState } from './gs4-frame-cache';
import { StaticGs4FrameSource, type Gs4FrameSource } from './gs4-frame-source';
import { type Gs4OutputMode } from './gs4-live-smoke';
import type { ShMode } from './gs4-static-smoke';
import type { Events } from '../events';
import type { Scene } from '../scene';
import { Splat } from '../splat';

const STATIC_GOF_COUNT = 3;
const EXPECTED_SPLAT_COUNT = 784455;
const EXPECTED_PROPERTY_COUNT = 59;

type CacheOutcome = 'hit' | 'in-flight-reuse' | 'miss-load';

type RuntimeChecks = {
    rcOk: boolean;
    splatCountOk: boolean;
    propertyCountOk: boolean;
    renderOk: boolean;
    nonFiniteOk: boolean;
};

type FrameSummary = {
    frameIndex: number;
    gofIndex: number;
    propertySource: Gs4OutputMode;
    splatCount: number;
    propertyCount: number;
    directPropsPreviouslyValidated: boolean;
    nativeByteCompareExecuted: boolean;
    // 'not-run' in directProps mode (no runtime reference comparison performed).
    byteCompare: 'exact' | 'mismatch' | 'not-run';
    mismatchCount: number | null;
    runtimeChecks: RuntimeChecks;
    cacheOutcome: CacheOutcome;
    renderLoaded: boolean;
    renderFocused: boolean;
    totalTimingMs: number;
    renderMs: number;
    timings: Record<string, number>;
    selectedProperties?: Record<string, unknown>;
    afterRenderHeap: number | null;
    ok: boolean;
    error?: string;
};

type Gs4SequenceControllerReport = {
    ok: boolean;
    mode: 'gs4-sequence-controller';
    sourceLabel: string;
    outputMode: Gs4OutputMode;
    fallbackBinaryAvailable: true;
    directPropsPreviouslyValidated: boolean;
    shMode: ShMode;
    frameCount: number;
    timelineFrame: number | null;
    currentFrameIndex: number | null;
    currentRenderedFrame: number | null;
    sceneCurrentOnly: true;
    loading: boolean;
    loadToken: number;
    staleResultsDiscarded: number;
    concurrentRequestsCoalesced: number;
    // cache surface
    cacheEnabled: boolean;
    cacheRadius: number;
    cacheWindow: number[];
    cacheHit: number;
    cacheMiss: number;
    reusedInFlight: number;
    prefetchedFrames: number[];
    evictedFrames: number[];
    failedFrames: number[];
    cacheState: Record<number, FrameState>;
    afterRenderHeap: number | null;
    error: string | null;
    lastFrame: FrameSummary | null;
    history: FrameSummary[];
};

declare global {
    interface Window {
        __gs4SequenceController?: Gs4SequenceControllerReport;
        __gs4SequenceControllerSetFrame?: (frameIndex: number) => Promise<Gs4SequenceControllerReport>;
        __gs4SequenceControllerStatus?: () => Gs4SequenceControllerReport;
        __gs4SequenceControllerCache?: () => FrameCacheDebugState;
    }
}

type GlobalKeys = {
    report: string;
    setFrame: string;
    status: string;
    cache: string;
};

type Gs4SequenceControllerConfig = {
    frameSource: Gs4FrameSource;
    frameCount: number;
    cacheRadius: number;
    shMode: ShMode;
    outputMode: Gs4OutputMode;
    directPropsPreviouslyValidated: boolean;
    expectedSplatCount?: number | null;
    expectedPropertyCount?: number | null;
    reportUrl: string | null;
    panelTitle: string;
    panelId: string;
    globalKeys: GlobalKeys;
};

const usedHeap = (): number | null => {
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    return memory ? memory.usedJSHeapSize : null;
};

const createStatusPanel = (panelId: string, idleText: string) => {
    const panel = document.createElement('div');
    panel.id = panelId;
    panel.style.position = 'fixed';
    panel.style.right = '12px';
    panel.style.bottom = '12px';
    panel.style.zIndex = '10000';
    panel.style.width = '340px';
    panel.style.maxWidth = 'calc(100vw - 24px)';
    panel.style.maxHeight = 'calc(100vh - 24px)';
    panel.style.boxSizing = 'border-box';
    panel.style.overflow = 'auto';
    panel.style.padding = '10px 34px 10px 10px';
    panel.style.font = '12px/1.4 monospace';
    panel.style.color = '#ffffff';
    panel.style.background = 'rgba(10, 12, 16, 0.82)';
    panel.style.border = '1px solid rgba(255, 255, 255, 0.22)';
    panel.style.borderRadius = '6px';

    const content = document.createElement('pre');
    content.style.margin = '0';
    content.style.whiteSpace = 'pre-wrap';
    content.style.font = 'inherit';
    content.textContent = idleText;
    panel.appendChild(content);

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.title = 'Hide GS4 information';
    closeButton.setAttribute('aria-label', 'Hide GS4 information');
    closeButton.textContent = '\u00d7';
    closeButton.style.position = 'absolute';
    closeButton.style.top = '5px';
    closeButton.style.right = '6px';
    closeButton.style.width = '24px';
    closeButton.style.height = '24px';
    closeButton.style.padding = '0';
    closeButton.style.border = '0';
    closeButton.style.background = 'transparent';
    closeButton.style.color = '#ffffff';
    closeButton.style.font = '20px/24px system-ui, sans-serif';
    closeButton.style.cursor = 'pointer';
    panel.appendChild(closeButton);

    const showButton = document.createElement('button');
    showButton.type = 'button';
    showButton.title = 'Show GS4 information';
    showButton.setAttribute('aria-label', 'Show GS4 information');
    showButton.setAttribute('aria-controls', panelId);
    showButton.textContent = 'Info';
    showButton.style.position = 'fixed';
    showButton.style.right = '12px';
    showButton.style.bottom = '12px';
    showButton.style.zIndex = '10000';
    showButton.style.padding = '5px 8px';
    showButton.style.border = '1px solid rgba(255, 255, 255, 0.28)';
    showButton.style.borderRadius = '4px';
    showButton.style.background = 'rgba(10, 12, 16, 0.82)';
    showButton.style.color = '#ffffff';
    showButton.style.font = '12px/1.2 system-ui, sans-serif';
    showButton.style.cursor = 'pointer';

    const setVisible = (visible: boolean) => {
        panel.style.display = visible ? 'block' : 'none';
        showButton.style.display = visible ? 'none' : 'block';
        showButton.setAttribute('aria-expanded', String(visible));
    };

    closeButton.addEventListener('click', () => setVisible(false));
    showButton.addEventListener('click', () => setVisible(true));

    document.body.appendChild(panel);
    document.body.appendChild(showButton);

    const params = new URLSearchParams(window.location.search);
    const debugValue = params.get('gs4Debug');
    setVisible(debugValue === '1' || debugValue === 'true');

    return {
        content,
        remove: () => {
            panel.remove();
            showButton.remove();
        }
    };
};

// Reusable controller core. The caller supplies a fully-built frame source
// (which already knows how to produce a Gs4LiveFrameResult per frame), the frame
// count, and the window-global hook names. This keeps the static and uploaded
// entry points sharing one battle-tested loop.
const createGs4SequenceController = (scene: Scene, events: Events, config: Gs4SequenceControllerConfig) => {
    const {
        frameSource,
        frameCount,
        cacheRadius,
        shMode,
        outputMode,
        directPropsPreviouslyValidated,
        expectedSplatCount = EXPECTED_SPLAT_COUNT,
        expectedPropertyCount = EXPECTED_PROPERTY_COUNT,
        reportUrl,
        panelTitle,
        panelId,
        globalKeys
    } = config;
    const cacheEnabled = cacheRadius >= 1;
    const win = window as unknown as Record<string, unknown>;

    // timeline frame index -> displayed frame index. Each frame maps to exactly
    // one GOF (FRAME_INDEX_IN_GOF == 0), so the mapping is an identity clamp.
    const clampFrame = (frameIndex: number): number =>
        Math.max(0, Math.min(frameCount - 1, Math.floor(frameIndex)));

    let disposed = false;
    let currentFrameIndex: number | null = null;
    let loading = false;
    let latestRequestedFrame = -1;
    let loadToken = 0;
    let staleResultsDiscarded = 0;
    let concurrentRequestsCoalesced = 0;
    let errorState: string | null = null;
    let lastFrame: FrameSummary | null = null;
    let currentSplat: Splat | null = null;
    const history: FrameSummary[] = [];
    const frameWaiters = new Map<number, Array<(report: Gs4SequenceControllerReport) => void>>();
    const registeredEventFunctions: Array<{ name: string; fn: (...args: any[]) => any }> = [];

    const cache = new Gs4FrameCache(
        frameIndex => frameSource.loadFrame(clampFrame(frameIndex)),
        frameCount
    );

    const panel = createStatusPanel(panelId, `${panelTitle}: idle`);

    const buildReport = (): Gs4SequenceControllerReport => {
        const cacheState = cache.getDebugState();
        return {
            ok: !errorState && currentFrameIndex !== null && !!lastFrame?.ok,
            mode: 'gs4-sequence-controller',
            sourceLabel: frameSource.sourceLabel,
            outputMode,
            fallbackBinaryAvailable: true,
            directPropsPreviouslyValidated,
            shMode,
            frameCount,
            timelineFrame: (events.invoke('timeline.frame') as number) ?? null,
            currentFrameIndex,
            currentRenderedFrame: currentSplat ? currentFrameIndex : null,
            sceneCurrentOnly: true,
            loading,
            loadToken,
            staleResultsDiscarded,
            concurrentRequestsCoalesced,
            cacheEnabled,
            cacheRadius,
            cacheWindow: cacheState.window,
            cacheHit: cacheState.counters.hit,
            cacheMiss: cacheState.counters.miss,
            reusedInFlight: cacheState.counters.reusedInFlight,
            prefetchedFrames: cacheState.prefetchedFrames,
            evictedFrames: cacheState.evictedFrames,
            failedFrames: cacheState.failedFrames,
            cacheState: cacheState.frameStates,
            afterRenderHeap: lastFrame?.afterRenderHeap ?? usedHeap(),
            error: errorState,
            lastFrame,
            history: history.slice()
        };
    };

    const publish = () => {
        const report = buildReport();
        win[globalKeys.report] = report;
        panel.content.textContent = [
            `${panelTitle} (${outputMode})`,
            `source: ${report.sourceLabel}`,
            `cache: ${cacheEnabled ? `on radius=${cacheRadius}` : 'off'} window=[${report.cacheWindow.join(',')}]`,
            `timeline frame: ${report.timelineFrame ?? 'none'}  current: ${report.currentRenderedFrame ?? 'none'}`,
            `loading: ${report.loading}  scene current-only: ${report.sceneCurrentOnly}`,
            `cache hit/miss/inflight: ${report.cacheHit}/${report.cacheMiss}/${report.reusedInFlight}`,
            `prefetched: [${report.prefetchedFrames.join(',')}]  evicted: [${report.evictedFrames.join(',')}]`,
            `states: ${Object.entries(report.cacheState).map(([k, v]) => `${k}:${v}`).join(' ')}`,
            report.error ? `error: ${report.error}` : null,
            report.lastFrame
                ? [
                    `frame ${report.lastFrame.frameIndex} via ${report.lastFrame.cacheOutcome}`,
                    `source: ${report.lastFrame.propertySource}` +
                        `${report.lastFrame.directPropsPreviouslyValidated ? ' (pre-validated)' : ''}`,
                    `splats: ${report.lastFrame.splatCount}  props: ${report.lastFrame.propertyCount}`,
                    `byteCompare: ${report.lastFrame.byteCompare}` +
                        `${report.lastFrame.nativeByteCompareExecuted ? '' : ' (not run at runtime)'}`,
                    `runtime ok: ${Object.values(report.lastFrame.runtimeChecks).every(Boolean)}`,
                    `render: ${report.lastFrame.renderLoaded && report.lastFrame.renderFocused ? 'loaded/focused' : 'not ready'}`,
                    `total ms: ${report.lastFrame.totalTimingMs}  heap: ${report.lastFrame.afterRenderHeap ?? 'n/a'}`
                ].join('\n')
                : 'no frame loaded'
        ].filter(Boolean).join('\n');
        return report;
    };

    // Resolve pending waiters once the controller has settled (loading === false).
    const flushWaiters = () => {
        if (frameWaiters.size === 0) return;
        const report = buildReport();
        const pending = Array.from(frameWaiters.values());
        frameWaiters.clear();
        for (const waiters of pending) {
            for (const resolve of waiters) resolve(report);
        }
    };

    const postReport = async () => {
        if (!reportUrl) return;
        try {
            await fetch(reportUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(buildReport())
            });
        } catch {
            // reporting is best-effort
        }
    };

    const prefetchNeighbors = (centerFrame: number) => {
        if (!cacheEnabled) return;
        cache.prefetchFrame(centerFrame + 1, PRIORITY.near);
        cache.prefetchFrame(centerFrame - 1, PRIORITY.near);
        for (let r = 2; r <= cacheRadius; r++) {
            cache.prefetchFrame(centerFrame + r, PRIORITY.far);
            cache.prefetchFrame(centerFrame - r, PRIORITY.far);
        }
    };

    const applyFrame = async (frameIndex: number) => {
        const gofIndex = clampFrame(frameIndex);
        const token = ++loadToken;
        const start = performance.now();

        // Classify how this frame is satisfied before we (potentially) await.
        const preState = cache.getState(frameIndex);
        const cacheOutcome: CacheOutcome =
            preState === 'ready' ? 'hit' : preState === 'loading' ? 'in-flight-reuse' : 'miss-load';

        const frame = await cache.loadFrame(frameIndex, PRIORITY.current);

        // Disposed while loading (e.g. a different file was imported): drop the
        // result without touching the scene.
        if (disposed) {
            staleResultsDiscarded++;
            return;
        }

        // Stale-result guard: a newer frame was requested while we were loading.
        if (latestRequestedFrame !== frameIndex) {
            staleResultsDiscarded++;
            return;
        }

        const renderStart = performance.now();

        // Swap the rendered splat (current-frame-only; previous frame is released
        // from the scene). The cached GSplatData is reused to build the Splat,
        // mirroring the established vpcc-sequence frame-switch pattern.
        const newSplat = await scene.assetLoader.loadFromGSplatData(
            `gs4-sequence-controller-frame${frameIndex}.ply`,
            frame.gsplatData,
            true
        );
        await scene.add(newSplat);
        if (currentSplat) {
            newSplat.move(
                currentSplat.entity.getLocalPosition(),
                currentSplat.entity.getLocalRotation(),
                currentSplat.entity.getLocalScale()
            );
        }
        scene.forceRender = true;
        events.fire('camera.focus');

        const oldSplat = currentSplat;
        currentSplat = newSplat;
        currentFrameIndex = frameIndex;
        if (oldSplat) {
            scene.remove(oldSplat);
            oldSplat.destroy();
        }
        const renderMs = Number((performance.now() - renderStart).toFixed(3));

        // Maintain the cache window around the current frame and prefetch neighbors.
        cache.setWindow(frameIndex, cacheRadius);
        prefetchNeighbors(frameIndex);

        const splatCount = frame.gsplatData.numSplats;
        const propertyCount = frame.report.adapter.parse.propertyCount;
        const runtimeChecks: RuntimeChecks = {
            rcOk: frame.report.wasm.metadataLoadReturnCode === 0 &&
                frame.report.wasm.reconstructionReturnCode === 0,
            splatCountOk: expectedSplatCount === null ? splatCount > 0 : splatCount === expectedSplatCount,
            propertyCountOk: expectedPropertyCount === null ? propertyCount > 0 : propertyCount === expectedPropertyCount,
            renderOk: true,
            nonFiniteOk: frame.report.adapter.validation.nonFiniteCount === 0
        };
        const nativeByteCompareExecuted = frame.propertySource === 'binary';

        const summary: FrameSummary = {
            frameIndex,
            gofIndex,
            propertySource: frame.propertySource,
            splatCount,
            propertyCount,
            directPropsPreviouslyValidated: frame.propertySource === 'directProps',
            nativeByteCompareExecuted,
            byteCompare: nativeByteCompareExecuted ? frame.report.summary.byteCompare : 'not-run',
            mismatchCount: nativeByteCompareExecuted ? frame.report.summary.mismatchCount : null,
            runtimeChecks,
            cacheOutcome,
            renderLoaded: true,
            renderFocused: true,
            totalTimingMs: Number((performance.now() - start).toFixed(3)),
            renderMs,
            timings: { ...frame.report.timings },
            selectedProperties: frame.report.adapter.validation.selectedProperties,
            afterRenderHeap: usedHeap(),
            ok: Object.values(runtimeChecks).every(Boolean) && token === loadToken
        };
        lastFrame = summary;
        history.push(summary);
        errorState = null;
        console.log(`[GS4 sequence controller] frame ${frameIndex} displayed (${cacheOutcome})`, summary);
    };

    const processLatest = async () => {
        if (loading) return;
        loading = true;
        publish();
        try {
            while (latestRequestedFrame !== -1 && latestRequestedFrame !== currentFrameIndex) {
                const target = latestRequestedFrame;
                try {
                    await applyFrame(target);
                } catch (error) {
                    errorState = error instanceof Error ? error.message : String(error);
                    const failure: FrameSummary = {
                        frameIndex: target,
                        gofIndex: clampFrame(target),
                        propertySource: outputMode,
                        splatCount: 0,
                        propertyCount: 0,
                        directPropsPreviouslyValidated,
                        nativeByteCompareExecuted: false,
                        byteCompare: 'not-run',
                        mismatchCount: null,
                        runtimeChecks: {
                            rcOk: false,
                            splatCountOk: false,
                            propertyCountOk: false,
                            renderOk: false,
                            nonFiniteOk: false
                        },
                        cacheOutcome: 'miss-load',
                        renderLoaded: false,
                        renderFocused: false,
                        totalTimingMs: 0,
                        renderMs: 0,
                        timings: {},
                        afterRenderHeap: usedHeap(),
                        ok: false,
                        error: errorState
                    };
                    lastFrame = failure;
                    history.push(failure);
                    console.error(`[GS4 sequence controller] frame ${target} failed`, errorState);
                    if (latestRequestedFrame === target) break;
                    continue;
                }
            }
        } finally {
            loading = false;
            publish();
            flushWaiters();
            await postReport();
        }
    };

    const scheduleLoad = (frameIndex: number) => {
        if (disposed) return;
        const clamped = clampFrame(frameIndex);
        if (loading && latestRequestedFrame !== clamped) concurrentRequestsCoalesced++;
        latestRequestedFrame = clamped;
        void processLatest();
    };

    // Real timeline hook: load on manual/programmatic frame changes.
    const timelineHandle = events.on('timeline.frame', (frameIndex: number) => {
        if (disposed) return;
        scheduleLoad(frameIndex);
    });

    // Programmatic driver for headless runners and video export: drive the REAL
    // timeline and resolve once the requested frame has settled (or failed).
    const setFrameAndWait = (frameIndex: number) => {
        const target = clampFrame(frameIndex);
        return new Promise<Gs4SequenceControllerReport>((resolve) => {
            if (currentFrameIndex === target && !loading) {
                resolve(buildReport());
                return;
            }
            const waiters = frameWaiters.get(target) ?? [];
            waiters.push(resolve);
            frameWaiters.set(target, waiters);

            const timelineFrame = events.invoke('timeline.frame') as number;
            if (timelineFrame !== target) {
                events.fire('timeline.setFrame', target);
            } else {
                scheduleLoad(target);
            }
        });
    };

    win[globalKeys.setFrame] = setFrameAndWait;

    const registerEventFunction = (name: string, fn: (...args: any[]) => any) => {
        if (events.functions.has(name)) {
            events.functions.delete(name);
        }
        events.function(name, fn);
        registeredEventFunctions.push({ name, fn });
    };

    registerEventFunction('gs4sequence.setFrameAsync', async (frameIndex: number): Promise<Splat | null> => {
        const target = clampFrame(frameIndex);
        const previousSplat = currentSplat;
        const report = await setFrameAndWait(target);
        if (report.error || report.currentRenderedFrame !== target) {
            return null;
        }
        return currentSplat !== previousSplat ? currentSplat : null;
    });
    registerEventFunction('gs4sequence.getFrameCount', () => frameCount);
    registerEventFunction('gs4sequence.getCurrentFrame', () => currentFrameIndex);

    win[globalKeys.status] = () => buildReport();
    win[globalKeys.cache] = () => cache.getDebugState();

    // Teardown: detach the timeline listener, remove the panel + window hooks,
    // destroy the current splat, clear the cache (drops JS-owned frame results),
    // and release the frame source (provider).
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        timelineHandle?.off?.();
        try {
            if (currentSplat) {
                scene.remove(currentSplat);
                currentSplat.destroy();
            }
        } catch (error) {
            console.warn('[GS4 sequence controller] dispose splat cleanup failed', error);
        }
        currentSplat = null;
        currentFrameIndex = null;
        cache.clear();
        try {
            frameSource.releaseAll?.();
        } catch (error) {
            console.warn('[GS4 sequence controller] frame source release failed', error);
        }
        delete win[globalKeys.report];
        delete win[globalKeys.setFrame];
        delete win[globalKeys.status];
        delete win[globalKeys.cache];
        for (const { name, fn } of registeredEventFunctions) {
            if (events.functions.get(name) === fn) {
                events.functions.delete(name);
            }
        }
        panel.remove();
        scene.forceRender = true;
        console.log(`[GS4 sequence controller] disposed (${frameSource.sourceLabel})`);
    };

    // Initialize the timeline to the frame count and load the initial frame 0.
    events.fire('timeline.setFrames', frameCount);
    events.fire('timeline.setFrame', 0);
    console.log(`[GS4 sequence controller] active (${frameSource.sourceLabel})`, {
        outputMode, shMode, frameCount, cacheRadius, cacheEnabled
    });
    publish();
    scheduleLoad(0);

    return { dispose, getReport: buildReport };
};

type Gs4SequenceControllerHandle = ReturnType<typeof createGs4SequenceController>;

const runGs4SequenceController = async (scene: Scene, events: Events) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('gs4SequenceController') !== '1') return;
    if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        throw new Error('VideoDecoder or EncodedVideoChunk is unavailable');
    }

    const apiRoot = params.get('gs4ApiRoot') || undefined;
    const shMode = (params.get('gs4ShMode') === 'as-emitted' ? 'as-emitted' : 'channel-major') as ShMode;
    // directProps is the default output path for this mode; binary stays as fallback/debug.
    const outputMode: Gs4OutputMode = params.get('gs4OutputMode') === 'binary' ? 'binary' : 'directProps';
    const reportUrl = params.get('gs4ReportUrl');

    // Cache radius (window half-width). Default 2 (k-2..k+2). radius=0 disables
    // prefetch/caching (current-frame-only, revisits reload) but keeps the same
    // code path. test8bit3 has only 3 frames, so radius=1 is used to exercise
    // eviction (radius=2 would cover all frames).
    const radiusParam = parseInt(params.get('gs4CacheRadius') ?? '2', 10);
    const cacheRadius = Number.isFinite(radiusParam) ? Math.max(0, Math.min(STATIC_GOF_COUNT, radiusParam)) : 2;

    const frameSource = new StaticGs4FrameSource({
        frameCount: STATIC_GOF_COUNT,
        apiRoot,
        shMode,
        outputMode
    });

    createGs4SequenceController(scene, events, {
        frameSource,
        frameCount: STATIC_GOF_COUNT,
        cacheRadius,
        shMode,
        outputMode,
        directPropsPreviouslyValidated: outputMode === 'directProps',
        expectedSplatCount: EXPECTED_SPLAT_COUNT,
        expectedPropertyCount: EXPECTED_PROPERTY_COUNT,
        reportUrl,
        panelTitle: 'GS4 sequence controller',
        panelId: 'gs4-sequence-controller-status',
        globalKeys: {
            report: '__gs4SequenceController',
            setFrame: '__gs4SequenceControllerSetFrame',
            status: '__gs4SequenceControllerStatus',
            cache: '__gs4SequenceControllerCache'
        }
    });
};

export { runGs4SequenceController, createGs4SequenceController };
export type { Gs4SequenceControllerReport, FrameSummary, Gs4SequenceControllerConfig, Gs4SequenceControllerHandle };
