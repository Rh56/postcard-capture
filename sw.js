// Network-first app shell cache: new versions load when online, the app still opens offline.
const CACHE = 'capture-v6';
const SHELL = ['./', 'index.html', 'js/main.js', 'js/detector.js', 'js/store.js', 'js/demo.js', 'manifest.webmanifest', 'icon.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;   // never touch GitHub API calls
  e.respondWith(fetch(e.request).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); return r; })
    .catch(() => caches.match(e.request)));
});
