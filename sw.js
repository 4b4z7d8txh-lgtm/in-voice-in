/* Offline support for the installed app (GitHub Pages / home screen).
 * Pages: network first, so updates show up straight away; cached copy when offline.
 * App files: network first too; cached copy when offline.
 * Fonts and the PDF library are part of the app, so nothing comes from another site. */
const CACHE = 'in-voice-in-v19';
const APP = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
  'icons/favicon-32.png', 'vendor/jspdf.umd.min.js',
  'vendor/fonts/figtree-400.woff2', 'vendor/fonts/figtree-500.woff2', 'vendor/fonts/figtree-600.woff2', 'vendor/fonts/figtree-700.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache: 'reload' skips the browser's HTTP cache, so an update never re-caches old files.
    await cache.addAll(APP.map((u) => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        const cache = await caches.open(CACHE);
        cache.put('index.html', res.clone());
        return res;
      } catch (err) {
        return (await caches.match('index.html')) || Response.error();
      }
    })());
    return;
  }

  if (url.origin === location.origin) {
    e.respondWith((async () => {
      // Network first, like pages, so a fix shows up on the next launch; cached copy when offline.
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch (err) {
        return (await cache.match(req, { ignoreSearch: true })) || Response.error();
      }
    })());
    return;
  }
});
