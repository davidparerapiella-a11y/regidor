// Emmagatzematge local (IndexedDB). Tot queda al dispositiu.
const DB_NAME = 'regidor';
const VERSION = 1;
const STORES = ['works', 'pdfs', 'texts', 'kv'];
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        for (const s of STORES) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbPromise;
}

const wrap = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function get(store, key) {
  const d = await open();
  return wrap(d.transaction(store).objectStore(store).get(key));
}
export async function put(store, key, value) {
  const d = await open();
  return wrap(d.transaction(store, 'readwrite').objectStore(store).put(value, key));
}
// llegeix, canvia i desa en una sola transacció: cap altre desat s'hi pot ficar entremig
export async function update(store, key, fn) {
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction(store, 'readwrite'), os = t.objectStore(store);
    let out = null;
    os.get(key).onsuccess = (e) => { const v = e.target.result; if (v !== undefined) { out = v; fn(v); os.put(v, key); } };
    t.oncomplete = () => res(out);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
export async function del(store, key) {
  const d = await open();
  return wrap(d.transaction(store, 'readwrite').objectStore(store).delete(key));
}
export async function all(store) {
  const d = await open();
  return wrap(d.transaction(store).objectStore(store).getAll());
}
export async function delPrefix(store, prefix) {
  const d = await open();
  return wrap(d.transaction(store, 'readwrite').objectStore(store).delete(IDBKeyRange.bound(prefix, prefix + '￿')));
}
export async function getPrefix(store, prefix) {
  const d = await open();
  const st = d.transaction(store).objectStore(store);
  const range = IDBKeyRange.bound(prefix, prefix + '￿');
  const [keys, vals] = await Promise.all([wrap(st.getAllKeys(range)), wrap(st.getAll(range))]);
  const out = {};
  keys.forEach((k, i) => { out[k] = vals[i]; });
  return out;
}

// Preferències (kv)
export async function getPref(key, def) {
  const v = await get('kv', key);
  return v === undefined ? def : v;
}
export function setPref(key, value) { return put('kv', key, value); }
