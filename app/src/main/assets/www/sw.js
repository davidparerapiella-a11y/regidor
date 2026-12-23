// Service worker: tota l'app funciona sense connexió un cop instal·lada
const VERSION = 'regidor-v1.30.0';
const MODEL_CACHE = 'regidor-models';
const FILES = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/pdfdoc.js', 'js/ocr.js', 'js/sheet.js', 'js/mic.js', 'js/book.js', 'js/auto.js', 'js/sync.js', 'js/qlab.js', 'js/update.js',
  'lib/atkinson-next.woff2', 'lib/barlow-xifres.woff2', 'lib/pdf.min.mjs', 'lib/pdf.worker.min.mjs', 'lib/fflate.mjs', 'lib/qrcode.js', 'lib/jsQR.js', 'lib/vosk.js',
  'lib/tesseract/tesseract.min.js', 'lib/tesseract/worker.min.js',
  'lib/tesseract/core/tesseract-core-lstm.wasm.js', 'lib/tesseract/core/tesseract-core-simd-lstm.wasm.js', 'lib/tesseract/core/tesseract-core-relaxedsimd-lstm.wasm.js',
  'lib/tesseract/lang/cat.traineddata.gz',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-512-maskable.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== MODEL_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.endsWith('/models/vosk-ca.tar.gz')) {
    // primer el model carregat per l'usuari; si no n'hi ha, el que porta l'app instal·lada
    e.respondWith(caches.open(MODEL_CACHE).then((c) => c.match(req.url)).then((r) => r || fetch(req)));
    return;
  }
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && url.pathname.startsWith(new URL('./', location).pathname)) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy));
      }
      return res;
    }))
  );
});
