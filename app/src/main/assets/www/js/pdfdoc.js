// Lectura i renderitzat de PDF amb pdf.js
import * as pdfjsLib from '../lib/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../lib/pdf.worker.min.mjs', import.meta.url).href;

const docs = new Map();      // workId -> Promise<PDFDocumentProxy>
const renders = new Map();   // key -> Promise<HTMLCanvasElement>
const MAX_RENDERS = 6; // cada pàgina renderitzada pot ocupar >10 MB a la tauleta

export function loadFromBytes(bytes) {
  // pdf.js es queda el buffer: li passem una còpia
  return pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
}

export function openDoc(id, getBytes) {
  if (!docs.has(id)) {
    const p = (async () => loadFromBytes(await getBytes()))();
    p.catch(() => docs.delete(id));
    docs.set(id, p);
  }
  return docs.get(id);
}

export async function closeDoc(id) {
  const p = docs.get(id);
  docs.delete(id);
  for (const k of [...renders.keys()]) if (k.startsWith(id + ':')) renders.delete(k);
  if (p) { try { (await p).destroy(); } catch (e) { /* ja tancat */ } }
}

export async function pageSize(doc, n) {
  const page = await doc.getPage(n);
  const v = page.getViewport({ scale: 1 });
  return { w: v.width, h: v.height };
}

// Renderitza una pàgina a un canvas fora de pantalla amb amplada en píxels reals pxW
export function renderPage(doc, id, n, pxW) {
  pxW = Math.max(200, Math.round(pxW / 50) * 50);
  const key = `${id}:${n}:${pxW}`;
  if (renders.has(key)) {
    const p = renders.get(key);
    renders.delete(key); renders.set(key, p); // LRU
    return p;
  }
  const p = (async () => {
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const scale = pxW / v1.width;
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    const ctx = c.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    page.cleanup();
    return c;
  })();
  p.catch(() => renders.delete(key));
  renders.set(key, p);
  while (renders.size > MAX_RENDERS) renders.delete(renders.keys().next().value);
  return p;
}

// Render puntual (OCR, miniatures): no es guarda a la memòria cau
export async function renderOnce(doc, n, pxW) {
  const page = await doc.getPage(n);
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: pxW / v1.width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  page.cleanup();
  return c;
}

export function peekRender(id, n, pxW) {
  pxW = Math.max(200, Math.round(pxW / 50) * 50);
  return renders.get(`${id}:${n}:${pxW}`) || null;
}

// Alguns PDF tenen el text "xifrat" (tipografies sense taula de caràcters): es veu bé però el text que se n'extreu és brossa.
// Ho detectem per fer OCR d'aquestes pàgines.
const COMMON = new Set('de la el i que a els les en per no es un una del amb al hi ho com si ja ens tot mes més són és va the'.split(' '));
export function textLooksValid(lines) {
  const toks = lines.flatMap((l) => l.t.split(/\s+/)).filter(Boolean);
  if (toks.length < 6) return toks.join('').replace(/[^\p{L}]/gu, '').length >= toks.join('').length * 0.6;
  let alpha = 0, common = 0;
  for (const t of toks) {
    const w = t.toLowerCase().replace(/^[¿¡("'«—–-]+|[.,;:!?)"'»…—–-]+$/g, '');
    if (/^[\p{L}·'’-]+$/u.test(w) && /[aeiouàèéíòóúïü]/.test(w)) alpha++;
    if (COMMON.has(w)) common++;
  }
  return alpha / toks.length > 0.55 && common / toks.length > 0.04;
}

// Extreu el text d'una pàgina com a línies amb coordenades normalitzades (0..1)
// v2: amb cursiva/negreta per paraula
export const TEXT_VERSION = 2;
export async function extractText(doc, n) {
  const page = await doc.getPage(n);
  const v = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  // tipografia (cursiva = acotació, negreta = lletra de cançó en molts guions): cal carregar les fonts de la pàgina
  const style = {};
  try {
    // (només si hi ha text: carregar les fonts implica carregar també les imatges de la pàgina)
    if (!tc.items.some((it) => it.str && it.str.trim())) throw 0;
    await page.getOperatorList();
    for (const it of tc.items) {
      if (!it.fontName || it.fontName in style) continue;
      let f = null; try { f = page.commonObjs.get(it.fontName); } catch (e) { /* res */ }
      const nm = String((f && f.name) || '');
      style[it.fontName] = { it: !!(f && f.italic) || /italic|oblique|kursiv|-it\b/i.test(nm), b: !!(f && f.bold) || /bold|black|heavy/i.test(nm) };
    }
  } catch (e) { /* sense informació de tipografia */ }
  const frags = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const st = style[it.fontName] || {};
    const [a, b, c, d, e, f] = it.transform;
    const [x, y] = v.convertToViewportPoint(e, f);
    const fh = Math.hypot(c, d) || Math.hypot(a, b) || 10;
    const w = it.width || it.str.length * fh * 0.5;
    frags.push({ s: it.str, x0: x / v.width, x1: (x + w) / v.width, y0: (y - fh) / v.height, y1: (y + fh * 0.2) / v.height, h: fh / v.height, it: !!st.it, b: !!st.b });
  }
  try { page.cleanup(); } catch (e) { /* res */ }
  return groupLines(frags);
}

function groupLines(frags) {
  frags.sort((p, q) => (p.y1 - q.y1) || (p.x0 - q.x0));
  const lines = [];
  for (const f of frags) {
    const cy = (f.y0 + f.y1) / 2;
    let ln = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
      const L = lines[i];
      if (Math.abs((L.y0 + L.y1) / 2 - cy) < Math.max(L.h, f.h) * 0.5) { ln = L; break; }
    }
    if (!ln) { ln = { frags: [], y0: f.y0, y1: f.y1, h: f.h }; lines.push(ln); }
    ln.frags.push(f);
    ln.y0 = Math.min(ln.y0, f.y0); ln.y1 = Math.max(ln.y1, f.y1); ln.h = Math.max(ln.h, f.h);
  }
  return lines.map((L) => {
    L.frags.sort((p, q) => p.x0 - q.x0);
    const words = [];
    let text = '';
    let lastX1 = null;
    for (const f of L.frags) {
      if (lastX1 !== null && f.x0 - lastX1 > L.h * 0.15 && !text.endsWith(' ')) text += ' ';
      text += f.s;
      lastX1 = f.x1;
      // paraules amb posició proporcional dins el fragment
      const len = f.s.length || 1;
      const re = /\S+/g; let m;
      while ((m = re.exec(f.s))) {
        const wd = { t: m[0], x0: f.x0 + (f.x1 - f.x0) * (m.index / len), x1: f.x0 + (f.x1 - f.x0) * ((m.index + m[0].length) / len) };
        if (f.it) wd.it = 1;
        if (f.b) wd.b = 1;
        words.push(wd);
      }
    }
    const line = { t: text.replace(/\s+/g, ' ').trim(), x0: L.frags[0].x0, x1: L.frags[L.frags.length - 1].x1, y0: L.y0, y1: L.y1, words };
    if (words.length && words.every((w) => w.it)) line.it = 1;
    return line;
  }).filter((l) => l.t);
}

export { pdfjsLib };
