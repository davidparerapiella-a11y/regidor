// Pas de pàgina realista: la full es doblega des de la cantonada (toc o arrossegant)
import { Sheet } from './sheet.js';

const ease = (e) => (e < 0.5 ? 4 * e * e * e : 1 - Math.pow(-2 * e + 2, 3) / 2);
const PAPER_BACK = '#eeeae1';

export class Book {
  /**
   * cb.count() -> nombre de pàgines
   * cb.current() -> pàgina actual
   * cb.paint(sheet, n) -> pinta la pàgina n a la full (pot ser asíncron)
   * cb.afterTurn(n, how) -> s'ha canviat de pàgina
   * cb.onTap(target, x, y) -> true si el toc ja s'ha gestionat
   * cb.onLongPress(target) -> true si s'ha gestionat
   */
  constructor(host, cb) {
    this.cb = cb;
    this.wrap = document.createElement('div');
    this.wrap.className = 'book';
    this.backing = document.createElement('div');
    this.backing.className = 'book-backing';
    this.under = new Sheet('under');
    this.top = new Sheet('top');
    this.flapWrap = document.createElement('div');
    this.flapWrap.className = 'flap-wrap';
    this.flap = document.createElement('div');
    this.flap.className = 'flap';
    this.flapCanvas = document.createElement('canvas');
    this.flapShade = document.createElement('div');
    this.flapShade.className = 'shade';
    this.flap.append(this.flapCanvas, this.flapShade);
    this.flapWrap.append(this.flap);
    this.wrap.append(this.backing, this.under.el, this.top.el, this.flapWrap);
    host.append(this.wrap);
    this.W = 0; this.H = 0;
    this.state = null; // null | {dir, O, P, mode:'drag'|'anim'}
    this.anim = null;
    this.ptr = null;
    this.enabled = true;
    this.bindPointer();
    this.setTurning(false);
  }

  layout(W, H) {
    this.W = W; this.H = H;
    this.wrap.style.width = W + 'px';
    this.wrap.style.height = H + 'px';
    this.under.setSize(W, H);
    this.top.setSize(W, H);
    this.flap.style.width = W + 'px';
    this.flap.style.height = H + 'px';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.flapCanvas.width = Math.round(W * dpr);
    this.flapCanvas.height = Math.round(H * dpr);
    this.flapCanvas.style.width = W + 'px';
    this.flapCanvas.style.height = H + 'px';
  }

  setTurning(on) {
    this.under.el.hidden = !on;
    this.flapWrap.hidden = !on;
    this.wrap.classList.toggle('turning', on);
    if (!on) {
      this.top.el.style.clipPath = 'none';
      this.under.shade.hidden = true;
    }
  }

  async showPage(n) {
    this.stopAnim();
    this.state = null;
    this.setTurning(false);
    await this.cb.paint(this.top, n);
  }

  get busy() {
    // un gir encallat (p. ex. una pàgina que no s'ha pogut dibuixar) no pot bloquejar el llibre per sempre
    if (this.state && this.state.mode === 'anim' && performance.now() - (this.state.t0 || 0) > 4000) { try { this.finish(true); } catch (e) { this.state = null; } }
    return !!this.state;
  }

  paintFlap() {
    const c = this.flapCanvas, ctx = c.getContext('2d');
    ctx.globalAlpha = 1;
    ctx.fillStyle = PAPER_BACK;
    ctx.fillRect(0, 0, c.width, c.height);
    if (this.top.canvas) {
      ctx.globalAlpha = 0.12;
      ctx.drawImage(this.top.canvas, 0, 0, c.width, c.height);
      ctx.globalAlpha = 1;
    }
  }

  // ---------- geometria ----------
  apply(P) {
    const { O } = this.state;
    const W = this.W, H = this.H;
    const dx = O.x - P.x, dy = O.y - P.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) {
      this.top.el.style.clipPath = 'none';
      this.flap.style.clipPath = 'polygon(0 0,0 0,0 0)';
      this.under.shade.hidden = true;
      return;
    }
    const nx = dx / len, ny = dy / len;
    const mx = (O.x + P.x) / 2, my = (O.y + P.y) / 2;
    const side = (q) => (q[0] - mx) * nx + (q[1] - my) * ny;
    const rect = [[0, 0], [W, 0], [W, H], [0, H]];
    const clip = (keepPos) => {
      const out = [];
      for (let i = 0; i < 4; i++) {
        const a = rect[i], b = rect[(i + 1) % 4];
        const fa = keepPos ? -side(a) : side(a), fb = keepPos ? -side(b) : side(b);
        if (fa <= 0) out.push(a);
        if ((fa <= 0) !== (fb <= 0)) { const r = fa / (fa - fb); out.push([a[0] + (b[0] - a[0]) * r, a[1] + (b[1] - a[1]) * r]); }
      }
      return out;
    };
    const css = (pts) => (pts.length < 3 ? 'polygon(0 0,0 0,0 0)' : 'polygon(' + pts.map((q) => q[0].toFixed(1) + 'px ' + q[1].toFixed(1) + 'px').join(',') + ')');
    const k = 2 * (mx * nx + my * ny);
    const a = 1 - 2 * nx * nx, b = -2 * nx * ny, d = 1 - 2 * ny * ny;
    this.top.el.style.clipPath = css(clip(false));
    this.flap.style.clipPath = css(clip(true));
    this.flap.style.transform = `matrix(${a.toFixed(5)},${b.toFixed(5)},${b.toFixed(5)},${d.toFixed(5)},${(k * nx).toFixed(2)},${(k * ny).toFixed(2)})`;
    const ang = Math.atan2(nx, -ny) * 180 / Math.PI;
    const t = Math.min(1, Math.max(0, (W - P.x) / (2 * W)));
    const strength = Math.sin(Math.PI * Math.min(1, t * 1.2));
    // ombra a la pàgina de sota, vora del plec
    const sh = this.under.shade;
    sh.hidden = false;
    const uh = Math.max(40, Math.min(130, len * 0.28));
    sh.style.cssText = `left:${mx}px;top:${my}px;width:6000px;height:${uh * 2}px;transform:rotate(${ang}deg) translate(-3000px,-${uh}px);background:linear-gradient(to top, rgba(0,0,0,0) 50%, rgba(0,0,0,${(0.34 * strength).toFixed(3)}) 50%, rgba(0,0,0,0) 100%)`;
    // ombrejat i brillantor del revers
    const fh = Math.max(80, len);
    this.flapShade.style.cssText = `left:${mx}px;top:${my}px;width:6000px;height:${fh}px;transform:rotate(${ang}deg) translate(-3000px,-${fh / 2}px);background:linear-gradient(to top, rgba(0,0,0,0) 50%, rgba(0,0,0,.26) 50%, rgba(255,255,255,.38) 56%, rgba(255,255,255,0) 72%, rgba(0,0,0,.10) 100%)`;
  }

  pathPoint(t, O) {
    const W = this.W, H = this.H;
    const sgn = O.y > H / 2 ? -1 : 1;
    return { x: W - 2 * W * t, y: O.y + sgn * H * 0.26 * Math.sin(Math.PI * t) };
  }

  // ---------- inici d'un gir ----------
  async begin(dir, corner) {
    const p = this.cb.current();
    const n = p + dir;
    if (n < 1 || n > this.cb.count()) return false;
    const O = { x: this.W, y: corner === 'top' ? 0 : this.H };
    this.state = { dir, O, P: null, target: n, from: p, t0: performance.now() };
    this.flap.style.clipPath = 'polygon(0 0,0 0,0 0)';
    if (dir > 0) {
      this.setTurning(true);
      const pr = this.cb.paint(this.under, n);
      this.paintFlap();
      await pr;
    } else {
      // la pàgina anterior entra per sobre; a sota hi queda l'actual
      this.top.el.style.clipPath = 'polygon(0 0,0 0,0 0)';
      this.setTurning(true);
      const pu = this.cb.paint(this.under, p);
      const pt = this.cb.paint(this.top, n);
      await Promise.all([pu, pt]);
      this.paintFlap();
    }
    return true;
  }

  finish(completed) {
    const st = this.state;
    if (!st) return;
    this.state = null;
    this.stopAnim();
    const finalPage = completed ? st.target : st.from;
    const pr = this.cb.paint(this.top, finalPage);
    this.setTurning(false);
    if (completed) this.cb.afterTurn(finalPage, st.how || 'turn');
    return pr;
  }

  stopAnim() {
    if (this.anim) { cancelAnimationFrame(this.anim.raf); const a = this.anim; this.anim = null; a.resolve && a.resolve(); }
  }

  animate(fromP, toP, dur, usePath, t0v, t1v) {
    return new Promise((resolve) => {
      const start = performance.now();
      const st = this.state;
      const step = (now) => {
        if (!this.state || this.state !== st) { resolve(); return; }
        const e = Math.min(1, (now - start) / dur);
        const k = ease(e);
        let P;
        if (usePath) P = this.pathPoint(t0v + (t1v - t0v) * k, st.O);
        else P = { x: fromP.x + (toP.x - fromP.x) * k, y: fromP.y + (toP.y - fromP.y) * k };
        st.P = P;
        this.apply(P);
        if (e < 1) this.anim.raf = requestAnimationFrame(step);
        else { this.anim = null; resolve(); }
      };
      this.anim = { raf: requestAnimationFrame(step), resolve };
    });
  }

  // Gir automàtic (toc, sincronització, mode automàtic)
  async settle() { const st = this.state; if (st) await this.finish(st.mode === 'anim' || (st.mode === 'release' && !!st.complete)); }

  async turn(dir, how = 'tap') {
    // l'automàtic i tu passeu la mateixa pàgina alhora: és un sol gir
    if ((how === 'tap' || how === 'key') && this.lastAuto && this.lastAuto.dir === dir && performance.now() - this.lastAuto.t < 1200) return false;
    // un gir en marxa: el completem a l'instant
    await this.settle();
    let ok = false;
    try { ok = await this.begin(dir, 'bottom'); } catch (e) { this.state = null; this.setTurning(false); console.warn('gir', e); return false; }
    if (!ok || !this.state) return false;
    this.state.mode = 'anim';
    this.state.how = how;
    this.lastAuto = how === 'auto' || how === 'sync' ? { dir, t: performance.now() } : null;
    if (dir > 0) await this.animate(null, null, 720, true, 0, 1);
    else await this.animate(null, null, 720, true, 1, 0);
    if (this.state && this.state.mode === 'anim') await this.finish(true);
    return true;
  }

  // ---------- punter ----------
  bindPointer() {
    const w = this.wrap;
    w.addEventListener('pointerdown', (e) => this.onDown(e));
    w.addEventListener('pointermove', (e) => this.onMove(e));
    w.addEventListener('pointerup', (e) => this.onUp(e));
    w.addEventListener('pointercancel', (e) => this.onUp(e, true));
    w.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  local(e) {
    const r = this.wrap.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  onDown(e) {
    if (!this.enabled || this.ptr) return;
    const p = this.local(e);
    this.ptr = { id: e.pointerId, sx: p.x, sy: p.y, x: p.x, y: p.y, t: performance.now(), drag: false, lastX: p.x, lastT: performance.now(), vx: 0, target: e.target, long: false };
    try { this.wrap.setPointerCapture(e.pointerId); } catch (er) { /* res */ }
    clearTimeout(this.longTimer);
    this.longTimer = setTimeout(() => {
      if (this.ptr && !this.ptr.drag && this.cb.onLongPress) {
        if (this.cb.onLongPress(this.ptr.target)) this.ptr.long = true;
      }
    }, 550);
  }

  async onMove(e) {
    const q = this.ptr;
    if (!q || e.pointerId !== q.id) return;
    const p = this.local(e);
    const now = performance.now();
    const dt = Math.max(1, now - q.lastT);
    q.vx = 0.7 * q.vx + 0.3 * ((p.x - q.lastX) / dt);
    q.lastX = p.x; q.lastT = now; q.x = p.x; q.y = p.y;
    const dx = p.x - q.sx, dy = p.y - q.sy;
    if (!q.drag && !q.starting && !q.long && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
      clearTimeout(this.longTimer);
      let dir = 0;
      if (dx < 0 && q.sx > this.W * 0.35) dir = 1;
      else if (dx > 0 && q.sx < this.W * 0.65) dir = -1;
      if (!dir) return;
      await this.settle();
      q.starting = true;
      const corner = dir > 0 && q.sy < this.H * 0.45 ? 'top' : 'bottom';
      const ok = await this.begin(dir, corner);
      q.starting = false;
      if (!ok || this.ptr !== q) { if (ok) this.finish(false); return; }
      q.drag = true;
      this.state.mode = 'drag';
      this.state.how = 'drag';
    }
    if (q.drag && this.state) this.dragTo(q.x, q.y);
  }

  dragTo(x, y) {
    const st = this.state, W = this.W, H = this.H;
    let P;
    if (st.dir > 0) {
      P = { x: Math.max(-W, Math.min(W, x)), y: Math.max(-H * 0.3, Math.min(H * 1.3, y)) };
      const S = { x: 0, y: st.O.y };
      const dd = Math.hypot(P.x - S.x, P.y - S.y);
      if (dd > W) { P.x = S.x + (P.x - S.x) * W / dd; P.y = S.y + (P.y - S.y) * W / dd; }
    } else {
      const px = Math.max(-W, Math.min(W, 2 * x - W));
      const t = (W - px) / (2 * W);
      P = { x: px, y: st.O.y - H * 0.2 * Math.sin(Math.PI * t) };
    }
    st.P = P;
    this.apply(P);
  }

  async onUp(e, cancelled) {
    const q = this.ptr;
    if (!q || e.pointerId !== q.id) return;
    clearTimeout(this.longTimer);
    this.ptr = null;
    if (q.long) return;
    if (q.drag && this.state && this.state.mode === 'drag') {
      const st = this.state, W = this.W;
      const P = st.P || st.O;
      const t = (W - P.x) / (2 * W);
      let complete;
      if (st.dir > 0) complete = !cancelled && (t > 0.3 || q.vx < -0.45);
      else complete = !cancelled && (t < 0.7 || q.vx > 0.45);
      const target = st.dir > 0 ? (complete ? { x: -W, y: st.O.y } : st.O) : (complete ? st.O : { x: -W, y: st.O.y });
      st.mode = 'release'; st.complete = complete;
      const remain = Math.hypot(target.x - P.x, target.y - P.y) / (2 * W);
      await this.animate(P, target, 180 + 420 * remain, false);
      if (this.state === st) await this.finish(complete);
      return;
    }
    if (q.starting) return;
    const moved = Math.hypot(q.x - q.sx, q.y - q.sy);
    if (cancelled || moved > 14 || performance.now() - q.t > 600) return;
    if (this.cb.onTap && this.cb.onTap(q.target, q.sx, q.sy)) return;
    this.turn(q.sx < this.W / 2 ? -1 : 1, 'tap');
  }
}
