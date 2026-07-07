/**
 * GS4 direct reconstructed-property interface (hard-decode path).
 *
 * This is the JavaScript side of the additive, default-off direct property
 * export added to gs4-reconstruction-wasm. Instead of reading back a large
 * intermediate PCCPointSetGS binary / PLY-like output from MEMFS and parsing /
 * de-interleaving it, the reconstruction core now exposes flat SoA float
 * columns directly from WASM memory:
 *
 *   gs4_set_direct_property_export_enabled(handle, 1)  // BEFORE reconstruction
 *   ... reconstruct ...
 *   gs4_export_reconstructed_properties(handle)
 *   gs4_get_property_count(handle)
 *   gs4_get_property_name(handle, i)
 *   gs4_get_property_ptr(handle, i)     // float* offset into WASM memory
 *   gs4_get_property_length(handle, i)  // == splat count
 *   gs4_release_reconstructed_property_buffers(handle)
 *
 * The property names/order match PCCPointSetGS::write() exactly and the SH rest
 * is kept in coefficient-major RGB order (no channel-major conversion in C++).
 * The existing JS SH channel-major conversion is reused downstream unchanged.
 */

import type { VpccDecodedBundle } from './attribute-map';

type DirectWasmModule = {
    HEAPF32: Float32Array;
    cwrap: (name: string, returnType: string | null, argTypes: string[]) => (...args: any[]) => any;
};

type DirectProperties = {
    splatCount: number;
    names: string[];
    attrs: Record<string, Float32Array>;
};

type DirectReadResult = {
    direct: DirectProperties;
    exportReturnCode: number;
    exportMs: number;
    readMs: number;
    metadataMs: number;
    copyMs: number;
};

type PerPropertyComparison = {
    name: string;
    lengthMatch: boolean;
    mismatchCount: number;
    maxAbsError: number;
    firstMismatchOffset: number | null;
};

type DirectComparison = {
    ok: boolean;
    directPropertyCount: number;
    parsedPropertyCount: number;
    directSplatCount: number;
    parsedSplatCount: number;
    propertyNamesMatch: boolean;
    perProperty: PerPropertyComparison[];
    totalMismatchCount: number;
    maxAbsError: number;
    firstMismatch: { property: string; offset: number } | null;
};

/**
 * Read every direct reconstructed property buffer out of WASM memory into owned
 * JS Float32Arrays. Must be called while the decoder handle is still alive and
 * after a reconstruction performed with direct export enabled.
 *
 * The C++ buffers are freed by the caller (via
 * gs4_release_reconstructed_property_buffers) after this returns; the returned
 * Float32Arrays are independent copies (.slice()) so they survive the release.
 */
const readDirectProperties = (module: DirectWasmModule, handle: number): DirectReadResult => {
    const exportProps = module.cwrap('gs4_export_reconstructed_properties', 'number', ['number']);
    const getPropCount = module.cwrap('gs4_get_property_count', 'number', ['number']);
    const getPropName = module.cwrap('gs4_get_property_name', 'string', ['number', 'number']);
    const getPropPtr = module.cwrap('gs4_get_property_ptr', 'number', ['number', 'number']);
    const getPropLen = module.cwrap('gs4_get_property_length', 'number', ['number', 'number']);
    const getSplatCount = module.cwrap('gs4_get_direct_property_splat_count', 'number', ['number']);

    const exportStart = performance.now();
    const exportReturnCode = exportProps(handle) as number;
    const exportMs = performance.now() - exportStart;

    const readStart = performance.now();
    const metadataStart = performance.now();
    const splatCount = getSplatCount(handle) as number;
    const count = getPropCount(handle) as number;
    const names: string[] = [];
    const attrs: Record<string, Float32Array> = {};
    const descriptors: Array<{ name: string; ptr: number; len: number }> = [];

    for (let i = 0; i < count; i++) {
        const name = getPropName(handle, i) as string;
        const ptr = (getPropPtr(handle, i) as number) >>> 0;
        const len = getPropLen(handle, i) as number;
        if (!name) {
            throw new Error(`Direct property ${i} returned an empty name`);
        }
        if (ptr === 0) {
            throw new Error(`Direct property "${name}" returned a null pointer`);
        }
        if (ptr % 4 !== 0) {
            throw new Error(`Direct property "${name}" pointer ${ptr} is not 4-byte aligned`);
        }
        descriptors.push({ name, ptr, len });
        names.push(name);
    }
    const metadataMs = performance.now() - metadataStart;

    const copyStart = performance.now();
    for (const { name, ptr, len } of descriptors) {
        // Re-fetch HEAPF32 after the ccall calls above: ALLOW_MEMORY_GROWTH can
        // detach the previous view if the heap grew. No growth happens between
        // this fetch and the slice, so the view is valid for the copy.
        const heap = module.HEAPF32;
        const view = new Float32Array(heap.buffer, ptr, len);
        attrs[name] = view.slice();
    }
    const copyMs = performance.now() - copyStart;
    const readMs = performance.now() - readStart;

    return {
        direct: { splatCount, names, attrs },
        exportReturnCode,
        exportMs,
        readMs,
        metadataMs,
        copyMs
    };
};

const inferShDegree = (names: string[]): 0 | 1 | 2 | 3 => {
    let shRest = 0;
    for (const name of names) {
        if (name.startsWith('f_rest_')) shRest++;
    }
    if (shRest >= 45) return 3;
    if (shRest >= 24) return 2;
    if (shRest >= 9) return 1;
    return 0;
};

/**
 * Wrap the direct properties as a VpccDecodedBundle so the existing SH
 * channel-major conversion, validation, and GSplatData builder can be reused
 * verbatim. Property names/order are taken straight from the WASM export, which
 * matches PCCPointSetGS::write().
 */
const directPropertiesToBundle = (direct: DirectProperties): VpccDecodedBundle => ({
    numSplats: direct.splatCount,
    shDegree: inferShDegree(direct.names),
    propertyOrder: [...direct.names],
    attrs: { ...direct.attrs },
    byIndex: () => undefined
});

/**
 * Compare the direct property buffers against the parser-derived arrays
 * (parseVpccDecodedPly output) for the SAME reconstruction. Both are raw
 * coefficient-major RGB (no SH channel-major conversion applied yet), so an
 * exact match is expected: mismatchCount 0, maxAbsError 0.
 */
const compareDirectVsParsed = (direct: DirectProperties, parsed: VpccDecodedBundle): DirectComparison => {
    const perProperty: PerPropertyComparison[] = [];
    let totalMismatchCount = 0;
    let maxAbsError = 0;
    let firstMismatch: { property: string; offset: number } | null = null;

    const propertyNamesMatch =
        direct.names.length === parsed.propertyOrder.length &&
        direct.names.every((name, index) => name === parsed.propertyOrder[index]);

    for (const name of direct.names) {
        const a = direct.attrs[name];
        const b = parsed.attrs[name];
        if (!b) {
            perProperty.push({ name, lengthMatch: false, mismatchCount: a.length, maxAbsError: Infinity, firstMismatchOffset: 0 });
            totalMismatchCount += a.length;
            maxAbsError = Infinity;
            if (!firstMismatch) firstMismatch = { property: name, offset: 0 };
            continue;
        }
        const lengthMatch = a.length === b.length;
        const n = Math.min(a.length, b.length);
        let mismatchCount = Math.abs(a.length - b.length);
        let propMaxAbs = 0;
        let firstOffset: number | null = a.length === b.length ? null : n;
        for (let i = 0; i < n; i++) {
            const av = a[i];
            const bv = b[i];
            if (av !== bv) {
                // Treat NaN === NaN as a match (both non-finite from the same source).
                if (Number.isNaN(av) && Number.isNaN(bv)) continue;
                mismatchCount++;
                const err = Math.abs(av - bv);
                if (err > propMaxAbs) propMaxAbs = err;
                if (firstOffset === null) firstOffset = i;
            }
        }
        if (propMaxAbs > maxAbsError) maxAbsError = propMaxAbs;
        totalMismatchCount += mismatchCount;
        if (mismatchCount > 0 && !firstMismatch) {
            firstMismatch = { property: name, offset: firstOffset ?? 0 };
        }
        perProperty.push({
            name,
            lengthMatch,
            mismatchCount,
            maxAbsError: propMaxAbs,
            firstMismatchOffset: mismatchCount > 0 ? firstOffset : null
        });
    }

    const ok =
        propertyNamesMatch &&
        direct.splatCount === parsed.numSplats &&
        totalMismatchCount === 0 &&
        maxAbsError === 0;

    return {
        ok,
        directPropertyCount: direct.names.length,
        parsedPropertyCount: parsed.propertyOrder.length,
        directSplatCount: direct.splatCount,
        parsedSplatCount: parsed.numSplats,
        propertyNamesMatch,
        perProperty,
        totalMismatchCount,
        maxAbsError,
        firstMismatch
    };
};

export {
    readDirectProperties,
    directPropertiesToBundle,
    compareDirectVsParsed
};
export type {
    DirectWasmModule,
    DirectProperties,
    DirectReadResult,
    DirectComparison,
    PerPropertyComparison
};
