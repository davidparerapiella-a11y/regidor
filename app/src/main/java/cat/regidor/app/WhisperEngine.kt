package cat.regidor.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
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
 * Reconeixement de veu sense connexió amb Whisper (sherpa-onnx).
 * Micròfon (AudioRecord 16 kHz) → detector de veu (Silero VAD) → Whisper.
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
        const val SR = 16000

        @Volatile private var recognizer: OfflineRecognizer? = null
        private val loadLock = Any()

        fun dir(ctx: Context): File = File(ctx.getExternalFilesDir(null), "whisper")
        fun ready(ctx: Context): Boolean {
            val d = dir(ctx)
            return File(d, "ok").exists() && FILES.all { File(d, it).length() > 0 }
        }
        fun libOk(): Boolean = try { System.loadLibrary("sherpa-onnx-jni"); true } catch (t: Throwable) { false }
        fun release() { synchronized(loadLock) { try { recognizer?.release() } catch (t: Throwable) {}; recognizer = null } }
    }

    @Volatile private var running = false
    @Volatile private var denoise = false
    @Volatile private var autoGain = true
    private var thread: Thread? = null
    private val decoder = Executors.newSingleThreadExecutor()
    private val pending = AtomicInteger(0)
    private val session = AtomicInteger(0)

    fun isRunning() = running

    /** Carrega el model en segon pla (en entrar al live), perquè l'automàtic arrenqui a l'instant */
    fun preload() {
        if (recognizer != null || !ready(ctx)) return
        Thread({ try { loadRecognizer(); emit("preloaded", "") } catch (t: Throwable) { emit("error", "whisper:" + (t.message ?: t.javaClass.simpleName)) } }, "regidor-whisper-load").start()
    }

    /** denoise: neteja la veu amb GTCRN abans de detectar-la i transcriure-la (per a micros d'ambient) */
    fun start(deviceId: Int, denoise: Boolean = false, autoGain: Boolean = true) {
        stop()
        this.denoise = denoise
        this.autoGain = autoGain
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { emit("error", "perm"); return }
        if (!ready(ctx)) { emit("error", "model"); return }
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

    private fun loadRecognizer(): OfflineRecognizer {
        synchronized(loadLock) {
            recognizer?.let { return it }
            val d = dir(ctx)
            val cfg = OfflineRecognizerConfig(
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
            recognizer = r
            return r
        }
    }

    @SuppressLint("MissingPermission")
    private fun loop(deviceId: Int, my: Int) {
        var rec: AudioRecord? = null
        var vad: Vad? = null
        var den: OnlineSpeechDenoiser? = null
        try {
            if (recognizer == null) emit("loading", "")
            val t0 = System.currentTimeMillis()
            val asr = loadRecognizer()
            if (session.get() != my) return
            val loadMs = System.currentTimeMillis() - t0
            vad = Vad(null, VadModelConfig(
                sileroVadModelConfig = SileroVadModelConfig(
                    model = File(dir(ctx), VAD).absolutePath,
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
            val minBuf = AudioRecord.getMinBufferSize(SR, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            rec = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SR, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, SR * 2))
            if (rec.state != AudioRecord.STATE_INITIALIZED) { emit("error", "mic"); return }
            if (deviceId > 0 && Build.VERSION.SDK_INT >= 23) {
                val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                am.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.id == deviceId }?.let { rec.setPreferredDevice(it) }
            }
            rec.startRecording()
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
            while (running && session.get() == my) {
                val got = rec.read(buf, 0, n)
                if (got <= 0) { Thread.sleep(10); continue }
                val f = FloatArray(got)
                var e = 0.0
                for (i in 0 until got) { val v = buf[i] / 32768f; f[i] = v; e += (v * v).toDouble() }
                val now = System.currentTimeMillis()
                if (now - lastLevel > 150) {
                    lastLevel = now
                    emit("level", String.format(java.util.Locale.US, "%.2f", minOf(1.0, Math.sqrt(e / got) * 6)))
                }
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
                    } else if (fast && curLen - lastPartial >= SR * 6 / 5 && pending.get() == 0) {
                        // dispositiu ràpid: provisional cada ~1,2 s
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
                try { s.setOption("max_tokens_per_second", "12") } catch (e: Throwable) {}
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
