// Connexió amb QLab (OSC) a través del pont que s'executa al Mac de QLab.
// Un navegador no pot enviar UDP directament: el pont rep missatges OSC per WebSocket i els passa a QLab.
const enc = new TextEncoder();

function oscStr(s) {
  const b = enc.encode(s);
  const out = new Uint8Array(Math.ceil((b.length + 1) / 4) * 4);
  out.set(b);
  return out;
}

export function oscMessage(address, args = []) {
  const parts = [oscStr(address)];
  let tags = ',';
  const data = [];
  for (const a of args) {
    if (typeof a === 'number' && Number.isInteger(a)) {
      tags += 'i'; const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, a); data.push(b);
    } else if (typeof a === 'number') {
      tags += 'f'; const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, a); data.push(b);
    } else { tags += 's'; data.push(oscStr(String(a))); }
  }
  parts.push(oscStr(tags), ...data);
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function oscParse(buf) {
  const b = new Uint8Array(buf);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  const str = () => { let e = o; while (e < b.length && b[e]) e++; const s = new TextDecoder().decode(b.subarray(o, e)); o = Math.ceil((e + 1) / 4) * 4; return s; };
  const address = str();
  const tags = o < b.length ? str() : ',';
  const args = [];
  for (const t of tags.slice(1)) {
    if (t === 'i') { args.push(dv.getInt32(o)); o += 4; } else if (t === 'f') { args.push(dv.getFloat32(o)); o += 4; } else if (t === 's') args.push(str());
  }
  return { address, args };
}

export const QLAB_DEFAULTS = {
  enabled: false,
  host: '',
  port: 53535,
  udpPort: 53000,
  secure: true,
  passcode: '',
  goEnabled: false,     // els botons GO i Panic de l'app disparen QLab
  fireOnAuto: false,    // en mode automàtic, l'app dispara les cues sola
  types: {
    LX: { on: false, tpl: '{n}' },
    SQ: { on: true, tpl: '{n}' },
    VQ: { on: true, tpl: '{n}' },
    MQ: { on: false, tpl: '{n}' },
    FX: { on: false, tpl: '{n}' },
    MIC: { on: false, tpl: '{n}' },
    ACC: { on: false, tpl: '{n}' },   // accions d'escena: per defecte no toquen QLab
  },
};

export const isNative = () => !!window.RegidorNative;

function toB64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function fromB64(b64) { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }

export class QLab extends EventTarget {
  constructor() {
    super(); this.cfg = structuredClone(QLAB_DEFAULTS); this.ws = null; this.status = 'off'; this.log = [];
    // respostes de QLab quan l'enviament és directe per UDP (APK)
    this.info = new Map();   // número de cue → { name, notes } tal com els té QLab
    window.__regidorOsc = (b64) => { try { this.onReply(oscParse(fromB64(b64).buffer)); } catch (e) { /* res */ } };
    window.__regidorOscError = (msg) => {
      this.setStatus('error', msg);
      // un GO o un Panic que no ha sortit de la tauleta: cal dir-ho
      if (this.lastCmd && Date.now() - this.lastCmd.t < 2000) { const address = this.lastCmd.address; this.lastCmd = null; this.dispatchEvent(new CustomEvent('senderror', { detail: { address, msg } })); }
      // per UDP no hi ha connexió a refer: un tall de Wi-Fi no ens pot deixar en «error» per sempre
      clearTimeout(this.errT);
      this.errT = setTimeout(() => { if (this.status === 'error' && this.cfg.enabled && this.cfg.host) this.setStatus('connected', 'udp'); }, 3000);
    };
  }

  configure(cfg) {
    const prev = JSON.stringify([this.cfg.host, this.cfg.port, this.cfg.secure, this.cfg.enabled, this.cfg.udpPort]);
    this.cfg = { ...structuredClone(QLAB_DEFAULTS), ...cfg, types: { ...structuredClone(QLAB_DEFAULTS.types), ...(cfg.types || {}) } };
    const now = JSON.stringify([this.cfg.host, this.cfg.port, this.cfg.secure, this.cfg.enabled, this.cfg.udpPort]);
    if (prev !== now) { this.disconnect(); if (this.cfg.enabled && this.cfg.host) this.connect(); }
  }

  setStatus(s, detail) { this.status = s; this.dispatchEvent(new CustomEvent('status', { detail: { status: s, detail } })); }

  get url() { return `${this.cfg.secure ? 'wss' : 'ws'}://${this.cfg.host}:${this.cfg.port}`; }

  connect() {
    if (!this.cfg.host) { this.setStatus('off'); return; }
    if (isNative()) {
      // UDP directe: no hi ha connexió a mantenir; queda a punt per enviar
      this.setStatus('connected', 'udp');
      if (this.cfg.passcode) this.raw('/connect', [this.cfg.passcode]);
      return;
    }
    clearTimeout(this.retry);
    try {
      const ws = this.ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.setStatus('connecting');
      ws.onopen = () => { this.setStatus('connected'); if (this.cfg.passcode) this.raw('/connect', [this.cfg.passcode]); };
      ws.onmessage = (e) => {
        if (typeof e.data === 'string') return;
        try { this.onReply(oscParse(e.data)); } catch (er) { /* res */ }
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.setStatus('disconnected');
        if (this.cfg.enabled) this.retry = setTimeout(() => this.connect(), 4000);
      };
      ws.onerror = () => this.setStatus('error', 'No es pot connectar amb el pont. Comprova l’adreça i que el pont estigui obert al Mac.');
    } catch (e) { this.setStatus('error', e.message); }
  }

  disconnect() { clearTimeout(this.retry); const ws = this.ws; this.ws = null; if (ws) try { ws.close(); } catch (e) { /* res */ } this.setStatus('off'); }

  // QLab respon a les consultes amb /reply/cue/{n}/name|notes i un JSON {status, data};
  // si estem subscrits (/updates 1), també avisa quan es mou el playhead o canvia un cue
  onReply(m) {
    this.dispatchEvent(new CustomEvent('reply', { detail: m }));
    const a = String(m.address || '');
    // el playhead (standby) de QLab s'ha mogut: demanem el número d'aquell cue
    let u = /^\/update\/workspace\/[^/]+\/cueList\/[^/]+\/playbackPosition$/.exec(a);
    if (u) { const id = m.args[0]; if (id) this.raw(`/cue_id/${id}/number`, [], true); else this.dispatchEvent(new CustomEvent('playhead', { detail: { number: null } })); return; }
    // un cue ha canviat d'estat (p. ex. s'ha disparat): mirem si el nostre standby està en marxa
    u = /^\/update\/workspace\/[^/]+\/cue_id\/[^/]+$/.exec(a);
    if (u) { this.dispatchEvent(new CustomEvent('cuechange')); return; }
    if (/^\/reply\/cue_id\/[^/]+\/number$/.test(a)) {
      try { const j = JSON.parse(m.args[0]); if (j.status === 'ok') this.dispatchEvent(new CustomEvent('playhead', { detail: { number: String(j.data) } })); } catch (e) { /* res */ }
      return;
    }
    const r = /^\/reply\/cue\/([^/]+)\/isRunning$/.exec(a);
    if (r) {
      try { const j = JSON.parse(m.args[0]); if (j.status === 'ok' && j.data) this.dispatchEvent(new CustomEvent('running', { detail: { number: decodeURIComponent(r[1]) } })); } catch (e) { /* res */ }
      return;
    }
    const mm = /\/cue\/([^/]+)\/(name|notes)$/.exec(m.address || '');
    if (!mm || !String(m.address).startsWith('/reply')) return;
    let data = null;
    try { const j = JSON.parse(m.args[0]); if (j.status && j.status !== 'ok') return; data = j.data; } catch (e) { data = m.args[0]; }
    const num = decodeURIComponent(mm[1]);
    const cur = this.info.get(num) || {};
    cur[mm[2]] = typeof data === 'string' ? data.trim() : '';
    cur.ok = true;
    this.info.set(num, cur);
    this.dispatchEvent(new CustomEvent('info', { detail: { num } }));
  }

  // demana a QLab el nom i les notes d'un cue (com a molt un cop cada 30 s, o sempre si force)
  query(num, force) {
    if (num == null || !this.cfg.enabled) return;
    const k = String(num);
    const cur = this.info.get(k) || {};
    if (!force && cur.asked && Date.now() - cur.asked < 30000) return;
    cur.asked = Date.now(); this.info.set(k, cur);
    this.raw(`/cue/${k}/name`, [], true);
    this.raw(`/cue/${k}/notes`, [], true);
  }

  panic() { return this.raw('/panic') ? '/panic' : false; }

  // rebre de QLab els canvis de playhead i de cues (cal renovar-ho de tant en tant: UDP no té connexió)
  subscribe() {
    clearInterval(this.subT);
    if (!this.cfg.enabled || !this.cfg.host) return;
    const go = () => this.raw('/updates', [1], true);
    go(); this.subT = setInterval(go, 25000);
  }
  unsubscribe() { clearInterval(this.subT); this.raw('/updates', [0], true); }
  // posa el playhead de QLab en aquest cue (sense disparar-lo)
  playhead(num) { return num != null && this.raw(`/playhead/${num}`, [], true); }
  isRunning(num) { if (num != null) this.raw(`/cue/${num}/isRunning`, [], true); }

  raw(address, args = [], quiet = false) {
    if (isNative()) {
      if (!this.cfg.enabled || !this.cfg.host) return false;
      const send = (a, g) => window.RegidorNative.oscSend(this.cfg.host, +this.cfg.udpPort || 53000, toB64(oscMessage(a, g)));
      if (this.cfg.passcode && address !== '/connect') send('/connect', [this.cfg.passcode]);
      send(address, args);
    } else {
      if (!this.ws || this.ws.readyState !== 1) return false;
      if (this.cfg.passcode && address !== '/connect') this.ws.send(oscMessage('/connect', [this.cfg.passcode]));
      this.ws.send(oscMessage(address, args));
    }
    if (!quiet) {
      this.lastCmd = { address, t: Date.now() };
      this.log.unshift({ t: new Date(), address });
      this.log = this.log.slice(0, 30);
      this.dispatchEvent(new CustomEvent('sent', { detail: { address } }));
    }
    return true;
  }

  cueNumberFor(cue) {
    const t = this.cfg.types[cue.type];
    if (!t || !t.on) return null;
    // el número de l'etiqueta és el número de cue de QLab
    const n = String(cue.num ?? '').trim();
    return n ? n : null;
  }

  fire(cue) {
    const num = this.cueNumberFor(cue);
    if (num == null) return null;
    const address = `/go/${num}`;
    return this.raw(address) ? address : false;
  }

  test() { return this.raw('/version'); }
}
