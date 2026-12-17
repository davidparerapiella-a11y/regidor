// Una "full" de guió: imatge de la pàgina + capa de stickers + ressaltat de línia
export const CUE_TYPES = {
  LX: { name: 'Il·luminació', short: 'Llum', color: '#3DD68C' },
  SQ: { name: 'So', short: 'So', color: '#FF5D5D' },
  VQ: { name: 'Vídeo', short: 'Vídeo', color: '#FFD23F' },
  MQ: { name: 'Maquinària', short: 'Maquin.', color: '#5AA9FF' },
  FX: { name: 'Efectes', short: 'Efectes', color: '#C58CFF' },
  // accions d'escena (teló, mitja part, fosc...): el «número» és el text de l'acció
  ACC: { name: 'Acció', short: 'Acció', color: '#F2F2EE', action: true },
};
export const ACTIONS = ['TELÓ OBRE', 'TELÓ TANCA', 'MITJA PART', 'FOSC', 'FI'];
export const isIntervalAction = (c) => c && c.type === 'ACC' && /^\s*(MITJA\s*PART|ENTREACTE|DESCANS)\b/i.test(c.num || '');
export const TYPE_KEYS = Object.keys(CUE_TYPES);

export function cueLabel(c) { return c.type === 'ACC' ? String(c.num || 'ACCIÓ') : `${c.type} ${c.num}`; }

export class Sheet {
  constructor(extraClass = '') {
    this.el = document.createElement('div');
    this.el.className = 'sheet ' + extraClass;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'sheet-c';
    this.hl = document.createElement('div');
    this.hl.className = 'hl';
    this.hl.hidden = true;
    this.hlw = document.createElement('div');
    this.hlw.className = 'hlw';
    this.hlw.hidden = true;
    this.layer = document.createElement('div');
    this.layer.className = 'stk-layer';
    this.shade = document.createElement('div');
    this.shade.className = 'shade';
    this.shade.hidden = true;
    this.el.append(this.canvas, this.hl, this.hlw, this.layer, this.shade);
    this.W = 0; this.H = 0; this.page = 0; this.src = null;
  }

  setSize(W, H) {
    if (W === this.W && H === this.H) return;
    this.W = W; this.H = H;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.el.style.width = W + 'px';
    this.el.style.height = H + 'px';
    this.canvas.width = Math.round(W * dpr);
    this.canvas.height = Math.round(H * dpr);
    this.canvas.style.width = W + 'px';
    this.canvas.style.height = H + 'px';
    if (this.src) this.draw(this.src, this.page);
  }

  draw(src, page) {
    this.src = src; this.page = page;
    const ctx = this.canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (src) ctx.drawImage(src, 0, 0, this.canvas.width, this.canvas.height);
  }

  blank(page) {
    this.src = null; this.page = page;
    const ctx = this.canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#f4f1ea';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  // cues: llista de cues d'aquesta pàgina
  renderCues(cues, opts = {}) {
    const { visible = null, selectedId = null, states = null, label = null, standbyId = null } = opts;
    const fs = Math.max(10, Math.min(18, this.W * 0.022));
    const frag = document.createDocumentFragment();
    for (const c of cues) {
      if (visible && !visible.has(c.type)) continue;
      const t = CUE_TYPES[c.type] || CUE_TYPES.LX;
      const d = document.createElement('div');
      d.className = 'stk';
      if (c.id === selectedId) d.classList.add('sel');
      if (c.id === standbyId) d.classList.add('qsb');
      const st = states && states.get(c.id);
      if (st) d.classList.add(st);
      if (t.action) d.classList.add('act');
      d.dataset.id = c.id;
      d.style.setProperty('--c', t.color);
      d.style.left = (c.x * this.W) + 'px';
      d.style.top = (c.y * this.H) + 'px';
      d.style.fontSize = fs + 'px';
      d.style.setProperty('--r', (c.rot || 0) + 'deg');
      const go = document.createElement('span');
      go.className = 'go'; go.textContent = 'GO';
      const lb = document.createElement('span');
      lb.textContent = label ? label(c) : cueLabel(c);
      d.append(go, lb);
      frag.append(d);
    }
    this.layer.replaceChildren(frag);
    // que cap sticker surti de la pàgina
    if (this.W) for (const d of this.layer.children) {
      const w = d.offsetWidth;
      const left = parseFloat(d.style.left);
      if (left + w > this.W - 2) d.style.left = Math.max(0, this.W - w - 2) + 'px';
    }
  }

  // línia on som + subratllat fins a la paraula on és l'actor
  setHighlight(y0, y1, xa, xb) {
    if (y0 == null) { this.hl.hidden = true; this.hlw.hidden = true; return; }
    const top = Math.round(y0 * this.H - 2), h = Math.round((y1 - y0) * this.H + 4);
    if (this.hlKey !== top + ':' + h) { this.hlKey = top + ':' + h; this.hl.style.transform = `translateY(${top}px)`; this.hl.style.height = h + 'px'; }
    this.hl.hidden = false;
    if (xa == null || xb == null || !(xb > xa)) { this.hlw.hidden = true; return; }
    this.hlw.hidden = false;
    this.hlw.style.transform = `translate(${Math.round(xa * this.W)}px, ${top + h - 3}px)`;
    this.hlw.style.width = Math.round((xb - xa) * this.W) + 'px';
  }
}
