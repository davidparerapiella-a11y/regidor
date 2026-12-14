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
  fireOnAuto: true,
  fireOnLongPress: true,
  types: {
    LX: { on: false, tpl: '{n}' },
    SQ: { on: true, tpl: '{n}' },
    VQ: { on: true, tpl: '{n}' },
    MQ: { on: false, tpl: '{n}' },
    FX: { on: false, tpl: '{n}' },
  },
};

export const isNative = () => !!window.RegidorNative;

function toB64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function fromB64(b64) { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }

export class QLab extends EventTarget {
  constructor() {
    super(); this.cfg = structuredClone(QLAB_DEFAULTS); this.ws = null; this.status = 'off'; this.log = [];
    // respostes de QLab quan l'enviament és directe per UDP (APK)
    window.__regidorOsc = (b64) => { try { this.dispatchEvent(new CustomEvent('reply', { detail: oscParse(fromB64(b64).buffer) })); } catch (e) { /* res */ } };
    window.__regidorOscError = (msg) => this.setStatus('error', msg);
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
        try { const m = oscParse(e.data); this.dispatchEvent(new CustomEvent('reply', { detail: m })); } catch (er) { /* res */ }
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

  raw(address, args = []) {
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
    this.log.unshift({ t: new Date(), address });
    this.log = this.log.slice(0, 30);
    this.dispatchEvent(new CustomEvent('sent', { detail: { address } }));
    return true;
  }

  cueNumberFor(cue) {
    const t = this.cfg.types[cue.type];
    if (!t || !t.on) return null;
    return (t.tpl || '{n}').replace('{n}', cue.num).replace('{t}', cue.type);
  }

  fire(cue) {
    const num = this.cueNumberFor(cue);
    if (num == null) return null;
    const address = `/cue/${num}/start`;
    return this.raw(address) ? address : false;
  }

  test() { return this.raw('/version'); }
}
