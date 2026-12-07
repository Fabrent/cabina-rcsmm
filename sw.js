// Service worker: permite abrir la app sin conexión y que se instale como app.
// Solo guarda los archivos de la propia app (nunca las respuestas de GitHub ni de ntfy).
// Estrategia «red primero»: si hay conexión siempre se usa la versión más nueva.

const CACHE = 'cabina-rcsmm-v2';
const BASICOS = [
  './',
  'index.html',
  'app.css',
  'app.js',
  'github.js',
  'sello.js',
  'lib/plan.js',
  'manifest.webmanifest',
  'iconos/icono.svg',
  'iconos/icono-192.png',
  'iconos/apple-touch-icon.png',
  'terceros/libsodium-wrappers.js',
  'terceros/libsodium.js',
];
// Bibliotecas de terceros con versión fija: primero la copia guardada (y no se descargan cada vez)
const FIJOS = /\/terceros\/libsodium(-wrappers)?\.js$/;

self.addEventListener('install', (ev) => {
  ev.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(BASICOS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches
      .keys()
      .then((claves) => Promise.all(claves.filter((k) => k.startsWith('cabina-rcsmm-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const alcance = new URL(self.registration.scope);
  if (url.origin !== alcance.origin || !url.pathname.startsWith(alcance.pathname)) return; // API de GitHub, ntfy, otras webs: ni se tocan
  if (FIJOS.test(url.pathname)) {
    ev.respondWith(
      (async () => {
        const guardada = await caches.match(req, { ignoreSearch: true });
        if (guardada) return guardada;
        const r = await fetch(req);
        if (r.ok && r.type === 'basic') {
          const copia = r.clone();
          ev.waitUntil(caches.open(CACHE).then((c) => c.put(req, copia)));
        }
        return r;
      })(),
    );
    return;
  }
  ev.respondWith(
    (async () => {
      try {
        const r = await fetch(req, { cache: 'no-cache' });
        if (r.ok && r.type === 'basic') {
          const copia = r.clone();
          ev.waitUntil(caches.open(CACHE).then((c) => c.put(req, copia)));
        }
        return r;
      } catch (err) {
        const guardada = await caches.match(req, { ignoreSearch: true });
        if (guardada) return guardada;
        if (req.mode === 'navigate') {
          const inicio = await caches.match('index.html');
          if (inicio) return inicio;
        }
        throw err;
      }
    })(),
  );
});
