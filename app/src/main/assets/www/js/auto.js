// Mode automàtic: escolta la funció i segueix el guió amb tolerància
export function normWords(s) {
  return (s || '')
    .toLowerCase()
    .replace(/ç/g, 's').replace(/ñ/g, 'n')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/l·l/g, 'll').replace(/·/g, '')
    .replace(/[’'`´]/g, ' ')
    .replace(/[^a-z0-9ñç]+/g, ' ')
    .trim().split(/\s+/).filter(Boolean)
    // «per què» (com ho escriu sovint el reconeixedor) = «perquè»
    .reduce((o, w) => { if (w === 'que' && o[o.length - 1] === 'per') o[o.length - 1] = 'perque'; else o.push(w); return o; }, []);
}

// Paraules buides (articles, preposicions...): no serveixen per saber on som
const STOP = new Set('a al als amb de del dels el els en es et em ens hi ho i ja la les li lo me mes ni no o per que qui se si te un una unes uns us va ve vaig vas van ha he han hem heu ho eh ah oh doncs pero com tot molt mes'.split(' '));
export function isStrong(w) { return w.length >= 3 && !STOP.has(w); }

// Clau fonètica aproximada del català: iguala errors típics del reconeixedor (b/v, s/ç/z, c/qu/k, h muda, r final...)
export function phon(w) {
  return w
    .replace(/qu([ei])/g, 'k$1').replace(/gu([ei])/g, 'g$1')
    .replace(/c([ei])/g, 's$1').replace(/g([ei])/g, 'j$1')
    .replace(/[cq]/g, 'k').replace(/[çz]/g, 's').replace(/v/g, 'b').replace(/w/g, 'b').replace(/h/g, '')
    .replace(/ny/g, 'n').replace(/ñ/g, 'n').replace(/tx/g, 'x').replace(/ix/g, 'x').replace(/ll/g, 'l').replace(/y/g, 'i')
    .replace(/([a-z])\1+/g, '$1').replace(/(.)r$/, '$1').replace(/(.)nt$/, '$1n') || w;
}

const isSpeakerWord = (w) => /^[A-ZÀ-ÖØ-ÞÇ'’·\-]{2,}[.:,—–\-]*$/.test(w) && /[A-ZÀ-ÖØ-ÞÇ]{2,}/.test(w);

/**
 * Construeix la seqüència de paraules dites (sense acotacions entre parèntesis ni noms de personatge).
 * texts: {pageNumber: lines[]}
 */
// acotacions que indiquen música: «(Cançó…)», «(Música)», «(Canten…)», «(Sona…)», «♪»
const MUSIC_RE = /\b(can[çc][oó]n?s?|m[uú]sica|musical|canten|canta|cantant|sona|sonen|instrumental|ball(?:en|a)?|n[uú]mero musical|song|music)\b|♪|♫/i;

/**
 * Ordre de lectura amb salts («a mitja pàg. 3 ves a la 5 i després torna a la 3»).
 * jumps: [{from:{page,y}, to:{page,y}}] — es llegeix fins a la línia de «from» (inclosa) i es continua a la línia de «to».
 * Cada línia es llegeix un sol cop: quan l'ordre normal arriba a un tros ja llegit, el salta.
 * Retorna les «fulls» en ordre: [{page, lines, y0, y1, jump}] (una pàgina pot sortir més d'un cop), o null si no hi ha salts.
 */
export function readingOrder(texts, pageCount, jumps) {
  if (!jumps || !jumps.length) return null;
  const G = [];   // totes les línies en ordre del PDF (una buida per a les pàgines sense text)
  const firstOf = [];
  for (let n = 1; n <= pageCount; n++) {
    const ls = (texts[n] || []).slice().sort((a, b) => a.y0 - b.y0);
    firstOf[n] = G.length;
    if (!ls.length) G.push({ page: n, L: null });
    for (const L of ls) G.push({ page: n, L });
  }
  const nearest = (pt) => {
    if (!pt || !(pt.page >= 1 && pt.page <= pageCount)) return -1;
    let best = firstOf[pt.page], bd = Infinity;
    for (let i = firstOf[pt.page]; i < G.length && G[i].page === pt.page; i++) {
      const L = G[i].L; if (!L) break;
      const d = Math.abs((L.y0 + L.y1) / 2 - pt.y);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  const jmp = new Map();
  for (const j of jumps) { const a = nearest(j.from), b = nearest(j.to); if (a >= 0 && b >= 0 && a !== b && !jmp.has(a)) jmp.set(a, b); }
  if (!jmp.size) return null;
  const seen = new Uint8Array(G.length), order = [];
  const nextFree = (i) => { for (let k = 0; k < G.length; k++) { const j = (i + k) % G.length; if (!seen[j]) return j; } return -1; };
  let cur = 0;
  while (order.length < G.length) {
    if (cur >= G.length || seen[cur]) cur = nextFree(Math.min(cur, G.length - 1));
    if (cur < 0) break;
    seen[cur] = 1; order.push(cur);
    if (jmp.has(cur)) { const t = jmp.get(cur); jmp.delete(cur); cur = t; } else cur++;
  }
  const sheets = [];
  let prev = -2;
  for (const gi of order) {
    const g = G[gi], last = sheets[sheets.length - 1];
    if (last && last.page === g.page) { if (gi !== prev + 1) last.brk.add(g.L); if (g.L) last.lines.push(g.L); }
    else sheets.push({ page: g.page, lines: g.L ? [g.L] : [], jump: sheets.length > 0 && gi !== prev + 1, brk: new Set() });
    prev = gi;
  }
  for (const sh of sheets) {
    sh.y0 = sh.lines.length ? Math.min(...sh.lines.map((L) => L.y0)) : 0;
    sh.y1 = sh.lines.length ? Math.max(...sh.lines.map((L) => L.y1)) : 1;
  }
  return sheets;
}

// Capçaleres i peus («Versió 2026», «LA CASA DEL FAR — ACTE II 12»): la mateixa línia a dalt o a baix de moltes pàgines. No es diuen.
export function runningLines(texts, pageCount) {
  const key = (L) => L.t.toLowerCase().replace(/[\d\s.·|/–—-]+/g, ' ').trim();
  const edge = (L) => L.y1 < 0.13 || L.y0 > 0.9;
  const seen = new Map();
  for (let n = 1; n <= pageCount; n++) for (const L of texts[n] || []) {
    if (!edge(L)) continue;
    const k = key(L); if (!k) continue;
    const e = seen.get(k) || seen.set(k, []).get(k);
    if (!e.some((x) => x.n === n)) e.push({ n, y: L.y0 });
  }
  const min = Math.max(3, Math.min(8, pageCount * 0.34)), out = new Set();
  // (i sempre a la mateixa alçada: una rèplica que es repeteix no ho fa)
  for (const [k, e] of seen) { const ys = e.map((x) => x.y).sort((a, b) => a - b), mid = ys[ys.length >> 1]; if (ys.filter((y) => Math.abs(y - mid) < 0.012).length >= min) out.add(k + '@' + mid.toFixed(4)); }
  return (L) => { if (!out.size || !edge(L)) return false; const k = key(L); for (const o of out) { const i = o.lastIndexOf('@'); if (o.slice(0, i) === k && Math.abs(+o.slice(i + 1) - L.y0) < 0.012) return true; } return false; };
}

const INTERVAL_LINE = /^\s*(FI\b.{1,25}\b(ACTE|PART)|ENTREACTE|DESCANS|INTERMEDI|MITJA\s+PART|PAUSA)\b/u;
export function buildIndex(texts, pageCount, sheets = null) {
  const isRunning = runningLines(texts, pageCount);
  const tokens = []; // {w, page, line, x, turn, waitAfter}
  const lines = [];  // {page, y0, y1, first, last}  (first/last = índexs de token, -1 si cap)
  let depth = 0, depthLines = 0;
  let turn = 0, newTurn = false, wait = '';
  let inter = false;  // hi ha un entreacte escrit pendent d'enganxar a l'última paraula de l'acte
  // pàgines «en blanc»: sense text o amb només 1-3 paraules (portades de «SEGONA PART», brutícia d'OCR...)
  const realWords = (n) => (texts[n] || []).reduce((a, L) => a + normWords(L.t).filter((w) => w.length > 1).length, 0);
  let prevPageHadText = false;
  // sense salts, cada «full» és una pàgina del PDF; amb salts, n és el número de full i pdf la pàgina real
  const seq = sheets || Array.from({ length: pageCount }, (_, i) => ({ page: i + 1, lines: null }));
  for (let si = 0; si < seq.length; si++) {
    const n = si + 1, pdf = seq[si].page;
    const ls = seq[si].lines || (texts[pdf] || []).slice().sort((a, b) => a.y0 - b.y0);
    if (seq[si].jump) newTurn = true;   // després d'un salt, la predicció no hi passa sense confirmar
    const blank = realWords(pdf) < 4;
    if (blank) {
      for (const L of ls) lines.push({ page: n, pdf, y0: L.y0, y1: L.y1, x0: L.x0, x1: L.x1, first: -1, last: -1, words: [] });
      if (prevPageHadText) { wait = wait || 'blank'; newTurn = true; }
      // una pàgina que només diu «ENTREACTE»
      if (ls.some((L) => INTERVAL_LINE.test(L.t) && !/^\s*PAUSA/.test(L.t))) inter = true;
      continue;
    }
    prevPageHadText = true;
    for (const L of ls) {
      // una acotació no dura més de 4 línies, i una rèplica nova (NOM.—) sempre la tanca
      if (seq[si].brk && seq[si].brk.has(L)) newTurn = true;
      const firstRaw = (L.words && L.words[0] ? L.words[0].t : L.t.split(/\s+/)[0]) || '';
      if (depth > 0 && (depthLines >= 4 || isSpeakerWord(firstRaw))) depth = 0;
      depthLines = depth > 0 ? depthLines + 1 : 0;
      const li = lines.length;
      const entry = { page: n, pdf, y0: L.y0, y1: L.y1, x0: L.x0, x1: L.x1, first: -1, last: -1, words: [] };
      lines.push(entry);
      const words = L.words && L.words.length ? L.words : L.t.split(/\s+/).map((t) => ({ t, x0: L.x0, x1: L.x1 }));
      // noms de personatge a l'inici de la línia (com a màxim 3 paraules en majúscules, i només si hi ha text després)
      let lead = words.length > 1 ? 3 : 0;
      // format «Home I.-», «Dona II.-», «Tots.-», «MARTA:»: saltem el nom
      let skipName = 0;
      const mName = /^\s*([A-ZÀ-ÝÇ][\p{L}'’]{0,20}(?:\s+(?:[IVXl1]{1,4}|de|del|la|el)\b)?(?:\s+[A-ZÀ-ÝÇ][\p{L}'’]{0,20})?)\s*(?:\.\s*[-—–]|:|\.—)/u.exec(L.t);
      if (mName) skipName = mName[1].trim().split(/\s+/).length;
      const lineStartsInside = depth > 0 || /^\s*\(/.test(L.t) || !!L.it;
      // línia només en majúscules (nom de personatge sol, «ESCENA 1 – MAGATZEM», títol de cançó): no es diu
      if (/^\s*[-–—]?\s*\d{1,3}\s*[-–—]?\s*$/.test(L.t) || /^\s*(p[àa]g(ina)?\.?\s*)?\d{1,3}\s*(\/|de)\s*\d{1,3}\s*$/i.test(L.t)) continue;   // número de pàgina
      if (isRunning(L)) continue;   // capçalera o peu de pàgina
      const letters = L.t.replace(/[^\p{L}]/gu, '');
      if (letters.length && letters === letters.toUpperCase() && L.t.split(/\s+/).length <= 7 && !L.it) {
        // «1-BON DIA», «3 - CANÇÓ DEL BAR»: comença una cançó → esperem la lletra
        if (/^\s*\d+\s*[-–—.]\s*\p{L}/u.test(L.t)) { wait = 'music'; newTurn = true; }
        // «FI DEL PRIMER ACTE», «ENTREACTE», «DESCANS»: entreacte → esperem la part següent
        else if (INTERVAL_LINE.test(L.t)) { wait = 'blank'; inter = inter || !/^\s*PAUSA/.test(L.t); newTurn = true; }
        else if (/^\s*(ESCENA|ACTE|QUADRE|PR[OÒ]LEG|EP[IÍ]LEG|PRIMER|SEGON|TERCER|PRIMERA|SEGONA|TERCERA)\b/u.test(L.t)) newTurn = true;
        continue;
      }
      for (let wi = 0; wi < words.length; wi++) {
        const w = words[wi], raw = w.t;
        if (w.it) { newTurn = true; continue; }   // en cursiva: acotació
        if (skipName > 0) { skipName--; const o2 = (raw.match(/\(/g) || []).length; if (o2 && !/\)/.test(raw)) depth = 1; continue; }
        const opens = (raw.match(/\(/g) || []).length;
        const closes = (raw.match(/\)/g) || []).length;
        const startsInside = depth > 0 || raw.startsWith('(');
        depth = Math.min(1, Math.max(0, depth + opens - closes));
        if (lead > 0 && isSpeakerWord(raw)) { lead--; continue; }
        lead = 0;
        if (startsInside) continue;
        const x = (w.x0 + w.x1) / 2;
        for (const piece of normWords(raw)) {
          const ti = tokens.length;
          if (newTurn && ti > 0) { turn++; newTurn = false; }
          if (wait && ti > 0) tokens[ti - 1].waitAfter = wait;
          if (inter && ti > 0) tokens[ti - 1].interval = true;   // entreacte escrit al guió (una pàgina en blanc no ho és)
          inter = false;
          wait = '';
          tokens.push({ w: piece, p: phon(piece), s: isStrong(piece), page: n, pdf, line: li, wi, x, x1: w.x1, turn, b: w.b ? 1 : 0 });
          if (entry.first < 0) entry.first = ti;
          entry.last = ti;
          entry.words.push(ti);
        }
      }
      // una acotació (línia sense text per dir) també separa torns; si parla de música, cal esperar
      if (entry.first < 0 && (lineStartsInside || depth > 0 || L.it)) {
        newTurn = true;
        if (MUSIC_RE.test(L.t)) wait = 'music';
      }
    }
  }
  // final de cada bloc (fins a una acotació, cançó o pàgina en blanc): la predicció no el pot passar sense confirmació
  for (let i = tokens.length - 1; i >= 0; i--) tokens[i].turnEnd = i + 1 < tokens.length && tokens[i + 1].turn === tokens[i].turn ? tokens[i + 1].turnEnd : i;
  return { tokens, lines };
}

// Índex de paraula a partir del qual "entra" un cue
export function cueAnchor(index, cue, sheet = 0) {
  const { tokens, lines } = index;
  // paraula triada a mà: el GO entra exactament aquí
  if (cue.at) {
    let li = -1, dd = 0.012;
    for (let i = 0; i < lines.length; i++) if ((lines[i].pdf ?? lines[i].page) === cue.at.page) { const d = Math.abs((lines[i].y0 + lines[i].y1) / 2 - cue.at.y); if (d < dd) { dd = d; li = i; } }
    if (li >= 0) {
      const said = normWords(cue.at.t), ws = lines[li].words;
      const hit = ws.filter((k) => tokens[k].wi === cue.at.i && said.includes(tokens[k].w));
      // (si el text de la pàgina s'ha tornat a llegir i ha canviat d'ordre, la mateixa paraula dins la línia)
      const any = hit.length ? hit : ws.filter((k) => said.includes(tokens[k].w));
      if (any.length) return { idx: any[any.length - 1], line: li };
    }
  }
  let best = -1, bd = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    if ((L.pdf ?? L.page) !== cue.page) continue;
    const d = Math.abs((L.y0 + L.y1) / 2 - cue.y);
    if (d < bd) { bd = d; best = i; }
  }
  if (best < 0) {
    // pàgina sense text: primera paraula de la pàgina
    const k = sheet ? tokens.findIndex((t) => t.page >= sheet) : tokens.findIndex((t) => (t.pdf ?? t.page) >= cue.page);
    return { idx: k < 0 ? tokens.length - 1 : Math.max(0, k - 1), line: -1 };
  }
  const L = lines[best];
  if (L.first < 0) {
    // acotació: entra quan s'acaba la rèplica anterior
    for (let i = best - 1; i >= 0; i--) if (lines[i].last >= 0) return { idx: lines[i].last, line: best };
    return { idx: 0, line: best };
  }
  if (cue.x > L.x1 - 0.01) return { idx: L.last, line: best };
  let ti = L.first, dx = Infinity;
  for (const k of L.words) { const d = Math.abs(tokens[k].x - cue.x); if (d < dx) { dx = d; ti = k; } }
  return { idx: ti, line: best };
}

export function lineText(texts, page, y) {
  const ls = texts[page] || [];
  let best = null, bd = Infinity;
  for (const L of ls) { const d = Math.abs((L.y0 + L.y1) / 2 - y); if (d < bd) { bd = d; best = L; } }
  return best && bd < 0.04 ? best.t : '';
}

function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

function sim(a, b, pa, pb) {
  if (a === b) return a.length <= 2 ? 1 : 2;
  if (pa && pa === pb) return a.length <= 2 ? 0.8 : 1.7;   // sona igual
  if (a.length <= 2 || b.length <= 2) return -1;
  // una paraula dins l'altra («coneixeu» / «desconeixeu»)
  if (a.length >= 5 && b.length >= 5 && (a.includes(b) || b.includes(a))) return 1.2;
  const s1 = 1 - lev(a, b) / Math.max(a.length, b.length);
  const s2 = pa && pb ? 1 - lev(pa, pb) / Math.max(pa.length, pb.length, 1) : 0;
  const sc = Math.max(s1, s2 * 0.97);
  if (sc >= 0.8) return 1.5;
  if (sc >= 0.6) return 0.7;
  return -1;
}

// ---- comparació per sons ----
// El reconeixedor sovint escriu paraules que no són però que SONEN igual i talla on no toca
// («es va demorar un altre dia per l'altra la desaparèixer» = «es va enamorar d'un altre i va desaparèixer»).
// Paraula per paraula no s'assembla; com a cadena de sons seguida, sí.
export function sounds(w) {
  return w
    .replace(/qu(?=[ei])/g, 'k').replace(/gu(?=[ei])/g, 'g').replace(/ny|ñ/g, 'n').replace(/t[xjg]|dj|ix/g, 'x').replace(/ll/g, 'l')
    .replace(/c(?=[ei])/g, 's').replace(/g(?=[ei])/g, 'j').replace(/[cq]/g, 'k').replace(/[çz]/g, 's').replace(/[vw]/g, 'b').replace(/h/g, '').replace(/y/g, 'i')
    .replace(/([aeiou])r$/, '$1').replace(/nt$/, 'n').replace(/(.)\1+/g, '$1');
}
// semblança entre dos sons: igual 1; vocals neutres (a/e, o/u) 0,6; consonants del mateix grup 0,3; la resta resta
const SND = (() => {
  const cls = { a: 1, e: 1, o: 2, u: 2, i: 3, b: 4, p: 4, f: 4, d: 5, t: 5, g: 6, k: 6, s: 7, x: 7, j: 7, m: 8, n: 8, l: 9, r: 9 };
  const M = new Float32Array(65536).fill(-0.9);
  const vow = (c) => cls[c] <= 3;
  for (const a in cls) for (const b in cls) M[a.charCodeAt(0) * 256 + b.charCodeAt(0)] = a === b ? 1 : cls[a] === cls[b] ? (vow(a) ? 0.6 : 0.3) : vow(a) && vow(b) ? -0.5 : vow(a) !== vow(b) ? -1.1 : -0.8;
  return M;
})();

export const TOLERANCE = {
  baixa: { thr: 0.62, minHits: 4, snd: 3 },
  mitjana: { thr: 0.46, minHits: 3, snd: 0 },
  alta: { thr: 0.34, minHits: 3, snd: -1.5 },
};

export class Follower {
  constructor(index, tolerance = 'mitjana') {
    this.index = index;
    this.pos = -1;
    this.lastAccept = 0;
    this.setTolerance(tolerance);
    // primera paraula de cada pàgina (per definir la finestra de cerca)
    this.pageStart = {};
    index.tokens.forEach((t, i) => { if (this.pageStart[t.page] === undefined) this.pageStart[t.page] = i; });
    // tot el guió com una sola cadena de sons (seq) i la paraula de cada so (own)
    const seq = [], own = [], from = [];
    index.tokens.forEach((t, i) => { from.push(seq.length); for (const c of sounds(t.w)) { seq.push(c.charCodeAt(0) & 255); own.push(i); } });
    from.push(seq.length);
    this.snd = { seq: Uint8Array.from(seq), own: Int32Array.from(own), from };
  }
  setTolerance(t) { this.tol = TOLERANCE[t] || TOLERANCE.mitjana; }
  setPos(i) { this.pos = Math.max(-1, Math.min(this.index.tokens.length - 1, i)); this.lastAccept = Date.now(); this.lastProgress = Date.now(); this.pending = null; this.cands = []; this.wait = null; if (this.pos >= 0) this.checkWait(); }
  // L'usuari ha posat la pàgina a mà: durant una estona busquem primer aquí (no a tot el guió)
  hintPage(page) {
    const toks = this.index.tokens;
    let first = this.pageStart[page];
    if (first === undefined) { first = toks.findIndex((t) => t.page >= page); if (first < 0) first = toks.length; }
    this.setPos(first - 1);
    this.wait = null;   // si l'has posat a mà, mana la teva pàgina
    this.hintUntil = Date.now() + 25000;
  }

  endOfPage(page) {
    const toks = this.index.tokens;
    for (let p = page + 1; p <= page + 60; p++) if (this.pageStart[p] !== undefined) return this.pageStart[p];
    return toks.length;
  }

  // Alineament local (Smith-Waterman) entre el que s'ha sentit i un tros del guió
  align(h, lo, hi) {
    const toks = this.index.tokens;
    const hp = h.map(phon);
    const n = h.length, m = hi - lo;
    if (m <= 0) return null;
    let prev = new Float32Array(m + 1), cur = new Float32Array(m + 1);
    let prevHits = new Uint8Array(m + 1), curHits = new Uint8Array(m + 1);
    // paraules «fortes» (>3 lletres) coincidents per davant de la posició actual: són les que poden fer avançar
    let prevNew = new Uint8Array(m + 1), curNew = new Uint8Array(m + 1);
    // on comença la coincidència (per saber si continua just on érem o salta endavant)
    let prevSt = new Int32Array(m + 1), curSt = new Int32Array(m + 1);
    let prevAn = new Uint8Array(m + 1), curAn = new Uint8Array(m + 1); // totes les coincidències noves (qualsevol paraula)
    const pos = this.pos;
    let best = null;
    for (let i = 1; i <= n; i++) {
      cur[0] = 0; curHits[0] = 0;
      // la mateixa paraula del guió surt moltes vegades: la semblança es calcula un sol cop per paraula sentida
      const memo = new Map();
      const hw = h[i - 1], hph = hp[i - 1];
      for (let j = 1; j <= m; j++) {
        const tk = toks[lo + j - 1];
        let s = memo.get(tk.w);
        if (s === undefined) { s = sim(hw, tk.w, hph, tk.p); memo.set(tk.w, s); }
        let v = prev[j - 1] + s, hv = prevHits[j - 1] + (s > 0 ? 1 : 0);
        const firm = s >= 1.5; // idèntica, sona igual o quasi idèntica
        let nv = prevNew[j - 1] + (firm && lo + j - 1 > pos && tk.s ? 1 : 0);
        let sv = prev[j - 1] > 0 ? prevSt[j - 1] : lo + j - 1;
        let an = prevAn[j - 1] + ((firm || (s > 0 && tk.w.length <= 2)) && lo + j - 1 > pos ? 1 : 0);
        const up = prev[j] - 0.9;       // paraula dita que no és al guió (improvisació)
        const left = cur[j - 1] - 0.5;  // paraula del guió que s'han saltat
        if (up > v) { v = up; hv = prevHits[j]; nv = prevNew[j]; sv = prevSt[j]; an = prevAn[j]; }
        if (left > v) { v = left; hv = curHits[j - 1]; nv = curNew[j - 1]; sv = curSt[j - 1]; an = curAn[j - 1]; }
        if (v <= 0) { v = 0; hv = 0; nv = 0; sv = lo + j; an = 0; }
        cur[j] = v; curHits[j] = hv; curNew[j] = nv; curSt[j] = sv; curAn[j] = an;
        if (i >= n - 1 && v > 0) {
          const j0 = lo + j - 1;
          const d = this.pos < 0 ? 0 : j0 - this.pos;
          // només per desempatar: preferim el que ve just després d'on som
          const rank = v - (d >= 0 ? 0.0015 * d : 0.06 * -d);
          if (!best || rank > best.rank) best = { idx: j0, raw: v, rank, hits: hv, strong: nv, start: curSt[j], fresh: curAn[j] };
        }
      }
      [prev, cur] = [cur, prev];
      [prevHits, curHits] = [curHits, prevHits];
      [prevNew, curNew] = [curNew, prevNew];
      [prevSt, curSt] = [curSt, prevSt];
      [prevAn, curAn] = [curAn, prevAn];
    }
    return best;
  }

  // Alineament local per sons entre el que s'ha sentit i les paraules [lo, hi) del guió.
  // s: puntuació (≈ sons encertats) · s2: la del millor lloc diferent · old: el que ja s'explicava sense avançar
  alignSounds(heard, lo, hi) {
    const { seq, own, from } = this.snd;
    const h = heard.map(sounds).join('');
    const L = from[lo], m = from[hi] - L;
    if (h.length < 8 || m <= 0) return null;
    let p = new Float32Array(m + 1), q = new Float32Array(m + 1);
    const top = new Float32Array(hi - lo);   // millor puntuació que acaba a cada paraula
    for (let i = 0; i < h.length; i++) {
      const row = (h.charCodeAt(i) & 255) * 256;
      let left = 0;
      for (let j = 1; j <= m; j++) {
        let v = p[j - 1] + SND[row + seq[L + j - 1]];
        const u = p[j] - 0.75; if (u > v) v = u;
        const l = left - 0.75; if (l > v) v = l;
        if (v < 0) v = 0;
        q[j] = left = v;
        const w = own[L + j - 1] - lo; if (v > top[w]) top[w] = v;
      }
      [p, q] = [q, p];
    }
    let idx = -1, best = 0, old = 0;
    for (let w = 0; w < top.length; w++) {
      const d = lo + w - this.pos;
      if (d <= 0) { if (top[w] > old) old = top[w]; continue; }
      const rank = top[w] - 0.008 * d;    // en igualtat, el lloc més proper
      if (rank > best) { best = rank; idx = lo + w; }
    }
    if (idx < 0) return null;
    let s2 = 0;
    for (let w = 0; w < top.length; w++) if (Math.abs(lo + w - idx) > 12 && lo + w > this.pos && top[w] > s2) s2 = top[w];
    return { idx, s: top[idx - lo], s2, old };
  }

  // Les paraules no quadren: i els sons? Llindars mesurats amb una funció sencera (en un lloc equivocat, ≥14 surt un 0,2 % dels cops)
  matchSounds(h, lo, hi, base = this.pos) {
    const r = this.alignSounds(h, lo, hi);
    if (!r) return null;
    const d = r.idx - base, x = (this.tol.snd || 0) + (this.sndExtra || 0);
    // ha d'explicar clarament més del que ja sabíem (text nou, no el que ja havíem seguit)
    if (r.s < r.old + 3) return null;
    // (just a continuació n'hi ha prou amb menys: en 25 paraules és molt difícil que l'atzar hi soni igual)
    const need = d <= 25 ? 10 : d <= 60 ? 12 : d <= 200 ? 14 : 17;
    if (r.s < need + x || r.s - r.s2 < (d > 60 ? 3 : r.s < 12 ? 3 : -99)) return null;
    return r;
  }

  // heard: paraules normalitzades (les últimes)
  // noGlobal: per als trossos intermedis d'una mateixa frase (la cerca a tot el guió és cara; un cop per frase n'hi ha prou)
  match(heard, noGlobal = false) {
    const toks = this.index.tokens;
    if (!toks.length || heard.length < 2) return null;
    this.idleWait();
    if (this.wait) return this.matchWait(heard);
    const h = heard.slice(-14);
    const n = h.length;
    const maxScore = 1.8 * Math.min(n, 10);
    const now = Date.now();
    const sinceAccept = now - this.lastAccept;
    const hinted = this.hintUntil && now < this.hintUntil;
    // finestra normal: una mica enrere, la pàgina actual i les dues següents (es poden saltar trossos)
    const curPage = this.pos >= 0 ? toks[this.pos].page : (toks[0] ? toks[0].page : 1);
    const lo = Math.max(0, this.pos - 40);
    const hi = Math.min(toks.length, Math.max(this.endOfPage(curPage + 2), this.pos + 600));
    let r = this.align(h, lo, hi);
    const rLocal = r;
    let conf = r ? Math.min(1, r.raw / maxScore) : 0;
    // perdut: la zona on segur que són (la pàgina on érem i les dues següents) té preferència
    const lost = this.pos >= 0 && sinceAccept > 4000;
    const zoneHi = this.endOfPage(curPage + 2);
    const inZone = !!r && r.idx <= zoneHi;
    let global = false, bySound = 0;
    // si fa estona que no el trobem (i no ens han posat la pàgina a mà), el busquem a tot el guió
    if (!noGlobal && (this.pos < 0 || sinceAccept > 4000) && !hinted && (!r || conf < this.tol.thr + 0.1)) {
      const g = this.align(h, 0, toks.length);
      const gc = g ? Math.min(1, g.raw / maxScore) : 0;
      // (una coincidència a la zona propera només la substitueix una de tot el guió clarament millor)
      if (g && gc > conf + (lost && inZone && conf >= this.tol.thr - 0.1 ? 0.15 : 0.05)) { r = g; conf = gc; global = true; }
    }
    if (!r) return null;
    const d = r.idx - this.pos;
    const near = !global && d >= -3 && d <= 90;      // just on som: més tolerància
    let need = this.tol.thr, hitsNeed = this.tol.minHits;
    if (near) need -= 0.06;
    if (global) { need += 0.1; hitsNeed += 1; }
    let accepted = conf >= need && r.hits >= hitsNeed && (global || d >= -3 || conf >= this.tol.thr + 0.2);
    // Per avançar més de 6 paraules cal que ho avalin almenys 2 paraules «fortes» noves (no només «la», «el», «i»...)
    // qualsevol avanç ha d'estar avalat per almenys 2 paraules noves (una sola paraula pot ser soroll)
    // (excepte un pas d'1-2 paraules exactes just a continuació: és el final d'una rèplica i el cue no pot esperar)
    if (accepted && this.pos >= 0 && d > 0 && (r.fresh || 0) < (d <= 2 ? 1 : 2)) accepted = false;
    if (accepted && this.pos >= 0 && d > 6) {
      const st = r.strong || 0;
      // continua just on érem? (la coincidència comença tocant la posició actual)
      const continuous = r.start <= this.pos + 6;
      // coincidència llarga i clara, a prop d'on érem (típic de Whisper, que dona frases senceres): és fiable
      const solid = !global && d <= 120 && r.hits >= 8 && conf >= 0.65 && st >= 1;
      const ok = solid ? true
        : hinted ? r.hits >= 3
        : continuous ? (r.hits >= 3 && st >= 1)
        : d <= 20 ? st >= 2 && r.hits >= 3
        // perdut i dins les dues pàgines següents: n'hi ha prou amb 4 paraules i 2 de «fortes»
        : lost && !global && r.idx <= zoneHi ? st >= 2 && r.hits >= 4
        : st >= 3;
      if (!ok) accepted = false;
    }
    // amb mal so: una cadena de pistes febles que avança com un actor també val
    if (!accepted && rLocal && this.pos >= 0 && this.chainAccept(rLocal, Date.now(), this.pos - 3, hi)) {
      r = rLocal; global = false; accepted = true;
    }
    if (!accepted && this.pos >= 0) {
      const q = this.matchSounds(h, Math.max(0, this.pos - 40), hi);
      if (q) { r = { idx: q.idx, hits: Math.round(q.s / 4), strong: 3, fresh: 3 }; conf = Math.min(1, q.s / 24); global = false; accepted = true; bySound = q.s; }
    }
    // Límit de velocitat: un actor no diu més de ~4 paraules per segon. Un salt més gran (s'han saltat text,
    // o ha estat soroll/riures que s'assemblen al guió) s'ha de CONFIRMAR amb una segona coincidència al mateix lloc.
    if (accepted && this.pos >= 0) {
      const d = r.idx - this.pos;
      const dt = Math.max(0, (now - (this.lastProgress || now)) / 1000);
      const allowed = 30 + 4.5 * dt;
      // una frase llarga i clara dins la zona propera (com les de Whisper) es pot acceptar sense esperar la confirmació
      const clear = bySound >= 20 && r.idx <= zoneHi || !global && d > 0 && r.idx <= zoneHi && r.hits >= 9 && conf >= 0.8 && (r.strong || 0) >= 4 && (r.fresh || 0) >= 6;
      // (per sons i lluny, si no és claríssim, també es confirma)
      if (!clear && (global || d > allowed || d < -3 || (bySound && d > 60 && bySound < 18))) {
        const p = this.pending;
        // la confirmació ha de venir d'un resultat diferent (no d'un altre tros de la mateixa frase)
        if (p && Math.abs(p.idx - r.idx) <= 25 && now - p.t >= 500 && now - p.t < 9000 && r.idx >= p.idx - 3) {
          this.pending = null;
        } else {
          this.pending = { idx: r.idx, t: now };
          accepted = false;
        }
      } else this.pending = null;
    }
    // només compta com a «seguint» si avança: tornar a trobar les mateixes paraules velles no és seguir
    const progressed = accepted && (this.pos < 0 || r.idx > this.pos);
    const jump = accepted ? r.idx - this.pos : 0;
    if (accepted) { if (r.idx !== this.pos) this.cands = []; this.pos = r.idx; this.checkWait(); }
    if (progressed) { this.lastAccept = now; this.lastProgress = now; this.hintUntil = 0; }
    return { idx: r.idx, conf, accepted, progressed, jump, hits: r.hits, global, pending: !!this.pending };
  }

  // Cadena de pistes febles: amb mal so, cada frase coincideix poc, però si les coincidències van endavant
  // al ritme d'un actor (0,4–6 paraules/s) durant uns segons, és que som aquí. L'atzar no fa cadenes així.
  chainAccept(r, now, lo, hi) {
    let C = (this.cands ||= []);
    while (C.length && now - C[0].t > 45000) C.shift();
    // només pistes per davant d'on som ara
    C = this.cands = C.filter((c) => c.idx >= lo);
    if (!r || r.hits < 2 || (r.strong || 0) < 1 || r.idx < lo || r.idx > hi) return false;
    const last = C[C.length - 1];
    if (last && now - last.t < 300) { if (r.hits > last.hits) { last.idx = r.idx; last.hits = r.hits; } }
    else C.push({ t: now, idx: r.idx, hits: r.hits });
    // millor cadena que acaba a la darrera pista
    const n = C.length; const best = new Array(n), cnt = new Array(n);
    for (let i = 0; i < n; i++) {
      best[i] = C[i].hits; cnt[i] = 1;
      for (let j = 0; j < i; j++) {
        const dt = (C[i].t - C[j].t) / 1000, di = C[i].idx - C[j].idx;
        if (dt < 0.3 || di < 2) continue;
        const rate = di / dt;
        if (rate > 6 || rate < 0.4) continue;
        if (best[j] + C[i].hits > best[i]) { best[i] = best[j] + C[i].hits; cnt[i] = cnt[j] + 1; }
      }
    }
    if (cnt[n - 1] >= 3 && best[n - 1] >= 8) { this.cands = [C[n - 1]]; return true; }
    return false;
  }

  // som just abans d'una cançó o d'una pàgina en blanc (entreacte)? llavors esperem
  checkWait() {
    const t = this.index.tokens[this.pos];
    this.wait = t && t.waitAfter ? { kind: t.waitAfter, at: this.pos, since: Date.now() } : null;
  }

  // Si ens hem quedat a 1-3 paraules del final de l'acte i ja no se sent text, també esperem
  // (abans d'una cançó no: allà el text continua de seguida i la cerca normal el troba millor):
  // si no, tot l'entreacte buscaríem per tot el guió amb les converses del públic
  idleWait() {
    if (this.wait || this.pos < 0 || Date.now() - this.lastAccept < 8000 || (this.hintUntil && Date.now() < this.hintUntil)) return;
    const toks = this.index.tokens;
    for (let i = this.pos + 1; i <= this.pos + 3 && i < toks.length; i++) if (toks[i].waitAfter === 'blank') { this.wait = { kind: toks[i].waitAfter, at: i, since: Date.now() }; return; }
  }

  // En espera: només s'accepta el text que ve just després (res de recol·locar-se per la música o el soroll)
  matchWait(heard) {
    const toks = this.index.tokens, now = Date.now();
    const h = heard.slice(-14);
    const maxScore = 1.8 * Math.min(h.length, 10);
    const at = this.wait.at;
    let q = null, r = this.align(h, at + 1, Math.min(toks.length, at + 400));
    if (!r) return null;
    const conf = Math.min(1, r.raw / maxScore);
    const ok = conf >= this.tol.thr - 0.06 && r.hits >= 3 && (r.strong || 0) >= 2 && (r.fresh || 0) >= 1;
    let accepted = false;
    // just després de la cançó / l'entreacte: com una coincidència normal
    if (ok && r.start <= at + 40) accepted = true;
    else if (this.chainAccept(r, now, at - 3, at + 400)) accepted = true;
    // per sons: a prop, com sempre; lluny (cançó llarga que no s'ha entès, o text saltat) només si és molt clar
    else if ((q = this.matchSounds(h, at + 1, Math.min(toks.length, at + 1000), at)) && (q.idx - at <= 60 ? q.s >= 14 : q.s >= 18 && q.s - q.s2 >= 4)) { r = { ...(r || {}), idx: q.idx, hits: Math.round(q.s / 4) }; accepted = true; }
    // més endavant (s'han saltat text, o no s'ha entès el principi): cal un segon resultat que hi coincideixi
    else if (ok) {
      const p = this.pending;
      if (p && Math.abs(p.idx - r.idx) <= 30 && r.idx >= p.idx - 3 && now - p.t >= 500 && now - p.t < 20000) accepted = true;
      else this.pending = { idx: r.idx, t: now };
    }
    const jump = accepted ? r.idx - this.pos : 0;
    if (accepted) {
      this.pos = r.idx; this.lastAccept = now; this.lastProgress = now; this.hintUntil = 0; this.pending = null; this.cands = [];
      this.wait = null; this.checkWait();
    }
    return { idx: r.idx, conf, accepted, progressed: accepted, jump, hits: r.hits, global: false, pending: !!this.pending, waiting: true };
  }

}

// Paraules del guió (amb accents i apòstrofs, com les escriu el model) per limitar el reconeixement
export function buildVocabulary(texts) {
  const set = new Set();
  const add = (w) => { if (w && w.length <= 30) set.add(w); };
  for (const lines of Object.values(texts)) {
    for (const L of lines || []) {
      for (const raw of L.t.toLowerCase().replace(/[’`´]/g, "'").split(/\s+/)) {
        const w = raw.replace(/l·l/g, 'l·l').replace(/[^a-zà-öø-ÿç·'\-]/g, '').replace(/^['\-]+|['\-]+$/g, '');
        if (!w) continue;
        add(w);
        if (w.includes("'") || w.includes('-')) {
          for (const part of w.split(/(?<=')|-/)) add(part.replace(/-/g, ''));
          for (const part of w.split(/['\-]/)) add(part);
        }
      }
    }
  }
  return [...set].slice(0, 20000);
}

// ---------------- motors de reconeixement ----------------
export function hasWebSpeech() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); }

class WordBuffer {
  // Paraules sentides amb l'hora: les de fa més de 15 s ja no compten (després d'una pausa es comença de nou)
  constructor() { this.final = []; this.interim = []; }
  pushFinal(text) {
    text = (text || '').replace(/\[unk\]/g, ' ');
    const t = Date.now();
    for (const w of normWords(text)) this.final.push({ w, t });
    if (this.final.length > 60) this.final = this.final.slice(-60);
    this.interim = [];
  }
  setInterim(text) { this.interim = normWords((text || '').replace(/\[unk\]/g, ' ')); }
  words() {
    const lim = Date.now() - 15000;
    return [...this.final.filter((x) => x.t >= lim).map((x) => x.w), ...this.interim];
  }
  last(n = 14) { return this.words().slice(-n); }
  rawTail() { return this.words().slice(-14).join(' '); }
}

export class WebSpeechEngine {
  constructor(onWords, onStatus) {
    this.onWords = onWords; this.onStatus = onStatus;
    this.buf = new WordBuffer();
    this.active = false;
  }
  start() {
    const R = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!R) { this.onStatus('error', 'Aquest navegador no té reconeixement de veu. Fes servir el motor sense connexió (Vosk).'); return; }
    this.active = true;
    const r = this.r = new R();
    r.lang = 'ca-ES';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) this.buf.pushFinal(res[0].transcript);
        else interim += ' ' + res[0].transcript;
      }
      this.buf.setInterim(interim);
      this.onWords(this.buf.last(14), this.buf.rawTail());
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.active = false; this.onStatus('error', 'Cal permís per fer servir el micròfon.'); }
      else if (e.error === 'network') this.onStatus('warn', 'El reconeixement de Google necessita internet. Sense connexió, fes servir Vosk.');
      else if (e.error === 'language-not-supported') { this.active = false; this.onStatus('error', 'El català no està disponible en aquest dispositiu.'); }
    };
    r.onstart = () => this.onStatus('listening');
    r.onend = () => { if (this.active) setTimeout(() => { if (this.active) { try { r.start(); } catch (er) { /* ja en marxa */ } } }, 200); else this.onStatus('stopped'); };
    try { r.start(); } catch (er) { this.onStatus('error', er.message); }
  }
  stop() { this.active = false; try { this.r && this.r.stop(); } catch (e) { /* res */ } }
}

// Reconeixement de veu d'Android (només dins l'APK)
export function hasNativeSpeech() {
  try { return !!(window.RegidorNative && window.RegidorNative.speechAvailable()); } catch (e) { return false; }
}

export class NativeSpeechEngine {
  constructor(onWords, onStatus, onLevel) {
    this.onWords = onWords; this.onStatus = onStatus; this.onLevel = onLevel;
    this.buf = new WordBuffer();
  }
  start(preferOffline) {
    const msgs = {
      perm: 'Cal donar permís de micròfon a Regidor (Ajustos d’Android › Aplicacions › Regidor › Permisos).',
      lang: 'El reconeixement de veu d’aquest dispositiu no té el català. Instal·la’l a Ajustos › Google › Veu, o fes servir Vosk.',
      network: 'El reconeixement d’Android necessita internet (o el paquet de català sense connexió). Sense connexió, fes servir Vosk.',
      'offline-lang': 'No hi ha català sense connexió en aquest dispositiu: es fa servir amb connexió.',
    };
    this.lastEvent = Date.now();
    window.__regidorSpeech = (type, text) => {
      this.lastEvent = Date.now();
      if (type === 'partial') { this.buf.setInterim(text); this.onWords(this.buf.last(14), this.buf.rawTail()); }
      else if (type === 'final') { this.buf.pushFinal(text); this.onWords(this.buf.last(14), this.buf.rawTail()); }
      else if (type === 'ready') this.onStatus('listening');
      else if (type === 'level') { if (this.onLevel) this.onLevel(+text); }
      else if (type === 'error') this.onStatus('error', msgs[text] || text);
      else if (type === 'warn') this.onStatus('warn', msgs[text] || text);
      else if (type === 'info') this.onStatus('info', text);
    };
    window.RegidorNative.speechStart('ca-ES', !!preferOffline);
  }
  stalled() { return this.lastEvent && Date.now() - this.lastEvent > 12000; }
  stop() {
    try { window.RegidorNative.speechStop(); } catch (e) { /* res */ }
    window.__regidorSpeech = null;
    this.onStatus('stopped');
  }
}

// Whisper (sherpa-onnx dins l'app Android): reconeixement sense connexió, molt més precís que Vosk.
export const WHISPER_MODEL_URL = 'https://github.com/davidparerapiella-a11y/regidor/releases/download/model-whisper-small/';
// Projecte AINA (BSC), Conformer-Transducer català/castellà · CC BY 4.0 · conversió a ONNX de Murmur (Q. Domingo)
export const AINA_MODEL_URL = 'https://huggingface.co/quicodomingo/murmur-models/resolve/09823cbe8e8bfa747fee75a5bf3e0c4522cdfe0c/conformer-ca-es-sherpa/';
export function whisperStatus() {
  try { return JSON.parse(window.RegidorNative.whisperStatus()); } catch (e) { return null; }
}
export function hasWhisper() {
  try { return !!(window.RegidorNative && window.RegidorNative.whisperAvailable && window.RegidorNative.whisperAvailable()); } catch (e) { return false; }
}
// Whisper de vegades "al·lucina" i repeteix una frase o paraula: ho tallem
export function cleanWhisper(t) {
  let s = String(t || '').replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪|#+/gi, ' ').replace(/\s+/g, ' ').trim();
  const w = s.split(' ');
  const out = [];
  for (let i = 0; i < w.length; i++) {
    const n = out.length;
    if (n >= 2 && out[n - 1].toLowerCase() === w[i].toLowerCase() && out[n - 2].toLowerCase() === w[i].toLowerCase()) continue;
    out.push(w[i]);
  }
  s = out.join(' ');
  // frase repetida 3 o més cops seguits
  s = s.replace(/(.{8,}?)(?:\s*\1){2,}/g, '$1');
  return s;
}

export class WhisperEngine {
  constructor(onWords, onStatus, onLevel) {
    this.onWords = onWords; this.onStatus = onStatus; this.onLevel = onLevel;
    this.buf = new WordBuffer();
    this.timings = [];
  }
  start(deviceId, denoise, gain = true, model = 'aina') {
    const msgs = {
      perm: 'Cal donar permís de micròfon a Regidor (Ajustos d’Android › Aplicacions › Regidor › Permisos).',
      model: 'Falta descarregar el model de veu (Configuració › Model de veu).',
      mic: 'No es pot obrir el micròfon (potser una altra app l’està fent servir).',
    };
    this.lastEvent = Date.now();
    window.__regidorWhisper = (type, text) => {
      this.lastEvent = Date.now();
      if (type === 'partial' || type === 'final') {
        const t = cleanWhisper(text);
        if (!t) return;
        if (type === 'partial') { this.buf.setInterim(t); this.lastPartial = t; }
        else {
          // de vegades el resultat final d'una frase surt pitjor que el provisional: si s'assemblen poc, guardem tots dos
          const p = this.lastPartial; this.lastPartial = '';
          if (p) {
            const a = new Set(normWords(t)), pw = normWords(p);
            const common = pw.filter((w) => a.has(w)).length;
            if (pw.length >= 4 && common < pw.length * 0.5) this.buf.pushFinal(p);
          }
          this.buf.pushFinal(t);
        }
        this.feed(normWords(t).length);
      } else if (type === 'ready') { this.loading = false; this.onStatus('listening'); }
      else if (type === 'loading') { this.loading = true; this.onStatus('loading', 'Carregant el model de veu… (uns segons)'); }
      else if (type === 'level') { if (this.onLevel) this.onLevel(+text); }
      else if (/^(route|mute|sound|dead|reopen)$/.test(type)) { if (this.onMic) this.onMic(type, text); }
      else if (type === 'vad') { this.speaking = text === '1'; this.vadAt = Date.now(); }
      else if (type === 'lag') { this.lastLag = +text || 0; this.lagAt = Date.now(); }
      else if (type === 'timing') { const [a, ms] = text.split(':').map(Number); this.timings.push([a, ms]); if (this.timings.length > 30) this.timings.shift(); }
      else if (type === 'error') {
        // si la neteja de veu no arrenca, el reconeixement continua sense: no és un error per avisar
        if (/^denoise:/.test(text)) { console.warn('Neteja de veu desactivada:', text); return; }
        this.onStatus('error', msgs[text] || ('Motor de veu: ' + String(text).replace(/^whisper:/, '')));
      }
    };
    window.RegidorNative.whisperStart(+deviceId || 0, !!denoise, gain !== false, model);
  }
  // Whisper dona frases senceres de cop: les recorrem totes en finestres de 14 paraules (si no, només es miraria la cua)
  feed(k) {
    const all = this.buf.words();
    const raw = this.buf.rawTail();
    const from = Math.max(0, all.length - k - 4);
    const wins = [];
    for (let e = Math.min(all.length, from + 14); e < all.length; e += 7) wins.push(all.slice(Math.max(0, e - 14), e));
    wins.push(all.slice(-14));
    wins.forEach((w, i) => this.onWords(w, raw, i < wins.length - 1));
  }
  // quant triga a transcriure respecte al temps parlat (1 = va just)
  slowness() {
    const t = this.timings.slice(-10);
    if (t.length < 3) return 0;
    const a = t.reduce((x, y) => x + y[0], 0), ms = t.reduce((x, y) => x + y[1], 0);
    return a ? ms / a : 0;
  }
  // (mentre carrega el model no hi ha senyal: no és cap penjada)
  stalled() { return this.lastEvent && Date.now() - this.lastEvent > (this.loading ? 90000 : 8000); }
  stop() {
    try { window.RegidorNative.whisperStop(); } catch (e) { /* res */ }
    window.__regidorWhisper = null;
    this.onStatus('stopped');
  }
}

export const VOSK_MODEL_PATH = 'models/vosk-ca.tar.gz';

export class VoskEngine {
  constructor(onWords, onStatus, onLevel) {
    this.onWords = onWords; this.onStatus = onStatus; this.onLevel = onLevel;
    this.buf = new WordBuffer();
  }
  async start(deviceId, vocabulary, noiseFilter) {
    this.stopped = false;
    this.noiseFilter = noiseFilter;
    try {
      this.onStatus('loading', VoskEngine.model ? 'Iniciant el micròfon…' : 'Carregant el model de veu… (la primera vegada pot trigar un minut)');
      if (!window.Vosk) await loadScript('lib/vosk.js');
      if (!VoskEngine.modelP) {
        VoskEngine.modelP = (async () => window.Vosk.createModel(await modelUrl()))();
        VoskEngine.modelP.catch(() => { VoskEngine.modelP = null; });
      }
      const model = VoskEngine.model = await VoskEngine.modelP;
      if (this.stopped) return;
      const audio = { echoCancellation: false, noiseSuppression: !!this.noiseFilter, autoGainControl: true, channelCount: 1 };
      if (deviceId) audio.deviceId = { exact: deviceId };
      this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      if (this.stopped) { this.stream.getTracks().forEach((t) => t.stop()); return; }
      this.ctx = new AudioContext();
      try { await this.ctx.resume(); } catch (er) { /* res */ }
      let rec;
      if (vocabulary && vocabulary.length) {
        try { rec = new model.KaldiRecognizer(this.ctx.sampleRate, JSON.stringify([...vocabulary, '[unk]'])); } catch (er) { rec = null; }
      }
      if (!rec) rec = new model.KaldiRecognizer(this.ctx.sampleRate);
      this.rec = rec;
      try { rec.setWords(true); } catch (er) { /* versió sense confiança */ }
      rec.on('result', (m) => {
        const r = m.result || {};
        let text = r.text || '';
        // paraules amb poca confiança (soroll, riures, veus llunyanes): fora
        if (Array.isArray(r.result) && r.result.length) text = r.result.filter((x) => (x.conf ?? 1) >= 0.55).map((x) => x.word).join(' ');
        if (text) { this.buf.pushFinal(text); this.onWords(this.buf.last(14), this.buf.rawTail()); }
      });
      rec.on('partialresult', (m) => { const p = m.result && m.result.partial; if (p) { this.buf.setInterim(p); this.onWords(this.buf.last(14), this.buf.rawTail()); } });
      const src = this.ctx.createMediaStreamSource(this.stream);
      const node = this.node = this.ctx.createScriptProcessor(4096, 1, 1);
      this.lastAudio = Date.now();
      this.stream.getAudioTracks().forEach((t) => { t.onended = () => { this.trackEnded = true; }; });
      node.onaudioprocess = (ev) => {
        this.lastAudio = Date.now();
        try { rec.acceptWaveform(ev.inputBuffer); } catch (er) { /* res */ }
        if (this.onLevel) {
          const d = ev.inputBuffer.getChannelData(0); let s = 0;
          for (let i = 0; i < d.length; i += 8) s += d[i] * d[i];
          this.onLevel(Math.min(1, Math.sqrt(s / (d.length / 8)) * 4));
        }
      };
      src.connect(node); node.connect(this.ctx.destination);
      this.onStatus('listening');
    } catch (e) {
      if (this.stopped) return;
      const m = e && e.name === 'NotAllowedError' ? 'Cal donar permís de micròfon a Regidor.' : e && e.name === 'OverconstrainedError' ? 'L’entrada d’àudio triada no està connectada. Tria-la de nou a Configuració.' : (e && e.message ? e.message : String(e));
      this.onStatus('error', 'No s’ha pogut iniciar Vosk: ' + m);
    }
  }
  // true si el micròfon s'ha quedat penjat (no arriba àudio)
  stalled() { return !this.stopped && this.lastAudio && (this.trackEnded || Date.now() - this.lastAudio > 4000 || (this.ctx && this.ctx.state === 'suspended')); }
  stop() {
    this.stopped = true;
    try { this.node && this.node.disconnect(); } catch (e) { /* res */ }
    try { this.rec && this.rec.remove(); } catch (e) { /* res */ }
    try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* res */ }
    try { this.ctx && this.ctx.close(); } catch (e) { /* res */ }
    this.onStatus('stopped');
  }
}

export function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('No s’ha pogut carregar ' + src));
    document.head.append(s);
  });
}

// ---- model Vosk desat a la memòria cau del navegador ----
const MODEL_CACHE = 'regidor-models';
export function modelAbsUrl() { return new URL(VOSK_MODEL_PATH, document.baseURI).href; }

export async function hasUserModel() {
  try { const c = await caches.open(MODEL_CACHE); return !!(await c.match(modelAbsUrl())); } catch (e) { return false; }
}
// model inclòs dins l'app (APK)
let bundled = null;
export async function hasBundledModel() {
  if (bundled === null) {
    try { const r = await fetch(VOSK_MODEL_PATH, { method: 'HEAD', cache: 'no-store' }); bundled = r.ok && +(r.headers.get('content-length') || 1) > 0; } catch (e) { bundled = false; }
  }
  return bundled;
}
export async function hasModel() { return (await hasUserModel()) || (await hasBundledModel()); }

async function modelUrl() {
  // si el service worker està actiu, el serveix des de la memòria cau amb una URL fixa
  if (navigator.serviceWorker && navigator.serviceWorker.controller) return modelAbsUrl();
  if (!(await hasUserModel()) && (await hasBundledModel())) return modelAbsUrl();
  const c = await caches.open(MODEL_CACHE);
  const r = await c.match(modelAbsUrl());
  if (!r) throw new Error('Falta el model de català');
  return URL.createObjectURL(await r.blob());
}

export async function deleteModel() { const c = await caches.open(MODEL_CACHE); await c.delete(modelAbsUrl()); }

// Importa el model des d'un .zip (tal com el descarrega alphacephei.com) o un .tar.gz
export async function importModel(file, onProgress) {
  const { unzipSync, gzipSync } = await import('../lib/fflate.mjs');
  const buf = new Uint8Array(await file.arrayBuffer());
  let tgz;
  if (/\.zip$/i.test(file.name) || (buf[0] === 0x50 && buf[1] === 0x4b)) {
    onProgress && onProgress('Descomprimint…');
    await new Promise((r) => setTimeout(r, 30));
    const files = unzipSync(buf);
    const names = Object.keys(files).filter((n) => !n.endsWith('/'));
    if (!names.some((n) => /(^|\/)am\/final\.mdl$/.test(n))) throw new Error('El zip no sembla un model de Vosk (falta am/final.mdl).');
    // ens assegurem que hi ha una sola carpeta arrel
    const roots = new Set(names.map((n) => n.split('/')[0]));
    const prefix = roots.size === 1 && names.every((n) => n.includes('/')) ? '' : 'model/';
    onProgress && onProgress('Preparant el model…');
    await new Promise((r) => setTimeout(r, 30));
    const tar = buildTar(names.map((n) => ({ name: prefix + n, data: files[n] })));
    tgz = gzipSync(tar, { level: 1 });
  } else {
    tgz = buf;
  }
  const c = await caches.open(MODEL_CACHE);
  await c.put(modelAbsUrl(), new Response(new Blob([tgz], { type: 'application/gzip' }), { headers: { 'Content-Type': 'application/gzip' } }));
  return tgz.length;
}

function buildTar(entries) {
  const enc = new TextEncoder();
  const chunks = [];
  let total = 0;
  const pushHeader = (name, size, type) => {
    const h = new Uint8Array(512);
    let nm = enc.encode(name), prefix = new Uint8Array(0);
    if (nm.length > 100) {
      let cut = -1;
      for (let i = 0; i < name.length; i++) {
        if (name[i] === '/' && i <= 155 && enc.encode(name.slice(i + 1)).length <= 100) { cut = i; break; }
      }
      if (cut > 0) { prefix = enc.encode(name.slice(0, cut)); nm = enc.encode(name.slice(cut + 1)); }
    }
    h.set(nm.slice(0, 100), 0);
    const oct = (v, len) => enc.encode(v.toString(8).padStart(len - 1, '0') + '\0');
    h.set(oct(type === '5' ? 0o755 : 0o644, 8), 100);
    h.set(oct(0, 8), 108); h.set(oct(0, 8), 116);
    h.set(oct(size, 12), 124);
    h.set(oct(Math.floor(Date.now() / 1000), 12), 136);
    h.set(enc.encode('        '), 148);
    h[156] = type.charCodeAt(0);
    h.set(enc.encode('ustar\0'), 257); h.set(enc.encode('00'), 263);
    h.set(prefix.slice(0, 155), 345);
    let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
    h.set(enc.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148);
    chunks.push(h); total += 512;
  };
  const dirs = new Set();
  for (const e of entries) {
    const parts = e.name.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/') + '/';
      if (!dirs.has(d)) { dirs.add(d); pushHeader(d, 0, '5'); }
    }
    pushHeader(e.name, e.data.length, '0');
    chunks.push(e.data); total += e.data.length;
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) { chunks.push(new Uint8Array(pad)); total += pad; }
  }
  chunks.push(new Uint8Array(1024)); total += 1024;
  const out = new Uint8Array(total);
  let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
