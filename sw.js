// S-Qubed CAD service worker: precache the app + kernel so it works fully offline.
const V = 'sqcad-v10-b801';
const ASSETS = ['./', 'index.html', 'style.css', 'main.js', 'sketch-solver.js', 'motion.js', 'kernel-worker.js', 'manifest.webmanifest',
  'three.module.min.js', 'OrbitControls.js', 'replicad.js', 'casting-vXEZqO1R.js', 'replicad_single.js', 'replicad_single.wasm',
  'icon-192.png', 'icon-512.png', 'maskable-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(x => x.put(e.request, c)); } return r; })));
});
