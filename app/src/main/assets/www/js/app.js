// Regidor — guió de teatre en directe
import * as db from './db.js';
import { openDoc, closeDoc, loadFromBytes, renderPage, renderOnce, extractText, pageSize, textLooksValid, TEXT_VERSION } from './pdfdoc.js';
import { ocrCanvas } from './ocr.js';
import { Sheet, CUE_TYPES, TYPE_KEYS, ACTIONS, FX_KINDS, isIntervalAction, isJump, cueLabel, setPaper } from './sheet.js';
import { Book } from './book.js';
import { clearMicLog, logMic, micLines } from './mic.js';
import { buildIndex, readingOrder, buildVocabulary, cueAnchor, lineText, Follower, WebSpeechEngine, VoskEngine, NativeSpeechEngine, WhisperEngine, hasWhisper, whisperStatus, WHISPER_MODEL_URL, AINA_MODEL_URL, hasNativeSpeech, hasModel, hasUserModel, hasBundledModel, importModel, deleteModel } from './auto.js';
import { SyncHub, qrSvg, QrScanner } from './sync.js';
import { QLab, QLAB_DEFAULTS, isNative } from './qlab.js';
import { appInfo, checkUpdate, startDownload } from './update.js';

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
};
const DPR = () => Math.min(window.devicePixelRatio || 1, 2.5);

// ---------------- estat ----------------
const S = {
  view: 'lib',
  works: [],
  work: null,
  doc: null,
  texts: {},
  page: 1,
  sizes: {},
  prefs: {},
  edit: { selected: null, armed: null, undo: [] },
  live: { mode: 'manual', hidden: false, start: 0, follower: null, index: null, anchors: [], fired: new Set(), states: new Map(), qlabArmed: false, lastAccept: 0, lastHeardChange: 0, lastRaw: '', following: true, nowCue: null, nowAt: 0 },
  ocr: { running: null },
  remote: null,
  pendingTexts: {},
};

const PREF_DEFAULTS = {
  deviceName: '', engine: 'google', tolerance: 'mitjana', autoTurn: true, turnEarly: 5, predict: true, autoFallback: false, lostSecs: 12, standbyWords: 12,
  paper: 'blanc', clockStyle: 'b', voiceModel: 'aina', keepMic: true, micId: '', preferOffline: false, volumeKeys: false, vocabLimit: true, noiseFilter: true, visible: TYPE_KEYS.slice(), qlab: structuredClone(QLAB_DEFAULTS),
};

const hub = new SyncHub();
const qlab = new QLab();
let updateInfo = null;   // darrera versió trobada a GitHub
const ready = new Map(); // pàgines ja pintades: `${id}:${n}:${px}` -> canvas
let book = null;
let editSheet = null;
let engine = null;

// ---------------- utilitats ----------------
let toastTimer;
function toast(msg, ms = 2600, force = false) {
  // al live no hi ha avisos: el seguiment es veu al guió (només els imprescindibles, amb force)
  if (S.view === 'live' && !force) return;
  let t = $('.toast');
  if (!t) { t = el('div', { class: 'toast' }); document.body.append(t); }
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function sha(bytes) {
  const h = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function savePrefs() { db.setPref('prefs', S.prefs); }

let saveTimer, savePending = null;
function flushSave() {
  clearTimeout(saveTimer);
  const w = savePending; savePending = null;
  if (w) return db.put('works', w.id, w).catch((e) => { toast('⚠ No s’han pogut desar els canvis: ' + (e && e.message ? e.message : e), 6000, true); });
}
function saveWork(w = S.work, { broadcast = true } = {}) {
  if (!w) return;
  w.updatedAt = Date.now();
  // si canviem d'obra abans de desar, la pendent es desa ara
  if (savePending && savePending !== w) flushSave();
  savePending = w;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 250);
  if (broadcast && hub.connectedCount) hub.broadcast({ type: 'cues', hash: w.hash, cues: w.cues, at: w.updatedAt });
}

function show(view) {
  for (const v of ['lib', 'edit', 'live']) $('#v-' + v).hidden = v !== view;
  S.view = view;
}

// ---------------- biblioteca ----------------
// Ordre de la biblioteca: primer les obres «De gira», després la resta; dins de cada grup, l'ordre que triï l'usuari
function sortWorks(list) {
  return list.sort((a, b) => (!!b.pinned - !!a.pinned) || ((a.order ?? 1e9) - (b.order ?? 1e9)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
}

async function loadWorks() {
  await flushSave();   // si no, la biblioteca (i les còpies que se'n fan) tindrien una versió vella
  const all = await db.all('works');
  // obres antigues sense ordre: les ordenem per data, la més recent a dalt
  if (all.some((w) => w.order === undefined)) {
    all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    let i = 0;
    for (const w of all) { if (w.order === undefined) { const o = w.order = i; await db.update('works', w.id, (x) => { x.order = o; }); } i++; }
  }
  S.works = sortWorks(all);
  renderLib();
  modelBanner();
}

// canvia uns camps d'una obra sense trepitjar la resta
async function patchWork(id, changes) {
  // l'obra oberta i els canvis pendents de desar (etiquetes, checklist...) també els han de tenir
  if (S.work && S.work.id === id) Object.assign(S.work, changes);
  if (savePending && savePending.id === id) Object.assign(savePending, changes);
  return db.update('works', id, (w) => Object.assign(w, changes));
}

async function setWorkField(w, changes) {
  Object.assign(w, changes);
  // la mateixa obra oberta (S.work) també ho ha de saber, o un desat seu ho desfaria
  if (S.work && S.work.id === w.id && S.work !== w) Object.assign(S.work, changes);
  await patchWork(w.id, changes);
}

async function togglePinned(w) {
  // en canviar de grup, va al final del grup nou
  const group = S.works.filter((x) => !!x.pinned === !w.pinned && x.id !== w.id);
  const order = group.length ? Math.max(...group.map((x) => x.order ?? 0)) + 1 : 0;
  await setWorkField(w, { pinned: !w.pinned, order });
  S.works = sortWorks(S.works);
  renderLib();
  toast(w.pinned ? `«${w.title}» a «De gira»` : `«${w.title}» tret de «De gira»`, 1800);
}

async function moveWork(w, dir) {
  const group = S.works.filter((x) => !!x.pinned === !!w.pinned);
  const i = group.indexOf(w), j = i + dir;
  if (j < 0 || j >= group.length) return;
  // renumerem el grup i intercanviem
  group.forEach((x, k) => { x.order = k; });
  [group[i].order, group[j].order] = [group[j].order, group[i].order];
  for (const x of group) await setWorkField(x, { order: x.order });
  S.works = sortWorks(S.works);
  renderLib();
}

function workStatus(w) {
  if ((w.textPages || 0) < w.pages && !w.ocrDone) return { cls: 'wait', txt: `Llegint text ${Math.round(100 * (w.textPages || 0) / w.pages)} %` };
  return { cls: 'ok', txt: 'Automàtic a punt' };
}

function renderLib() {
  const list = $('#lib-list');
  list.replaceChildren();
  $('#lib-empty').hidden = S.works.length > 0;
  $('#lib-tools').hidden = S.works.length < 2;
  $('#lib-sort').classList.toggle('pri', !!S.reorder);
  $('#lib-sort').textContent = S.reorder ? 'Fet' : 'Ordena';
  const pinned = S.works.filter((w) => w.pinned), rest = S.works.filter((w) => !w.pinned);
  const section = (title, works) => {
    if (!works.length) return;
    if (pinned.length) list.append(el('div', { class: 'cap', style: 'margin:6px 2px 0' }, title));
    works.forEach((w, idx) => list.append(workCard(w, idx, works.length)));
  };
  section('De gira', pinned);
  section(pinned.length ? 'Altres obres' : '', rest);
}

function workCard(w, idx, count) {
  const st = workStatus(w);
  const thumb = el('canvas', { width: 192, height: 272 });
  const prog = el('div', { class: 'prog', hidden: st.cls !== 'wait' }, el('div', { style: `width:${Math.round(100 * (w.textPages || 0) / w.pages)}%` }));
  const pin = el('button', { class: 'chip pin' + (w.pinned ? ' on' : ''), 'aria-pressed': w.pinned ? 'true' : 'false', onclick: () => togglePinned(w) }, svgUse('i-pin'), 'De gira');
  const card = el('article', { class: 'work' + (w.pinned ? ' pinned' : ''), 'data-id': w.id },
    thumb,
    el('div', { class: 'info' },
      el('div', { style: 'display:flex;align-items:flex-start;gap:10px' }, el('h3', { style: 'flex:1' }, w.title), pin),
      el('div', { class: 'tags', hidden: st.cls === 'ok' },
        el('span', { class: 'tag ' + (w.kind === 'scan' ? 'scan' : 'text') }, w.kind === 'scan' ? 'Escanejat · OCR' : 'PDF amb text'),
        el('span', { class: 'tag ' + st.cls }, st.txt)),
      el('div', { class: 'meta' }, `${w.pages} pàgines, ${w.cues.length} ${w.cues.length === 1 ? 'cue' : 'cues'}` + (w.lastPage > 1 ? `. Vas quedar a la ${w.lastPage}` : '')),
      prog,
      S.reorder
        ? el('div', { class: 'acts' },
          el('button', { class: 'btn', disabled: idx === 0, 'aria-label': 'Puja', onclick: () => moveWork(w, -1) }, svgUse('i-upw'), 'Puja'),
          el('button', { class: 'btn', disabled: idx === count - 1, 'aria-label': 'Baixa', onclick: () => moveWork(w, 1) }, svgUse('i-down'), 'Baixa'))
        : el('div', { class: 'acts' },
          el('button', { class: 'btn', onclick: () => openWork(w.id, 'edit') }, 'Edita'),
          ckButton(w),
          el('button', { class: 'btn pri', onclick: () => openWork(w.id, 'live') }, 'Directe'),
          el('button', { class: 'ib', 'aria-label': 'Més opcions', onclick: () => workMenu(w) }, svgUse('i-more')))));
  drawThumb(w, thumb);
  return card;
}

// ---------------- checklist de l'obra (abans de la funció / entreacte) ----------------
const CK_TABS = { pre: 'Abans de la funció', int: 'Entreacte' };
const CK_BASE = {
  pre: ['#Abans d’obrir portes', 'Tauleta carregada (o endollada)', 'Mode no molestar activat', 'Micro / línia de taula connectada i amb senyal', 'Prova del reconeixement de veu', 'QLab connectat i prova de GO', 'Hora d’inici posada al rellotge', '#Escena', 'Guió a la pàgina 1', 'Intercom provat'],
  int: ['Reset d’escena per a l’acte següent', 'Bateries dels micros revisades', 'Guió a la pàgina de represa', 'Hora de represa comunicada'],
};
const ckId = () => 'k' + uid();
function ckData(w) {
  w.checklist ||= { pre: [], int: [] };
  w.checklist.pre ||= []; w.checklist.int ||= [];
  w.checks ||= { pre: {}, int: {} };
  w.checks.pre ||= {}; w.checks.int ||= {};
  return w;
}
function ckCount(w, tab) {
  const items = ((w.checklist && w.checklist[tab]) || []).filter((i) => !i.h);
  const ch = (w.checks && w.checks[tab]) || {};
  return { done: items.filter((i) => ch[i.id]).length, total: items.length };
}
function ckButton(w) {
  const c = ckCount(w, 'pre');
  const b = el('button', { class: 'btn ck-btn' + (c.total && c.done === c.total ? ' full' : ''), onclick: () => openChecklist(w.id, 'pre') }, 'Checklist');
  if (c.total) b.append(el('span', { class: 'n' }, `${c.done}/${c.total}`));
  return b;
}
const CK = { w: null, tab: 'pre', edit: false };
async function openChecklist(id, tab) {
  // si l'obra està oberta, treballem sobre la mateixa (perquè cap desat posterior la trepitgi)
  const w = S.work && S.work.id === id ? S.work : await db.get('works', id);
  if (!w) return;
  CK.w = ckData(w); CK.tab = tab || 'pre'; CK.edit = false;
  $('#ck-title').textContent = 'Checklist · ' + w.title;
  renderChecklist();
  $('#dlg-check').showModal();
}
function ckSave() {
  const w = CK.w;
  w.updatedAt = Date.now();
  if (savePending && savePending !== w) flushSave();
  savePending = w; clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 250);
  const lw = S.works.find((x) => x.id === w.id);
  if (lw && lw !== w) { lw.checklist = w.checklist; lw.checks = w.checks; }
}
function renderChecklist() {
  const w = CK.w, tab = CK.tab, items = w.checklist[tab], ch = w.checks[tab];
  document.querySelectorAll('#ck-tabs button').forEach((b) => {
    b.classList.toggle('on', b.dataset.t === tab);
    const c = ckCount(w, b.dataset.t);
    b.textContent = CK_TABS[b.dataset.t] + (c.total ? ` · ${c.done}/${c.total}` : '');
  });
  const c = ckCount(w, tab);
  $('#ck-bar').style.width = c.total ? Math.round((100 * c.done) / c.total) + '%' : '0';
  $('#ck-count').textContent = `${c.done} / ${c.total}`;
  // marques d'un altre dia: avisem (no les esborrem sense preguntar)
  const times = Object.values(ch);
  const old = times.length && new Date(Math.max(...times)).toDateString() !== new Date().toDateString();
  const ob = $('#ck-old'); ob.hidden = !old || CK.edit;
  if (old) ob.replaceChildren(el('span', {}, `Marques del ${new Date(Math.max(...times)).toLocaleDateString('ca')}.`), el('button', { class: 'btn sm', onclick: () => ckReset(true) }, 'Comença de nou'));
  const list = $('#ck-list'); list.classList.toggle('ck-edit', CK.edit);
  const hhmm = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  if (!items.length) {
    list.replaceChildren(el('div', { class: 'ck-empty' }, 'Aquesta llista és buida. ',
      el('br'), el('button', { class: 'btn', style: 'margin-top:10px', onclick: () => { w.checklist[tab] = CK_BASE[tab].map((t) => (t[0] === '#' ? { id: ckId(), t: t.slice(1), h: 1 } : { id: ckId(), t })); ckSave(); CK.edit = true; renderChecklist(); } }, 'Comença amb una llista bàsica'),
      ' ', el('button', { class: 'btn', style: 'margin-top:10px', onclick: () => { CK.edit = true; renderChecklist(); $('#ck-new').focus(); } }, 'Escriu-la de zero')));
  } else {
    list.replaceChildren(...items.map((it, i) => {
      if (CK.edit) {
        const tx = el('span', { class: 'tx', contenteditable: 'true' }, it.t);
        tx.addEventListener('blur', () => { const v = tx.textContent.trim(); if (v && v !== it.t) { it.t = v; ckSave(); } else tx.textContent = it.t; });
        tx.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); tx.blur(); } });
        const mv = (d) => { const j = i + d; if (j < 0 || j >= items.length) return; [items[i], items[j]] = [items[j], items[i]]; ckSave(); renderChecklist(); };
        const ed = el('span', { class: 'ck-ed' },
          el('button', { class: 'ib', 'aria-label': 'Puja', disabled: i === 0, onclick: () => mv(-1) }, svgUse('i-upw')),
          el('button', { class: 'ib', 'aria-label': 'Baixa', disabled: i === items.length - 1, onclick: () => mv(1) }, svgUse('i-down')),
          el('button', { class: 'ib', 'aria-label': 'Esborra', onclick: () => { items.splice(i, 1); delete ch[it.id]; ckSave(); renderChecklist(); } }, svgUse('i-trash')));
        return it.h ? el('div', { class: 'ck-item', style: 'background:transparent;border-style:dashed' }, el('span', { class: 'ck-sec', style: 'margin:0' }, '§'), tx, ed)
          : el('div', { class: 'ck-item' }, el('span', { class: 'box' }), tx, ed);
      }
      if (it.h) return el('div', { class: 'ck-sec' }, it.t);
      const done = !!ch[it.id];
      return el('div', { class: 'ck-item' + (done ? ' done' : ''), role: 'checkbox', 'aria-checked': done ? 'true' : 'false', tabindex: '0',
        onclick: () => { if (ch[it.id]) delete ch[it.id]; else ch[it.id] = Date.now(); ckSave(); renderChecklist(); } },
      el('span', { class: 'box' }, done ? '✓' : ''), el('span', { class: 'tx' }, it.t), el('span', { class: 'at' }, done ? hhmm(ch[it.id]) : ''));
    }));
  }
  $('#ck-add').hidden = !CK.edit;
  $('#ck-tools').hidden = CK.edit;
  $('#ck-editbtn').classList.toggle('pri', CK.edit);
  $('#ck-edittx').textContent = CK.edit ? 'Fet' : 'Edita';
}
function ckReset(sure) {
  const w = CK.w;
  if (!Object.keys(w.checks[CK.tab]).length) return;
  if (!sure && !confirm(`Desmarcar totes les comprovacions de «${CK_TABS[CK.tab]}»?`)) return;
  w.checks[CK.tab] = {}; ckSave(); renderChecklist();
}
function ckAdd(h) {
  const inp = $('#ck-new'); const t = inp.value.trim();
  if (!t) { inp.focus(); return; }
  CK.w.checklist[CK.tab].push(h ? { id: ckId(), t, h: 1 } : { id: ckId(), t });
  inp.value = ''; ckSave(); renderChecklist(); inp.focus();
  const l = $('#ck-list'); l.lastElementChild && l.lastElementChild.scrollIntoView({ block: 'nearest' });
}
async function ckCopyFrom() {
  const others = (await db.all('works')).filter((x) => x.id !== CK.w.id && x.checklist && ((x.checklist.pre || []).length || (x.checklist.int || []).length));
  if (!others.length) { toast('Cap altra obra té checklist.', 2500, true); return; }
  const list = others.map((x, i) => `${i + 1}. ${x.title} (${(x.checklist.pre || []).length} + ${(x.checklist.int || []).length})`).join('\n');
  const n = parseInt(prompt(`Copia el checklist de quina obra?\n${list}`, '1'), 10);
  const src = others[n - 1]; if (!src) return;
  const cur = CK.w.checklist;
  if ((cur.pre.length || cur.int.length) && !confirm('Afegeix les comprovacions de «' + src.title + '» al final de les que ja tens?')) return;
  for (const t of ['pre', 'int']) cur[t].push(...(src.checklist[t] || []).map((i) => ({ ...i, id: ckId() })));
  ckSave(); renderChecklist();
}
function bindChecklistUi() {
  document.querySelectorAll('#ck-tabs button').forEach((b) => (b.onclick = () => { CK.tab = b.dataset.t; renderChecklist(); }));
  $('#ck-editbtn').onclick = () => { CK.edit = !CK.edit; renderChecklist(); };
  $('#ck-addbtn').onclick = () => ckAdd(false);
  $('#ck-addsec').onclick = () => ckAdd(true);
  $('#ck-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ckAdd(false); } });
  $('#ck-reset').onclick = () => ckReset(false);
  $('#ck-copy').onclick = () => ckCopyFrom();
  $('#dlg-check').addEventListener('close', () => { flushSave(); if (S.view === 'lib') renderLib(); });
}

function svgUse(id) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', '#' + id); s.append(u); return s;
}

async function drawThumb(w, canvas) {
  const paint = (img) => { canvas.height = Math.round(canvas.width * img.height / img.width); canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height); };
  try {
    if (w.thumb) { const img = new Image(); img.onload = () => paint(img); img.src = w.thumb; return; }
    const doc = await openDoc(w.id, () => getPdfBytes(w.id));
    const src = await renderOnce(doc, 1, 200);
    paint(src);
    const url = src.toDataURL('image/jpeg', 0.7);
    await setWorkField(w, { thumb: url });
    if (!(S.work && S.work.id === w.id) && !S.ocr.running) closeDoc(w.id);
  } catch (e) { /* miniatura no disponible */ }
}

async function getPdfBytes(id) {
  const blob = await db.get('pdfs', id);
  if (!blob) throw new Error('Falta el PDF');
  return new Uint8Array(await blob.arrayBuffer());
}

function workMenu(w) {
  const d = $('#dlg-work');
  $('#wk-title').textContent = w.title;
  const close = () => d.close();
  $('#wk-rename').onclick = async () => {
    close();
    const t = prompt('Nom de l’obra', w.title);
    if (t && t.trim()) { await setWorkField(w, { title: t.trim() }); renderLib(); }
  };
  $('#wk-export').onclick = () => { close(); exportCues(w); };
  $('#wk-backup').onclick = () => { close(); exportBackup(w); };
  $('#wk-import').onclick = () => { close(); importCuesInto(w); };
  $('#wk-delete').onclick = async () => {
    close();
    if (!confirm(`Esborrar «${w.title}» i tots els seus stickers d’aquest dispositiu? No es pot desfer.`)) return;
    // els canvis pendents d'aquesta obra ja no s'han de desar (la tornarien a crear)
    if (savePending && savePending.id === w.id) { clearTimeout(saveTimer); savePending = null; }
    if (S.work && S.work.id === w.id) S.work = null;
    for (const k of [...ready.keys()]) if (k.startsWith(w.id + ':')) ready.delete(k);
    await closeDoc(w.id);
    await db.del('works', w.id); await db.del('pdfs', w.id); await db.delPrefix('texts', w.id + ':');
    loadWorks();
  };
  d.showModal();
}

function safeName(t) { return (t || 'guio').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w\- ]+/g, '').trim() || 'guio'; }

function downloadBlob(name, blob) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function exportCues(w) {
  const json = JSON.stringify({ app: 'regidor', v: 1, title: w.title, hash: w.hash, pages: w.pages, cues: w.cues }, null, 1);
  const fname = `${safeName(w.title)}_stickers.json`;
  if (window.RegidorNative) { window.RegidorNative.saveFile(fname, json); return; }
  downloadBlob(fname, new Blob([json], { type: 'application/json' }));
}

// Còpia completa: PDF + stickers en un sol fitxer .regidor (per passar-la a un altre dispositiu o guardar-la)
async function exportBackup(w) {
  try {
    const { zipSync, strToU8 } = await import('../lib/fflate.mjs');
    const pdf = await getPdfBytes(w.id);
    const meta = { app: 'regidor', v: 1, title: w.title, hash: w.hash, pages: w.pages, cues: w.cues, pinned: !!w.pinned, checklist: w.checklist || null };
    const zip = zipSync({ 'guio.pdf': [pdf, { level: 0 }], 'regidor.json': strToU8(JSON.stringify(meta)) });
    const fname = `${safeName(w.title)}.regidor`;
    if (window.RegidorNative && window.RegidorNative.saveBinary) { window.RegidorNative.saveBinary(fname, bytesToB64(zip)); return; }
    downloadBlob(fname, new Blob([zip], { type: 'application/zip' }));
  } catch (e) { toast('No s’ha pogut crear la còpia: ' + e.message); }
}

function importCuesInto(w) {
  const inp = el('input', { type: 'file', accept: '.json,application/json' });
  inp.onchange = async () => {
    try {
      const data = JSON.parse(await inp.files[0].text());
      if (!Array.isArray(data.cues)) throw new Error();
      if (data.hash && data.hash !== w.hash && !confirm('Aquesta còpia és d’un PDF diferent. La importo igualment?')) return;
      await setWorkField(w, { cues: data.cues, updatedAt: Date.now() });
      renderLib(); toast(`${w.cues.length} stickers importats`);
    } catch (e) { toast('El fitxer no és una còpia vàlida'); }
  };
  inp.click();
}

// Obre un fitxer triat: PDF o còpia .regidor
async function importAny(file) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  if (!isZip) return importPdf(file);
  try {
    const { unzipSync, strFromU8 } = await import('../lib/fflate.mjs');
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    if (!files['guio.pdf'] || !files['regidor.json']) throw new Error('no és una còpia de Regidor');
    const meta = JSON.parse(strFromU8(files['regidor.json']));
    const pdfFile = new File([files['guio.pdf']], (meta.title || 'guio') + '.pdf', { type: 'application/pdf' });
    const hash = await sha(files['guio.pdf']);
    const existing = S.works.find((x) => x.hash === hash);
    if (existing) {
      if (!confirm(`«${existing.title}» ja és a la biblioteca. Vols substituir els seus stickers pels de la còpia (${(meta.cues || []).length})?`)) return existing;
      const ck = meta.checklist && !((existing.checklist || {}).pre || []).length && !((existing.checklist || {}).int || []).length ? { checklist: meta.checklist } : {};
      await setWorkField(existing, { cues: meta.cues || [], ...ck, updatedAt: Date.now() });
      renderLib(); toast('Stickers actualitzats');
      return existing;
    }
    const w = await importPdf(pdfFile, { title: meta.title, cues: meta.cues || [], checklist: meta.checklist });
    if (w && meta.pinned) await togglePinned(w);
    return w;
  } catch (e) { toast('No s’ha pogut obrir la còpia: ' + e.message); return null; }
}

// ---------------- importació ----------------
async function importPdf(file, meta = null) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = await sha(bytes);
  const existing = S.works.find((w) => w.hash === hash);
  if (existing) { if (!meta) toast('Aquest guió ja és a la biblioteca'); return existing; }
  let doc;
  try { doc = await loadFromBytes(bytes); } catch (e) { toast('No es pot llegir aquest PDF'); return null; }
  const pages = doc.numPages;
  const size = await pageSize(doc, 1);
  const id = 'w' + uid();
  const w = {
    id, hash, title: (meta && meta.title) || file.name.replace(/\.pdf$/i, ''), pages, aspect: size.h / size.w,
    kind: 'text', textVer: TEXT_VERSION, textPages: 0, cues: meta && meta.cues ? meta.cues : [], lastPage: 1, createdAt: Date.now(), updatedAt: Date.now(),
    order: Math.min(0, ...S.works.filter((x) => !x.pinned).map((x) => x.order ?? 0)) - 1,
  };
  if (meta && meta.checklist) w.checklist = meta.checklist;
  await db.put('pdfs', id, new Blob([bytes], { type: 'application/pdf' }));
  // text incrustat: pàgina a pàgina (la portada o el repartiment tenen poc text i no han de decidir res)
  let withText = 0;
  for (let n = 1; n <= pages; n++) {
    if (pages > 20 && n % 10 === 0) toast(`Llegint el guió… ${n}/${pages} pàgines`, 4000);
    let lines = [];
    try { lines = await extractText(doc, n); } catch (e) { lines = []; }
    const chars = lines.reduce((a, l) => a + l.t.length, 0);
    if (chars >= 15 && textLooksValid(lines)) { await db.put('texts', `${id}:${n}`, lines); withText++; }
  }
  // es considera escanejat si la majoria de pàgines no tenen text
  w.kind = withText >= pages * 0.5 ? 'text' : 'scan';
  w.textPages = withText;
  w.ocrPages = pages - withText;
  doc.destroy();
  await db.put('works', id, w);
  await loadWorks();
  if (w.textPages < pages && !(meta && meta.textsFollow)) runOcr();
  return w;
}

// OCR en segon pla, pàgina a pàgina (es pot reprendre)
async function runOcr() {
  if (S.ocr.running) return;
  S.ocr.running = true;
  try {
    for (;;) {
      const w = (await db.all('works')).find((x) => (x.textPages || 0) < x.pages && !x.ocrDone);
      if (!w) break;
      const doc = await openDoc(w.id, () => getPdfBytes(w.id));
      const done = await db.getPrefix('texts', w.id + ':');
      for (let n = 1; n <= w.pages; n++) {
        if (done[`${w.id}:${n}`]) continue;
        while (S.view === 'live') await sleep(1500); // no molestem durant la funció
        if (!(await db.get('works', w.id))) break;   // l'han esborrada
        // primer el text del PDF; només si no n'hi ha, OCR. Una pàgina que falli no atura les altres.
        let lines = [];
        try {
          lines = await extractText(doc, n);
          if (lines.reduce((a, l) => a + l.t.length, 0) < 15 || !textLooksValid(lines)) {
            const src = await renderOnce(doc, n, 1700);
            lines = await ocrCanvas(src);
            src.width = src.height = 0;
          }
        } catch (e) { console.warn('OCR pàg.', n, e); lines = []; }
        await db.put('texts', `${w.id}:${n}`, lines);
        const textPages = Object.keys(await db.getPrefix('texts', w.id + ':')).length;
        const fresh = await patchWork(w.id, { textPages });
        if (!fresh) break;
        const inList = S.works.find((x) => x.id === w.id);
        if (inList) inList.textPages = fresh.textPages;
        if (S.work && S.work.id === w.id) { S.work.textPages = fresh.textPages; S.texts[n] = lines; }
        if (S.view === 'lib') updateLibProgress(w.id, fresh);
      }
      await patchWork(w.id, { ocrDone: true });
      if (S.view === 'lib') loadWorks();
    }
  } catch (e) {
    console.error(e);
    toast('L’OCR s’ha aturat: ' + (e.message || e));
  } finally { S.ocr.running = false; }
}

function updateLibProgress(id, w) {
  const card = document.querySelector(`.work[data-id="${id}"]`);
  if (!card) return;
  const st = workStatus(w);
  const tag = card.querySelectorAll('.tag')[1];
  tag.className = 'tag ' + st.cls; tag.textContent = st.txt;
  const p = card.querySelector('.prog');
  p.hidden = st.cls !== 'wait';
  p.firstChild.style.width = Math.round(100 * w.textPages / w.pages) + '%';
}

// ---------------- obrir una obra ----------------
async function openWork(id, mode, page) {
  // primer desem el que hi hagi pendent: si no, llegiríem una versió vella (p. ex. cues de fa 200 ms)
  await flushSave();
  const w = await db.get('works', id);
  if (!w) return;
  // canvi d'obra: alliberem el PDF i les pàgines de l'anterior
  if (S.work && S.work.id !== id) {
    const prev = S.work.id;
    for (const k of [...ready.keys()]) if (k.startsWith(prev + ':')) ready.delete(k);
    if (!S.ocr.running) closeDoc(prev);
  }
  S.work = w;
  S.doc = await openDoc(w.id, () => getPdfBytes(w.id));
  S.texts = {};
  const all = await db.getPrefix('texts', w.id + ':');
  for (const [k, v] of Object.entries(all)) S.texts[+k.split(':')[1]] = v;
  await fillMissingTexts(w);
  S.page = Math.min(w.pages, Math.max(1, page || w.lastPage || 1));
  S.sizes = {};
  if (mode === 'edit') enterEdit(); else enterLive();
}

// Omple les pàgines sense text amb el text del PDF (repara obres importades amb versions anteriors)
async function fillMissingTexts(w) {
  let added = 0, bad = 0;
  for (const [n, lines] of Object.entries(S.texts)) {
    if (lines && lines.length && !textLooksValid(lines)) { delete S.texts[n]; await db.del('texts', `${w.id}:${n}`); bad++; }
  }
  // guions importats amb una versió anterior: tornem a llegir el text del PDF (ara amb cursiva/negreta)
  if (w.kind === 'scan' && (w.textVer || 1) < TEXT_VERSION) { w.textVer = TEXT_VERSION; await db.put('works', w.id, w); }
  if ((w.textVer || 1) < TEXT_VERSION && S.doc && w.kind !== 'scan') {
    toast('Actualitzant el text del guió (només aquest cop)…', 4000);
    for (let n = 1; n <= w.pages; n++) {
      try {
        const lines = await extractText(S.doc, n);
        if (lines.reduce((a, l) => a + l.t.length, 0) >= 15 && textLooksValid(lines)) { S.texts[n] = lines; await db.put('texts', `${w.id}:${n}`, lines); }
      } catch (e) { /* aquesta pàgina es queda com estava */ }
    }
    w.textVer = TEXT_VERSION; await db.put('works', w.id, w);
  }
  if (bad) {
    w.textPages = Object.keys(S.texts).length; w.ocrDone = false;
    if (w.textPages < w.pages * 0.5) w.kind = 'scan';
    await db.put('works', w.id, w);
    toast(`El text de ${bad} pàgines del PDF no es pot llegir bé: es llegirà amb OCR (a la biblioteca).`, 5000);
    setTimeout(runOcr, 1000);
    return;
  }
  for (let n = 1; n <= w.pages; n++) {
    if (S.texts[n] && S.texts[n].length) continue;
    try {
      const lines = await extractText(S.doc, n);
      if (lines.reduce((a, l) => a + l.t.length, 0) >= 15 && textLooksValid(lines)) { S.texts[n] = lines; await db.put('texts', `${w.id}:${n}`, lines); added++; }
    } catch (e) { /* pàgina il·legible */ }
  }
  if (added) {
    w.textPages = Object.keys(S.texts).length;
    if (w.textPages >= w.pages * 0.5) w.kind = 'text';
    await db.put('works', w.id, w);
  }
}

function setPage(n) {
  S.page = n;
  if (S.work) { S.work.lastPage = S.view === 'live' ? pdfOf(n) : n; clearTimeout(S._lp); S._lp = setTimeout(() => { if (S.work) db.put('works', S.work.id, S.work); }, 600); }
}

function cuesOn(n) { return S.work.cues.filter((c) => c.page === n).sort((a, b) => a.y - b.y); }

// ---- salts de text: en directe, la «full» n (ordre de lectura) → pàgina del PDF ----
const pdfOf = (n) => (S.live.sheets && S.live.sheets[n - 1] ? S.live.sheets[n - 1].page : n);
const liveCount = () => (S.live.sheets ? S.live.sheets.length : S.work.pages);
// la full on surt una posició (pàgina del PDF + altura); sense altura, la primera vegada que surt la pàgina
function sheetOf(page, y) {
  const sh = S.live.sheets;
  if (!sh) return page;
  let best = 0, bd = Infinity;
  for (let i = 0; i < sh.length; i++) {
    if (sh[i].page !== page) continue;
    const d = y == null ? i : y < sh[i].y0 ? sh[i].y0 - y : y > sh[i].y1 ? y - sh[i].y1 : 0;
    if (d < bd) { bd = d; best = i + 1; }
  }
  return best || Math.min(page, sh.length);
}
const cueSheet = (c) => sheetOf(c.page, c.y);
const jumpsOf = (w) => w.cues.filter((c) => isJump(c) && c.to).map((c) => ({ from: { page: c.page, y: c.y }, to: c.to }));
const jumpsKey = (w) => JSON.stringify(jumpsOf(w));
function buildSheets() {
  S.live.sheets = readingOrder(S.texts, S.work.pages, jumpsOf(S.work));
  S.live.jumpsKey = jumpsKey(S.work);
}
function livePaint() { if (book && book.top && S.work) paintSheet(book.top, pdfOf(S.page), (sh) => decorateLive(sh, S.page)); }

// Mida de la pàgina dins un contenidor
function fit(stage, n) {
  const r = stage.getBoundingClientRect();
  const pad = S.view === 'live' && S.live.hidden ? 0 : 12;
  const aspect = S.work.aspect || 1.414;
  let W = r.width - pad * 2, H = W * aspect;
  if (H > r.height - pad * 2) { H = r.height - pad * 2; W = H / aspect; }
  return { W: Math.floor(W), H: Math.floor(H) };
}

// Pinta la pàgina n en una full; síncron si ja està renderitzada
// només les 8 darreres: una pàgina a 3,2K ocupa ~16 MB i en una funció llarga s'acumularien
function remember(key, src) {
  ready.delete(key); ready.set(key, src);
  while (ready.size > 8) {
    const k = ready.keys().next().value; const old = ready.get(k); ready.delete(k);
    // el canvas el pot fer servir encara el pdfdoc (la seva memòria cau): no el buidem, només el deixem anar
    void old;
  }
}
function pxFor(W) { return Math.max(200, Math.round((W * DPR()) / 50) * 50); }
function paintSheet(sheet, n, decorate) {
  const w = S.work;
  const px = pxFor(sheet.W);
  const key = `${w.id}:${n}:${px}`;
  sheet.page = n;
  const finish = (src) => { if (sheet.page !== n) return; sheet.draw(src, n); decorate && decorate(sheet, n); };
  if (ready.has(key)) { const src = ready.get(key); remember(key, src); finish(src); return Promise.resolve(); }
  sheet.blank(n); decorate && decorate(sheet, n);
  return renderPage(S.doc, w.id, n, px).then((src) => { remember(key, src); finish(src); }).catch(() => {});
}
function preload(n, W, list) {
  const px = pxFor(W);
  for (const k of list || [n + 1, n - 1, n + 2]) {
    if (k < 1 || k > S.work.pages) continue;
    const key = `${S.work.id}:${k}:${px}`;
    if (!ready.has(key)) renderPage(S.doc, S.work.id, k, px).then((src) => remember(key, src)).catch(() => {});
  }
}

// ---------------- EDICIÓ ----------------
function enterEdit() {
  show('edit');
  $('#ed-title').textContent = S.work.title;
  S.edit.selected = null; S.edit.armed = null; S.edit.undo = [];
  if (!editSheet) {
    editSheet = new Sheet('edit');
    $('#ed-stage').append(editSheet.el);
    bindEditPointer();
    new ResizeObserver(() => { if (S.view === 'edit') layoutEdit(); }).observe($('#ed-stage'));
  }
  buildPalette();
  layoutEdit();
  closeCueEditor();
}

function layoutEdit() {
  const { W, H } = fit($('#ed-stage'), S.page);
  editSheet.setSize(W, H);
  editSheet.el.style.left = `calc(50% - ${W / 2}px)`;
  editSheet.el.style.top = `calc(50% - ${H / 2}px)`;
  drawEdit();
}

function drawEdit() {
  $('#ed-page').textContent = `Pàg. ${S.page} / ${S.work.pages}`;
  $('#ed-prev').disabled = S.page <= 1; $('#ed-next').disabled = S.page >= S.work.pages;
  paintSheet(editSheet, S.page, decorateEdit);
  preload(S.page, editSheet.W);
}
function jumpTargets(n, filter) {
  return S.work.cues.filter((c) => isJump(c) && c.to && c.to.page === n && (!filter || filter(c))).map((c) => ({ id: c.id, y: c.to.y, from: c.page, sel: c.id === S.edit.selected }));
}
function decorateEdit(sheet, n) {
  sheet.renderCues(cuesOn(n), { selectedId: S.edit.selected, targets: jumpTargets(n) });
}

function editGo(n) {
  if (n < 1 || n > S.work.pages) return;
  setPage(n); if (!S.edit.pick) closeCueEditor(); drawEdit();
}

function buildPalette() {
  const pal = $('#ed-palette');
  pal.replaceChildren();
  for (const k of TYPE_KEYS) {
    const t = CUE_TYPES[k];
    const b = el('button', { 'data-type': k, 'aria-label': t.name },
      el('span', { class: 'stk pv' + (t.action ? ' act' : ''), style: `--c:${t.color}` }, el('span', { class: 'go' }, t.jump ? 'SALT' : 'GO'), el('span', {}, t.action ? 'TELÓ' : t.jump ? '➜' : k)), t.short);
    pal.append(b);
  }
  pal.onpointerdown = (e) => {
    const b = e.target.closest('button[data-type]');
    if (!b) return;
    const type = b.dataset.type;
    const start = { x: e.clientX, y: e.clientY };
    let ghost = null;
    const move = (ev) => {
      if (!ghost && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 8) {
        ghost = el('div', { class: 'stk ghost-stk' + (CUE_TYPES[type].action ? ' act' : ''), style: `--c:${CUE_TYPES[type].color}` }, el('span', { class: 'go' }, CUE_TYPES[type].jump ? 'SALT' : 'GO'), el('span', {}, cueLabel({ type, num: nextNum(type) })));
        document.body.append(ghost);
      }
      if (ghost) { ghost.style.left = ev.clientX + 'px'; ghost.style.top = ev.clientY + 'px'; }
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      if (ghost) {
        ghost.remove();
        const r = editSheet.el.getBoundingClientRect();
        if (ev.type === 'pointerup' && ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
          addCue(type, (ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height);
        }
      } else {
        S.edit.armed = S.edit.armed === type ? null : type;
        pal.querySelectorAll('button').forEach((x) => x.classList.toggle('armed', x.dataset.type === S.edit.armed));
        $('#ed-hint').textContent = S.edit.armed ? `Toca la pàgina on vols posar el sticker ${type}.` : 'Arrossega un sticker fins a la línia on entra el cue, o toca un tipus i després toca la pàgina.';
      }
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  };
}

function nextNum(type) {
  if (type === 'ACC') return 'TELÓ OBRE';
  if (type === 'SALT') return '';
  let max = 0;
  for (const c of S.work.cues) if (c.type === type) { const v = parseFloat(c.num); if (!isNaN(v)) max = Math.max(max, Math.floor(v)); }
  return String(max + 1);
}

function pushUndo() {
  S.edit.undo.push(JSON.stringify(S.work.cues));
  if (S.edit.undo.length > 60) S.edit.undo.shift();
}

function addCue(type, x, y) {
  pushUndo();
  const c = { id: uid(), type, num: nextNum(type), desc: '', page: S.page, x: Math.min(0.92, Math.max(0, x)), y: Math.min(0.98, Math.max(0.02, y)), rot: Math.round((Math.random() * 6 - 3) * 10) / 10 };
  S.work.cues.push(c);
  saveWork();
  S.edit.armed = null;
  $('#ed-palette').querySelectorAll('button').forEach((x) => x.classList.remove('armed'));
  openCueEditor(c.id);
  if (isJump(c)) startPick(c.id);
}

// salt: ara cal tocar la línia on continua el text (a qualsevol pàgina)
function startPick(id) {
  S.edit.pick = id;
  $('#v-edit').classList.add('picking');
  $('#ce-jump-pick').textContent = 'Cancel·la';
  toast('Ves a la pàgina on continua el text i toca la línia per on es reprèn.', 4500);
}
function endPick() {
  S.edit.pick = null;
  $('#v-edit').classList.remove('picking');
  $('#ce-jump-pick').textContent = 'Tria on continua';
}
function setJumpTarget(y) {
  const c = S.work.cues.find((q) => q.id === S.edit.pick);
  endPick();
  if (!c) return;
  pushUndo();
  c.to = { page: S.page, y: Math.min(0.98, Math.max(0.02, y)) };
  saveWork();
  openCueEditor(c.id);
}

function bindEditPointer() {
  const sh = editSheet.el;
  let st = null;
  sh.addEventListener('pointerdown', (e) => {
    const r = sh.getBoundingClientRect();
    const stk = S.edit.pick ? null : e.target.closest('.stk');
    st = { x: e.clientX, y: e.clientY, r, stk, moved: false, id: e.pointerId };
    if (stk) {
      const c = S.work.cues.find((q) => q.id === stk.dataset.id);
      if (c) { st.cue = c; st.ox = parseFloat(stk.style.left) / editSheet.W; st.oy = c.y; }
    }
    sh.setPointerCapture(e.pointerId);
  });
  sh.addEventListener('pointermove', (e) => {
    if (!st || e.pointerId !== st.id) return;
    const dx = e.clientX - st.x, dy = e.clientY - st.y;
    if (!st.moved && Math.hypot(dx, dy) > 8) {
      st.moved = true;
      if (st.cue) { pushUndo(); if (S.edit.selected !== st.cue.id) openCueEditor(st.cue.id); }
    }
    if (st.moved && st.cue) {
      st.cue.x = Math.min(0.92, Math.max(0, st.ox + dx / st.r.width));
      st.cue.y = Math.min(0.98, Math.max(0.02, st.oy + dy / st.r.height));
      const d = sh.querySelector(`.stk[data-id="${st.cue.id}"]`);
      if (d) { d.style.left = st.cue.x * editSheet.W + 'px'; d.style.top = st.cue.y * editSheet.H + 'px'; }
    }
  });
  const end = (e) => {
    if (!st || e.pointerId !== st.id) return;
    const s = st; st = null;
    if (s.cue) {
      // canviada de línia: la paraula triada ja no val
      if (s.moved) { if (s.cue.at && Math.abs(s.cue.y - s.oy) > 0.008) delete s.cue.at; saveWork(); renderWordPicker(s.cue); updateRef(); decorateEdit(editSheet, S.page); } else openCueEditor(s.cue.id);
      return;
    }
    const dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (s.moved && Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) { editGo(S.page + (dx < 0 ? 1 : -1)); return; }
    if (!s.moved) {
      if (S.edit.pick) setJumpTarget((e.clientY - s.r.top) / s.r.height);
      else if (S.edit.armed) addCue(S.edit.armed, (e.clientX - s.r.left) / s.r.width, (e.clientY - s.r.top) / s.r.height);
      else if (S.edit.selected) closeCueEditor();
    }
  };
  sh.addEventListener('pointerup', end);
  // un gest cancel·lat pel sistema no és un toc: només desem si s'estava arrossegant un sticker
  sh.addEventListener('pointercancel', (e) => {
    if (!st || e.pointerId !== st.id) return;
    const s = st; st = null;
    if (s.cue && s.moved) { saveWork(); updateRef(); decorateEdit(editSheet, S.page); }
  });
}

function openCueEditor(id) {
  S.edit.selected = id;
  const c = S.work.cues.find((q) => q.id === id);
  if (!c) return closeCueEditor();
  $('#ed-cue').hidden = false; $('#ed-hint').hidden = true;
  const seg = $('#ce-types');
  const jump = isJump(c);
  seg.hidden = jump;
  seg.replaceChildren(...TYPE_KEYS.filter((k) => !CUE_TYPES[k].jump).map((k) => {
    const b = el('button', { 'data-t': k, class: k === c.type ? 'on' : '' }, k);
    if (k === c.type) b.style.background = CUE_TYPES[k].color;
    b.onclick = () => {
      pushUndo();
      if ((k === 'ACC') !== (c.type === 'ACC')) c.num = nextNum(k);
      c.type = k; if (k !== 'FX') delete c.kind; saveWork(); openCueEditor(id);
    };
    return b;
  }));
  $('#ce-num').value = c.num; $('#ce-desc').value = c.desc || '';
  // acció: el «número» és un text (amb accions preparades)
  const act = c.type === 'ACC';
  $('#ce-num-t').textContent = act ? 'Acció' : 'Número';
  $('#ce-num-l').style.width = act ? '180px' : '80px';
  $('#ce-num').setAttribute('inputmode', act ? 'text' : 'decimal');
  const fx = c.type === 'FX';
  const acts = $('#ce-acts'); acts.hidden = !(act || fx);
  $('#ce-num-l').hidden = jump;
  $('#ce-jump').hidden = !jump;
  if (jump) {
    const tl = c.to && lineText(S.texts, c.to.page, c.to.y);
    $('#ce-jump-t').replaceChildren(...(c.to ? ['Continua a la ', el('b', {}, `pàg. ${c.to.page}`), tl ? ` · «${tl.length > 50 ? tl.slice(0, 50) + '…' : tl}»` : ''] : [el('b', {}, 'Encara no has triat on continua')]));
    const go = $('#ce-jump-go');
    go.hidden = !c.to;
    go.textContent = c.to && S.page === c.to.page ? `Torna a la pàg. ${c.page}` : 'Ves on continua';
    go.onclick = () => { const n = c.to && S.page === c.to.page ? c.page : c.to.page; setPage(n); drawEdit(); openCueEditor(c.id); };
    $('#ce-jump-pick').textContent = S.edit.pick === c.id ? 'Cancel·la' : 'Tria on continua';
  }
  // efectes: fum o pirotècnia (tornar-lo a tocar el treu)
  if (fx) acts.replaceChildren(...Object.entries(FX_KINDS).map(([k, name]) => el('button', { class: c.kind === k ? 'on' : '', onclick: () => { pushUndo(); if (c.kind === k) delete c.kind; else c.kind = k; saveWork(); openCueEditor(id); } }, name)));
  if (act) acts.replaceChildren(...ACTIONS.map((a) => el('button', { class: a === c.num ? 'on' : '', onclick: () => { pushUndo(); c.num = a; saveWork(); openCueEditor(id); } }, a)));
  if (isIntervalAction(c)) acts.append(el('label', { class: 'ce-min' }, 'Dura', el('input', { class: 'inp', type: 'number', min: 1, max: 120, value: c.min || S.prefs.intervalMin || 15, onchange: (e) => { pushUndo(); c.min = Math.max(1, Math.min(120, +e.target.value || 15)); e.target.value = c.min; saveWork(); } }), 'minuts'));
  renderWordPicker(c);
  updateRef();
  decorateEdit(editSheet, S.page);
}

// ---- la paraula exacta que activa el GO ----
// índex del guió per a l'editor (en ordre de pàgina); es refà si es llegeixen més pàgines
function editIndex() {
  const n = Object.keys(S.texts).length;
  if (!S.edit.idx || S.edit.idxOf !== S.texts || S.edit.idxN !== n) { S.edit.idx = buildIndex(S.texts, S.work.pages); S.edit.idxOf = S.texts; S.edit.idxN = n; }
  return S.edit.idx;
}
function renderWordPicker(c, line = null) {
  const box = $('#ce-word'), I = isJump(c) ? null : editIndex();
  box.hidden = !I || !I.tokens.length;
  if (box.hidden) return;
  const cur = cueAnchor(I, c).idx, tk = I.tokens[cur];
  const spoken = (i, d) => { for (i += d; i >= 0 && i < I.lines.length; i += d) if (I.lines[i].words.length) return i; return -1; };
  const li = line ?? tk.line, L = I.lines[li], pg = L.pdf ?? L.page;
  const src = (S.texts[pg] || []).find((q) => Math.abs(q.y0 - L.y0) < 1e-6 && Math.abs(q.x0 - L.x0) < 1e-6);
  if (!src) { box.hidden = true; return; }
  const raw = src.words && src.words.length ? src.words : src.t.split(/\s+/).map((t) => ({ t, x0: src.x0, x1: src.x1 }));
  const said = new Set(L.words.map((k) => I.tokens[k].wi));
  const nav = (d, icon, name) => { const to = spoken(li, d); const ok = to >= 0 && Math.abs((I.lines[to].pdf ?? I.lines[to].page) - c.page) <= 1; return el('button', { class: 'ib', 'aria-label': name, disabled: !ok, onclick: () => renderWordPicker(c, to) }, svgUse(icon)); };
  box.replaceChildren(
    el('div', { class: 'cw-h' }, el('span', {}, c.at ? 'El GO salta en sentir aquesta paraula' : 'El GO salta al final de la línia. Toca una paraula per canviar-ho'),
      c.at ? el('button', { class: 'btn sm', onclick: () => { pushUndo(); delete c.at; saveWork(); openCueEditor(c.id); } }, 'Final de línia') : null,
      nav(-1, 'i-upw', 'Línia anterior'), nav(1, 'i-down', 'Línia següent')),
    el('div', { class: 'cw-l' }, ...raw.map((w, i) => (said.has(i)
      ? el('button', { class: li === tk.line && tk.wi === i ? 'on' : '', style: `--c:${CUE_TYPES[c.type].color}`, onclick: () => { pushUndo(); c.at = { page: pg, y: (L.y0 + L.y1) / 2, i, t: w.t, x0: w.x0, x1: w.x1, y0: L.y0, y1: L.y1 }; saveWork(); openCueEditor(c.id); } }, w.t)
      : el('span', {}, w.t)))));
}
function updateRef() {
  const c = S.work.cues.find((q) => q.id === S.edit.selected);
  if (!c) return;
  const t = lineText(S.texts, c.page, c.y);
  const ref = $('#ce-ref');
  ref.replaceChildren();
  if (duplicates().has(c.id)) ref.append(el('div', { class: 'warn' }, `⚠ Ja hi ha un altre ${cueLabel(c)} en aquesta obra.`));
  // a QLab només va el número: dos tipus amb el mateix número serien el mateix cue
  const qn = S.prefs.qlab.enabled ? qlab.cueNumberFor(c) : null;
  if (qn != null) {
    const clash = S.work.cues.find((o) => o.id !== c.id && o.type !== c.type && String(qlab.cueNumberFor(o)) === String(qn));
    if (clash) ref.append(el('div', { class: 'warn' }, `⚠ A QLab, ${cueLabel(c)} i ${cueLabel(clash)} serien el mateix cue «${qn}». Canvia el número d’un dels dos.`));
  }
  if (t && isJump(c)) ref.append('Es llegeix fins a la línia: ', el('b', {}, '«' + (t.length > 90 ? t.slice(0, 90) + '…' : t) + '»'), ' i llavors salta.');
  else if (t && $('#ce-word').hidden) ref.append('Entra a la línia: ', el('b', {}, '«' + (t.length > 90 ? t.slice(0, 90) + '…' : t) + '»'));
  else if (!t) ref.append(S.work.kind === 'scan' && S.work.textPages < S.work.pages ? 'El text d’aquesta pàgina encara s’està llegint (OCR).' : 'No hi ha text en aquesta posició: el mode automàtic farà servir la línia més propera.');
}
function duplicates() {
  const seen = new Map(), dup = new Set();
  for (const c of S.work.cues) {
    if (c.type === 'ACC' || isJump(c)) continue; // «TELÓ OBRE» pot sortir moltes vegades
    const k = c.type + ' ' + String(c.num).trim();
    if (seen.has(k)) { dup.add(c.id); dup.add(seen.get(k)); } else seen.set(k, c.id);
  }
  return dup;
}

let clFilter = null;
function openCueList() {
  const dup = duplicates();
  const types = $('#cl-types');
  types.replaceChildren(...[null, ...TYPE_KEYS].map((k) => {
    const on = clFilter === k;
    const b = el('button', { class: on ? 'on' : '', style: on ? `background:${k ? CUE_TYPES[k].color : '#ECEDEF'}` : '' }, k || 'Tots');
    b.onclick = () => { clFilter = k; openCueList(); };
    return b;
  }));
  const cues = S.work.cues.filter((c) => !clFilter || c.type === clFilter).sort((a, b) => (a.page - b.page) || (a.y - b.y));
  const list = $('#cl-list');
  if (!cues.length) list.replaceChildren(el('p', { class: 'hint' }, 'Encara no hi ha cues.'));
  else list.replaceChildren(...cues.map((c) => el('button', { class: 'cue-row', onclick: () => { $('#dlg-cues').close(); editGo(c.page); openCueEditor(c.id); } },
    el('span', { class: 'lbl', style: `background:${CUE_TYPES[c.type].color}` }, cueLabel(c)),
    el('span', { class: 'd' }, c.desc || lineText(S.texts, c.page, c.y) || ''),
    dup.has(c.id) ? el('span', { class: 'dup' }, 'repetit') : null,
    el('span', { class: 'pg' }, `pàg. ${c.page}`))));
  if (!$('#dlg-cues').open) $('#dlg-cues').showModal();
}

function closeCueEditor() {
  if (S.edit.pick) endPick();
  S.edit.selected = null;
  $('#ed-cue').hidden = true; $('#ed-hint').hidden = false;
  if (editSheet && S.work) decorateEdit(editSheet, S.page);
}

function bindEditUi() {
  $('#ed-back').onclick = () => { show('lib'); loadWorks(); };
  $('#ed-prev').onclick = () => editGo(S.page - 1);
  $('#ed-next').onclick = () => editGo(S.page + 1);
  $('#ed-page').onclick = () => { const n = parseInt(prompt(`Ves a la pàgina (1–${S.work.pages})`, S.page), 10); if (n) editGo(n); };
  $('#ed-list').onclick = () => openCueList();
  $('#ed-undo').onclick = () => {
    const prev = S.edit.undo.pop();
    if (!prev) { toast('No hi ha res a desfer'); return; }
    S.work.cues = JSON.parse(prev); saveWork(); closeCueEditor();
  };
  $('#ed-live').onclick = () => enterLive();
  let numTimer;
  $('#ce-num').oninput = (e) => {
    const c = S.work.cues.find((q) => q.id === S.edit.selected); if (!c) return;
    if (!numTimer) pushUndo();
    c.num = c.type === 'ACC' ? e.target.value.toUpperCase().trim() : e.target.value.trim(); saveWork(); decorateEdit(editSheet, S.page); updateRef();
    clearTimeout(numTimer); numTimer = setTimeout(() => { numTimer = null; }, 1500);
  };
  $('#ce-desc').oninput = (e) => { const c = S.work.cues.find((q) => q.id === S.edit.selected); if (!c) return; c.desc = e.target.value; saveWork(); };
  $('#ce-del').onclick = () => { pushUndo(); S.work.cues = S.work.cues.filter((q) => q.id !== S.edit.selected); saveWork(); closeCueEditor(); };
  $('#ce-ok').onclick = () => closeCueEditor();
  $('#ce-jump-pick').onclick = () => { if (S.edit.pick) endPick(); else if (S.edit.selected) startPick(S.edit.selected); };
}

// ---------------- LIVE ----------------
let clockTimer, wakeLock;
function enterLive() {
  applyLook();
  const old = $('.toast'); if (old) old.hidden = true;   // cap avís de la biblioteca sobre el guió
  show('live');
  // el model de veu es va carregant mentre mires el guió: l'automàtic arrencarà a l'instant
  if (useWhisper()) { try { const st = whisperStatus(); if (st && st.ready) window.RegidorNative.whisperPreload(S.prefs.voiceModel); } catch (e) { /* res */ } }
  S.live.start = Date.now();
  S.live.qlabFired = new Set(); S.live.qlNext = -1; S.live.qlPinned = false;
  if (S.prefs.qlab.enabled) qlab.subscribe();
  S.live.following = true;
  S.live.states = new Map();
  S.live.nextKey = null; S.live.prevPage = null;
  // salts de text: S.page passa a ser la «full» en ordre de lectura
  S.live.sheets = null;
  const pdfPage = S.page;
  buildSheets();
  S.page = sheetOf(pdfPage);
  if (!book) {
    book = new Book($('#lv-stage'), {
      count: () => liveCount(),
      current: () => S.page,
      paint: (sheet, n) => paintSheet(sheet, pdfOf(n), (sh) => decorateLive(sh, n)),
      afterTurn: (n, how) => onLivePage(n, how),
      onTap: () => false,
      onLongPress: (target) => longPressSticker(target),
    });
    new ResizeObserver(() => { if (S.view === 'live') layoutLive(); }).observe($('#lv-stage'));
  }
  setMode('manual', true);
  layoutLive();
  updateLiveHeader();
  // sempre en automàtic (el guió es pot passar igualment a mà tocant la pàgina)
  setMode('auto', true);
  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000); tickClock();
  requestWake();
  broadcastState();
  setVolumeKeys(true);
  mic.off = ''; checkBattery(); note('live', S.work.title); micUi();
}

function setVolumeKeys(on) {
  try { if (window.RegidorNative && window.RegidorNative.setVolumeKeys) window.RegidorNative.setVolumeKeys(!!(on && S.prefs.volumeKeys)); } catch (e) { /* res */ }
}
window.__regidorKey = (k) => { if (S.view === 'live' && book && !document.querySelector('dialog[open]')) book.turn(k === 'next' ? 1 : -1, 'key'); };

function layoutLive() {
  if (S.view !== 'live' || !S.work) return;
  const { W, H } = fit($('#lv-stage'), pdfOf(S.page));
  book.layout(W, H);
  book.showPage(S.page);
  livePreload(S.page, W);
  updateLiveFooter();
}

function livePreload(n, W) { preload(pdfOf(n), W, [n + 1, n - 1, n + 2].filter((k) => k >= 1 && k <= liveCount()).map(pdfOf)); }
// cues d'una full (si una pàgina surt dues vegades per un salt, cada vegada només els seus)
function cuesOnSheet(n) { const p = pdfOf(n); return S.live.sheets ? cuesOn(p).filter((c) => cueSheet(c) === n) : cuesOn(p); }
function decorateLive(sheet, n) {
  const sb = S.prefs.qlab.enabled ? qlStandby() : null;
  const sh = S.live.sheets && S.live.sheets[n - 1];
  sheet.renderCues(cuesOnSheet(n), { targets: jumpTargets(pdfOf(n), (c) => !sh || (c.to.y >= sh.y0 - 0.03 && c.to.y <= sh.y1 + 0.03)), visible: new Set(S.prefs.visible), states: S.live.states, standbyId: sb && sb.id });
  if (S.live.mode === 'auto' && S.live.follower && S.live.follower.pos >= 0) {
    const tk = S.live.index.tokens[Math.max(S.live.follower.pos, S.live.vpos ?? -1)];
    const L = tk && S.live.index.lines[tk.line];
    if (L && L.page === n) sheet.setHighlight(L.y0, L.y1); else sheet.setHighlight(null);
  } else sheet.setHighlight(null);
}

function onLivePage(n, how) {
  setPage(n);
  updateLiveHeader();
  updateLiveFooter();
  livePreload(n, book.W);
  if ((how === 'tap' || how === 'drag' || how === 'key') && S.live.qlabFired && S.live.prevPage && n < S.live.prevPage) {
    for (const c of S.work.cues) if (cueSheet(c) >= n) S.live.qlabFired.delete(c.id);
  }
  S.live.prevPage = n;
  if (how === 'tap' || how === 'drag' || how === 'key') {
    // l'usuari mana: el seguiment automàtic es recol·loca a l'inici de la pàgina
    const f = S.live.follower, cur = f && S.live.index.tokens[f.pos];
    // si ja sabem segur que som en aquesta pàgina, passar-la a mà no ha de fer perdre la línia
    const known = cur && cur.page === n && !f.wait && Date.now() - S.live.lastAccept < 8000;
    if (f && !known) {
      const back = f.pos;
      // l'usuari ajuda: busquem primer en aquesta pàgina, sense sortir de l'automàtic
      S.live.follower.hintPage(n);
      S.live.pred = null; S.live.vpos = -1; S.live.wantPage = 0;
      setTrack('search', `Buscant a la pàg. ${pdfOf(n)}`);
      placeCues(n, f.pos < back);
      clockOnPlace(n);
      refreshCueStates(false);
    }
    if (hub.role === 'follower' && S.remote && remoteSheet() !== n) { S.live.following = false; updateBanner(); }
  }
  broadcastState();
}

async function liveGo(n, how = 'jump') {
  if (book.busy) await book.settle();   // un gir a mig fer: primer l'acabem (si no, en passaríem dues)
  if (n < 1 || n > liveCount() || n === S.page) return;
  if (Math.abs(n - S.page) === 1) await book.turn(n > S.page ? 1 : -1, how);
  else { await book.showPage(n); onLivePage(n, how); }
}

function updateLiveHeader() {
  $('#lv-page').textContent = `Pàg. ${pdfOf(S.page)} / ${S.work.pages}`;
  $('#lc-page').textContent = `${pdfOf(S.page)} / ${S.work.pages}`;
  const sc = $('#lv-sync');
  sc.hidden = false;
  sc.querySelector('span').textContent = hub.role === 'off' ? '' : hub.role === 'principal' ? `${hub.connectedCount}` : (S.live.following ? 'Seguint' : 'Lliure');
  sc.style.color = hub.role === 'off' ? 'var(--mu)' : hub.connectedCount ? 'var(--okt)' : 'var(--bad)';
  const qc = $('#lv-qlab');
  qc.hidden = !S.prefs.qlab.enabled;
  qc.classList.toggle('armed', !!(S.prefs.qlab.fireOnAuto && S.live.mode === 'auto'));
  qc.querySelector('.dot').style.background = qlab.status === 'connected' ? 'var(--ok)' : 'var(--bad)';
  qc.lastChild.textContent = S.prefs.qlab.fireOnAuto && S.live.mode === 'auto' ? 'QLab AUTO' : 'QLab';
}

// propera cue sota el guió, amb les notes; si n'hi ha 2 o 3 de juntes (≤ 12 paraules), totes
const NEXT_GAP = 12;
function renderNext(list, pos) {
  const box = $('#lv-next');
  if (!box) return;
  let group = [];
  if (list.length) {
    const first = list[0];
    group = list.filter((a) => a.idx - first.idx <= NEXT_GAP);
  }
  const left = group.length && pos >= 0 ? group[0].idx - pos : null;
  const near = left != null && left <= S.prefs.standbyWords;
  const key = group.map((a) => a.cue.id + (a.cue.desc || '') + a.cue.num + (a.cue.kind || '')).join('|') + (near ? '·n' : '') + (left != null ? '·c' : '');
  // el compte de paraules canvia sovint: només el text, sense refer la barra
  const countTxt = left == null ? '' : left <= 1 ? 'ara' : `${left} par.`;
  if (key === S.live.nextKey) { const ci = box.querySelector('.nx i'); if (ci && ci.textContent !== countTxt) ci.textContent = countTxt; return; }
  S.live.nextKey = key;
  if (!group.length) { box.classList.remove('many'); box.replaceChildren(el('span', { class: 'nx-empty' }, 'Cap cue més')); return; }
  const shown = group.slice(0, 3);
  box.classList.toggle('many', shown.length > 1);
  box.replaceChildren(...shown.map((a, i) => {
    const c = a.cue, t = CUE_TYPES[c.type];
    const card = el('div', { class: 'nx' + (near ? ' near' : ''), style: `--c:${t.color}` },
      el('b', {}, 'GO ' + cueLabel(c)),
      el('span', {}, c.desc || ''));
    if (i === 0 && left != null) card.append(el('i', {}, countTxt));
    return card;
  }), ...(group.length > 3 ? [el('span', { class: 'nx-more' }, `+${group.length - 3}`)] : []));
}
// sense seguiment (encara carregant): les cues per ordre a partir d'aquesta pàgina
function renderNextManual() {
  const f = S.live.follower;
  if (f && S.live.anchors) {
    renderNext(S.live.anchors.filter((a) => a.idx > f.pos && !S.live.fired.has(a.cue.id) && S.prefs.visible.includes(a.cue.type)), f.pos);
    return;
  }
  const cs = S.work.cues.filter((c) => !isJump(c) && S.prefs.visible.includes(c.type) && !(S.live.fired && S.live.fired.has(c.id)))
    .map((c) => ({ cue: c, k: cueSheet(c) })).filter((e) => e.k >= S.page)
    .sort((a, b) => a.k - b.k || a.cue.y - b.cue.y || a.cue.x - b.cue.x);
  // «idx» aproximat: mateixa línia o molt a prop = junts
  const list = cs.map((e) => ({ cue: e.cue, idx: e.k * 1000 + Math.round(e.cue.y * 200) }));
  renderNext(list, -1);
}

function updateLiveFooter() {
  if (S.view !== 'live') return;
  renderNextManual();
  updateQlBar();
  const cs = cuesOnSheet(S.page).filter((c) => S.prefs.visible.includes(c.type) && !isJump(c));
  const first = cs[0];
  $('#lm-color').style.background = first ? CUE_TYPES[first.type].color : '#2A2E36';
  const f = $('#lm-first');
  f.replaceChildren(first ? `GO ${cueLabel(first)} ` : 'Cap cue en aquesta pàgina');
  if (first && first.desc) f.append(el('small', {}, first.desc));
  $('#lm-row').replaceChildren(...cs.slice(1, 8).map((c) => el('span', { style: `background:${CUE_TYPES[c.type].color}` }, cueLabel(c))));
}

// ---------------- rellotge i compte enrere de la funció ----------------
// Fases: «pre» (compte enrere fins a l'hora d'inici) → «act» (temps de l'acte) → «int» (compte enrere de l'entreacte) → «act» (2n acte)...
const pad2 = (n) => String(n).padStart(2, '0');
function fmtDur(ms) {
  const s = Math.floor(Math.abs(ms) / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + pad2(m) : pad2(m)) + ':' + pad2(x);
}
function showClock() {
  const c = S.prefs.clock;
  // un compte d'una altra obra o de fa més de 10 h no serveix
  if (!c || c.wid !== (S.work && S.work.id) || Date.now() - (c.at || 0) > 10 * 3600e3) S.prefs.clock = { wid: S.work && S.work.id, ph: 'pre', act: 1, t0: 0, at: Date.now() };
  return S.prefs.clock;
}
function setClock(ph, act) {
  const c = showClock();
  c.ph = ph; if (act) c.act = act; c.t0 = Date.now(); c.at = Date.now();
  savePrefs(); renderClock();
}
function startTime() {
  const v = S.prefs.showStart; if (!v) return null;
  const [h, m] = v.split(':').map(Number); const d = new Date(); d.setHours(h, m, 0, 0);
  // si ja fa més de 6 h que ha passat, és la de demà
  if (Date.now() - d > 6 * 3600e3) d.setDate(d.getDate() + 1);
  return d.getTime();
}
const ORD = ['', '1r', '2n', '3r', '4t', '5è'];
function renderClock() {
  if (S.view !== 'live') return;
  const now = new Date();
  $('#lc-now').replaceChildren(el('span', {}, `${pad2(now.getHours())}:${pad2(now.getMinutes())}`, el('small', {}, `:${pad2(now.getSeconds())}`)));
  const c = showClock(), btn = $('#lc-count');
  let k = '', v = '', over = false;
  if (c.ph === 'pre') {
    const st = startTime();
    if (st == null) { k = 'INICI'; v = '--:--'; }
    else { const d = st - Date.now(); over = d < 0; k = over ? 'RETARD' : 'INICI EN'; v = (over ? '+' : '') + fmtDur(d); }
  } else if (c.ph === 'act') { k = `${ORD[c.act] || c.act + 'è'} ACTE`; v = fmtDur(Date.now() - c.t0); }
  else if (c.ph === 'int') { const d = c.t0 + (c.min || S.prefs.intervalMin || 15) * 60e3 - Date.now(); over = d < 0; k = 'ENTREACTE'; v = (over ? '+' : '') + fmtDur(d); }
  btn.dataset.ph = c.ph; btn.classList.toggle('over', over);
  $('#lc-k').textContent = k; $('#lc-v').textContent = v;
}
function applyLook() {
  setPaper(S.prefs.paper || 'blanc');
  const v = $('#v-live'); v.classList.remove('ck-a', 'ck-b', 'ck-c'); v.classList.add('ck-' + (S.prefs.clockStyle || 'b')); v.dataset.paper = S.prefs.paper || 'blanc';
}
// ---- actes i mitges parts ----
// L'acte surt de la POSICIÓ al guió (quantes mitges parts hem deixat enrere), no d'un comptador:
// així és igual si es repeteix una escena, es comença pel 2n acte o es fan dues passades el mateix dia.
// Mitges parts: les etiquetes «MITJA PART»; si no n'hi ha cap, les que el guió porta escrites.
function intervals() {
  const L = S.live.anchors || [], st = L.filter((a) => isIntervalAction(a.cue)).map((a) => ({ idx: a.idx, cue: a.cue }));
  if (st.length) return st;
  const I = S.live.index;
  if (!I) return [];
  if (!I.written) I.written = I.tokens.reduce((o, t, i) => (t.interval ? [...o, { idx: i, cue: null }] : o), []);
  return I.written;
}
const actAt = (pos, L = intervals()) => 1 + L.filter((n) => n.idx < pos).length;
function startInterval(k, n, o = {}) {
  const c = showClock();
  c.prev = { act: c.act, t0: c.t0 };
  c.ph = 'int'; c.act = k + 1; c.k = k; c.early = !!o.early; c.from = S.live.follower ? S.live.follower.pos : -1;
  c.min = (n && n.cue && +n.cue.min) || 0;
  c.t0 = o.t0 || Date.now(); c.at = Date.now();
  savePrefs(); renderClock();
}
// s'ha confirmat text del guió
function clockOnAccept() {
  const c = showClock(), f = S.live.follower, pos = f.pos, L = intervals();
  if (c.ph === 'int') {
    const n = L[c.k];
    if (n && pos <= n.idx) {
      if (n.idx - pos > 60) setClock('act', actAt(pos, L));          // han tornat enrere: repeteixen l'acte
      else if (c.early && pos < n.idx) { S.live.fired.delete(n.cue && n.cue.id); c.ph = 'act'; c.act = c.prev.act; c.t0 = c.prev.t0; savePrefs(); renderClock(); }  // era una pausa, encara no la mitja part
      return;
    }
    // la cua de l'acte (etiqueta una mica massa amunt) no és el 2n acte: durant el primer minut han de passar unes quantes paraules
    const past = pos - (n ? n.idx : c.from);
    if (past > 0 && (Date.now() - c.t0 > 60e3 || past >= 25)) setClock('act', L.length ? actAt(pos, L) : (c.act || 1) + 1);
    return;
  }
  const k = L.findIndex((n) => pos >= n.idx && pos <= n.idx + 3), at = actAt(pos, L);
  // acabem d'arribar a la mitja part (i no és que n'estiguem sortint)
  if (k >= 0 && (c.ph === 'pre' ? pos === L[k].idx : c.act === k + 1)) { startInterval(k, L[k]); return; }
  if (c.ph === 'pre') setClock('act', at);
  else if (L.length && at !== c.act) setClock('act', at);
}
// cada segon: els aplaudiments o la música poden tapar les últimes paraules de l'acte
function clockOnWait() {
  const c = showClock(), f = S.live.follower;
  if (!f) return;
  f.idleWait();
  if (c.ph !== 'act' || S.live.paused || !S.live.lastAccept || (f.hintUntil && Date.now() < f.hintUntil)) return;
  const L = intervals(), k = L.findIndex((n) => n.idx >= f.pos), n = L[k];
  if (!n || c.act !== k + 1) return;
  const left = n.idx - f.pos, quiet = Date.now() - S.live.lastAccept;
  // l'acte acaba amb una cançó que no s'entén: donem el temps de cantar el text que falta i una mica més
  const song = left > 25 && left <= 400 && quiet > 45e3 + left * 1200;
  if (!(quiet > 2500 && left <= 2) && !(quiet > 6000 && left <= 8) && !(quiet > 20000 && left <= 25) && !song) return;
  startInterval(k, n, { early: left > 0, t0: S.live.lastAccept + (song ? left * 700 : 0) });
  if (n.cue && !S.live.fired.has(n.cue.id)) { S.live.fired.add(n.cue.id); if (!song && S.prefs.visible.includes(n.cue.type)) { S.live.nowCue = n.cue; S.live.nowAt = Date.now(); flashGo(n.cue); } refreshCueStates(false); }
}
// tornem a començar des del principi: el rellotge d'una passada anterior ja no val
function clockOnPlace(n) {
  const c = showClock();
  if (n === 1 && c.ph === 'act' && (c.act > 1 || Date.now() - c.t0 > 10 * 60e3) && Date.now() - S.live.lastAccept > 8000) setClock('pre', 1);
}
function paperUi() { document.querySelectorAll('#lc-paper button').forEach((b) => b.classList.toggle('on', b.dataset.p === (S.prefs.paper || 'blanc'))); }
function openClockMenu() {
  paperUi();
  const c = showClock();
  $('#lc-start').value = S.prefs.showStart || '';
  $('#lc-int').value = (c.ph === 'int' && c.min) || S.prefs.intervalMin || 15;
  $('#lc-state').textContent = c.ph === 'pre' ? 'Compte enrere fins a l’inici. Passa sol a «1r ACTE» quan sent el text de l’obra.' : c.ph === 'act' ? 'Comptant el temps de l’acte. L’entreacte comença sol en arribar a l’etiqueta MITJA PART (o a «ENTREACTE» o «FI DE L’ACTE» si ho diu el guió).' : 'Entreacte. Passa sol a l’acte següent quan torna a sentir text.';
  $('#lc-act').textContent = c.ph === 'act' ? `Torna a començar el ${ORD[c.act] || c.act} acte` : c.ph === 'int' ? `Comença el ${ORD[(c.act || 1) + 1] || ''} acte ara` : 'Comença la funció ara';
  $('#lc-listen').textContent = S.live.paused ? 'Reprèn l’escolta' : 'Pausa l’escolta';
  $('#dlg-clock').showModal();
}

function tickClock() {
  renderClock();
  const s = Math.floor((Date.now() - S.live.start) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  $('#lv-clock').textContent = (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(x).padStart(2, '0');
  if (S.live.mode === 'auto') { updateTrack(); watchdog(); tickMic(); clockOnWait(); }
}

// Pantalla sempre encesa mentre l'app és oberta (cap bloqueig ni apagada)
async function requestWake() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  if (wakeLock && !wakeLock.released) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; if (document.visibilityState === 'visible') setTimeout(requestWake, 1000); });
  } catch (e) { setTimeout(requestWake, 5000); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') requestWake(); else flushSave(); });
window.addEventListener('pagehide', () => flushSave());
['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { if (!wakeLock) requestWake(); }, { passive: true }));
setInterval(() => { if (!wakeLock) requestWake(); }, 15000);

function exitLive() {
  clearTimeout(S.live.silentTimer);
  setVolumeKeys(false);
  mic.had = false; mic.bad = ''; mic.route = ''; mic.mute = false; mic.okUntil = 0; $('#lv-mic').hidden = true;
  setMode('manual', true);
  setHidden(false);
  clearInterval(clockTimer);
  S.live.qlabArmed = false;
  S.page = pdfOf(S.page); S.live.sheets = null;
  if (S.prefs.qlab.enabled) qlab.unsubscribe();
  $('#lv-ql').hidden = true;
  show('lib'); loadWorks();
}

function setHidden(on) {
  S.live.hidden = on;
  $('#v-live').classList.toggle('hide-ui', on);
  $('#lv-show').hidden = !on;
  try {
    if (on && document.documentElement.requestFullscreen && !document.fullscreenElement) document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  } catch (e) { /* res */ }
  requestAnimationFrame(() => layoutLive());
}

function longPressSticker(target) {
  const d = target && target.closest && target.closest('.stk');
  if (!d) return false;
  const c = S.work.cues.find((q) => q.id === d.dataset.id);
  if (!c) return false;
  if (S.prefs.qlab.enabled && qlab.cueNumberFor(c) != null) {
    // com a QLab: seleccionar un cue el posa en standby (el GO el dispararà)
    const L = qlList();
    S.live.qlNext = L.findIndex((q) => q.id === c.id);
    S.live.qlPinned = true;
    S.live.qlabFired.delete(c.id);
    qlab.playhead(qlab.cueNumberFor(c));
    toast(`Standby: ${qlab.cueNumberFor(c)}`);
    updateQlBar(); redrawLiveCues();
  } else toast(`${cueLabel(c)}${c.desc ? ' · ' + c.desc : ''}`);
  return true;
}

function flashGo(c) {
  // (dins una columna: dos o tres GO alhora s'han de veure tots)
  let box = $('#go-flashes');
  if (!box) { box = el('div', { id: 'go-flashes' }); document.body.append(box); }
  const f = el('div', { class: 'go-flash', style: `background:${CUE_TYPES[c.type].color}` }, 'GO ' + cueLabel(c));
  box.append(f);
  setTimeout(() => f.remove(), 1700);
}

// ---- mode automàtic ----
// model de veu que es farà servir: el triat o, si no està descarregat, l'altre
function voiceModelNow(st = whisperStatus() || {}) { const w = S.prefs.voiceModel === 'whisper' ? ['whisper', 'aina'] : ['aina', 'whisper']; return w.find((m) => st[m]) || ''; }
function useWhisper() { return S.prefs.engine === 'whisper' && hasWhisper(); }
// recordatori (un cop per sessió) si Android encara pot restringir la bateria
function batteryReminder() {
  if (S.batWarned || !window.RegidorNative || !window.RegidorNative.batteryStatus) return;
  const st = batteryStatus();
  if (st && !st.free) { S.batWarned = true; toast('⚠ Android encara pot aturar Regidor per estalviar bateria: Configuració › Bateria.', 6000); }
}

function setMode(m, silent) {
  if (m === S.live.mode && !silent) return;
  if (engine) { engine.stop(); engine = null; }
  S.live.mode = m;
  document.querySelectorAll('#lv-mode button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
  $('#lv-manual').hidden = m !== 'manual';
  $('#lv-auto').hidden = m !== 'auto';
  $('#lv-track').hidden = m !== 'auto';
  $('#v-live').classList.toggle('mode-manual', m === 'manual');
  S.live.track = null;
  if (S.view === 'live' && S.work) { updateLiveHeader(); if (S.prefs.qlab.enabled) requestAnimationFrame(() => layoutLive()); }
  if (m === 'auto') startAuto();
  else { S.live.follower = null; S.live.states = new Map(); if (book && S.work && S.view === 'live') livePaint(); }
}

function startAuto() {
  const w = S.work;
  const withText = Object.values(S.texts).filter((l) => l && l.length).length;
  if (withText < w.pages) toast(`Text disponible a ${withText} de ${w.pages} pàgines. A les altres el seguiment no funcionarà fins que s’hagin llegit (es llegeixen a la biblioteca).`, 4500);
  S.live.index = buildIndex(S.texts, w.pages, S.live.sheets);
  if (S.live.index.tokens.length < 10) {
    toast(withText ? `S’ha trobat text a ${withText} pàgines però no hi ha rèpliques per seguir. Envia’m el PDF per revisar-ho.` : 'Aquest PDF encara no té text llegit. Deixa’l uns minuts a la biblioteca perquè el llegeixi (OCR) i torna-ho a provar.', 6000, true);
    setMode('manual'); return;
  }
  S.live.follower = new Follower(S.live.index, S.prefs.tolerance);
  // l'AINA transcriu tan bé que podem demanar més semblança: la meitat d'avanços falsos i el mateix seguiment
  S.live.follower.sndExtra = useWhisper() && voiceModelNow() === 'aina' ? 3 : 0;
  S.live.vocab = null;
  const first = S.live.index.tokens.findIndex((t) => t.page >= S.page);
  // (si a partir d'aquí ja no hi ha text, ens posem al final)
  S.live.follower.setPos(first < 0 ? S.live.index.tokens.length - 1 : first - 1);
  placeCues(S.page, true);
  // si som a la mitja part (hem sortit i tornat a entrar), ens hi quedem esperant el començament de l'acte següent
  const ck = showClock(), mid = ck.ph === 'int' ? intervals()[ck.k] : null;
  if (mid && Math.abs(S.live.index.tokens[mid.idx].page - S.page) <= 1) {
    S.live.follower.setPos(mid.idx);
    S.live.fired = new Set(liveAnchors(w).filter((a) => a.idx <= mid.idx).map((a) => a.cue.id));
  }
  S.live.lastAccept = 0; S.live.lastHeardChange = 0; S.live.lost = false;
  clockOnPlace(S.page);
  S.live.pred = null; S.live.vpos = -1; S.live.qlabWait = new Map(); S.live.everAccepted = false; S.live.rate = 3; S.live.speakTotal = 0; S.live.speakAtAccept = 0;
  S.live.paused = false; $('#la-pause').classList.remove('on'); $('#la-pause').lastChild.textContent = 'Pausa l’escolta';
  S.live.nowCue = null;
  refreshCueStates(false);
  const pageWords = S.live.index.tokens.filter((t) => t.page === S.page).length;
  S.live.engineName = useWhisper() ? (voiceModelNow() === 'aina' ? 'AINA' : 'Whisper') : S.prefs.engine === 'vosk' ? 'Vosk' : hasNativeSpeech() ? 'Android' : 'Google';
  S.live.heardAny = false;
  setListen('loading', `Iniciant ${S.live.engineName}… (${pageWords} paraules en aquesta pàgina)`);
  clearTimeout(S.live.silentTimer);
  S.live.silentTimer = setTimeout(() => {
    if (S.live.mode === 'auto' && !S.live.heardAny) setListen('lost', `${S.live.engineName}: encara no ha sentit res. Prova el micròfon a Configuració › Prova el reconeixement.`);
  }, 9000);
  startEngine();
  setTrack('search', 'Escoltant…');
}

function startEngine() {
  const onWords = (words, raw, burst) => onHeard(words, raw, burst);
  const onStatus = (st, msg) => {
    if (st === 'error') {
      // un error que es repeteix (el vigilant reinicia el motor) només s'avisa un cop per minut
      if (/^Motor de veu:/.test(msg) && !/descarrega/.test(msg)) msg += ' · Si es repeteix: Configuració › Model de veu › Esborra i torna’l a descarregar.';
      setListen('lost', msg);
      const now = Date.now();
      if (msg !== S.live.lastErr || now - (S.live.lastErrAt || 0) > 60000) { toast(msg, 4500); S.live.lastErr = msg; S.live.lastErrAt = now; }
    }
    else if (st === 'warn') { setListen('lost', msg); }
    else if (st === 'listening') { if (!S.live.heardAny) setListen('on', `Escoltant (${S.live.engineName})`); }
    else if (st === 'loading') setListen('loading', msg);
  };
  batteryReminder();
  if (useWhisper()) {
    const st = whisperStatus();
    if (!st || !st.ready) {
      setListen('lost', 'Falta el model de veu');
      toast('Cal descarregar el model de veu (un sol cop, 142 MB). Obre Configuració › Model de veu.', 6000, true);
      return;
    }
    engine = new WhisperEngine(onWords, onStatus, levelDot);
    engine.onMic = onMicEvent; mic.mute = false;
    S.live.micId = nativeMicId();   // (el model, el triat; si no està descarregat, l'altre)
    engine.start(S.live.micId, !!S.prefs.denoise, S.prefs.autoGain !== false, S.prefs.voiceModel);
  } else if (S.prefs.engine === 'vosk') {
    hasModel().then((ok) => {
      if (!ok) { toast('Falta el model de català de Vosk. Carrega’l a Configuració.', 4500); setListen('lost', 'Falta el model'); return; }
      if (S.live.mode !== 'auto') return;
      engine = new VoskEngine(onWords, onStatus, levelDot);
      engine.start(S.prefs.micId, S.prefs.vocabLimit ? (S.live.vocab ||= buildVocabulary(S.texts)) : null, S.prefs.noiseFilter && !S.prefs.micId);
    });
  } else if (hasNativeSpeech()) {
    engine = new NativeSpeechEngine(onWords, onStatus, levelDot);
    engine.start(S.prefs.preferOffline);
  } else {
    engine = new WebSpeechEngine(onWords, onStatus);
    engine.start();
  }
}

// Android dona un número nou a la línia USB cada cop que s'endolla: la busquem pel nom
const micBase = (n) => String(n || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
function nativeInputs() { try { return JSON.parse(window.RegidorNative.audioInputs()) || []; } catch (e) { return []; } }
function nativeMicId() {
  const want = S.prefs.nativeMic, name = S.prefs.nativeMicName;
  const list = nativeInputs();
  // sense cap de triat: si en aquesta funció ja hem sentit per un USB, hi tornem quan reapareix
  if (!want) { const u = mic.had && list.find((x) => /^USB/.test(x.name)); return u ? String(u.id) : ''; }
  const byId = list.find((d) => String(d.id) === String(want) && (!name || micBase(d.name) === name));
  const d = byId || (name && list.find((x) => micBase(x.name) === name));
  if (!d) return '';
  if (String(d.id) !== String(want) || !name) { S.prefs.nativeMic = String(d.id); S.prefs.nativeMicName = micBase(d.name); savePrefs(); }
  return String(d.id);
}
// ---- vigilància del micro ----
const mic = { had: false, route: '', mute: false, off: '', bad: '', okUntil: 0, bat: null, tick: 0 };
const note = (k, x) => logMic(k, x, mic.bat);
function micGuard() { try { window.RegidorNative.micGuard(!!(S.prefs.keepMic && useWhisper())); } catch (e) { /* versió nativa antiga */ } }
// si la línia es desendolla o torna, canviem d'entrada sols
function checkMic() {
  if (S.live.mode !== 'auto' || !engine || !(engine instanceof WhisperEngine)) return;
  if (nativeMicId() !== S.live.micId) { try { engine.stop(); } catch (e) { /* res */ } engine = null; startEngine(); }
  micUi();
}
// Android avisa a l'instant (i, per si de cas, ho mirem cada 5 segons)
window.__regidorUsb = (on, name) => {
  checkBattery();
  note(on ? 'in' : 'out', name);
  clearTimeout(mic.timer);
  mic.timer = setTimeout(checkMic, on ? 400 : 50);   // en endollar-lo, Android necessita un moment per tenir-lo a punt
  if ($('#dlg-settings').open) setTimeout(refreshMics, 500);
  micUi();
};
function onMicEvent(type, text) {
  if (type === 'route') {
    const ext = text.startsWith('ext:');
    if (ext) mic.had = true;
    if (mic.route !== text) note(ext ? 'ext' : 'int', text.slice(4));
    mic.route = text;
  } else {
    if (type === 'mute' || type === 'sound') mic.mute = type === 'mute';
    note(type);
  }
  micUi();
}
function checkBattery() {
  const b = window.RegidorNative && window.RegidorNative.batteryStatus ? batteryStatus() : null, a = mic.bat;
  if (!b || b.save === undefined) return;
  mic.bat = b;
  if (a && a.save !== b.save) note('save' + (b.save ? 1 : 0));
  if (a && a.plugged !== b.plugged) note('plug' + (b.plugged ? 1 : 0));
}
// avís petit al directe: només quan hi ha un problema de micro o, abans de començar, l'estalvi de bateria
function micUi() {
  const b = $('#lv-mic');
  let key = '', txt = '';
  if (S.view === 'live' && S.live.mode === 'auto' && useWhisper()) {
    const want = S.prefs.nativeMic || mic.had, ph = showClock().ph;
    const name = (S.prefs.nativeMicName || 'Micro USB').replace(/^USB /, 'Micro USB ');
    if (want && !nativeMicId()) { key = 'out'; txt = `${name} desconnectat · escolto amb la tauleta`; }
    else if (mic.mute && ph !== 'int') { key = 'mute'; txt = 'El micro està connectat però no hi arriba so'; }
    else if (mic.bat && mic.bat.save && ph === 'pre') { key = 'save'; txt = 'Estalvi de bateria activat · toca per treure’l'; }
  }
  if (key !== mic.off) mic.off = '';   // tocat per amagar-lo: fins que canviï de motiu
  if (mic.bad && mic.bad !== 'save' && !key) mic.okUntil = Date.now() + 4000;
  mic.bad = key;
  const good = !key && Date.now() < mic.okUntil && S.view === 'live';
  if (good) { txt = 'Micro recuperat'; clearTimeout(mic.okT); mic.okT = setTimeout(micUi, mic.okUntil - Date.now() + 50); }
  b.hidden = !(good || (key && mic.off !== key));
  b.dataset.state = good ? 'ok' : key;
  b.lastElementChild.textContent = txt;
}
function onMicPill() {
  if (mic.bad === 'save') { try { window.RegidorNative.openBatterySaver(); } catch (e) { /* res */ } }
  else { mic.off = mic.bad; micUi(); }
}
function tickMic() {
  if (++mic.tick % 5) return;
  if (mic.tick % 30 === 0 || mic.bad === 'save') checkBattery();
  checkMic();
}
function micLogUi() {
  const L = micLines();
  $('#st-log-list').replaceChildren(...(L.length ? L.slice(0, 60).map((x) => el('li', {}, x)) : [el('li', {}, 'Encara no hi ha res apuntat.')]));
  $('#st-log-copy').disabled = $('#st-log-clear').disabled = !L.length;
}

// Si el micròfon o el reconeixedor es queden penjats, els tornem a engegar sense sortir de l'automàtic
function watchdog() {
  if (S.live.mode !== 'auto' || !engine || !engine.stalled) return;
  if (engine.stalled()) {
    const now = Date.now();
    if (S.live.lastRestart && now - S.live.lastRestart < 6000) return;
    S.live.lastRestart = now;
    try { engine.stop(); } catch (e) { /* res */ }
    engine = null;
    note('stall');
    setListen('loading', 'Reiniciant el micròfon…');
    startEngine();
  }
}

// ---- indicador: sap on som? ----
const TRACK_TXT = { ok: 'Seguint', wait: 'Esperant', pause: 'Pausa', search: 'Buscant…', lost: 'Perdut', muted: 'Escolta en pausa' };
function setTrack(state, detail) {
  if (S.live.track === state && S.live.trackDetail === detail) return;
  S.live.track = state; S.live.trackDetail = detail;
  const t = $('#lv-track');
  t.hidden = S.live.mode !== 'auto';
  t.dataset.state = state;
  t.querySelector('span:last-child').textContent = detail || TRACK_TXT[state];
}

function updateTrack() {
  if (S.live.mode !== 'auto' || !S.live.follower || S.live.paused) return;
  const now = Date.now();
  const sinceAccept = now - S.live.lastAccept;
  const speaking = now - S.live.lastHeardChange < 3000;
  const f = S.live.follower;
  if (f.hintUntil && now < f.hintUntil) { setTrack('search', `Buscant a la pàg. ${pdfOf(S.page)}`); return; }
  // encara no ha començat l'obra (públic entrant): no és «perdut»
  if (f.pos < 0 && !S.live.everAccepted) { setTrack('wait', 'Esperant l’inici'); return; }
  if (f.wait && sinceAccept > 2500) { setTrack('wait', f.wait.kind === 'music' ? '♪ Música · esperant el text' : 'Entreacte · esperant la part següent'); return; }
  if (sinceAccept < 6000) { setTrack('ok'); return; }
  // dins una cançó (lletra en negreta): la veu cantada amb la banda costa d'entendre; no és «perdut»
  const toks = S.live.index.tokens;
  const inSong = (i) => toks[i] && toks[i].b;
  if (f.pos >= 0 && (inSong(f.pos) || inSong(f.pos + 1)) && sinceAccept > 4000) { setTrack('wait', '♪ Cançó · si cal, passa la pàgina a mà'); return; }
  if (!speaking) {
    // una pausa llarga no és perdre's: mantenim on érem
    if (S.live.track === 'ok' || S.live.track === 'pause') setTrack('pause', 'Pausa · esperant text');
    return;
  }
  if (sinceAccept < S.prefs.lostSecs * 1000) setTrack('search');
  else {
    setTrack('lost', 'Perdut · posa la pàgina');
    if (S.prefs.autoFallback && sinceAccept > S.prefs.lostSecs * 3000) { toast('El seguiment s’ha perdut: tornem a manual.', 4000); setMode('manual'); }
  }
}

function levelDot(v) {
  const m = $('#la-mic');
  if (m) m.style.boxShadow = `0 0 0 ${Math.round(2 + v * 10)}px rgba(61,214,140,${(0.15 + v * 0.35).toFixed(2)})`;
}

function setListen(state, text) {
  const mic = $('#la-mic');
  mic.className = 'mic' + (state === 'on' ? ' on' : state === 'lost' ? ' lost' : '');
  $('#la-state').textContent = text || '';
}

let lastMatch = 0, pendingWords = null;
function setListenPaused(on) {
  S.live.paused = on;
  $('#la-pause').classList.toggle('on', on);
  $('#la-pause').lastChild.textContent = on ? 'Escolta en pausa · toca per reprendre' : 'Pausa l’escolta';
  if (on) setTrack('muted', 'Escolta en pausa');
  else { S.live.track = null; updateTrack(); }
}
function onHeard(words, raw, burst) {
  if (S.live.paused) return;
  if (!S.live.heardAny) { S.live.heardAny = true; setListen('on', `Escoltant (${S.live.engineName})`); }
  if (raw !== S.live.lastRaw) { S.live.lastRaw = raw; S.live.lastHeardChange = Date.now(); }
  $('#la-heard').textContent = raw;
  const now = Date.now();
  if (!burst) pendingWords = words;
  if (!burst && now - lastMatch < 180) { clearTimeout(onHeard.t); onHeard.t = setTimeout(() => onHeard(pendingWords, S.live.lastRaw), 200); return; }
  if (!burst) lastMatch = now;   // (les finestres d'una mateixa frase no han d'endarrerir la darrera)
  const f = S.live.follower;
  if (!f) return;
  const res = f.match(words, !!burst);
  // ha arribat text que no és del guió (riures, soroll, improvisació): la predicció s'atura aquí
  if (!burst && S.live.pred && (!res || !res.accepted)) S.live.pred.frozen = true;
  if (!res) return;
  $('#la-conf').style.width = Math.round(res.conf * 100) + '%';
  $('#la-pct').textContent = Math.round(res.conf * 100) + '%';
  if (res.accepted) {
    if (res.progressed) {
      S.live.lastJump = res.jump;
      S.live.lastFirm = res.hits >= 4;
      if (res.global && S.live.track !== 'ok') toast(`Trobat a la pàgina ${pdfOf(S.live.index.tokens[res.idx].page)}`, 1500);
      S.live.lastAccept = now; S.live.everAccepted = true;
      clockOnAccept();
      setTrack('ok');
      // velocitat de parla de l'actor (paraules/s), per preveure on és mentre Whisper encara transcriu
      // (comptant només el temps que parla: les pauses no compten)
      const P = S.live.pred;
      const spk = S.live.speakTotal || 0;
      if (P && P.base >= 0 && res.jump >= 3 && res.jump < 40) {
        const ds = (spk - (S.live.speakAtAccept || 0)) / 1000;
        if (ds > 1.5 && ds < 15) S.live.rate = Math.max(1.8, Math.min(4.5, 0.7 * (S.live.rate || 3) + 0.3 * (res.jump / ds)));
      }
      S.live.speakAtAccept = spk;
      const lagMs = engine && engine.lagAt && now - engine.lagAt < 1500 ? engine.lastLag : 0;
      // si segueix parlant, el retard de transcripció és text que ja ha dit i encara no hem sentit
      S.live.pred = { base: f.pos, at: now, speakMs: engine && engine.speaking ? Math.min(lagMs, 4000) : 0, last: now };
    }
    onPos(f.pos);
  }
}

// quantes pàgines seguides sense text hi ha a partir de la n
function blankRun(n) {
  const toks = S.live.index.tokens; let k = 0;
  while (n + k <= liveCount() && !toks.some((t) => t.page === n + k)) k++;
  return k;
}

// Posició «visual»: la confirmada + el que l'actor ha dit des de llavors (Whisper va 1-3 s endarrerit)
function visualPos() {
  const f = S.live.follower;
  if (!f) return -1;
  const conf = f.pos;
  let v = conf;
  const P = S.live.pred;
  if (S.prefs.predict && P && P.base === conf && !f.wait && engine && engine instanceof WhisperEngine) {
    // només el temps que Whisper encara no ha pogut transcriure (retard + marge): si continua sense confirmar,
    // probablement no és text del guió (riures, soroll) i no seguim avançant
    // fins al proper resultat de Whisper (frase de ≤6 s + el que triga a transcriure-la)
    const maxMs = Math.min(10000, (engine.lastLag || 2500) + 6500);
    const extra = Math.floor(((S.live.rate || 3) * Math.min(P.speakMs, maxMs)) / 1000);
    v = conf + Math.min(extra, 22);
    // no passem d'una acotació ni del final de la pàgina següent
    const toks = S.live.index.tokens;
    if (v >= toks.length) v = toks.length - 1;
    // no travessem una acotació, una cançó ni una pàgina en blanc sense haver-ho sentit
    const te = toks[conf] && toks[conf].turnEnd;
    if (te != null && v > te) v = te;
  }
  // no fem enrere per petites correccions: esperem que la confirmada ens atrapi
  const prev = S.live.vpos ?? -1;
  if (v < prev && prev - conf <= 22 && prev >= conf) v = prev;
  S.live.vpos = v;
  return v;
}

function predictTick() {
  if (S.live.mode !== 'auto' || !S.live.follower || S.live.paused || S.view !== 'live') return;
  const P = S.live.pred;
  const now = Date.now();
  const dt = now - (S.live.tickAt || now); S.live.tickAt = now;
  if (engine && engine.speaking && dt < 1000) S.live.speakTotal = (S.live.speakTotal || 0) + dt;
  if (P) {
    if (engine && engine.speaking && !P.frozen) P.speakMs += now - P.last;
    // una pausa de més d'1,2 s: el que vingui després pot ser un altre actor, música... esperem confirmació
    if (engine && !engine.speaking && engine.vadAt && now - engine.vadAt > 1200 && P.speakMs > 0) P.frozen = true;
    P.last = now;
  }
  if (engine && engine.lagAt && now - (S.live.lagShown || 0) > 1000 && S.live.heardAny) {
    S.live.lagShown = now;
    if (now - engine.lagAt < 10000) $('#la-state').textContent = `Escoltant (${S.live.engineName}) · retard ${(engine.lastLag / 1000).toFixed(1).replace('.', ',')} s`;
  }
  // un gir que no s'ha pogut fer (llibre ocupat): el tornem a intentar
  if (S.live.wantPage && S.live.wantPage !== S.page && !book.busy && S.prefs.autoTurn && Math.abs(S.live.wantPage - S.page) <= 2) {
    const w = S.live.wantPage; S.live.wantPage = 0; liveGo(w, 'auto');
  }
  const before = S.live.vpos;
  const v = visualPos();
  if (v !== before) onPos(S.live.follower.pos, true);
}
setInterval(predictTick, 150);

function onPos(pos, predicted) {
  const vp = predicted ? S.live.vpos : visualPos();
  const tk = S.live.index.tokens[vp];
  if (!tk) return;
  const toks = S.live.index.tokens;
  let target = tk.page;
  // passa la pàgina uns quants mots abans d'acabar-la (com faries tu)
  if (target === S.page && S.prefs.autoTurn && S.prefs.turnEarly > 0 && S.page < liveCount()) {
    const end = S.live.follower.endOfPage(S.page);
    // (a la pàgina següent encara que sigui en blanc: si és un entreacte hi pot haver cues)
    if (end < toks.length && end - 1 - vp < S.prefs.turnEarly && end - 1 - vp >= 0 && Date.now() - S.live.lastAccept < 8000) target = S.page + 1;
  }
  // ja hem passat la pàgina per avançat: no tornem enrere mentre acaba les darreres paraules
  if (target < S.page && S.prefs.turnEarly > 0) {
    const endPrev = S.live.follower.endOfPage(target);
    if (endPrev - 1 - vp < S.prefs.turnEarly + 4 && S.page - target <= 1 + blankRun(target + 1)) target = S.page;
  }
  S.live.wantPage = target !== S.page && S.prefs.autoTurn ? target : 0;
  if (target !== S.page && S.prefs.autoTurn && !book.busy) {
    if (target === S.page + 1 || !predicted) liveGo(target, 'auto');
  } else {
    const L = S.live.index.lines[tk.line];
    if (L && L.page === S.page) book.top.setHighlight(L.y0, L.y1);
  }
  refreshCueStates(true, predicted ? 0 : (S.live.lastJump || 0));
}

function refreshCueStates(fire, jump = 0) {
  const f = S.live.follower;
  if (!f) return;
  // les cues segueixen la posició prevista (com el marcat) només si el seguiment és segur i recent;
  // si fa estona que no es confirma res, com a molt 4 paraules per davant
  const sure = S.live.track === 'ok' && Date.now() - S.live.lastAccept < 7000;
  const pos = Math.max(f.pos, Math.min(S.live.vpos ?? -1, f.pos + (sure ? 22 : 4)));
  // paraula triada a mà: ha de saltar en sentir-la; la previsió només hi compensa el retard de transcriure (2 paraules)
  const reach = (a) => (a.cue.at || isIntervalAction(a.cue) ? Math.min(pos, f.pos + 2) : pos);
  // QLab: només amb la posició confirmada (la prevista només serveix per a la pantalla)
  // (si la confirmació arriba massa tard o amb un salt de text, ja no s'envia: millor no disparar que disparar tard)
  if (fire && S.live.qlabWait && S.live.qlabWait.size) {
    for (const a of S.live.anchors) {
      const t = S.live.qlabWait.get(a.cue.id);
      if (t == null || a.idx > f.pos) continue;
      S.live.qlabWait.delete(a.cue.id);
      if (Date.now() - t < 8000 && jump <= 60) sendQlab(a.cue);
      else if (S.prefs.qlab.enabled && S.prefs.qlab.fireOnAuto) toast(`QLab: ${cueLabel(a.cue)} NO enviat (confirmat massa tard): és en standby, prem GO si toca.`, 5000);
    }
    // les que fa massa estona que esperen, fora
    for (const [id, t] of S.live.qlabWait) if (Date.now() - t > 8000) S.live.qlabWait.delete(id);
  }
  // si d'un sol cop passem més d'un cue (salt de text), no els disparem: es marquen com a saltats
  const crossing = fire ? S.live.anchors.filter((a) => a.idx <= reach(a) && !S.live.fired.has(a.cue.id)) : [];
  // (cues simultanis —mateixa línia— sí que es disparen junts)
  const span = crossing.length ? crossing[crossing.length - 1].idx - crossing[0].idx : 0;
  const skipped = fire && (jump > 60 || span > 25);
  if (skipped && crossing.length) toast(`Salt de text: no s’han disparat ${crossing.map((a) => cueLabel(a.cue)).join(', ')}`, 4000);
  const states = new Map();
  let standby = null, after = null;
  for (const a of S.live.anchors) {
    if (a.idx <= reach(a)) {
      if (!S.live.fired.has(a.cue.id)) {
        S.live.fired.add(a.cue.id);
        if (fire && !skipped) goCue(a.cue, a.idx > f.pos);
      }
      states.set(a.cue.id, 'done');
    } else {
      if (S.live.fired.has(a.cue.id) && a.idx > pos + 3) S.live.fired.delete(a.cue.id);
      if (!standby) { standby = a; if (a.idx - pos <= S.prefs.standbyWords) states.set(a.cue.id, 'standby'); } else if (!after) after = a;
    }
  }
  if (S.live.nowCue && Date.now() - S.live.nowAt < 6000) states.set(S.live.nowCue.id, 'now');
  S.live.states = states;
  // a pantalla
  for (const d of book.top.layer.querySelectorAll('.stk')) {
    d.classList.remove('done', 'standby', 'now');
    const s = states.get(d.dataset.id); if (s) d.classList.add(s);
  }
  const sb = $('#la-sb'), sbd = $('#la-sb-d');
  if (standby) {
    const left = standby.idx - pos;
    sb.replaceChildren(el('span', { style: `color:${CUE_TYPES[standby.cue.type].color}` }, cueLabel(standby.cue)));
    sbd.textContent = (left <= S.prefs.standbyWords ? `en ${left} paraules` : `pàg. ${standby.cue.page}`) + (standby.cue.desc ? ' · ' + standby.cue.desc : '') + (after ? ` · després ${cueLabel(after.cue)}` : '');
  } else { sb.textContent = '—'; sbd.textContent = ''; }
  renderNext(S.live.anchors.filter((a) => a.idx > reach(a) && !S.live.fired.has(a.cue.id) && S.prefs.visible.includes(a.cue.type)), pos);
  const nc = $('#la-now');
  const active = S.live.nowCue && Date.now() - S.live.nowAt < 6000;
  nc.classList.toggle('go', !!active);
  nc.style.background = active ? CUE_TYPES[S.live.nowCue.type].color : '';
  $('#la-now-v').textContent = active ? 'GO ' + cueLabel(S.live.nowCue) : '—';
  $('#la-now-d').textContent = active ? (S.live.nowCue.desc || '') : '';
}

// posició de cada cue al guió (els salts no es disparen: només canvien l'ordre de lectura)
function liveAnchors(w) {
  const a = w.cues.filter((c) => !isJump(c)).map((c) => ({ cue: c, idx: cueAnchor(S.live.index, c, cueSheet(c)).idx })).sort((x, y) => x.idx - y.idx);
  S.live.anchors = a; markIntervalActions();
  return a;
}
// Ens col·loquem a la full n (en començar, o quan l'usuari passa la pàgina): quins cues ja han passat?
function placeCues(n, back) {
  const pos = S.live.follower.pos, was = S.live.fired;
  const A = liveAnchors(S.work);
  // un cue en una acotació de dalt de tot «entra» amb l'última paraula de la pàgina anterior: si comencem aquí, encara ha de venir
  for (const a of A) if (a.idx <= pos && cueSheet(a.cue) === n && !isIntervalAction(a.cue) && (back || !was.has(a.cue.id))) a.idx = pos + 1;
  A.sort((x, y) => x.idx - y.idx);
  S.live.fired = new Set(A.filter((a) => a.idx <= pos || (!back && was.has(a.cue.id))).map((a) => a.cue.id));
}
// una etiqueta «MITJA PART» fa que, en arribar-hi, el seguiment esperi (com en un entreacte del guió)
function markIntervalActions() {
  const toks = S.live.index && S.live.index.tokens;
  if (!toks) return;
  for (const a of S.live.anchors) if (isIntervalAction(a.cue) && toks[a.idx]) toks[a.idx].waitAfter = 'blank';
}

function goCue(c, predicted) {
  const visible = S.prefs.visible.includes(c.type);
  if (visible) {
    S.live.nowCue = c; S.live.nowAt = Date.now();
    flashGo(c);
    if (navigator.vibrate) navigator.vibrate(120);
  }
  if (predicted) { (S.live.qlabWait ||= new Map()).set(c.id, Date.now()); }
  else sendQlab(c);
  setTimeout(() => { if (S.live.follower) refreshCueStates(false); }, 6100);
}

function sendQlab(c) {
  if (S.prefs.qlab.enabled && S.prefs.qlab.fireOnAuto && qlab.cueNumberFor(c) != null) {
    if (S.live.qlabFired.has(c.id)) {
      // ja enviat en aquesta funció: no el repetim
    } else if (!S.live.lastFirm) {
      toast(`QLab: ${cueLabel(c)} NO enviat (seguiment poc segur): és en standby, prem GO si toca.`, 5000);
      if (navigator.vibrate) navigator.vibrate([60, 40, 60, 40, 60]);
    } else {
      const r = qlab.fire(c);
      if (r) { qlFired(c); toast(`→ QLab ${r}`, 1500); }
    }
  }
}

// ---------------- QLab: GO · standby · Panic ----------------
// cues que van a QLab, en l'ordre del guió
function qlList() {
  return S.work.cues.filter((c) => !isJump(c) && qlab.cueNumberFor(c) != null).map((c) => [cueSheet(c), c]).sort((a, b) => a[0] - b[0] || a[1].y - b[1].y || a[1].x - b[1].x).map((e) => e[1]);
}
// el cue en standby: el següent després de l'últim GO (com el playhead de QLab);
// si t'has mogut lluny de la pàgina, es torna a situar on ets
function qlStandby() {
  if (!S.work || !S.live.qlabFired) return null;
  const L = qlList();
  if (!L.length) return null;
  let i = S.live.qlNext ?? -1;
  const off = (c) => { const k = cueSheet(c); return k < S.page - 1 || k > S.page + 1; };
  if (i < 0 || i >= L.length || off(L[i]) && !S.live.qlPinned) {
    const f = S.live.follower;
    if (S.live.mode === 'auto' && f && f.pos >= 0) {
      const at = new Map(S.live.anchors.map((a) => [a.cue.id, a.idx]));
      i = L.findIndex((c) => !S.live.qlabFired.has(c.id) && (at.get(c.id) ?? -1) >= f.pos - 2);
    } else i = L.findIndex((c) => cueSheet(c) >= S.page && !S.live.qlabFired.has(c.id));
    if (i >= 0 && off(L[i]) && cueSheet(L[i]) < S.page) i = -1;
  }
  S.live.qlNext = i;
  return i >= 0 ? L[i] : null;
}
function qlFired(c) {
  S.live.qlabFired.add(c.id);
  const L = qlList();
  S.live.qlNext = L.findIndex((q) => q.id === c.id) + 1;
  if (S.live.qlNext >= L.length) S.live.qlNext = L.length;
  S.live.qlPinned = false;
  const g = $('#ql-go'); g.classList.add('fired'); setTimeout(() => g.classList.remove('fired'), 450);
  updateQlBar(); redrawLiveCues();
}
function redrawLiveCues() { if (S.view === 'live' && book && book.top) decorateLive(book.top, S.page); }
function updateQlBar() {
  const bar = $('#lv-ql');
  const on = !!(S.prefs.qlab.enabled && S.view === 'live' && S.work);
  // amb QLab, la barra de QLab substitueix el peu de cues (a l'automàtic queda la línia d'escolta)
  $('#v-live').classList.toggle('ql-on', on);
  if (bar.hidden === on) { bar.hidden = !on; if (S.view === 'live') requestAnimationFrame(() => layoutLive()); }
  if (!on) return;
  const c = qlStandby();
  const conn = qlab.status === 'connected';
  $('#ql-conn').classList.toggle('on', conn);
  const num = $('#ql-sb-num'), name = $('#ql-sb-name'), notes = $('#ql-sb-notes');
  if (!c) {
    num.textContent = '—'; num.style.setProperty('--qc', '#555');
    name.textContent = qlList().length ? 'Final de la llista de cues' : 'Cap cue de QLab en aquest guió';
    notes.textContent = '';
  } else {
    const n = qlab.cueNumberFor(c);
    const inf = qlab.info.get(String(n)) || {};
    num.textContent = n; num.style.setProperty('--qc', CUE_TYPES[c.type].color);
    name.textContent = inf.name || (inf.ok ? '(sense nom)' : (c.desc || cueLabel(c)));
    notes.textContent = inf.notes || '';
    // demanem a QLab el nom i les notes d'aquest i dels propers
    const L = qlList(); const i = L.indexOf(c);
    for (const q of L.slice(i, i + 3)) qlab.query(qlab.cueNumberFor(q));
  }
  $('#ql-auto-badge').hidden = !(S.prefs.qlab.fireOnAuto && S.live.mode === 'auto');
  const can = !!S.prefs.qlab.goEnabled && (conn || isNative());   // per UDP no hi ha connexió: sempre es pot provar
  $('#ql-go').disabled = !can || !c;
  $('#ql-panic').disabled = !can;
}
function qlGo() {
  if (!S.prefs.qlab.goEnabled) return;
  const c = qlStandby();
  if (!c) return;
  const r = qlab.fire(c);
  if (r) { qlFired(c); flashGo(c); } else toast('QLab no està connectat');
}
function qlPanic() {
  if (!S.prefs.qlab.goEnabled) return;
  if (qlab.panic()) { toast('PANIC → QLab', 1500); if (navigator.vibrate) navigator.vibrate(80); } else toast('QLab no està connectat');
}

function bindLiveUi() {
  $('#la-pause').onclick = () => setListenPaused(!S.live.paused);
  $('#lv-track').onclick = () => {
    if (S.live.paused) { setListenPaused(false); return; }
    const m = { ok: 'Sap on som i segueix el text.', pause: 'Pausa: no s’està parlant. Es manté a la mateixa línia.', search: 'Buscant on som… Si cal, posa la pàgina correcta i el buscarà allà.', lost: 'No troba on som. Posa la pàgina correcta (toca o llisca) i el buscarà allà. Segueix escoltant.' };
    toast(m[S.live.track] || '', 4500);
  };
  $('#lv-mode').onclick = (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.m); };
  $('#lv-hide').onclick = () => setHidden(true);
  $('#lv-show').onclick = () => setHidden(false);
  $('#lv-exit').onclick = () => exitLive();
  $('#lv-page').onclick = () => { const n = parseInt(prompt(`Ves a la pàgina (1–${S.work.pages})`, pdfOf(S.page)), 10); if (n) liveGo(sheetOf(n), 'tap'); };
  $('#lv-filter').onclick = () => openFilter();
  $('#lc-exit').onclick = () => exitLive();
  $('#lc-page').onclick = () => $('#lv-page').click();
  $('#lc-count').onclick = () => openClockMenu();
  $('#lc-start').onchange = (e) => { S.prefs.showStart = e.target.value; savePrefs(); renderClock(); };
  $('#lc-int').onchange = (e) => { const v = Math.max(1, Math.min(120, +e.target.value || 15)), c = showClock(); if (c.ph === 'int') c.min = v; else S.prefs.intervalMin = v; savePrefs(); renderClock(); };
  $('#lc-act').onclick = () => {
    const c = showClock(), f = S.live.follower, L = intervals(), n = c.ph === 'int' ? L[c.k] : null;
    // comença l'acte següent: el seguiment també se situa just després de la mitja part
    if (n && f && f.pos < n.idx) { f.setPos(n.idx); S.live.pred = null; S.live.vpos = -1; for (const a of S.live.anchors) if (a.idx <= n.idx) S.live.fired.add(a.cue.id); refreshCueStates(false); }
    setClock('act', c.ph === 'int' ? (c.act || 1) + 1 : c.ph === 'pre' ? actAt(f ? f.pos : -1) : c.act); $('#dlg-clock').close(); };
  $('#lc-intv').onclick = () => {
    const c = showClock(), f = S.live.follower, L = f ? intervals() : [], k = L.length ? Math.min(L.length - 1, actAt(f.pos, L) - 1) : Math.max(0, (c.act || 1) - 1);
    startInterval(k, L[k]); $('#dlg-clock').close(); };
  $('#lc-reset').onclick = () => { setClock('pre', 1); $('#dlg-clock').close(); };
  $('#lc-listen').onclick = () => { setListenPaused(!S.live.paused); $('#dlg-clock').close(); };
  $('#lc-exit2').onclick = () => { $('#dlg-clock').close(); exitLive(); };
  $('#lc-paper').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; S.prefs.paper = b.dataset.p; savePrefs(); applyLook(); paperUi(); if (book && S.view === 'live') livePaint(); };
  $('#lc-check').onclick = () => { $('#dlg-clock').close(); openChecklist(S.work.id, showClock().ph === 'int' ? 'int' : 'pre'); };
  $('#lv-sync').onclick = () => {
    if (hub.role === 'follower' && !S.live.following) { S.live.following = true; updateBanner(); if (S.remote && S.remote.hash === S.work.hash) liveGo(remoteSheet(), 'sync'); updateLiveHeader(); }
    else openSync();
  };
  $('#lv-qlab').onclick = () => {
    if (qlab.status !== 'connected') { toast(isNative() ? 'Configura la IP del Mac de QLab a Configuració.' : 'QLab no està connectat. Revisa el pont a Configuració.'); return; }
    // torna a llegir de QLab els noms i les notes
    for (const c of qlList()) qlab.query(qlab.cueNumberFor(c), true);
    toast('Llegint noms i notes de QLab…', 1500);
  };
  // (sense focus: si no, l'espai o l'Enter del pedal hi tornarien a clicar)
  $('#ql-go').onclick = () => { qlGo(); $('#ql-go').blur(); };
  // barra d'espai / pedal Bluetooth = GO (com a QLab)
  document.addEventListener('keydown', (e) => {
    if (S.view !== 'live' || e.target.closest('input,textarea,select,dialog')) return;
    // (mantinguda: ni un altre GO ni un clic al botó que tingui el focus)
    if (e.code === 'Space' && S.prefs.qlab.enabled && S.prefs.qlab.goEnabled) { e.preventDefault(); if (!e.repeat) qlGo(); }
  });
  $('#ql-panic').onclick = qlPanic;
  qlab.addEventListener('info', () => { updateQlBar(); redrawLiveCues(); });
  // QLab ha mogut el seu standby (GO des del Mac, un comandament, o el nostre GO): el seguim
  qlab.addEventListener('playhead', (e) => {
    if (S.view !== 'live' || !S.work) return;
    const n = e.detail.number; if (n == null) return;
    const L = qlList();
    const i = L.findIndex((c) => String(qlab.cueNumberFor(c)) === n);
    if (i < 0) return;   // aquest cue de QLab no és al guió: mantenim el nostre standby
    const cur = S.live.qlNext ?? -1;
    if (i > cur && cur >= 0) for (const c of L.slice(cur, i)) S.live.qlabFired.add(c.id);   // els d'abans ja s'han disparat
    S.live.qlNext = i; S.live.qlPinned = true;
    updateQlBar(); redrawLiveCues();
  });
  // un cue de QLab ha canviat: si és el nostre standby i està en marxa, s'ha disparat des de QLab
  let ccT = 0;
  qlab.addEventListener('cuechange', () => {
    if (S.view !== 'live' || Date.now() - ccT < 250) return;
    ccT = Date.now();
    const c = qlStandby(); if (c) qlab.isRunning(qlab.cueNumberFor(c));
  });
  qlab.addEventListener('running', (e) => {
    const c = qlStandby();
    if (c && String(qlab.cueNumberFor(c)) === e.detail.number) { qlFired(c); flashGo(c); }
  });
  qlab.addEventListener('status', () => updateQlBar());
  qlab.addEventListener('senderror', (e) => { if (S.view === 'live') toast(`⚠ ${e.detail.address} no ha sortit: la tauleta no té xarxa cap a QLab.`, 5000, true); });
  window.addEventListener('keydown', (e) => {
    if (S.view !== 'live' || e.target.closest('input,textarea,select') || document.querySelector('dialog[open]')) return;
    if (e.repeat && ['ArrowRight', 'PageDown', 'ArrowDown', ' ', 'Enter', 'ArrowLeft', 'PageUp', 'ArrowUp', 'Backspace'].includes(e.key)) { e.preventDefault(); return; }   // pedal mantingut
    const spaceIsGo = e.key === ' ' && S.prefs.qlab.enabled && S.prefs.qlab.goEnabled;
    if (!spaceIsGo && ['ArrowRight', 'PageDown', 'ArrowDown', ' ', 'Enter'].includes(e.key)) { e.preventDefault(); book.turn(1, 'key'); }
    if (['ArrowLeft', 'PageUp', 'ArrowUp', 'Backspace'].includes(e.key)) { e.preventDefault(); book.turn(-1, 'key'); }
  });
}

function openFilter() {
  const box = $('#flt');
  const render = () => box.replaceChildren(...TYPE_KEYS.map((k) => {
    const on = S.prefs.visible.includes(k);
    const b = el('button', { class: on ? 'on' : '', style: on ? `background:${CUE_TYPES[k].color}` : '' }, `${k} · ${CUE_TYPES[k].name}`);
    b.onclick = () => {
      S.prefs.visible = on ? S.prefs.visible.filter((x) => x !== k) : [...S.prefs.visible, k];
      savePrefs(); render();
      if (S.view === 'live') { livePaint(); updateLiveFooter(); }
    };
    return b;
  }));
  render();
  $('#dlg-filter').showModal();
}

// ---------------- SINCRONITZACIÓ ----------------
let scanner = null, syncFlow = null;
function openSync() { renderDevices(); $('#dlg-sync').showModal(); }

function resetFlow() {
  if (scanner) { scanner.stop(); scanner = null; }
  syncFlow = null;
  $('#sy-flow').hidden = true; $('#sy-start').hidden = false;
  $('#sy-qr').hidden = true; $('#sy-video').hidden = true; $('#sy-paste').value = '';
}

async function hostFlow() {
  hub.name = S.prefs.deviceName || 'Principal';
  $('#sy-start').hidden = true; $('#sy-flow').hidden = false;
  $('#sy-step').textContent = 'Preparant la invitació…';
  try {
    const code = await hub.createInvite();
    syncFlow = { role: 'host', code };
    $('#sy-step').textContent = '1. A l’altre dispositiu: «Uneix-me» i escaneja aquest codi. 2. Després toca «Escaneja» aquí per llegir la seva resposta.';
    $('#sy-qr').innerHTML = qrSvg(code); $('#sy-qr').hidden = false;
    $('#sy-code').textContent = code;
    $('#sy-scan').textContent = 'Escaneja la resposta';
  } catch (e) { toast('Error: ' + e.message); resetFlow(); }
}

function joinFlow() {
  hub.name = S.prefs.deviceName || 'Seguidor';
  $('#sy-start').hidden = true; $('#sy-flow').hidden = false;
  syncFlow = { role: 'join' };
  $('#sy-step').textContent = 'Escaneja el codi que mostra el principal.';
  $('#sy-code').textContent = '';
  $('#sy-scan').textContent = 'Escaneja el codi';
  startScan();
}

async function handleCode(code) {
  try {
    if (syncFlow && syncFlow.role === 'host') {
      await hub.acceptAnswer(code);
      toast('Dispositiu afegit. Connectant…');
      resetFlow(); renderDevices();
    } else {
      const ans = await hub.answerInvite(code);
      $('#sy-step').textContent = 'Ara el principal ha d’escanejar aquest codi (botó «Escaneja la resposta»).';
      $('#sy-qr').innerHTML = qrSvg(ans); $('#sy-qr').hidden = false;
      $('#sy-code').textContent = ans;
      $('#sy-scan').hidden = true;
      syncFlow = { role: 'answered' };
    }
  } catch (e) { toast(e.message || String(e), 4000); }
}

async function startScan() {
  if (scanner) scanner.stop();
  const v = $('#sy-video');
  v.hidden = false; $('#sy-qr').hidden = true;
  scanner = new QrScanner(v, (code) => { v.hidden = true; scanner = null; handleCode(code); });
  try { await scanner.start(); } catch (e) { v.hidden = true; toast('No es pot obrir la càmera. Fes servir el codi en text.'); $('#sy-manual').open = true; }
}

function renderDevices() {
  const box = $('#sy-devs');
  const peers = [...hub.peers.values()];
  $('#sy-leave').hidden = hub.role === 'off';
  if (!peers.length) { box.replaceChildren(el('p', { class: 'hint' }, hub.role === 'off' ? 'Cap dispositiu connectat.' : 'Esperant dispositius…')); }
  else {
    const label = { open: 'Connectat', waiting: 'Esperant resposta', connecting: 'Connectant…', closed: 'Desconnectat', lost: 'Connexió perduda', error: 'Error' };
    box.replaceChildren(...peers.map((p) => el('div', { class: 'dev' },
      el('span', { class: 'dot', style: `background:${p.state === 'open' ? 'var(--ok)' : p.state === 'waiting' || p.state === 'connecting' ? 'var(--acc)' : 'var(--bad)'}` }),
      el('div', { class: 'n' }, el('div', {}, (p.isPrincipal ? 'Principal · ' : '') + (p.name || 'Dispositiu')), el('div', {}, (label[p.state] || p.state) + (p.page ? ` · pàg. ${p.page}` : '') + (p.following === false ? ' · navegant lliure' : ''))),
      hub.role === 'principal' ? el('button', { class: 'btn sm', onclick: () => hub.removePeer(p.id) }, 'Treu') : null)));
  }
  const n = hub.connectedCount;
  const b = $('#sync-count'); b.hidden = !n; b.textContent = n;
  if (S.view === 'live') updateLiveHeader();
}

function broadcastState() {
  if (hub.role === 'off' || !S.work) return;
  hub.broadcast({ type: 'state', hash: S.work.hash, title: S.work.title, page: S.view === 'live' ? pdfOf(S.page) : S.page, sheet: S.view === 'live' ? S.page : 0, following: S.live.following, live: S.view === 'live' });
}

// full on és el principal (si no tenim els mateixos salts, la busquem per la pàgina del PDF)
function remoteSheet(r = S.remote) {
  return r.sheet && r.sheet <= liveCount() && pdfOf(r.sheet) === r.page ? r.sheet : sheetOf(r.page);
}

function updateBanner() {
  const b = $('#lv-banner');
  if (hub.role !== 'follower' || !S.remote || S.view !== 'live') { b.hidden = true; return; }
  if (S.remote.hash !== S.work.hash) {
    b.hidden = false;
    b.replaceChildren(`El principal és a «${S.remote.title}», pàg. ${S.remote.page}.`, el('button', { class: 'btn sm', onclick: () => followRemote() }, 'Obre-ho'));
  } else if (!S.live.following) {
    b.hidden = false;
    b.replaceChildren(`Navegant lliure. El principal és a la pàg. ${S.remote.page}.`, el('button', { class: 'btn sm', onclick: () => { S.live.following = true; liveGo(remoteSheet(), 'sync'); updateBanner(); updateLiveHeader(); broadcastState(); } }, 'Torna a seguir'));
  } else b.hidden = true;
}

async function followRemote() {
  const w = S.works.find((x) => x.hash === S.remote.hash);
  if (!w) { toast('Rebent el guió del principal…'); hub.broadcast({ type: 'need', hash: S.remote.hash }); return; }
  await openWork(w.id, 'live', S.remote.page);
}

hub.addEventListener('peers', renderDevices);
hub.addEventListener('open', (e) => {
  const peer = e.detail;
  hub.send(peer, { type: 'hello', name: hub.name });
  broadcastState();
  toast(`Connectat amb ${peer.name || 'el dispositiu'}`);
  if ($('#dlg-sync').open && syncFlow && syncFlow.role === 'answered') resetFlow();
});
hub.addEventListener('message', async (e) => {
  const { peer, msg } = e.detail;
  if (msg.type === 'state' && hub.role === 'follower' && peer.isPrincipal) {
    S.remote = { hash: msg.hash, page: msg.page, sheet: msg.sheet, title: msg.title };
    const have = S.works.find((w) => w.hash === msg.hash) || (await db.all('works')).find((w) => w.hash === msg.hash);
    if (!have && !S._asked) { S._asked = msg.hash; hub.send(peer, { type: 'need', hash: msg.hash }); toast('Rebent el guió del principal…'); }
    if (S.view === 'live' && S.work && S.work.hash === msg.hash && S.live.following) { const t = remoteSheet(); if (t !== S.page) liveGo(t, 'sync'); }
    updateBanner();
  }
  if (msg.type === 'need' && hub.role === 'principal') sendWorkTo(peer, msg.hash);
  if (msg.type === 'cues') applyRemoteCues(msg);
  if (msg.type === 'texts') {
    const w = (await db.all('works')).find((x) => x.hash === msg.hash);
    if (!w) { (S.pendingTexts[msg.hash] ||= []).push(msg); return; }
    for (const [n, lines] of Object.entries(msg.texts)) await db.put('texts', `${w.id}:${n}`, lines);
    w.textPages = Object.keys(await db.getPrefix('texts', w.id + ':')).length;
    w.textsFromPeer = true;
    await patchWork(w.id, { textPages: w.textPages, textsFromPeer: true });
    if (S.work && S.work.id === w.id) { Object.assign(S.texts, msg.texts); S.work.textPages = w.textPages; }
    if (S.view === 'lib') loadWorks();
  }
});
hub.addEventListener('file', async (e) => {
  const { meta, blob } = e.detail;
  const w = await importPdf(new File([blob], (meta.title || 'guio') + '.pdf', { type: 'application/pdf' }), { title: meta.title, cues: meta.cues, textsFollow: true });
  S._asked = null;
  if (w) {
    for (const m of S.pendingTexts[w.hash] || []) hub.dispatchEvent(new CustomEvent('message', { detail: { peer: e.detail.peer, msg: m } }));
    delete S.pendingTexts[w.hash];
    setTimeout(runOcr, 20000);
  }
  if (w) { toast(`Guió rebut: ${w.title}`); if (S.remote && S.remote.hash === w.hash && S.view !== 'edit') openWork(w.id, 'live', S.remote.page); }
});

async function sendWorkTo(peer, hash) {
  const w = (await db.all('works')).find((x) => x.hash === hash);
  if (!w) return;
  const bytes = await getPdfBytes(w.id);
  await hub.sendFile(peer, { hash: w.hash, title: w.title, cues: w.cues }, bytes);
  const all = await db.getPrefix('texts', w.id + ':');
  let batch = {}, count = 0;
  for (const [k, v] of Object.entries(all)) {
    batch[k.split(':')[1]] = v; count++;
    if (count % 8 === 0) { hub.send(peer, { type: 'texts', hash, texts: batch }); batch = {}; }
  }
  if (Object.keys(batch).length) hub.send(peer, { type: 'texts', hash, texts: batch });
}

async function applyRemoteCues(msg) {
  const w = S.work && S.work.hash === msg.hash ? S.work : (await db.all('works')).find((x) => x.hash === msg.hash);
  if (!w) return;
  if (w.updatedAt && msg.at && w.updatedAt > msg.at) return;
  w.cues = msg.cues; w.updatedAt = msg.at || Date.now();
  await db.put('works', w.id, w);
  if (S.work && S.work.id === w.id) {
    S.work = w;
    if (S.view === 'edit') { if (!w.cues.find((c) => c.id === S.edit.selected)) closeCueEditor(); else decorateEdit(editSheet, S.page); }
    if (S.view === 'live') {
      if (jumpsKey(w) !== S.live.jumpsKey) {
        // han canviat els salts: nou ordre de lectura
        const p = pdfOf(S.page); buildSheets(); S.page = sheetOf(p); book.showPage(S.page);
        if (S.live.mode === 'auto') setMode('auto', true);
      } else if (S.live.follower) {
        // un cue nou (o mogut) que ja queda enrere no s'ha de disparar ara
        const at = Math.max(S.live.follower.pos, S.live.vpos ?? -1);
        for (const a of liveAnchors(w)) if (a.idx <= at) S.live.fired.add(a.cue.id);
      }
      livePaint(); updateLiveFooter();
    }
  }
}

function bindSyncUi() {
  $('#btn-sync').onclick = () => openSync();
  $('#sy-host').onclick = () => hostFlow();
  $('#sy-join').onclick = () => joinFlow();
  $('#sy-scan').onclick = () => startScan();
  $('#sy-cancel').onclick = () => { if (syncFlow && syncFlow.role === 'host') { for (const p of hub.peers.values()) if (p.state === 'waiting') hub.removePeer(p.id); } resetFlow(); $('#sy-scan').hidden = false; };
  $('#sy-paste-ok').onclick = () => { const c = $('#sy-paste').value.trim(); if (c) handleCode(c); };
  $('#sy-leave').onclick = () => { if (confirm('Sortir de la sessió de sincronització?')) { hub.leave(); S.remote = null; resetFlow(); updateBanner(); } };
  $('#dlg-sync').addEventListener('close', () => { if (scanner) { scanner.stop(); scanner = null; } });
}

// ---------------- CONFIGURACIÓ ----------------
function setTab(t) {
  S.setTab = t;
  document.querySelectorAll('#set-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
  document.querySelectorAll('#dlg-settings [data-tab]').forEach((c) => { c.style.display = c.dataset.tab === t ? '' : 'none'; });
  $('#dlg-settings .dlg-b').scrollTop = 0;
}
async function openSettings() {
  const p = S.prefs;
  $('#st-name').value = p.deviceName;
  $('#st-engine').value = p.engine; $('#st-tol').value = p.tolerance;
  $('#st-autoturn').checked = p.autoTurn; $('#st-turnearly').value = p.turnEarly ?? 5; $('#st-predict').checked = p.predict !== false; $('#st-fallback').checked = p.autoFallback;
  $('#st-lost').value = p.lostSecs; $('#st-standby').value = p.standbyWords;
  await refreshMics();
  refreshModel();
  whisperUi();
  batteryUi();
  $('#st-sync-state').textContent = hub.role === 'off' ? 'Desactivada' : hub.role === 'principal' ? `Principal · ${hub.connectedCount} connectats` : `Seguint un altre dispositiu${hub.connectedCount ? '' : ' (desconnectat)'}`;
  const q = p.qlab;
  const nat = isNative();
  $('#ql-on').checked = q.enabled; $('#ql-host').value = q.host; $('#ql-port').value = nat ? q.udpPort : q.port; $('#ql-secure').checked = q.secure;
  $('#ql-secure').closest('.row').hidden = nat;
  $('#ql-host-l').textContent = nat ? 'IP del Mac de QLab' : 'IP del Mac (pont)';
  $('#ql-port-l').textContent = nat ? 'Port OSC de QLab (UDP)' : 'Port del pont';
  $('#ql-bridge-note').hidden = nat;
  $('#ql-native-note').hidden = !nat;
  $('#st-offline-row').hidden = !nat;
  $('#st-volkeys-row').hidden = !nat;
  $('#st-volkeys').checked = !!p.volumeKeys;
  $('#st-vocab').checked = p.vocabLimit !== false;
  $('#st-noise').checked = p.noiseFilter !== false;
  $('#st-denoise').checked = !!p.denoise;
  $('#st-gain').checked = p.autoGain !== false;
  engineRows();
  $('#st-offline').checked = !!p.preferOffline;
  $('#st-engine').options[0].textContent = nat ? 'Android / Google (millor amb internet)' : 'Google (cal internet)';
  $('#ql-pass').value = q.passcode; $('#ql-auto').checked = q.fireOnAuto; $('#ql-go-on').checked = !!q.goEnabled; qlOptHints();
  $('#ql-body').hidden = !q.enabled;
  const grid = $('#ql-types');
  grid.replaceChildren();
  for (const k of TYPE_KEYS) {
    if (CUE_TYPES[k].jump) continue;
    const t = (q.types[k] ||= { on: false, tpl: '{n}' });
    const cb = el('input', { type: 'checkbox' }); cb.checked = t.on;
    cb.onchange = () => { t.on = cb.checked; saveQlab(); };
    grid.append(el('label', {}, el('span', { class: 'sw-type', style: `background:${CUE_TYPES[k].color}` }, k), el('span', { class: 'nm' }, CUE_TYPES[k].name), el('span', { class: 'sw' }, cb, el('i'))));
  }
  qlabStatusUi();
  $('#st-upd-go').hidden = !(updateInfo && updateInfo.available);
  settingsUpdateUi(false);
  setTab(S.setTab || 'veu');
  $('#dlg-settings').showModal();
}

// el text de sota cada interruptor diu què passa ara mateix
function qlOptHints() {
  const q = S.prefs.qlab;
  $('#ql-go-h').replaceChildren(el('b', {}, q.goEnabled ? 'Activat: ' : 'Desactivat: '), q.goEnabled ? 'pots disparar a mà amb els botons GO i Panic de l’app (o la barra d’espai).' : 'els botons GO i Panic surten en gris; només dispares des de QLab.');
  $('#ql-auto-h').replaceChildren(el('b', {}, q.fireOnAuto ? 'Activat: ' : 'Desactivat: '), q.fireOnAuto ? 'en mode Automàtic, l’app dispara sola cada cue quan l’actor hi arriba.' : 'l’app no dispara mai sola.');
}

function saveQlab() { savePrefs(); qlab.configure(S.prefs.qlab); if (S.live) S.live.qlNext = -1; if (S.view === 'live') { updateQlBar(); redrawLiveCues(); } }

async function refreshMics() {
  const sel = $('#st-mic');
  if (useWhisper()) {
    const list = nativeInputs();
    sel.replaceChildren(el('option', { value: '' }, 'Micròfon del dispositiu (per defecte)'), ...list.filter((d) => !d.builtin).map((d) => el('option', { value: String(d.id) }, d.name)));
    const id = nativeMicId();
    // triada però ara desendollada: que es vegi, i que no es perdi l'elecció
    if (!id && S.prefs.nativeMic) sel.append(el('option', { value: S.prefs.nativeMic }, `${S.prefs.nativeMicName || 'Entrada triada'} (no connectada)`));
    sel.value = id || S.prefs.nativeMic || '';
    return;
  }
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    sel.replaceChildren(el('option', { value: '' }, 'Micròfon del dispositiu (per defecte)'), ...devs.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => el('option', { value: d.deviceId }, d.label || `Entrada ${i + 1}`)));
    sel.value = S.prefs.micId;
    if (sel.value !== S.prefs.micId) sel.value = '';
  } catch (e) { /* res */ }
}

let meterStream = null;
async function micTest() {
  if (meterStream) { meterStream.getTracks().forEach((t) => t.stop()); meterStream = null; $('#st-mic-test').textContent = 'Prova el nivell'; $('#st-meter').style.width = '0'; return; }
  try {
    const audio = { echoCancellation: false, noiseSuppression: false };
    if (S.prefs.micId) audio.deviceId = { exact: S.prefs.micId };
    meterStream = await navigator.mediaDevices.getUserMedia({ audio });
    await refreshMics();
    const ctx = new AudioContext(); const an = ctx.createAnalyser(); an.fftSize = 1024;
    ctx.createMediaStreamSource(meterStream).connect(an);
    const buf = new Float32Array(an.fftSize);
    $('#st-mic-test').textContent = 'Atura la prova';
    const loop = () => {
      if (!meterStream) { ctx.close(); return; }
      an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v;
      $('#st-meter').style.width = Math.min(100, Math.sqrt(s / buf.length) * 400) + '%';
      requestAnimationFrame(loop);
    };
    loop();
  } catch (e) { toast('No es pot obrir el micròfon: ' + e.message); }
}

let testEngine = null;
async function speechTest() {
  const out = $('#st-sr-out'), btn = $('#st-sr-test');
  if (testEngine) { testEngine.stop(); testEngine = null; btn.textContent = 'Prova el reconeixement'; return; }
  if (S.live.mode === 'auto') { toast('Atura primer el mode automàtic'); return; }
  out.hidden = false; out.textContent = 'Iniciant…';
  btn.textContent = 'Atura la prova';
  const onWords = (w, raw) => {
    let speed = '';
    const k = testEngine && testEngine.slowness ? testEngine.slowness() : 0;
    if (k) speed = k < 0.5 ? '\n⚡ Rapidesa: va sobrat' : k < 0.9 ? '\n⚡ Rapidesa: correcte' : '\n⚠ Rapidesa: aquest dispositiu va massa just per a aquest model';
    out.textContent = '✓ Sentit: ' + raw + speed;
  };
  const onStatus = (st, msg) => {
    if (st === 'listening' && !out.textContent.startsWith('✓')) out.textContent = 'Escoltant… parla en català a prop del dispositiu.';
    if (st === 'error' || st === 'warn' || st === 'loading') out.textContent = (st === 'loading' ? '' : '⚠ ') + msg;
    if (st === 'info' && !out.textContent.startsWith('✓')) {
      const why = { 6: 'no ha detectat veu', 7: 'ha sentit so però no ha entès paraules', 11: 'el servei de veu s’ha desconnectat' }[msg] || 'codi ' + msg;
      out.textContent = `Escoltant… (darrer intent: ${why}). Parla en català a prop del dispositiu.`;
    }
  };
  if (useWhisper()) {
    const st = whisperStatus();
    if (!st || !st.ready) { out.textContent = '⚠ Falta descarregar el model de veu (aquí sota).'; btn.textContent = 'Prova el reconeixement'; return; }
    testEngine = new WhisperEngine(onWords, onStatus, (v) => { $('#st-meter').style.width = Math.round(v * 100) + '%'; });
    testEngine.start(nativeMicId(), !!S.prefs.denoise, S.prefs.autoGain !== false, S.prefs.voiceModel);
  } else if (S.prefs.engine === 'vosk') {
    if (!(await hasModel())) { out.textContent = '⚠ Falta el model de català de Vosk.'; btn.textContent = 'Prova el reconeixement'; return; }
    testEngine = new VoskEngine(onWords, onStatus, (v) => { $('#st-meter').style.width = Math.round(v * 100) + '%'; });
    testEngine.start(S.prefs.micId);
  } else if (hasNativeSpeech()) {
    testEngine = new NativeSpeechEngine(onWords, onStatus, (v) => { $('#st-meter').style.width = Math.round(v * 100) + '%'; });
    testEngine.start(S.prefs.preferOffline);
  } else {
    testEngine = new WebSpeechEngine(onWords, onStatus);
    testEngine.start();
  }
}

function batteryStatus() { try { return JSON.parse(window.RegidorNative.batteryStatus()); } catch (e) { return null; } }
const isXiaomi = (b) => /xiaomi|redmi|poco/.test(b || '');
function batteryUi() {
  const st = window.RegidorNative && window.RegidorNative.batteryStatus ? batteryStatus() : null;
  $('#st-bat-card').hidden = !st;
  if (!st) return;
  $('#st-bat').textContent = st.free ? '✓ Sense restriccions d’Android' : '⚠ Android pot aturar l’app per estalviar bateria';
  $('#st-bat-req').hidden = !!st.free;
  $('#st-bat-oem-row').hidden = $('#st-otg').hidden = !isXiaomi(st.brand);
  $('#st-bat-save-row').hidden = !st.save;
  $('#st-keepmic').checked = !!S.prefs.keepMic; $('#st-keepmic-row').hidden = !(useWhisper() && window.RegidorNative.micGuard);
  micLogUi();
}

// només les opcions que valen per al motor triat
function engineRows() {
  const wh = useWhisper();
  $('#st-denoise-row').hidden = !wh; $('#st-gain-row').hidden = !wh;
  $('#st-vocab-row').hidden = S.prefs.engine !== 'vosk';
  $('#st-noise-row').hidden = wh || S.prefs.engine === 'google';
}

function whisperUi() {
  const card = $('#st-wh-card');
  const avail = hasWhisper();
  $('#st-eng-whisper').hidden = !avail;
  card.hidden = !avail;
  $('#st-vosk-card').hidden = avail && S.prefs.engine !== 'vosk';
  if (!avail) return;
  const st = whisperStatus() || {};
  const now = voiceModelNow(st);
  $('#st-wh').textContent = st.downloading ? 'Descarregant…' : st.aina ? '✓ AINA instal·lat' : st.whisper ? 'Ara fa servir Whisper: l’AINA encara no està descarregat' : 'No descarregat';
  $('#st-wh-dl').hidden = !!st.aina || !!st.downloading;
  $('#st-wh-del').hidden = !st.aina;
  $('#st-wh-bar').hidden = !st.downloading;
  // Whisper: només si ja el tenies (es pot triar o esborrar per recuperar espai)
  $('#st-wh-old').hidden = !st.whisper;
  $('#st-wh-use').hidden = !(st.aina && st.whisper);
  document.querySelectorAll('#st-wh-use button').forEach((b) => b.classList.toggle('on', b.dataset.m === now));
  const ok = st.ramMB >= 3500 && st.cores >= 6;
  $('#st-wh-dev').textContent = st.model ? `Aquest dispositiu: ${st.model}, ${Math.round(st.ramMB / 1024)} GB RAM, ${st.cores} nuclis${ok ? '' : ' · pot anar just'}.` : '';
}
function downloadAina() {
  const st = whisperStatus();
  if (!st || st.downloading || st.aina) return;
  $('#st-wh').textContent = 'Començant la descàrrega…';
  $('#st-wh-bar').hidden = false; $('#st-wh-dl').hidden = true;
  window.RegidorNative.whisperDownload(AINA_MODEL_URL, 'aina', WHISPER_MODEL_URL + 'silero_vad.onnx');
  modelBanner(0);
}
// a la biblioteca: el model nou encara no hi és
function modelBanner(pct) {
  const b = $('#model-banner'); if (!b) return;
  const st = hasWhisper() ? whisperStatus() : null;
  if (!st || st.aina || S.prefs.engine !== 'whisper') { b.hidden = true; return; }
  const going = st.downloading || pct != null;
  if (going && b.dataset.go === '1') { if (pct != null) b.querySelector('button').textContent = `${pct} %`; return; }
  b.hidden = false; b.dataset.go = going ? '1' : '';
  const bt = el('button', { class: 'btn pri sm', onclick: () => downloadAina() }, going ? `${pct || 0} %` : 'Descarrega (142 MB)');
  bt.disabled = !!going;
  b.replaceChildren(el('div', { style: 'flex:1;min-width:0' }, el('b', {}, 'Model de veu nou, fet per al català'), el('div', { class: 'hint', style: 'color:#CFE3FF' }, 'Entén molt millor els actors i va més de pressa. Cal descarregar-lo un sol cop, amb Wi-Fi.')), bt);
}
window.__regidorWhisperDl = (v) => {
  const [k, a, b] = String(v).split(':');
  if (k === 'progress') {
    const pct = Math.min(100, Math.round((100 * +a) / (+b || 1)));
    $('#st-wh').textContent = `Descarregant… ${pct}% (${Math.round(+a / 1048576)} MB)`;
    $('#st-wh-bar').hidden = false; $('#st-wh-bar').firstElementChild.style.width = pct + '%'; $('#st-wh-dl').hidden = true;
    modelBanner(pct);
  } else if (k === 'done') { toast('Model de veu descarregat ✓ El mode automàtic ja funciona sense internet.', 5000); whisperUi(); modelBanner(); }
  else if (k === 'deleted') { toast('Model esborrat'); whisperUi(); }
  else if (k === 'error') { toast('No s’ha pogut descarregar el model: ' + String(v).slice(6), 6000); whisperUi(); modelBanner(); }
};

async function refreshModel() {
  const user = await hasUserModel(), inc = await hasBundledModel();
  $('#st-model').textContent = user ? '✓ Model de català carregat' : inc ? '✓ Model de català inclòs a l’app' : 'No instal·lat';
  $('#st-model-del').hidden = !user;
}

function qlabStatusUi() {
  const m = { off: 'Desactivat', connecting: 'Connectant amb el pont…', connected: isNative() ? 'A punt (UDP directe) ✓' : 'Connectat amb el pont ✓', disconnected: 'Desconnectat (reintentant)', error: 'No es pot connectar' };
  $('#ql-status').textContent = m[qlab.status] || qlab.status;
  $('#ql-log').replaceChildren(...qlab.log.slice(0, 8).map((l) => el('div', {}, `${l.t.toLocaleTimeString()}  ${l.address}`)));
  if (S.view === 'live') updateLiveHeader();
}

function bindSettingsUi() {
  $('#btn-settings').onclick = () => openSettings();
  $('#set-tabs').onclick = (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.t); };
  const P = S.prefs;
  $('#st-name').oninput = (e) => { S.prefs.deviceName = e.target.value.trim(); hub.name = S.prefs.deviceName || hub.name; savePrefs(); };
  $('#st-engine').onchange = (e) => { S.prefs.engine = e.target.value; savePrefs(); refreshMics(); whisperUi(); engineRows(); micGuard(); };
  $('#st-sync-open').onclick = () => { $('#dlg-settings').close(); openSync(); };
  $('#st-bat-req').onclick = () => { window.RegidorNative.requestBatteryFree(); setTimeout(batteryUi, 1500); };
  $('#st-bat-save').onclick = () => { try { window.RegidorNative.openBatterySaver(); } catch (e) { /* res */ } };
  $('#st-keepmic').onchange = (e) => { S.prefs.keepMic = e.target.checked; savePrefs(); micGuard(); };
  $('#lv-mic').onclick = onMicPill;
  $('#st-log').ontoggle = micLogUi;
  $('#st-log-copy').onclick = async () => { try { await navigator.clipboard.writeText(micLines().join('\n')); toast('Registre copiat'); } catch (e) { toast('No s’ha pogut copiar'); } };
  $('#st-log-clear').onclick = () => { clearMicLog(); micLogUi(); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { checkBattery(); micUi(); if ($('#dlg-settings').open) batteryUi(); } });
  micGuard();
  $('#st-bat-oem').onclick = () => window.RegidorNative.openOemBattery();
  $('#st-wh-dl').onclick = () => downloadAina();
  $('#st-wh-del').onclick = () => { if (confirm('Esborrar el model de veu AINA? (es pot tornar a descarregar)')) window.RegidorNative.whisperDelete('aina'); };
  $('#st-wh-delold').onclick = () => { if (confirm('Esborrar el model Whisper (375 MB)? L’AINA el substitueix.')) window.RegidorNative.whisperDelete('whisper'); };
  $('#st-wh-use').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; S.prefs.voiceModel = b.dataset.m; savePrefs(); whisperUi(); };
  $('#st-tol').onchange = (e) => { S.prefs.tolerance = e.target.value; savePrefs(); if (S.live.follower) S.live.follower.setTolerance(e.target.value); };
  $('#st-autoturn').onchange = (e) => { S.prefs.autoTurn = e.target.checked; savePrefs(); };
  $('#st-turnearly').onchange = (e) => { S.prefs.turnEarly = Math.max(0, Math.min(40, +e.target.value || 0)); savePrefs(); };
  $('#st-predict').onchange = (e) => { S.prefs.predict = e.target.checked; savePrefs(); };
  $('#st-fallback').onchange = (e) => { S.prefs.autoFallback = e.target.checked; savePrefs(); };
  $('#st-lost').onchange = (e) => { S.prefs.lostSecs = Math.max(3, +e.target.value || 8); savePrefs(); };
  $('#st-standby').onchange = (e) => { S.prefs.standbyWords = Math.max(3, +e.target.value || 12); savePrefs(); };
  $('#st-mic').onchange = (e) => { if (useWhisper()) { S.prefs.nativeMic = e.target.value; const d = nativeInputs().find((x) => String(x.id) === e.target.value); S.prefs.nativeMicName = d ? micBase(d.name) : ''; } else S.prefs.micId = e.target.value; savePrefs(); if (meterStream) { micTest(); micTest(); } };
  $('#st-mic-test').onclick = () => micTest();
  $('#st-mic-refresh').onclick = async () => { try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); } catch (e) { /* res */ } refreshMics(); };
  $('#st-model-file').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      $('#st-model').textContent = 'Important…';
      const n = await importModel(f, (m) => { $('#st-model').textContent = m; });
      toast(`Model instal·lat (${(n / 1048576).toFixed(0)} MB)`);
    } catch (er) { toast('No s’ha pogut importar: ' + er.message, 5000); }
    e.target.value = '';
    refreshModel();
  };
  $('#st-model-del').onclick = async () => { if (confirm('Esborrar el model de català?')) { await deleteModel(); refreshModel(); } };
  $('#ql-on').onchange = (e) => { S.prefs.qlab.enabled = e.target.checked; $('#ql-body').hidden = !e.target.checked; saveQlab(); };
  $('#ql-host').onchange = (e) => { S.prefs.qlab.host = e.target.value.trim(); saveQlab(); };
  $('#ql-port').onchange = (e) => { if (isNative()) S.prefs.qlab.udpPort = +e.target.value || 53000; else S.prefs.qlab.port = +e.target.value || 53535; saveQlab(); };
  $('#st-offline').onchange = (e) => { S.prefs.preferOffline = e.target.checked; savePrefs(); };
  $('#st-noise').onchange = (e) => { S.prefs.noiseFilter = e.target.checked; savePrefs(); };
  // el canvi s'aplica en reiniciar l'escolta (al live, es reinicia sola)
  $('#st-denoise').onchange = (e) => { S.prefs.denoise = e.target.checked; savePrefs(); if (S.view === 'live' && engine instanceof WhisperEngine) { engine.stop(); engine = null; startEngine(); } };
  $('#st-gain').onchange = (e) => { S.prefs.autoGain = e.target.checked; savePrefs(); if (S.view === 'live' && engine instanceof WhisperEngine) { engine.stop(); engine = null; startEngine(); } };
  $('#st-vocab').onchange = (e) => { S.prefs.vocabLimit = e.target.checked; savePrefs(); };
  $('#st-volkeys').onchange = (e) => { S.prefs.volumeKeys = e.target.checked; savePrefs(); };
  $('#ql-secure').onchange = (e) => { S.prefs.qlab.secure = e.target.checked; saveQlab(); };
  $('#ql-pass').onchange = (e) => { S.prefs.qlab.passcode = e.target.value; saveQlab(); };
  $('#ql-auto').onchange = (e) => { S.prefs.qlab.fireOnAuto = e.target.checked; saveQlab(); qlOptHints(); if (S.view === 'live') updateLiveHeader(); };
  $('#ql-go-on').onchange = (e) => { S.prefs.qlab.goEnabled = e.target.checked; saveQlab(); qlOptHints(); updateQlBar(); };
  $('#st-filter').onclick = () => openFilter();
  $('#st-upd-check').onclick = () => settingsUpdateUi(true);
  $('#st-upd-go').onclick = () => { $('#dlg-settings').close(); doUpdate(); };
  $('#st-sr-test').onclick = () => speechTest();
  $('#ql-test').onclick = () => { if (qlab.test()) toast('Missatge de prova enviat a QLab'); else toast('El pont no està connectat'); };
  $('#dlg-settings').addEventListener('close', () => { if (meterStream) micTest(); if (testEngine) speechTest(); });
  qlab.addEventListener('status', qlabStatusUi);
  qlab.addEventListener('sent', qlabStatusUi);
  qlab.addEventListener('reply', (e) => { if (/^\/reply\/version/.test(e.detail.address)) toast('QLab respon ✓'); });
  void P;
}

// ---------------- ACTUALITZACIONS ----------------
async function autoCheckUpdate(force = false) {
  if (!window.RegidorNative || !window.RegidorNative.downloadUpdate) return null;
  const last = await db.getPref('updCheck', 0);
  if (!force && Date.now() - last < 3 * 3600 * 1000 && !updateInfo) return null;
  try {
    const u = await checkUpdate();
    await db.setPref('updCheck', Date.now());
    updateInfo = u;
    renderUpdateBanner();
    return u;
  } catch (e) { return { error: 'Sense connexió' }; }
}

function renderUpdateBanner() {
  const b = $('#upd-banner');
  if (!b) return;
  const u = updateInfo;
  if (!u || !u.available) { b.hidden = true; return; }
  b.hidden = false;
  b.replaceChildren(
    el('div', { style: 'flex:1;min-width:0' }, el('b', {}, `Nova versió ${u.name}`), el('div', { class: 'hint', style: 'color:#CFE3FF' }, (u.notes || '').split('\n')[0].slice(0, 120))),
    el('button', { class: 'btn pri sm', id: 'upd-go', onclick: () => doUpdate() }, 'Actualitza'));
}

function doUpdate() {
  const u = updateInfo;
  if (!u || !u.url) return;
  if (S.view === 'live') { toast('Acaba la funció abans d’actualitzar.'); return; }
  const btn = $('#upd-go');
  if (btn) { btn.disabled = true; btn.textContent = 'Descarregant…'; }
  startDownload(u.url, (type, val) => {
    const b2 = $('#upd-go');
    if (type === 'progress' && b2) b2.textContent = `Descarregant ${val} %`;
    if (type === 'downloaded' && b2) b2.textContent = 'Instal·lant…';
    if (type === 'perm') { toast('Permet «Instal·lar aplicacions desconegudes» per a Regidor i torna a l’app: la instal·lació continuarà sola.', 7000); if (b2) b2.textContent = 'Esperant permís…'; }
    if (type === 'installing' && b2) { b2.disabled = false; b2.textContent = 'Actualitza'; }
    if (type === 'error') { toast('No s’ha pogut actualitzar: ' + val, 6000); if (b2) { b2.disabled = false; b2.textContent = 'Torna-ho a provar'; } }
  });
}

async function settingsUpdateUi(force) {
  const box = $('#st-upd');
  const info = appInfo();
  if (!info) { $('#st-upd-card').hidden = true; return; }
  $('#st-upd-card').hidden = false;
  box.textContent = `Versió instal·lada: ${info.versionName}` + (force ? ' · comprovant…' : '');
  if (!force) return;
  const u = await autoCheckUpdate(true);
  if (!u || u.error) box.textContent = `Versió instal·lada: ${info.versionName} · ${u ? u.error : 'no s’ha pogut comprovar'}`;
  else if (u.available) { box.textContent = `Versió instal·lada: ${info.versionName} · hi ha la ${u.name}`; $('#st-upd-go').hidden = false; }
  else box.textContent = `Versió instal·lada: ${info.versionName} · és la més nova ✓`;
}

// ---------------- inici ----------------
async function init() {
  const saved = await db.getPref('prefs', {});
  S.prefs = { ...structuredClone(PREF_DEFAULTS), ...saved, qlab: { ...structuredClone(QLAB_DEFAULTS), ...(saved.qlab || {}), types: { ...structuredClone(QLAB_DEFAULTS.types), ...((saved.qlab || {}).types || {}) } } };
  if (!saved.engine && (await hasBundledModel())) { S.prefs.engine = 'vosk'; savePrefs(); }
  // 1.5: l'automàtic ja no surt sol cap a manual (millor per a pauses llargues)
  if (!saved.m15) { S.prefs.autoFallback = false; S.prefs.lostSecs = Math.max(12, S.prefs.lostSecs || 12); S.prefs.m15 = true; savePrefs(); }
  // 1.10: demanem una vegada que Android no restringeixi la bateria (diàleg del sistema: només cal tocar «Permet»)
  if (!saved.batteryAsked && window.RegidorNative && window.RegidorNative.batteryStatus) {
    S.prefs.batteryAsked = true; savePrefs();
    const st = batteryStatus();
    if (st && !st.free) setTimeout(() => {
      toast('Toca «Permet» perquè Android no aturi Regidor durant les funcions' + (isXiaomi(st.brand) ? '. A Xiaomi, després tria també «Sense restriccions» (Configuració › Bateria).' : '.'), 8000);
      window.RegidorNative.requestBatteryFree();
    }, 1500);
  }
  // 1.20: etiquetes d'acció (teló, mitja part...): visibles i, per defecte, sense tocar QLab
  if (!saved.m25) { if (!S.prefs.visible.includes('MIC')) S.prefs.visible.push('MIC'); S.prefs.qlab.types.MIC ||= { on: false, tpl: '{n}' }; S.prefs.m25 = true; savePrefs(); }
  if (!saved.m24) { if (!S.prefs.visible.includes('SALT')) S.prefs.visible.push('SALT'); S.prefs.m24 = true; savePrefs(); }
  if (!saved.m23) { if (!S.prefs.visible.includes('ACC')) S.prefs.visible.push('ACC'); S.prefs.qlab.types.ACC ||= { on: false, tpl: '{n}' }; S.prefs.m23 = true; savePrefs(); }
  // 1.17: el número del sticker és el número de cue de QLab (sense plantilles)
  if (!saved.m22) { for (const k of Object.keys(S.prefs.qlab.types)) S.prefs.qlab.types[k].tpl = '{n}'; S.prefs.m22 = true; savePrefs(); }
  // 1.14: QLab sense «armar»: GO/Panic i dispar automàtic són opcions de Configuració; comencem desactivats
  if (!saved.m21) { S.prefs.qlab.goEnabled = false; S.prefs.qlab.fireOnAuto = false; S.prefs.m21 = true; savePrefs(); }
  // 1.8: Whisper és el motor per defecte a l'app Android
  if (!saved.m18) { if (hasWhisper()) S.prefs.engine = 'whisper'; S.prefs.m18 = true; savePrefs(); }
  hub.name = S.prefs.deviceName || 'Dispositiu';
  qlab.configure(S.prefs.qlab);
  document.querySelectorAll('dialog [data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
  $('#file-pdf').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    toast('Important el guió…', 8000);
    const w = await importAny(f);
    if (w) toast(w.kind === 'scan' ? 'Guió escanejat: llegint el text en segon pla (OCR).' : 'Guió importat.');
  };
  $('#lib-sort').onclick = () => { S.reorder = !S.reorder; renderLib(); };
  bindEditUi(); bindLiveUi(); bindSyncUi(); bindSettingsUi(); bindChecklistUi();
  await loadWorks();
  runOcr();
  requestWake();
  setTimeout(() => { if (S.view !== 'live') autoCheckUpdate(); }, 4000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.view === 'lib') autoCheckUpdate(); });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    if (window.RegidorNative) {
      // a l'APK els fitxers ja són dins l'app: sense service worker (podria servir la versió anterior després d'actualitzar)
      navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});
      if (window.caches) caches.keys().then((ks) => ks.filter((k) => k.startsWith('regidor-v')).forEach((k) => caches.delete(k))).catch(() => {});
    } else navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* res */ }
  window.__regidorBack = () => {
    const dlg = document.querySelector('dialog[open]');
    if (dlg) { dlg.close(); return true; }
    if (S.view === 'live') {
      if (S.live.hidden) setHidden(false); else toast('Per sortir del directe, toca «Surt».');
      return true;
    }
    if (S.view === 'edit') { show('lib'); loadWorks(); return true; }
    return false;
  };
  window.__regidorIncoming = async (name) => {
    try {
      const r = await fetch('__incoming.pdf');
      if (!r.ok) return;
      const blob = await r.blob();
      if (window.RegidorNative) window.RegidorNative.clearIncoming();
      toast('Important el guió…', 8000);
      const w = await importAny(new File([blob], name || 'guio.pdf', { type: 'application/pdf' }));
      if (w) toast('Guió importat: ' + w.title);
    } catch (e) { toast('No s’ha pogut obrir el PDF'); }
  };
  if (window.RegidorNative) { const n = window.RegidorNative.pendingIncoming(); if (n) window.__regidorIncoming(n); }
  window.__regidor = { S, hub, qlab, book: () => book, importPdf, openWork, liveGo, onHeard, updateQlBar, redrawLiveCues, saveWork, flushSave, patchWork };
}

init();
