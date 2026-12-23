// Vigilància del micro: què s'ha endollat o desendollat, per on entra el so i un registre per saber què ha passat
const KEY = 'regidor-mic-log', MAX = 200;

export function micLog() { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch (e) { return []; } }
export function clearMicLog() { try { localStorage.removeItem(KEY); } catch (e) { /* res */ } }
export function logMic(k, x, bat) {
  const L = micLog(), r = { t: Date.now(), k, x: x || '' };
  if (bat) { r.b = bat.level; r.s = bat.save ? 1 : 0; r.p = bat.plugged ? 1 : 0; }
  L.push(r);
  try { localStorage.setItem(KEY, JSON.stringify(L.slice(-MAX))); } catch (e) { /* res */ }
}

const TXT = {
  live: 'Comença el directe', out: '✗ USB desconnectat', in: '✓ USB connectat', ext: 'Escoltant pel micro extern', int: 'Escoltant pel micro de la tauleta',
  mute: '✗ El micro no envia so', sound: '✓ Torna a arribar so', dead: '✗ La lectura del micro ha fallat', reopen: '✓ Micro reobert', stall: 'Motor de veu reiniciat (no responia)',
  save1: 'Estalvi de bateria ACTIVAT', save0: 'Estalvi de bateria desactivat', plug1: 'Carregador connectat', plug0: 'Carregador desconnectat',
};
// línies llegibles, de la més nova a la més vella; un USB que torna diu quant ha estat fora
export function micLines(L = micLog()) {
  let out = 0;
  return L.map((r) => {
    let s = `${new Date(r.t).toLocaleString('ca', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${TXT[r.k] || r.k}${r.x ? ' (' + r.x + ')' : ''}`;
    if (r.k === 'out') out = r.t;
    if (r.k === 'in' && out) { const d = Math.round((r.t - out) / 1000); s += ` · fora ${d < 90 ? d + ' s' : Math.round(d / 60) + ' min'}`; out = 0; }
    if (r.b != null) s += ` · bateria ${r.b}%${r.p ? ' carregant' : ''}${r.s ? ' · estalvi activat' : ''}`;
    return s;
  }).reverse();
}
