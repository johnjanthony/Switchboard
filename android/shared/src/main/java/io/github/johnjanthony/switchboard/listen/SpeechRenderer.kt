package io.github.johnjanthony.switchboard.listen

import android.content.Context
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger

private const val TAG = "Switchboard"
private const val START_TIMEOUT_MS = 10_000L
private const val SPEAK_TIMEOUT_MS = 60_000L

/** Why a track cannot be heard, in words for John. */
class SpeechException(message: String) : IOException(message)

/**
 * Makes tracks into audio files with the phone's own voice, one at a time in the order asked.
 * [folder] gives the folder of a document.
 */
class SpeechRenderer(private val context: Context, private val folder: (String) -> File) {
	private class Engine(val tts: TextToSpeech) {
		// The utterance being made, and how it ended: null for well, else the engine's error.
		@Volatile var utterance = ""
		@Volatile var ended = CompletableDeferred<Int?>()
	}

	private val turn = Mutex()
	private val runs = AtomicInteger()
	private var engine: Engine? = null

	/** The audio of a track, made now unless it is there. */
	suspend fun file(messageId: String, index: Int, track: Track): File = turn.withLock {
		val file = File(folder(messageId), "$index.wav")
		if (!file.exists()) {
			val startedAt = SystemClock.elapsedRealtime()
			make(track.text, file)
			Log.i(TAG, "Track $index of $messageId spoken: ${track.text.length} characters in ${SystemClock.elapsedRealtime() - startedAt} ms")
		}
		file
	}

	/** Drop the audio of all tracks but those near [index], where the player is. */
	fun keepNear(messageId: String, index: Int) = drop(messageId) { it !in index - 1..index + 2 }

	fun forget(messageId: String) = drop(messageId) { true }

	/** Let go of the engine. A later track starts it again. */
	suspend fun close() = turn.withLock { shutDown() }

	private fun drop(messageId: String, which: (Int) -> Boolean) {
		folder(messageId).listFiles { it -> it.extension == "wav" && it.nameWithoutExtension.toIntOrNull()?.let(which) == true }?.forEach { it.delete() }
	}

	private fun shutDown() {
		engine?.tts?.shutdown()
		engine = null
	}

	private suspend fun make(text: String, file: File) {
		check(text.length <= TextToSpeech.getMaxSpeechInputLength()) { "A track of ${text.length} characters is too long to speak" }
		val engine = engine ?: start().also { engine = it }
		// Another name until it is whole, so that a file of the right name can always be played.
		val unfinished = File(file.path + ".part")
		file.parentFile?.mkdirs()
		val id = runs.incrementAndGet().toString()
		val ended = CompletableDeferred<Int?>()
		// In this order: late news of the one before must not end this one.
		engine.utterance = id
		engine.ended = ended
		var finished = false
		try {
			if (engine.tts.synthesizeToFile(text, null, unfinished, id) != TextToSpeech.SUCCESS) throw failed("it refused the text")
			withTimeoutOrNull(SPEAK_TIMEOUT_MS) {
				ended.await()?.let { throw failed("error $it") }
				finished = true
			}
			if (!finished) throw failed("it did not finish in time")
		} finally {
			// Skipped past, or failed.
			if (!finished) {
				engine.tts.stop()
				unfinished.delete()
			}
		}
		if (!unfinished.renameTo(file)) throw failed("its audio could not be stored")
	}

	/** The engine is let go: the next track gets a fresh one, since this one may have died. */
	private fun failed(why: String): SpeechException {
		Log.w(TAG, "The phone's text-to-speech failed: $why")
		shutDown()
		return SpeechException("The phone's voice could not read this.")
	}

	private suspend fun start(): Engine {
		val started = CompletableDeferred<Int>()
		val tts = TextToSpeech(context.applicationContext) { started.complete(it) }
		var ready = false
		try {
			if (withTimeoutOrNull(START_TIMEOUT_MS) { started.await() } != TextToSpeech.SUCCESS) {
				throw SpeechException("The phone's text-to-speech did not start.")
			}
			val voices = tts.voices.orEmpty()
			val name = chooseVoice((tts.voice ?: tts.defaultVoice)?.let(::infoOf), voices.map(::infoOf), Locale.getDefault())
				?: throw SpeechException("The phone has no voice of its own for this language. Install one in its text-to-speech settings.")
			if (name != tts.voice?.name && tts.setVoice(voices.first { it.name == name }) != TextToSpeech.SUCCESS) {
				throw SpeechException("The phone's voice could not be set.")
			}
			Log.i(TAG, "Reading with the voice $name of ${tts.defaultEngine}")
			ready = true
		} finally {
			if (!ready) tts.shutdown()
		}
		return Engine(tts).also { tts.setOnUtteranceProgressListener(listenerFor(it)) }
	}

	private fun listenerFor(engine: Engine) = object : UtteranceProgressListener() {
		override fun onStart(id: String) {}
		override fun onDone(id: String) = end(id, null)
		@Deprecated("Deprecated in Java")
		override fun onError(id: String) = end(id, TextToSpeech.ERROR)
		override fun onError(id: String, code: Int) = end(id, code)

		private fun end(id: String, error: Int?) {
			// News of an utterance that was skipped past is no news.
			if (id == engine.utterance) engine.ended.complete(error)
		}
	}

	private fun infoOf(voice: Voice) = VoiceInfo(
		voice.name, voice.locale, voice.quality,
		usable = !voice.isNetworkConnectionRequired && TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in voice.features.orEmpty(),
	)
}
