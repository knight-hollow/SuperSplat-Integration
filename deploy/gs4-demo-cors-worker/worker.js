// CORS front-end for the GS4 / V-PCC demo bitstreams.
//
// GitHub Release downloads redirect to release-assets.githubusercontent.com,
// which does not send `Access-Control-Allow-Origin`. A browser therefore cannot
// fetch them from the demo page, even though the files are public. This worker
// streams the same release assets back with CORS headers, so the release stays
// the single source of truth for the data.
//
// Only the six demo filenames are relayed, so the worker cannot be used as an
// open proxy for arbitrary URLs.

const RELEASE_BASE =
    'https://github.com/knight-hollow/SuperSplat-Integration/releases/download/demo-assets-v1/';

const ALLOWED_ASSETS = new Set([
    'anthonin_etape_affichage_ply_r01.bin',
    'anthonin_etape_affichage_ply_r02.bin',
    'anthonin_introduction2_ply_r01.bin',
    'anthonin_introduction2_ply_r02.bin',
    'daphne_dynamic_03_ply_r01.bin',
    'daphne_dynamic_03_ply_r02.bin'
]);

// Byte progress in the demo UI needs content-length, and seeking needs ranges;
// both are only readable cross-origin when they are explicitly exposed.
const corsHeaders = () => ({
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'range, if-range, content-type',
    'access-control-expose-headers': 'content-length, content-range, accept-ranges, etag, last-modified',
    'access-control-max-age': '86400',
    'cross-origin-resource-policy': 'cross-origin'
});

const withCors = (headers) => {
    const merged = new Headers(headers);
    for (const [key, value] of Object.entries(corsHeaders())) {
        merged.set(key, value);
    }
    return merged;
};

const errorResponse = (status, message) => new Response(`${message}\n`, {
    status,
    headers: withCors({ 'content-type': 'text/plain; charset=utf-8' })
});

export default {
    async fetch(request) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: withCors({}) });
        }

        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return errorResponse(405, 'Only GET, HEAD and OPTIONS are supported');
        }

        const name = decodeURIComponent(new URL(request.url).pathname.replace(/^\/+/, ''));

        if (name === '' || name === 'index.json') {
            return new Response(`${JSON.stringify([...ALLOWED_ASSETS], null, 2)}\n`, {
                headers: withCors({ 'content-type': 'application/json; charset=utf-8' })
            });
        }

        if (!ALLOWED_ASSETS.has(name)) {
            return errorResponse(404, `Unknown demo asset '${name}'`);
        }

        const forwarded = new Headers();
        for (const header of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
            const value = request.headers.get(header);
            if (value) forwarded.set(header, value);
        }

        const upstream = await fetch(`${RELEASE_BASE}${encodeURIComponent(name)}`, {
            method: request.method,
            headers: forwarded,
            redirect: 'follow'
        });

        const headers = withCors(upstream.headers);
        // The release serves assets as downloads; the demo consumes them as data.
        headers.delete('content-disposition');
        headers.set('content-type', 'application/octet-stream');

        return new Response(request.method === 'HEAD' ? null : upstream.body, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers
        });
    }
};
