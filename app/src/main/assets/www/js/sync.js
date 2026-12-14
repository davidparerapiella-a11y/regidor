// Sincronització entre dispositius a la mateixa Wi-Fi (WebRTC, emparellament amb codi QR, sense internet)
import { deflateSync, inflateSync, strToU8, strFromU8 } from '../lib/fflate.mjs';

const PREFIX = 'RG1:';
const CHUNK = 16 * 1024;

function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// Compactem el SDP traient línies que no calen a la xarxa local
function slimSdp(sdp) {
  return sdp.split('\r\n').filter((l) => l && !/^a=(extmap|rtcp-fb|ssrc|msid)/.test(l)).join('\r\n') + '\r\n';
}
export function encodeSignal(obj) { return PREFIX + b64u(deflateSync(strToU8(JSON.stringify(obj)), { level: 9 })); }
export function decodeSignal(code) {
  code = (code || '').trim();
  if (!code.startsWith(PREFIX)) throw new Error('Codi no vàlid');
  return JSON.parse(strFromU8(inflateSync(unb64u(code.slice(PREFIX.length)))));
}

function waitIce(pc, ms = 3000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((res) => {
    const t = setTimeout(res, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}

const rid = () => Math.random().toString(36).slice(2, 8);

export class SyncHub extends EventTarget {
  constructor() {
    super();
    this.role = 'off';     // off | principal | follower
    this.name = 'Dispositiu';
    this.peers = new Map(); // id -> {id, pc, dc, name, state, page, hash}
    this.pendingOffer = null;
    this.incoming = new Map(); // fitxers rebent-se
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get connectedCount() { let n = 0; for (const p of this.peers.values()) if (p.state === 'open') n++; return n; }

  setupChannel(peer, dc) {
    peer.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 256 * 1024;
    dc.onopen = () => { peer.state = 'open'; this.emit('peers'); this.emit('open', peer); };
    dc.onclose = () => { peer.state = 'closed'; this.emit('peers'); };
    dc.onerror = () => { peer.state = 'error'; this.emit('peers'); };
    dc.onmessage = (e) => this.onRaw(peer, e.data);
  }

  newPc(peer) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.onconnectionstatechange = () => {
      if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) { peer.state = pc.connectionState === 'disconnected' ? 'lost' : 'closed'; this.emit('peers'); }
    };
    return pc;
  }

  // ---- principal ----
  async createInvite() {
    this.role = 'principal';
    const id = rid();
    const peer = { id, name: '…', state: 'waiting' };
    peer.pc = this.newPc(peer);
    this.setupChannel(peer, peer.pc.createDataChannel('regidor', { ordered: true }));
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    await waitIce(peer.pc);
    this.peers.set(id, peer);
    this.emit('peers');
    return encodeSignal({ t: 'o', id, n: this.name, s: slimSdp(peer.pc.localDescription.sdp) });
  }

  async acceptAnswer(code) {
    const m = decodeSignal(code);
    if (m.t !== 'a') throw new Error('Aquest codi no és una resposta. Escaneja el codi que mostra l’altre dispositiu.');
    const peer = this.peers.get(m.id);
    if (!peer) throw new Error('Aquesta resposta és d’una invitació antiga. Torna a començar.');
    peer.name = m.n || 'Dispositiu';
    await peer.pc.setRemoteDescription({ type: 'answer', sdp: m.s });
    this.emit('peers');
  }

  // ---- seguidor ----
  async answerInvite(code) {
    const m = decodeSignal(code);
    if (m.t !== 'o') throw new Error('Aquest codi no és una invitació.');
    this.role = 'follower';
    for (const p of this.peers.values()) { try { p.pc.close(); } catch (e) { /* res */ } }
    this.peers.clear();
    const peer = { id: m.id, name: m.n || 'Principal', state: 'connecting', isPrincipal: true };
    peer.pc = this.newPc(peer);
    peer.pc.ondatachannel = (e) => this.setupChannel(peer, e.channel);
    await peer.pc.setRemoteDescription({ type: 'offer', sdp: m.s });
    const ans = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(ans);
    await waitIce(peer.pc);
    this.peers.set(m.id, peer);
    this.emit('peers');
    return encodeSignal({ t: 'a', id: m.id, n: this.name, s: slimSdp(peer.pc.localDescription.sdp) });
  }

  removePeer(id) {
    const p = this.peers.get(id);
    if (p) { try { p.pc.close(); } catch (e) { /* res */ } this.peers.delete(id); this.emit('peers'); }
  }

  leave() {
    for (const p of this.peers.values()) { try { p.pc.close(); } catch (e) { /* res */ } }
    this.peers.clear();
    this.role = 'off';
    this.emit('peers');
  }

  // ---- missatges ----
  send(peer, obj) {
    if (peer.dc && peer.dc.readyState === 'open') peer.dc.send(JSON.stringify(obj));
  }
  broadcast(obj, exceptId = null) {
    for (const p of this.peers.values()) if (p.id !== exceptId) this.send(p, obj);
  }

  onRaw(peer, data) {
    if (typeof data !== 'string') {
      const f = this.incoming.get(peer.id);
      if (f) {
        f.parts.push(new Uint8Array(data)); f.got += data.byteLength;
        this.emit('fileprogress', { peer, hash: f.meta.hash, got: f.got, size: f.meta.size });
      }
      return;
    }
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (m.type === 'file-start') { this.incoming.set(peer.id, { meta: m, parts: [], got: 0 }); return; }
    if (m.type === 'file-end') {
      const f = this.incoming.get(peer.id);
      this.incoming.delete(peer.id);
      if (f) this.emit('file', { peer, meta: f.meta, blob: new Blob(f.parts, { type: 'application/pdf' }) });
      return;
    }
    if (m.type === 'hello') { peer.name = m.name || peer.name; this.emit('peers'); }
    if (m.type === 'state') { peer.page = m.page; peer.hash = m.hash; peer.following = m.following; this.emit('peers'); }
    // el principal fa de repetidor per als altres seguidors
    if (this.role === 'principal' && (m.type === 'cues' || m.type === 'texts')) this.broadcast(m, peer.id);
    this.emit('message', { peer, msg: m });
  }

  async sendFile(peer, meta, bytes) {
    const dc = peer.dc;
    if (!dc || dc.readyState !== 'open') return;
    dc.send(JSON.stringify({ type: 'file-start', ...meta, size: bytes.length }));
    for (let o = 0; o < bytes.length; o += CHUNK) {
      if (dc.bufferedAmount > 1024 * 1024) await new Promise((r) => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; r(); }; });
      if (dc.readyState !== 'open') return;
      dc.send(bytes.slice(o, o + CHUNK));
      if ((o / CHUNK) % 32 === 0) this.emit('sendprogress', { peer, sent: o, size: bytes.length });
    }
    dc.send(JSON.stringify({ type: 'file-end', hash: meta.hash }));
  }
}

// ---- QR ----
export function qrSvg(text) {
  const q = window.qrcode(0, 'L');
  q.addData(text, 'Byte');
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
}

export class QrScanner {
  constructor(video, onCode) { this.video = video; this.onCode = onCode; this.running = false; }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
    if ('BarcodeDetector' in window) {
      try { this.det = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { this.det = null; }
    }
    if (!this.det && !window.jsQR) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'lib/jsQR.js'; s.onload = res; s.onerror = rej; document.head.append(s); });
    this.canvas = document.createElement('canvas');
    this.loop();
  }
  async loop() {
    if (!this.running) return;
    try {
      let txt = null;
      if (this.det) {
        const r = await this.det.detect(this.video);
        if (r && r[0]) txt = r[0].rawValue;
      } else if (this.video.videoWidth) {
        const w = this.video.videoWidth, h = this.video.videoHeight, s = Math.min(1, 800 / w);
        this.canvas.width = w * s; this.canvas.height = h * s;
        const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(this.video, 0, 0, this.canvas.width, this.canvas.height);
        const img = ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
        const r = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (r) txt = r.data;
      }
      if (txt && txt.startsWith(PREFIX)) { this.stop(); this.onCode(txt); return; }
    } catch (e) { /* continuem */ }
    setTimeout(() => this.loop(), 180);
  }
  stop() {
    this.running = false;
    try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* res */ }
    this.video.srcObject = null;
  }
}
