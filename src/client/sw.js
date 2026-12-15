// openFM PWA service worker — caches ONLY static /app/ shell assets.
// Never caches authenticated /api/, /fmi/, or /mcp responses or any non-GET request.
// ops/client/build.mjs substitutes the cache key's build-hash placeholder (12 hex chars over every emitted file) and
// replaces the SHELL list with the exact emitted file list, so each deploy gets a new cache. Unbuilt, this file parses.
const CACHE = 'openfm-shell-__OPENFM_BUILD_HASH__';
const SHELL = [/* __OPENFM_SHELL_FILES__ */
  './',
  './index.html',
  './app.css',
  './viewers.css',
  './database-view.css',
  './main.js',
  './layout.js',
  './theme.js',
  './portal.js',
  './record-controls.js',
  './graph-view.js',
  './scripts-view.js',
  './database-view.js',
  './api.js',
  './design.js',
  './inspector.js',
  './manifest.webmanifest',
  './openfm-mark.svg',
  './openfm-icon-192.png',
  './openfm-icon-512.png',
];

// Each asset is cached on its own: one missing optional file does not fail the install.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.allSettled(SHELL.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept or cache API, OData, or MCP traffic
  if (!url.pathname.startsWith('/app/')) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          void caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req)),
  );
});
