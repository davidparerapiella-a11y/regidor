// OCR en català amb Tesseract.js (funciona sense connexió un cop la app està instal·lada)
let workerPromise = null;

function abs(p) { return new URL(p, document.baseURI).href; }

async function getWorker() {
  if (!workerPromise) {
    if (!window.Tesseract) throw new Error('Tesseract no carregat');
    workerPromise = window.Tesseract.createWorker('cat', 1, {
      workerPath: abs('lib/tesseract/worker.min.js'),
      corePath: abs('lib/tesseract/core'),
      langPath: abs('lib/tesseract/lang'),
      gzip: true,
    });
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

// Reconeix un canvas i retorna línies normalitzades
export async function ocrCanvas(canvas) {
  const worker = await getWorker();
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
  const W = canvas.width, H = canvas.height;
  const lines = [];
  for (const b of data.blocks || []) {
    for (const p of b.paragraphs || []) {
      for (const l of p.lines || []) {
        const words = (l.words || [])
          .filter((w) => w.text && w.text.trim() && w.confidence > 20)
          .map((w) => ({ t: w.text.trim(), x0: w.bbox.x0 / W, x1: w.bbox.x1 / W }));
        const t = words.map((w) => w.t).join(' ');
        if (!t) continue;
        lines.push({ t, x0: l.bbox.x0 / W, x1: l.bbox.x1 / W, y0: l.bbox.y0 / H, y1: l.bbox.y1 / H, words });
      }
    }
  }
  lines.sort((a, b) => a.y0 - b.y0);
  return lines;
}

export async function terminateOcr() {
  if (workerPromise) {
    try { (await workerPromise).terminate(); } catch (e) { /* res */ }
    workerPromise = null;
  }
}
