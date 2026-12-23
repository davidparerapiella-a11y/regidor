package cat.regidor.app;

import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.pm.PackageInfo;
import android.database.Cursor;
import android.provider.Settings;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Funcions natives que l'app web crida com a window.RegidorNative */
public class NativeBridge implements RecognitionListener {

    final MainActivity act;
    final WebView web;
    final Handler ui = new Handler(Looper.getMainLooper());
    final ExecutorService io = Executors.newSingleThreadExecutor();
    // Whisper a part: aturar-lo pot trigar 1,5 s i no pot fer esperar un GO cap a QLab
    final ExecutorService wio = Executors.newSingleThreadExecutor();
    DatagramSocket udp;
    Thread udpReader;
    WifiManager.MulticastLock mlock;

    NativeBridge(MainActivity a, WebView w) {
        act = a;
        web = w;
        try {
            WifiManager wm = (WifiManager) a.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) { mlock = wm.createMulticastLock("regidor"); mlock.setReferenceCounted(false); mlock.acquire(); }
        } catch (Exception e) { /* res */ }
        // si l'app es va tancar mentre escoltava, tornem el so
        if (act.getSharedPreferences("regidor", Context.MODE_PRIVATE).getBoolean("muted", false)) mute(false);
    }

    void js(final String code) {
        ui.post(() -> { try { web.evaluateJavascript(code, null); } catch (Exception e) { /* res */ } });
    }

    @JavascriptInterface
    public String info() {
        long code = 0;
        String name = "";
        try {
            PackageInfo pi = act.getPackageManager().getPackageInfo(act.getPackageName(), 0);
            code = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            name = pi.versionName;
        } catch (Exception e) { /* res */ }
        try {
            JSONObject o = new JSONObject();
            o.put("platform", "android");
            o.put("sdk", Build.VERSION.SDK_INT);
            o.put("versionCode", code);
            o.put("versionName", name);
            return o.toString();
        } catch (Exception e) { return "{}"; }
    }

    // ---------------- actualitzacions ----------------
    long downloadId = -1;
    Uri pendingInstall;

    void upd(String type, String val) {
        js("window.__regidorUpdate && window.__regidorUpdate(" + JSONObject.quote(type) + "," + JSONObject.quote(val) + ")");
    }

    @JavascriptInterface
    public void downloadUpdate(final String url) {
        ui.post(() -> {
            try {
                DownloadManager dm = (DownloadManager) act.getSystemService(Context.DOWNLOAD_SERVICE);
                File old = new File(act.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "Regidor-update.apk");
                if (old.exists()) old.delete();
                DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
                r.setTitle("Regidor: actualització");
                r.setMimeType("application/vnd.android.package-archive");
                r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE);
                r.setDestinationInExternalFilesDir(act, Environment.DIRECTORY_DOWNLOADS, "Regidor-update.apk");
                downloadId = dm.enqueue(r);
                poll(dm);
            } catch (Exception e) {
                upd("error", String.valueOf(e.getMessage()));
            }
        });
    }

    void poll(final DownloadManager dm) {
        ui.postDelayed(() -> {
            if (downloadId < 0) return;
            try (Cursor c = dm.query(new DownloadManager.Query().setFilterById(downloadId))) {
                if (c == null || !c.moveToFirst()) { upd("error", "descàrrega cancel·lada"); return; }
                int st = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                long done = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                long total = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                if (st == DownloadManager.STATUS_SUCCESSFUL) {
                    pendingInstall = dm.getUriForDownloadedFile(downloadId);
                    downloadId = -1;
                    upd("downloaded", "");
                    install();
                } else if (st == DownloadManager.STATUS_FAILED) {
                    downloadId = -1;
                    upd("error", "la descàrrega ha fallat (" + c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)) + ")");
                } else {
                    if (total > 0) upd("progress", String.valueOf(Math.round(100.0 * done / total)));
                    poll(dm);
                }
            } catch (Exception e) {
                upd("error", String.valueOf(e.getMessage()));
            }
        }, 500);
    }

    @JavascriptInterface
    public void installPending() { ui.post(this::install); }

    void install() {
        if (pendingInstall == null) return;
        if (Build.VERSION.SDK_INT >= 26 && !act.getPackageManager().canRequestPackageInstalls()) {
            upd("perm", "");
            try {
                act.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + act.getPackageName())));
            } catch (Exception e) { /* res */ }
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(pendingInstall, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            act.startActivity(i);
            upd("installing", "");
        } catch (Exception e) {
            upd("error", String.valueOf(e.getMessage()));
        }
    }

    // quan l'usuari torna dels ajustos amb el permís donat, continuem la instal·lació
    void onResume() {
        if (pendingInstall != null && (Build.VERSION.SDK_INT < 26 || act.getPackageManager().canRequestPackageInstalls())) install();
    }

    @JavascriptInterface
    public void toast(String msg) { act.toast(msg); }

    volatile boolean volumeKeys = false;

    @JavascriptInterface
    public void setVolumeKeys(boolean on) { volumeKeys = on; }

    @JavascriptInterface
    public String pendingIncoming() {
        return act.incomingUri != null ? act.incomingName : "";
    }

    @JavascriptInterface
    public void clearIncoming() { act.incomingUri = null; }

    // ---------------- OSC / UDP directe a QLab ----------------
    @JavascriptInterface
    public void oscSend(final String host, final int port, final String b64) {
        io.execute(() -> {
            try {
                ensureUdp();
                byte[] data = Base64.decode(b64, Base64.NO_WRAP);
                udp.send(new DatagramPacket(data, data.length, InetAddress.getByName(host), port));
            } catch (Exception e) {
                js("window.__regidorOscError && window.__regidorOscError(" + JSONObject.quote(String.valueOf(e.getMessage())) + ")");
            }
        });
    }

    synchronized void ensureUdp() throws Exception {
        if (udp != null && !udp.isClosed()) return;
        udp = new DatagramSocket();
        udpReader = new Thread(() -> {
            byte[] buf = new byte[65536];
            while (udp != null && !udp.isClosed()) {
                try {
                    DatagramPacket p = new DatagramPacket(buf, buf.length);
                    udp.receive(p);
                    String b64 = Base64.encodeToString(buf, 0, p.getLength(), Base64.NO_WRAP);
                    js("window.__regidorOsc && window.__regidorOsc('" + b64 + "')");
                } catch (Exception e) {
                    if (udp == null || udp.isClosed()) break;
                }
            }
        }, "regidor-udp");
        udpReader.setDaemon(true);
        udpReader.start();
    }

    // ---------------- desar fitxers a Baixades ----------------
    @JavascriptInterface
    public void saveFile(final String name, final String text) {
        io.execute(() -> {
            try {
                byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
                String where;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    cv.put(MediaStore.MediaColumns.MIME_TYPE, "application/json");
                    cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri u = act.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    try (OutputStream os = act.getContentResolver().openOutputStream(u)) { os.write(bytes); }
                    where = "Baixades/" + name;
                } else {
                    File dir = act.getExternalFilesDir(null);
                    File f = new File(dir, name);
                    try (FileOutputStream os = new FileOutputStream(f)) { os.write(bytes); }
                    where = f.getAbsolutePath();
                }
                act.toast("Desat a " + where);
            } catch (Exception e) {
                act.toast("No s'ha pogut desar: " + e.getMessage());
            }
        });
    }

    @JavascriptInterface
    public void saveBinary(final String name, final String b64) {
        io.execute(() -> {
            try {
                byte[] bytes = Base64.decode(b64, Base64.NO_WRAP);
                String where;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    cv.put(MediaStore.MediaColumns.MIME_TYPE, "application/octet-stream");
                    cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri u = act.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    try (OutputStream os = act.getContentResolver().openOutputStream(u)) { os.write(bytes); }
                    where = "Baixades/" + name;
                } else {
                    File f = new File(act.getExternalFilesDir(null), name);
                    try (FileOutputStream os = new FileOutputStream(f)) { os.write(bytes); }
                    where = f.getAbsolutePath();
                }
                act.toast("Còpia desada a " + where);
            } catch (Exception e) {
                act.toast("No s'ha pogut desar: " + e.getMessage());
            }
        });
    }

    // ---------------- bateria ----------------
    @JavascriptInterface
    public String batteryStatus() {
        try {
            JSONObject o = new JSONObject();
            android.os.PowerManager pm = (android.os.PowerManager) act.getSystemService(Context.POWER_SERVICE);
            o.put("free", Build.VERSION.SDK_INT < 23 || pm.isIgnoringBatteryOptimizations(act.getPackageName()));
            o.put("brand", Build.MANUFACTURER.toLowerCase());
            boolean save = pm.isPowerSaveMode();
            // l'estalvi propi de Xiaomi no sempre es veu amb la crida normal
            try { save = save || Settings.System.getInt(act.getContentResolver(), "POWER_SAVE_MODE_OPEN", 0) == 1; } catch (Exception e) { /* res */ }
            o.put("save", save);
            Intent b = act.registerReceiver(null, new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b != null) {
                int lv = b.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1), sc = b.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, 100);
                if (lv >= 0 && sc > 0) o.put("level", Math.round(lv * 100f / sc));
                o.put("plugged", b.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0) != 0);
            }
            return o.toString();
        } catch (Exception e) { return "{\"free\":true}"; }
    }

    /** Diàleg del sistema: «Vols permetre que Regidor s'executi sempre en segon pla?» */
    @JavascriptInterface
    public void requestBatteryFree() {
        ui.post(() -> {
            try {
                Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + act.getPackageName()));
                act.startActivity(i);
            } catch (Exception e) {
                try { act.startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (Exception e2) { /* res */ }
            }
        });
    }

    /** Pantalla d'Android de l'estalvi de bateria */
    @JavascriptInterface
    public void openBatterySaver() {
        ui.post(() -> {
            for (String a : new String[] { Settings.ACTION_BATTERY_SAVER_SETTINGS, Intent.ACTION_POWER_USAGE_SUMMARY, Settings.ACTION_SETTINGS }) {
                try { act.startActivity(new Intent(a).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return; } catch (Exception e) { /* següent */ }
            }
        });
    }

    // ---------------- micro USB ----------------
    MicWatch micWatch;
    MicKeeper micKeeper;

    /** keep: mantén viu el micro USB encara que no s'estigui escoltant */
    @JavascriptInterface
    public void micGuard(final boolean keep) {
        ui.post(() -> {
            if (micWatch == null) micWatch = new MicWatch(act, (in, name) -> {
                js("window.__regidorUsb && window.__regidorUsb(" + in + "," + JSONObject.quote(name) + ")");
                return kotlin.Unit.INSTANCE;
            });
            if (micKeeper == null) micKeeper = new MicKeeper(act, () -> whisper != null && whisper.isRunning());
            micKeeper.set(keep);
        });
    }

    void onVisible(boolean on) { if (micKeeper != null) micKeeper.visible(on); }

    /** Ajust propi del fabricant (Xiaomi/HyperOS: «Estalvi de bateria › Sense restriccions») */
    @JavascriptInterface
    public void openOemBattery() {
        ui.post(() -> {
            String pkg = act.getPackageName();
            Intent[] tries = new Intent[] {
                new Intent().setClassName("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity")
                    .putExtra("package_name", pkg).putExtra("package_label", "Regidor"),
                new Intent("miui.intent.action.POWER_HIDE_MODE_APP_LIST"),
                new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg)),
            };
            for (Intent i : tries) {
                try { i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); act.startActivity(i); return; } catch (Exception e) { /* següent */ }
            }
        });
    }

    // ---------------- Whisper (veu sense connexió) ----------------
    WhisperEngine whisper;
    long[] wDl = new long[0];
    String wModel = "aina";
    boolean wDownloading;

    void emitW(String type, String text) {
        js("window.__regidorWhisper && window.__regidorWhisper(" + JSONObject.quote(type) + "," + JSONObject.quote(text) + ")");
    }

    void emitDl(String v) {
        js("window.__regidorWhisperDl && window.__regidorWhisperDl(" + JSONObject.quote(v) + ")");
    }

    @JavascriptInterface
    public boolean whisperAvailable() { return WhisperEngine.Companion.libOk(); }

    @JavascriptInterface
    public String whisperStatus() {
        try {
            JSONObject o = new JSONObject();
            o.put("lib", WhisperEngine.Companion.libOk());
            boolean aina = WhisperEngine.Companion.ready(act, "aina"), wh = WhisperEngine.Companion.ready(act, "whisper");
            o.put("ready", aina || wh);
            o.put("aina", aina);
            o.put("whisper", wh);
            o.put("downloading", wDownloading);
            long bytes = 0;
            for (String m : new String[] {"aina", "whisper"})
                for (String f : WhisperEngine.Companion.files(m)) bytes += new File(WhisperEngine.Companion.dir(act, m), f).length();
            o.put("bytes", bytes);
            o.put("cores", Runtime.getRuntime().availableProcessors());
            android.app.ActivityManager am = (android.app.ActivityManager) act.getSystemService(Context.ACTIVITY_SERVICE);
            android.app.ActivityManager.MemoryInfo mi = new android.app.ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            o.put("ramMB", mi.totalMem / 1048576);
            o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            return o.toString();
        } catch (Exception e) { return "{}"; }
    }

    @JavascriptInterface
    public void whisperStart(final int deviceId, final boolean denoise, final boolean autoGain, final String model) {
        if (whisper == null) whisper = new WhisperEngine(act, (t, v) -> { emitW(t, v); return kotlin.Unit.INSTANCE; });
        wio.execute(() -> whisper.start(deviceId, denoise, autoGain, model));
    }

    @JavascriptInterface
    public void whisperPreload(final String model) {
        if (whisper == null) whisper = new WhisperEngine(act, (t, v) -> { emitW(t, v); return kotlin.Unit.INSTANCE; });
        whisper.preload(model);
    }

    @JavascriptInterface
    public void whisperStop() {
        if (whisper != null) wio.execute(() -> whisper.stop());
    }

    @JavascriptInterface
    public String audioInputs() { return AudioInputs.INSTANCE.list(act); }

    @JavascriptInterface
    public void whisperDelete(final String model) {
        wio.execute(() -> {
            if (whisper != null) whisper.stop();
            WhisperEngine.Companion.release();
            File d = WhisperEngine.Companion.dir(act, model);
            File[] fs = d.listFiles();
            if (fs != null) for (File f : fs) f.delete();
            emitDl("deleted");
        });
    }

    @JavascriptInterface
    public void whisperDownload(final String baseUrl, final String model, final String vadUrl) {
        ui.post(() -> {
            if (wDownloading) return;
            try {
                DownloadManager dm = (DownloadManager) act.getSystemService(Context.DOWNLOAD_SERVICE);
                wModel = model;
                File d = WhisperEngine.Companion.dir(act, model);
                d.mkdirs();
                new File(d, "ok").delete();
                String[] files = WhisperEngine.Companion.files(model);
                wDl = new long[files.length];
                for (int i = 0; i < files.length; i++) {
                    File old = new File(d, files[i]);
                    if (old.exists()) old.delete();
                    DownloadManager.Request r = new DownloadManager.Request(Uri.parse(files[i].equals(WhisperEngine.VAD) ? vadUrl : baseUrl + files[i]));
                    r.setTitle("Regidor: model de veu (" + (i + 1) + "/" + files.length + ")");
                    r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE);
                    r.setDestinationInExternalFilesDir(act, null, d.getName() + "/" + files[i]);
                    wDl[i] = dm.enqueue(r);
                }
                wDownloading = true;
                wPoll(dm);
            } catch (Exception e) {
                wDownloading = false;
                emitDl("error:" + e.getMessage());
            }
        });
    }

    void wPoll(final DownloadManager dm) {
        ui.postDelayed(() -> {
            if (!wDownloading) return;
            long done = 0, total = 0;
            int ok = 0;
            try {
                for (long id : wDl) {
                    try (Cursor c = dm.query(new DownloadManager.Query().setFilterById(id))) {
                        if (c == null || !c.moveToFirst()) { wDownloading = false; emitDl("error:cancel·lada"); return; }
                        int st = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        long a = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                        long t = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                        if (st == DownloadManager.STATUS_FAILED) {
                            wDownloading = false;
                            for (long other : wDl) { try { dm.remove(other); } catch (Exception e) { /* res */ } }
                            emitDl("error:ha fallat (" + c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)) + ")");
                            return;
                        }
                        if (st == DownloadManager.STATUS_SUCCESSFUL) ok++;
                        done += Math.max(0, a); total += Math.max(0, t);
                    }
                }
                if (ok == wDl.length) {
                    wDownloading = false;
                    try { new FileOutputStream(new File(WhisperEngine.Companion.dir(act, wModel), "ok")).close(); } catch (Exception e) { /* res */ }
                    emitDl("done");
                } else {
                    emitDl("progress:" + done + ":" + Math.max(total, "aina".equals(wModel) ? 142400000L : 377000000L));
                    wPoll(dm);
                }
            } catch (Exception e) {
                wDownloading = false;
                emitDl("error:" + e.getMessage());
            }
        }, 700);
    }

    // ---------------- reconeixement de veu d'Android ----------------
    SpeechRecognizer sr;
    boolean listening;
    String lang = "ca-ES";
    boolean preferOffline;
    long lastLevel;
    final int[] muted = {AudioManager.STREAM_MUSIC, AudioManager.STREAM_NOTIFICATION, AudioManager.STREAM_SYSTEM};

    @JavascriptInterface
    public boolean speechAvailable() {
        return SpeechRecognizer.isRecognitionAvailable(act);
    }

    @JavascriptInterface
    public void speechStart(final String language, final boolean offline) {
        ui.post(() -> {
            lang = language == null || language.isEmpty() ? "ca-ES" : language;
            preferOffline = offline;
            listening = true;
            mute(true);
            if (sr == null) {
                sr = SpeechRecognizer.createSpeechRecognizer(act);
                sr.setRecognitionListener(this);
            }
            listen();
        });
    }

    @JavascriptInterface
    public void speechStop() {
        ui.post(() -> {
            listening = false;
            if (sr != null) { try { sr.cancel(); sr.destroy(); } catch (Exception e) { /* res */ } sr = null; }
            mute(false);
            emit("stopped", "");
        });
    }

    void listen() {
        if (!listening || sr == null) return;
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, lang);
        i.putExtra("android.speech.extra.EXTRA_ADDITIONAL_LANGUAGES", new String[]{lang});
        i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, act.getPackageName());
        i.putExtra("android.speech.extra.SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS", 4000);
        i.putExtra("android.speech.extra.SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS", 4000);
        i.putExtra("android.speech.extra.SPEECH_INPUT_MINIMUM_LENGTH_MILLIS", 15000);
        if (preferOffline) i.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
        try { sr.startListening(i); } catch (Exception e) { restart(500); }
    }

    void restart(long delay) {
        if (!listening) return;
        ui.postDelayed(this::listen, delay);
    }

    void mute(boolean on) {
        // el reconeixedor fa "bip" cada cop que es reinicia: el silenciem mentre escolta
        try { act.getSharedPreferences("regidor", Context.MODE_PRIVATE).edit().putBoolean("muted", on).apply(); } catch (Exception e) { /* res */ }
        try {
            AudioManager am = (AudioManager) act.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            for (int s : muted) {
                try {
                    if (Build.VERSION.SDK_INT >= 23) am.adjustStreamVolume(s, on ? AudioManager.ADJUST_MUTE : AudioManager.ADJUST_UNMUTE, 0);
                    else am.setStreamMute(s, on);
                } catch (Exception e) { /* mode no molestar, etc. */ }
            }
        } catch (Exception e) { /* res */ }
    }

    void emit(String type, String text) {
        js("window.__regidorSpeech && window.__regidorSpeech(" + JSONObject.quote(type) + "," + JSONObject.quote(text) + ")");
    }

    static String first(Bundle b) {
        if (b == null) return "";
        ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return r != null && !r.isEmpty() && r.get(0) != null ? r.get(0) : "";
    }

    @Override public void onReadyForSpeech(Bundle params) { emit("ready", ""); }
    @Override public void onBeginningOfSpeech() { }
    @Override public void onBufferReceived(byte[] buffer) { }
    @Override public void onEndOfSpeech() { }
    @Override public void onEvent(int eventType, Bundle params) { }

    @Override
    public void onRmsChanged(float rmsdB) {
        long now = System.currentTimeMillis();
        if (now - lastLevel > 150) { lastLevel = now; emit("level", String.valueOf(Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f)))); }
    }

    @Override
    public void onPartialResults(Bundle partialResults) {
        String t = first(partialResults);
        if (!t.isEmpty()) emit("partial", t);
    }

    @Override
    public void onResults(Bundle results) {
        String t = first(results);
        if (!t.isEmpty()) emit("final", t);
        restart(30);
    }

    @Override
    public void onError(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                listening = false; mute(false); emit("error", "perm"); return;
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
            case SpeechRecognizer.ERROR_SERVER:
                emit("warn", "network"); restart(1200); return;
            case 12: // ERROR_LANGUAGE_NOT_SUPPORTED
            case 13: // ERROR_LANGUAGE_UNAVAILABLE
                if (preferOffline) { preferOffline = false; emit("warn", "offline-lang"); restart(300); }
                else { listening = false; mute(false); emit("error", "lang"); }
                return;
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                try { sr.cancel(); } catch (Exception e) { /* res */ }
                restart(400); return;
            case SpeechRecognizer.ERROR_CLIENT:
                // a vegades el reconeixedor queda penjat: el recreem
                try { sr.destroy(); } catch (Exception e) { /* res */ }
                sr = SpeechRecognizer.createSpeechRecognizer(act);
                sr.setRecognitionListener(this);
                restart(400); return;
            default: // sense coincidència, silenci...
                emit("info", String.valueOf(error));
                restart(60);
        }
    }

    void shutdown() {
        listening = false;
        try { if (whisper != null) whisper.stop(); } catch (Exception e) { /* res */ }
        if (micKeeper != null) micKeeper.set(false);
        if (micWatch != null) micWatch.close();
        try { if (sr != null) sr.destroy(); } catch (Exception e) { /* res */ }
        mute(false);
        try { if (udp != null) udp.close(); } catch (Exception e) { /* res */ }
        udp = null;
        try { if (mlock != null) mlock.release(); } catch (Exception e) { /* res */ }
        io.shutdownNow();
        wio.shutdownNow();
    }
}
