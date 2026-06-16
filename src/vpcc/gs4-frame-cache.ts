/**
 * GS4 limited frame cache (k-radius .. k+radius window).
 *
 * Holds JS-owned reconstructed frame results (Gs4LiveFrameResult: GSplatData +
 * validation report) so that revisiting a frame can skip the heavy
 * WebCodecs -> WASM reconstruction (~5s). The cache deliberately does NOT touch
 * the scene: the controller keeps only the current frame's Splat in the scene
 * (current-frame-only). The cache only retains prepared per-frame data.
 *
 * Important runtime constraints this design respects:
 * - loadGs4LiveFrame() must NOT run concurrently (shared WASM module / MEMFS /
 *   decoder context), so every load is serialized through a single priority
 *   scheduler that runs exactly one load at a time.
 * - Loads cannot be aborted mid-flight (WebCodecs/WASM); instead each load
 *   carries a generation token. If its frame is evicted or superseded while
 *   loading, the completed result is discarded rather than stored.
 *
 * Out of scope (intentionally): preloading all frames, holding multiple Splats
 * in the scene, autoplay, uploaded sequence parsing.
 */

import type { Gs4LiveFrameResult } from './gs4-live-smoke';

type FrameState = 'empty' | 'loading' | 'ready' | 'failed' | 'evicted';

type FrameLoader = (frameIndex: number) => Promise<Gs4LiveFrameResult>;

type CacheEntry = {
    frameIndex: number;
    state: FrameState;
    loadToken: number;
    priority: number;
    started: boolean;
    result?: Gs4LiveFrameResult;
    error?: string;
    promise?: Promise<Gs4LiveFrameResult>;
    resolve?: (value: Gs4LiveFrameResult) => void;
    reject?: (reason: unknown) => void;
    lastTouchedMs: number;
};

type FrameCacheCounters = {
    hit: number;
    miss: number;
    reusedInFlight: number;
    prefetched: number;
    evicted: number;
    failed: number;
    discardedStaleLoads: number;
};

type FrameCacheDebugState = {
    radius: number;
    window: number[];
    frameStates: Record<number, FrameState>;
    counters: FrameCacheCounters;
    evictedFrames: number[];
    prefetchedFrames: number[];
    failedFrames: number[];
};

// Higher number = scheduled first.
const PRIORITY = { current: 100, near: 50, far: 10 } as const;

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

class Gs4FrameCache {
    private readonly loader: FrameLoader;
    private readonly frameCount: number;
    private readonly entries = new Map<number, CacheEntry>();
    private tokenSeq = 0;
    private running = false;
    private currentWindow: number[] = [];
    private currentRadius = 0;

    private counters: FrameCacheCounters = {
        hit: 0,
        miss: 0,
        reusedInFlight: 0,
        prefetched: 0,
        evicted: 0,
        failed: 0,
        discardedStaleLoads: 0
    };

    private evictedFrames: number[] = [];
    private prefetchedFrames: number[] = [];
    private failedFrames: number[] = [];

    constructor(loader: FrameLoader, frameCount: number) {
        this.loader = loader;
        this.frameCount = frameCount;
    }

    getState(frameIndex: number): FrameState {
        return this.entries.get(frameIndex)?.state ?? 'empty';
    }

    getReady(frameIndex: number): Gs4LiveFrameResult | undefined {
        const entry = this.entries.get(frameIndex);
        return entry?.state === 'ready' ? entry.result : undefined;
    }

    /**
     * Load a frame at the given priority. Returns a cached result immediately
     * when ready, reuses an in-flight load when already loading, and otherwise
     * schedules a fresh load (also used to retry a previously failed/evicted
     * frame).
     */
    loadFrame(frameIndex: number, priority: number = PRIORITY.current): Promise<Gs4LiveFrameResult> {
        const entry = this.entries.get(frameIndex);
        if (entry && entry.state === 'ready' && entry.result) {
            this.counters.hit++;
            entry.lastTouchedMs = now();
            return Promise.resolve(entry.result);
        }
        if (entry && entry.state === 'loading' && entry.promise) {
            this.counters.reusedInFlight++;
            entry.priority = Math.max(entry.priority, priority);
            entry.lastTouchedMs = now();
            return entry.promise;
        }
        this.counters.miss++;
        return this.startLoad(frameIndex, priority);
    }

    /** Fire-and-forget prefetch; errors are swallowed (non-fatal for prefetch). */
    prefetchFrame(frameIndex: number, priority: number = PRIORITY.near): void {
        if (frameIndex < 0 || frameIndex >= this.frameCount) return;
        const entry = this.entries.get(frameIndex);
        if (entry && (entry.state === 'ready' || entry.state === 'loading')) {
            if (entry.state === 'loading') entry.priority = Math.max(entry.priority, priority);
            return;
        }
        this.counters.prefetched++;
        if (!this.prefetchedFrames.includes(frameIndex)) this.prefetchedFrames.push(frameIndex);
        this.startLoad(frameIndex, priority).catch(() => { /* prefetch failures are non-fatal */ });
    }

    private startLoad(frameIndex: number, priority: number): Promise<Gs4LiveFrameResult> {
        const loadToken = ++this.tokenSeq;
        let resolve!: (value: Gs4LiveFrameResult) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<Gs4LiveFrameResult>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        const entry: CacheEntry = {
            frameIndex,
            state: 'loading',
            loadToken,
            priority,
            started: false,
            promise,
            resolve,
            reject,
            lastTouchedMs: now()
        };
        this.entries.set(frameIndex, entry);
        void this.pump();
        return promise;
    }

    private pickNext(): CacheEntry | null {
        let best: CacheEntry | null = null;
        for (const entry of this.entries.values()) {
            if (entry.state !== 'loading' || entry.started) continue;
            if (!best ||
                entry.priority > best.priority ||
                (entry.priority === best.priority && entry.frameIndex < best.frameIndex)) {
                best = entry;
            }
        }
        return best;
    }

    // Single-flight scheduler: runs one loader call at a time, highest priority first.
    private async pump(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            for (;;) {
                const entry = this.pickNext();
                if (!entry) break;
                entry.started = true;
                const { frameIndex, loadToken } = entry;
                try {
                    const result = await this.loader(frameIndex);
                    const cur = this.entries.get(frameIndex);
                    if (cur && cur.loadToken === loadToken && cur.state === 'loading') {
                        cur.state = 'ready';
                        cur.result = result;
                        cur.promise = undefined;
                        cur.lastTouchedMs = now();
                        cur.resolve?.(result);
                    } else {
                        // Frame was evicted or superseded while loading: discard the result.
                        this.counters.discardedStaleLoads++;
                        entry.resolve?.(result);
                    }
                } catch (err) {
                    const cur = this.entries.get(frameIndex);
                    const message = err instanceof Error ? err.message : String(err);
                    if (cur && cur.loadToken === loadToken && cur.state === 'loading') {
                        cur.state = 'failed';
                        cur.error = message;
                        cur.promise = undefined;
                        this.counters.failed++;
                        if (!this.failedFrames.includes(frameIndex)) this.failedFrames.push(frameIndex);
                    }
                    entry.reject?.(err);
                }
            }
        } finally {
            this.running = false;
        }
    }

    /** Set the active window [center-radius, center+radius] and evict outside it. */
    setWindow(centerFrame: number, radius: number): number[] {
        this.currentRadius = radius;
        const window: number[] = [];
        for (let f = centerFrame - radius; f <= centerFrame + radius; f++) {
            if (f >= 0 && f < this.frameCount) window.push(f);
        }
        this.currentWindow = window;
        this.releaseOutsideWindow(centerFrame, radius);
        return window;
    }

    releaseOutsideWindow(centerFrame: number, radius: number): number[] {
        const inWindow = new Set<number>();
        for (let f = centerFrame - radius; f <= centerFrame + radius; f++) {
            if (f >= 0 && f < this.frameCount) inWindow.add(f);
        }
        const evictedNow: number[] = [];
        for (const [frameIndex, entry] of this.entries) {
            if (inWindow.has(frameIndex)) continue;
            if (entry.state === 'evicted' || entry.state === 'empty') continue;
            const wasLoadingUnstarted = entry.state === 'loading' && !entry.started;
            entry.state = 'evicted';
            // Drop heavy references so GC can reclaim the cached frame data.
            entry.result = undefined;
            entry.error = undefined;
            entry.promise = undefined;
            this.counters.evicted++;
            evictedNow.push(frameIndex);
            if (!this.evictedFrames.includes(frameIndex)) this.evictedFrames.push(frameIndex);
            // A queued-but-not-started load will never run now; settle its promise.
            if (wasLoadingUnstarted) entry.reject?.(new Error(`frame ${frameIndex} evicted before load started`));
        }
        return evictedNow;
    }

    clear(): void {
        for (const entry of this.entries.values()) {
            if (entry.state === 'loading' && !entry.started) {
                entry.reject?.(new Error(`frame ${entry.frameIndex} cleared before load started`));
            }
        }
        this.entries.clear();
        this.currentWindow = [];
        this.currentRadius = 0;
    }

    getDebugState(): FrameCacheDebugState {
        const frameStates: Record<number, FrameState> = {};
        for (let f = 0; f < this.frameCount; f++) {
            frameStates[f] = this.entries.get(f)?.state ?? 'empty';
        }
        return {
            radius: this.currentRadius,
            window: this.currentWindow.slice(),
            frameStates,
            counters: { ...this.counters },
            evictedFrames: this.evictedFrames.slice(),
            prefetchedFrames: this.prefetchedFrames.slice(),
            failedFrames: this.failedFrames.slice()
        };
    }
}

export { Gs4FrameCache, PRIORITY };
export type { FrameState, FrameLoader, FrameCacheDebugState, FrameCacheCounters };
