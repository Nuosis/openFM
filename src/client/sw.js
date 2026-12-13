// openFM PWA service worker — caches ONLY static /app/ shell assets.
// Never caches authenticated /api/, /fmi/, or /mcp responses or any non-GET request.
const CACHE = 'openfm-shell-v1';
const SHELL = [
  './',
  './index.html',
  './app.css',
  './main.js',
  './manifest.webmanifest',
  './openfm-mark.svg',
  './openfm-icon-192.png',
  './openfm-icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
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
