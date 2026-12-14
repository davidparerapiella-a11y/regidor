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
    private var thread: Thread? = null
    private val decoder = Executors.newSingleThreadExecutor()
    private val pending = AtomicInteger(0)
    private val session = AtomicInteger(0)

    fun isRunning() = running

    fun start(deviceId: Int) {
        stop()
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
        try {
            if (recognizer == null) emit("loading", "")
            val t0 = System.currentTimeMillis()
            val asr = loadRecognizer()
            if (session.get() != my) return
            val loadMs = System.currentTimeMillis() - t0
            vad = Vad(null, VadModelConfig(
                sileroVadModelConfig = SileroVadModelConfig(
                    model = File(dir(ctx), VAD).absolutePath,
                    threshold = 0.45f,
                    minSilenceDuration = 0.35f,
                    minSpeechDuration = 0.2f,
                    windowSize = 512,
                    maxSpeechDuration = 8.0f,
                ),
                sampleRate = SR, numThreads = 1,
            ))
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
            val cur = ArrayList<FloatArray>()       // la frase que s'està dient ara
            var curLen = 0
            var lastPartial = 0
            var lastLevel = 0L
            while (running && session.get() == my) {
                val got = rec.read(buf, 0, n)
                if (got <= 0) { Thread.sleep(10); continue }
                val f = FloatArray(got)
                var e = 0.0
                for (i in 0 until got) { val v = buf[i] / 32768f; f[i] = v; e += (v * v).toDouble() }
                val now = System.currentTimeMillis()
                if (now - lastLevel > 150) {
                    lastLevel = now
                    val rms = Math.sqrt(e / got)
                    emit("level", String.format(java.util.Locale.US, "%.2f", minOf(1.0, rms * 6)))
                }
                vad.acceptWaveform(f)
                val speaking = vad.isSpeechDetected()
                if (speaking) {
                    if (cur.isEmpty()) { cur.addAll(pre); curLen = pre.sumOf { it.size } }
                    cur.add(f); curLen += got
                } else {
                    pre.addLast(f); while (pre.size > 10) pre.removeFirst()
                }
                while (!vad.empty()) {
                    val seg = vad.front(); vad.pop()
                    cur.clear(); curLen = 0; lastPartial = 0
                    submit(asr, seg.samples, true, my)
                }
                // rèplica llarga: resultat provisional cada 2,5 s (només si el descodificador està lliure)
                if (speaking && curLen - lastPartial >= SR * 5 / 2 && pending.get() == 0) {
                    lastPartial = curLen
                    val all = FloatArray(curLen); var o = 0
                    for (c in cur) { System.arraycopy(c, 0, all, o, c.size); o += c.size }
                    submit(asr, all, false, my)
                }
                if (curLen > SR * 25) { cur.clear(); curLen = 0; lastPartial = 0 }
            }
        } catch (t: Throwable) {
            emit("error", "whisper:" + (t.message ?: t.javaClass.simpleName))
        } finally {
            try { rec?.stop() } catch (t: Throwable) {}
            try { rec?.release() } catch (t: Throwable) {}
            try { vad?.release() } catch (t: Throwable) {}
            if (session.get() == my) emit("stopped", "")
        }
    }

    private fun submit(asr: OfflineRecognizer, samples: FloatArray, final: Boolean, my: Int) {
        if (samples.size < SR / 5) return
        pending.incrementAndGet()
        decoder.execute {
            try {
                if (session.get() != my) return@execute
                // si anem molt endarrerits, els provisionals ja no serveixen
                if (!final && pending.get() > 1) return@execute
                val t = System.currentTimeMillis()
                val s = asr.createStream()
                try { s.setOption("max_tokens_per_second", "12") } catch (e: Throwable) {}
                s.acceptWaveform(samples, SR)
                asr.decode(s)
                val text = asr.getResult(s).text.trim()
                s.release()
                if (session.get() != my) return@execute
                val ms = System.currentTimeMillis() - t
                if (text.isNotEmpty() && text.any { it.isLetter() }) emit(if (final) "final" else "partial", text)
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
