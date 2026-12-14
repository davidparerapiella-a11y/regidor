// Actualitzacions automàtiques (només a l'APK): mira a GitHub si hi ha una versió més nova
const REPO = 'davidparerapiella-a11y/regidor';

export function appInfo() {
  try { return JSON.parse(window.RegidorNative.info()); } catch (e) { return null; }
}

export async function checkUpdate() {
  const info = appInfo();
  if (!info) return { native: false };
  const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
  if (r.status === 404) return { native: true, info, error: 'No es poden consultar les versions (el repositori ha de ser públic).' };
  if (!r.ok) return { native: true, info, error: `GitHub ha respost ${r.status}` };
  const j = await r.json();
  const m = /c(\d+)$/.exec(j.tag_name || '');
  const code = m ? +m[1] : 0;
  const asset = (j.assets || []).find((a) => a.name.endsWith('.apk'));
  return {
    native: true, info, code,
    name: (j.tag_name || '').replace(/^v/, '').replace(/-c\d+$/, ''),
    notes: j.body || '', url: asset ? asset.browser_download_url : null, size: asset ? asset.size : 0,
    available: !!asset && code > (info.versionCode || 0),
  };
}

export function startDownload(url, onEvent) {
  window.__regidorUpdate = (type, val) => onEvent(type, val);
  window.RegidorNative.downloadUpdate(url);
}
