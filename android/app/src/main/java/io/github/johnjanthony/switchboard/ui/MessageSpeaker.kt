package io.github.johnjanthony.switchboard.ui

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import io.github.johnjanthony.switchboard.speech.speechParts

/** Reads whole messages aloud with the phone's own voice, one at a time. Main thread only. */
class MessageSpeaker(private val context: Context) {
	/** The id of the message being read, or null. */
	var speakingId by mutableStateOf<String?>(null)
		private set

	private val main = Handler(Looper.getMainLooper())
	private var engine: TextToSpeech? = null
	private var ready = false
	private var waiting: List<String>? = null
	private var lastUtterance: String? = null
	private var runs = 0

	/** Read the message from its start, or stop if it is the one being read. */
	fun toggle(messageId: String, text: String, format: String) {
		if (speakingId == messageId) return stop()
		val parts = speechParts(text, format)
		if (parts.isEmpty()) return
		speakingId = messageId
		if (ready) speak(parts) else {
			waiting = parts
			if (engine == null) start()
		}
	}

	fun stop() {
		speakingId = null
		waiting = null
		lastUtterance = null
		engine?.stop()
	}

	fun shutdown() {
		stop()
		engine?.shutdown()
		engine = null
		ready = false
	}

	private fun start() {
		// Posted, because an engine that fails at once reports it from inside the constructor.
		engine = TextToSpeech(context.applicationContext) { status -> main.post { onStarted(status) } }
	}

	private fun onStarted(status: Int) {
		val tts = engine ?: return
		if (status != TextToSpeech.SUCCESS) {
			shutdown()
			return report()
		}
		ready = true
		tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
			override fun onStart(id: String) {}
			override fun onDone(id: String) { main.post { if (id == lastUtterance) stop() } }
			@Deprecated("Deprecated in Java")
			override fun onError(id: String) = onError(id, TextToSpeech.ERROR)
			override fun onError(id: String, code: Int) {
				main.post {
					// An error from a reading that was stopped or replaced is not news.
					if (lastUtterance?.substringBefore('/') == id.substringBefore('/')) {
						stop()
						report()
					}
				}
			}
		})
		waiting?.let { speak(it) }
		waiting = null
	}

	private fun speak(parts: List<String>) {
		val tts = engine ?: return
		val run = ++runs
		lastUtterance = "$run/${parts.lastIndex}"
		parts.forEachIndexed { i, part ->
			val mode = if (i == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
			if (tts.speak(part, mode, null, "$run/$i") != TextToSpeech.SUCCESS) {
				stop()
				return report()
			}
		}
	}

	private fun report() {
		Toast.makeText(context, "The phone's text-to-speech could not read this message", Toast.LENGTH_LONG).show()
	}
}

/** A speaker for one screen: it falls silent when the screen closes or [key] changes. */
@Composable
fun rememberMessageSpeaker(key: Any?): MessageSpeaker {
	val context = LocalContext.current
	val speaker = remember(key) { MessageSpeaker(context) }
	DisposableEffect(speaker) { onDispose { speaker.shutdown() } }
	return speaker
}
