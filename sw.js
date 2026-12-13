// S-Qubed CAD service worker: precache the app + kernel so it works fully offline.
const V = 'sqcad-v3';
const ASSETS = ['./', 'index.html', 'style.css', 'main.js', 'kernel-worker.js', 'manifest.webmanifest',
  'vendor/three.module.min.js', 'vendor/OrbitControls.js', 'vendor/replicad.js', 'vendor/casting-vXEZqO1R.js', 'vendor/replicad_single.js', 'vendor/replicad_single.wasm',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(x => x.put(e.request, c)); } return r; })));
});
