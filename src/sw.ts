import { version as appVersion } from '../package.json';

// export default null
declare let self: ServiceWorkerGlobalScope;

// Replaced by rollup with the commit sha (CI) or a build timestamp. The app
// version alone is not enough: two deployments of the same version would keep
// serving the first cached bundle forever, because the fetch handler below is
// cache-first and the cache is only dropped when this name changes.
const buildId = '__SW_BUILD_ID__';

const cacheName = `superSplat-v${appVersion}-${buildId}`;

const cacheUrls = [
    './',
    './index.css',
    './index.html',
    './index.js',
    './index.js.map',
    './manifest.json',
    './static/icons/logo-192.png',
    './static/icons/logo-512.png',
    './static/images/screenshot-narrow.jpg',
    './static/images/screenshot-wide.jpg',
    './static/lib/lodepng/lodepng.js',
    './static/lib/lodepng/lodepng.wasm',
    './static/lib/webp/webp.mjs',
    './static/lib/webp/webp.wasm',
    './static/locales/de.json',
    './static/locales/en.json',
    './static/locales/fr.json',
    './static/locales/ja.json',
    './static/locales/ko.json',
    './static/locales/zh-CN.json'
];

self.addEventListener('install', (event) => {
    console.log(`installing v${appVersion} (${buildId})`);

    // create cache for current version
    event.waitUntil(
        caches.open(cacheName)
        .then((cache) => {
            cache.addAll(cacheUrls);
        })
        // don't wait for every open tab to close before a new build takes over
        .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    console.log(`activating v${appVersion} (${buildId})`);

    // delete the old caches once this one is activated
    event.waitUntil(
        caches.keys()
        .then(names => Promise.all(
            names.filter(name => name !== cacheName).map(name => caches.delete(name))
        ))
        .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    event.respondWith(
        caches.match(event.request)
        .then(response => response ?? fetch(event.request))
    );
});
