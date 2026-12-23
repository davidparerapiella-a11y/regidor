package cat.regidor.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import com.k2fsa.sherpa.onnx.OfflineWhisperModelConfig
import com.k2fsa.sherpa.onnx.OfflineSpeechDenoiserGtcrnModelConfig
import com.k2fsa.sherpa.onnx.OfflineSpeechDenoiserModelConfig
import com.k2fsa.sherpa.onnx.OnlineSpeechDenoiser
import com.k2fsa.sherpa.onnx.OnlineSpeechDenoiserConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.ArrayDeque
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Reconeixement de veu sense connexió (sherpa-onnx), amb dos models possibles:
 * - AINA: Conformer-Transducer català/castellà del Projecte AINA (BSC). El recomanat: entén molt millor el català i va ~5 cops més ràpid.
 * - Whisper small: el d'abans; es fa servir si l'AINA encara no s'ha descarregat.
 * Micròfon (AudioRecord 16 kHz) → detector de veu (Silero VAD) → model.
 * - Quan una frase acaba (silenci), es transcriu sencera ("final").
 * - Mentre algú parla molt de seguit, cada ~2,5 s es transcriu el que porta ("partial"),
 *   perquè el seguiment no vagi endarrerit en rèpliques llargues.
 */
class WhisperEngine(private val ctx: Context, private val emit: (String, String) -> Unit) {

    companion object {
        const val ENCODER = "small-encoder.int8.onnx"
        const val DECODER = "small-decoder.int8.onnx"
        const val TOKENS = "small-tokens.txt"
        const val VAD = "silero_vad.onnx"
        val FILES = arrayOf(ENCODER, DECODER, TOKENS, VAD)
        val AINA_FILES = arrayOf("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt", VAD)
        fun files(model: String) = if (model == "aina") AINA_FILES else FILES
        const val SR = 16000

        @Volatile private var recognizer: OfflineRecognizer? = null
        @Volatile private var loaded = ""     // quin model hi ha carregat
        private val loadLock = Any()

        fun dir(ctx: Context, model: String): File = File(ctx.getExternalFilesDir(null), if (model == "aina") "aina" else "whisper")
        fun ready(ctx: Context, model: String): Boolean {
            val d = dir(ctx, model)
            return File(d, "ok").exists() && files(model).all { File(d, it).length() > 0 }
        }
        /** el model demanat o, si no està descarregat, l'altre ("" = cap) */
        fun pick(ctx: Context, want: String): String {
            val a = if (want == "whisper") "whisper" else "aina"
            val b = if (a == "aina") "whisper" else "aina"
            return if (ready(ctx, a)) a else if (ready(ctx, b)) b else ""
        }
        fun libOk(): Boolean = try { System.loadLibrary("sherpa-onnx-jni"); true } catch (t: Throwable) { false }
        fun release() { synchronized(loadLock) { try { recognizer?.release() } catch (t: Throwable) {}; recognizer = null; loaded = "" } }
    }

    @Volatile private var running = false
    @Volatile private var denoise = false
    @Volatile private var autoGain = true
    @Volatile private var model = "aina"
    private var thread: Thread? = null
    private val decoder = Executors.newSingleThreadExecutor()
    private val pending = AtomicInteger(0)
    private val session = AtomicInteger(0)

    fun isRunning() = running

    /** Carrega el model en segon pla (en entrar al live), perquè l'automàtic arrenqui a l'instant */
    fun preload(want: String) {
        val m = pick(ctx, want)
        if (m == "" || isRunning() || (recognizer != null && loaded == m)) return
        Thread({ try { loadRecognizer(m); emit("preloaded", "") } catch (t: Throwable) { emit("error", "whisper:" + (t.message ?: t.javaClass.simpleName)) } }, "regidor-whisper-load").start()
    }

    /** denoise: neteja la veu amb GTCRN abans de detectar-la i transcriure-la (per a micros d'ambient) */
    fun start(deviceId: Int, denoise: Boolean = false, autoGain: Boolean = true, want: String = "aina") {
        stop()
        this.denoise = denoise
        this.autoGain = autoGain
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { emit("error", "perm"); return }
        val m = pick(ctx, want)
        if (m == "") { emit("error", "model"); return }
        if (m != model) rtf = 0.3
        model = m
        running = true
        val my = session.incrementAndGet()
        thread = Thread({ loop(deviceId, my) }, "regidor-whisper").apply { start() }
    }

    fun stop() {
        running = false
        session.incrementAndGet()
        try { thread?.join(1500) } catch (e: InterruptedException) {}
        thread = null
    }

    private fun threads(): Int {
        val n = Runtime.getRuntime().availableProcessors()
        return if (n >= 8) 4 else if (n >= 4) 3 else 2
    }

    private fun loadRecognizer(m: String): OfflineRecognizer {
        synchronized(loadLock) {
            recognizer?.let { if (loaded == m) return it }
            // canvi de model: l'anterior es deixa anar pel mateix fil que transcriu (si no, el podríem tancar a mig fer servir)
            recognizer?.let { old -> recognizer = null; loaded = ""; decoder.execute { try { old.release() } catch (t: Throwable) {} } }
            val d = dir(ctx, m)
            val cfg = if (m == "aina") OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = SR, featureDim = 80),
                modelConfig = OfflineModelConfig(
                    transducer = OfflineTransducerModelConfig(
                        encoder = File(d, "encoder.int8.onnx").absolutePath,
                        decoder = File(d, "decoder.int8.onnx").absolutePath,
                        joiner = File(d, "joiner.int8.onnx").absolutePath,
                    ),
                    tokens = File(d, "tokens.txt").absolutePath,
                    numThreads = threads(),
                    modelType = "nemo_transducer",
                    debug = false,
                ),
            ) else OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = SR, featureDim = 80),
                modelConfig = OfflineModelConfig(
                    whisper = OfflineWhisperModelConfig(
                        encoder = File(d, ENCODER).absolutePath,
                        decoder = File(d, DECODER).absolutePath,
                        language = "ca",
                        task = "transcribe",
                        tailPaddings = -1,
                    ),
                    tokens = File(d, TOKENS).absolutePath,
                    numThreads = threads(),
                    modelType = "whisper",
                    debug = false,
                ),
            )
            val r = OfflineRecognizer(null, cfg)
            recognizer = r; loaded = m
            return r
        }
    }

    @SuppressLint("MissingPermission")
    private fun loop(deviceId: Int, my: Int) {
        var rec: AudioRecord? = null
        var vad: Vad? = null
        var den: OnlineSpeechDenoiser? = null
        try {
            val mdl = model
            val aina = mdl == "aina"
            // l'AINA costa segons la durada (Whisper, sempre com 30 s): pot donar provisionals el doble de sovint
            val step = if (aina) SR * 6 / 10 else SR * 6 / 5
            if (recognizer == null || loaded != mdl) emit("loading", "")
            val t0 = System.currentTimeMillis()
            val asr = loadRecognizer(mdl)
            if (session.get() != my) return
            val loadMs = System.currentTimeMillis() - t0
            vad = Vad(null, VadModelConfig(
                sileroVadModelConfig = SileroVadModelConfig(
                    model = File(dir(ctx, mdl), VAD).absolutePath,
                    // amb el guany automàtic, 0,3 deixa passar la veu llunyana (el soroll que hi entri, el seguiment el descarta)
                    threshold = if (autoGain) 0.3f else 0.45f,
                    minSilenceDuration = 0.25f,
                    minSpeechDuration = 0.2f,
                    windowSize = 512,
                    maxSpeechDuration = 20.0f,
                ),
                sampleRate = SR, numThreads = 1,
            ))
            if (denoise) {
                try {
                    den = OnlineSpeechDenoiser(ctx.assets, OnlineSpeechDenoiserConfig(model = OfflineSpeechDenoiserModelConfig(
                        gtcrn = OfflineSpeechDenoiserGtcrnModelConfig(model = "gtcrn_simple.onnx"), numThreads = 1)))
                } catch (t: Throwable) { den = null; emit("error", "denoise:" + (t.message ?: t.javaClass.simpleName)) }
            }
            rec = Mic.open(ctx, deviceId)
            // just quan s'endolla o es desendolla un USB, Android pot trigar un moment a donar cap entrada
            var tries = 0
            while (rec == null && tries++ < 6 && running && session.get() == my) { Thread.sleep(300); rec = Mic.open(ctx, deviceId) }
            if (session.get() != my) return
            if (rec == null) { emit("error", "mic"); return }
            emit("ready", if (loadMs > 300) "loaded:$loadMs" else "")

            val n = 512
            val buf = ShortArray(n)
            val pre = ArrayDeque<FloatArray>()      // ~0,3 s abans que comenci la veu
            val cur = ArrayList<FloatArray>()       // el tros de frase que s'està dient ara
            var curLen = 0
            var lastPartial = 0
            var lastLevel = 0L
            var wasSpeaking = false
            var gain = 1f; var lvl = 0.01f
            var broken = false                      // la lectura falla
            var routeAt = 0L; var route = ""        // per quin micro entra de debò
            var zeroSince = 0L; var mute = false; var kickAt = 0L
            while (running && session.get() == my) {
                val r0 = rec
                val got = if (r0 == null) -1 else r0.read(buf, 0, n)
                if (got < 0) {
                    // el micro s'ha mort (USB desendollat, servei d'àudio reiniciat...): el tornem a obrir, sense perdre el model
                    if (!broken) { broken = true; emit("dead", got.toString()) }
                    try { r0?.release() } catch (t: Throwable) {}
                    rec = null
                    Thread.sleep(250)
                    if (running && session.get() == my) rec = Mic.open(ctx, deviceId)
                    routeAt = 0L; zeroSince = 0L
                    continue
                }
                if (got == 0) { Thread.sleep(10); continue }
                if (broken) { broken = false; emit("reopen", "") }
                val f = FloatArray(got)
                var e = 0.0
                for (i in 0 until got) { val v = buf[i] / 32768f; f[i] = v; e += (v * v).toDouble() }
                val now = System.currentTimeMillis()
                if (now - lastLevel > 150) {
                    lastLevel = now
                    emit("level", String.format(java.util.Locale.US, "%.2f", minOf(1.0, Math.sqrt(e / got) * 6)))
                }
                if (now - routeAt > 1000) {
                    routeAt = now
                    val rt = Mic.route(rec)
                    if (rt != "" && rt != route) { route = rt; emit("route", rt) }
                }
                // zero absolut (ni soroll de fons): el micro hi és però no hi arriba res
                if (e == 0.0) {
                    if (zeroSince == 0L) zeroSince = now
                    if (now - zeroSince > 10000) {
                        if (!mute) { mute = true; emit("mute", "") }
                        if (now - kickAt > 30000) {
                            kickAt = now
                            try { rec?.stop(); rec?.release() } catch (t: Throwable) {}
                            rec = Mic.open(ctx, deviceId)
                            continue
                        }
                    }
                } else { zeroSince = 0L; if (mute) { mute = false; emit("sound", "") } }
                // guany automàtic: el detector de veu gairebé no sent un senyal fluix (tauleta lluny, línia baixa):
                // mesurat amb una funció real a −26 dB, passava de detectar un 51 % a un 2 % de la veu
                if (autoGain) {
                    val r = Math.sqrt(e / got + 1e-12).toFloat()
                    lvl = if (r < lvl) maxOf(r, lvl * 0.99f) else lvl + 0.15f * (r - lvl)
                    gain += 0.05f * ((0.08f / maxOf(lvl, 1e-4f)).coerceIn(0.5f, 30f) - gain)
                    for (i in 0 until got) f[i] = Math.tanh((f[i] * gain).toDouble()).toFloat()
                }
                // micro d'ambient: es neteja la veu (el netejador retorna l'àudio en blocs del seu propi tamany)
                val clean: FloatArray = if (den != null) {
                    try { den.run(f, SR).samples } catch (t: Throwable) { f }
                } else f
                if (clean.isEmpty()) continue
                vad.acceptWaveform(clean)
                while (!vad.empty()) vad.pop()      // la segmentació la fem nosaltres
                val speaking = vad.isSpeechDetected()
                if (speaking != wasSpeaking) {
                    wasSpeaking = speaking
                    emit("vad", if (speaking) "1" else "0")
                    if (!speaking && cur.isNotEmpty()) {
                        // final de frase (fa ~0,25 s que hi ha silenci)
                        submit(asr, join(cur), true, my, now - 250)
                        cur.clear(); curLen = 0; lastPartial = 0
                    }
                }
                if (speaking) {
                    if (cur.isEmpty()) { cur.addAll(pre); curLen = pre.sumOf { it.size } }
                    cur.add(clean); curLen += clean.size
                    val fast = rtf < 0.4
                    // Whisper necessita context: trossos de fins a 6 s (més curts entén molt pitjor)
                    if (curLen >= SR * 6) {
                        // tros llarg: el tallem en el moment més silenciós del darrer segon i mig (no partim una paraula)
                        val k = cutPoint(cur)
                        val head = ArrayList(cur.subList(0, k))
                        val tailMs = (curLen - head.sumOf { it.size }) * 1000L / SR
                        submit(asr, join(head), true, my, now - tailMs)
                        val rest = ArrayList(cur.subList(k, cur.size))
                        cur.clear(); cur.addAll(rest); curLen = rest.sumOf { it.size }; lastPartial = 0
                    } else if (fast && curLen - lastPartial >= step && pending.get() == 0) {
                        // dispositiu ràpid: provisional cada ~0,6 s (AINA) o ~1,2 s (Whisper)
                        lastPartial = curLen
                        submit(asr, join(cur), false, my, now)
                    }
                } else {
                    pre.addLast(clean); while (pre.size > 10) pre.removeFirst()
                }
            }
        } catch (t: Throwable) {
            emit("error", "whisper:" + (t.message ?: t.javaClass.simpleName))
        } finally {
            try { rec?.stop() } catch (t: Throwable) {}
            try { rec?.release() } catch (t: Throwable) {}
            try { vad?.release() } catch (t: Throwable) {}
            try { den?.release() } catch (t: Throwable) {}
            if (session.get() == my) emit("stopped", "")
        }
    }

    // velocitat mesurada: temps de càlcul / temps d'àudio (0,3 = va sobrat, 1 = no arriba)
    @Volatile private var rtf = 0.3

    private fun join(cs: List<FloatArray>): FloatArray {
        val all = FloatArray(cs.sumOf { it.size }); var o = 0
        for (c in cs) { System.arraycopy(c, 0, all, o, c.size); o += c.size }
        return all
    }

    private fun cutPoint(cs: List<FloatArray>): Int {
        var best = cs.size - 1; var be = Double.MAX_VALUE
        for (k in maxOf(1, cs.size - 47) until cs.size) {
            var e = 0.0; for (v in cs[k]) e += (v * v).toDouble()
            e /= cs[k].size
            if (e < be) { be = e; best = k }
        }
        return best + 1
    }

    private fun submit(asr: OfflineRecognizer, samples: FloatArray, final: Boolean, my: Int, audioEnd: Long) {
        if (samples.size < SR / 5) return
        pending.incrementAndGet()
        decoder.execute {
            try {
                if (session.get() != my) return@execute
                // si anem molt endarrerits, els provisionals ja no serveixen
                if (!final && pending.get() > 1) return@execute
                // i un tros que fa estona que espera tampoc: millor saltar-lo que anar acumulant retard
                if (final && pending.get() > 1 && System.currentTimeMillis() - audioEnd > 4000) {
                    emit("skip", ""); return@execute
                }
                val t = System.currentTimeMillis()
                val s = asr.createStream()
                if (model != "aina") try { s.setOption("max_tokens_per_second", "12") } catch (e: Throwable) {}
                s.acceptWaveform(samples, SR)
                asr.decode(s)
                val text = asr.getResult(s).text.trim()
                s.release()
                if (session.get() != my) return@execute
                val ms = System.currentTimeMillis() - t
                val audioMs = samples.size * 1000.0 / SR
                if (audioMs > 800) rtf = 0.7 * rtf + 0.3 * (ms / audioMs)
                if (text.isNotEmpty() && text.any { it.isLetter() }) {
                    // retard real: des que es va dir la darrera paraula fins ara
                    emit("lag", (System.currentTimeMillis() - audioEnd).toString())
                    emit(if (final) "final" else "partial", text)
                }
                emit("timing", "${samples.size * 1000L / SR}:$ms")
            } catch (t: Throwable) {
                emit("error", "whisper:" + (t.message ?: t.javaClass.simpleName))
            } finally {
                pending.decrementAndGet()
            }
        }
    }
}

/** Obrir l'entrada d'àudio i saber quin micro s'està fent servir de debò */
object Mic {
    fun external(d: AudioDeviceInfo): Boolean = when (d.type) {
        AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY -> true
        else -> false
    }

    fun inputs(ctx: Context): Array<AudioDeviceInfo> = try {
        (ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager).getDevices(AudioManager.GET_DEVICES_INPUTS)
    } catch (t: Throwable) { emptyArray() }

    @SuppressLint("MissingPermission")
    fun open(ctx: Context, deviceId: Int): AudioRecord? {
        var r: AudioRecord? = null
        try {
            val sr = WhisperEngine.SR
            val minBuf = AudioRecord.getMinBufferSize(sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            r = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, sr * 2))
            if (r.state != AudioRecord.STATE_INITIALIZED) { r.release(); return null }
            if (deviceId > 0) inputs(ctx).firstOrNull { it.id == deviceId }?.let { r.setPreferredDevice(it) }
            r.startRecording()
            if (r.recordingState != AudioRecord.RECORDSTATE_RECORDING) { r.release(); return null }
            return r
        } catch (t: Throwable) {
            try { r?.release() } catch (e: Throwable) {}
            return null
        }
    }

    /** "ext:nom" o "int:nom"; "" si encara no se sap */
    fun route(r: AudioRecord?): String = try {
        val d = r?.routedDevice
        if (d == null) "" else (if (d.type == AudioDeviceInfo.TYPE_BUILTIN_MIC) "int:" else "ext:") + (d.productName?.toString() ?: "")
    } catch (t: Throwable) { "" }
}

/** Avisa a l'instant quan s'endolla o es desendolla un micro USB */
class MicWatch(ctx: Context, private val onChange: (Boolean, String) -> Unit) {
    private val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var first = true
    private val cb = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
            // en registrar-se, Android envia primer tot el que ja hi ha
            if (first) { first = false; return }
            added.firstOrNull { it.isSource && Mic.external(it) }?.let { onChange(true, it.productName?.toString() ?: "") }
        }
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
            removed.firstOrNull { it.isSource && Mic.external(it) }?.let { onChange(false, it.productName?.toString() ?: "") }
        }
    }
    init { try { am.registerAudioDeviceCallback(cb, Handler(Looper.getMainLooper())) } catch (t: Throwable) {} }
    fun close() { try { am.unregisterAudioDeviceCallback(cb) } catch (t: Throwable) {} }
}

/**
 * Manté viu el micro USB quan ningú no l'escolta (mode manual, biblioteca, abans de començar):
 * hi ha tauletes que apaguen l'USB si fa 10 minuts que no es fa servir. L'àudio es llegeix i es llença.
 */
class MicKeeper(private val ctx: Context, private val busy: () -> Boolean) {
    @Volatile private var wanted = false
    @Volatile private var visible = true
    private var thread: Thread? = null

    @Synchronized fun set(on: Boolean) { wanted = on; ensure() }
    @Synchronized fun visible(on: Boolean) { visible = on; ensure() }

    private fun ensure() {
        if (!wanted || !visible || thread != null) return
        thread = Thread({ loop() }, "regidor-mic-keeper").apply { isDaemon = true; start() }
    }

    @Synchronized private fun finish(): Boolean {
        if (wanted && visible) return false
        thread = null
        return true
    }

    private fun loop() {
        val buf = ShortArray(1600)
        while (true) {
            var rec: AudioRecord? = null
            try {
                if (go()) {
                    val usb = Mic.inputs(ctx).firstOrNull { Mic.external(it) }
                    if (usb != null) rec = Mic.open(ctx, usb.id)
                    while (rec != null && go()) if (rec.read(buf, 0, buf.size) < 0) break
                }
            } catch (t: Throwable) { /* ho tornem a provar */ }
            finally { try { rec?.stop() } catch (t: Throwable) {}; try { rec?.release() } catch (t: Throwable) {} }
            if (finish()) return
            Thread.sleep(1500)
        }
    }

    private fun go() = wanted && visible && !busy() &&
        ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
}

object AudioInputs {
    fun list(ctx: Context): String {
        val arr = JSONArray()
        try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            for (d in am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                val kind = when (d.type) {
                    AudioDeviceInfo.TYPE_BUILTIN_MIC -> "Micròfon del dispositiu"
                    AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY -> "USB"
                    AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Jack"
                    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "Bluetooth"
                    AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_LINE_DIGITAL -> "Línia"
                    else -> "Entrada"
                }
                val o = JSONObject()
                o.put("id", d.id)
                o.put("name", (kind + " " + (d.productName?.toString() ?: "")).trim() + (if (d.address.isNullOrEmpty()) "" else " (" + d.address + ")"))
                o.put("builtin", d.type == AudioDeviceInfo.TYPE_BUILTIN_MIC)
                arr.put(o)
            }
        } catch (t: Throwable) {}
        return arr.toString()
    }
}
