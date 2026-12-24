package io.github.johnjanthony.switchboard.listen

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.FileDataSource
import kotlinx.coroutines.runBlocking
import java.io.InterruptedIOException

/** Where the player finds the audio of a track. The file is made when it is first opened. */
fun trackUri(messageId: String, index: Int): Uri = Uri.parse("speech://$messageId/$index")

/** In place of audio, a sentence the player shows as its error. */
fun noticeUri(text: String): Uri = Uri.Builder().scheme("speech").authority("notice").appendQueryParameter(SAY, text).build()

private const val SAY = "say"

/**
 * Gives the player a track's audio file, and waits for it to be made if need be. The player opens
 * the next track while one plays, which is what has it ready in time. Runs on the player's
 * loading thread, which it interrupts when a track is no longer wanted.
 */
@OptIn(UnstableApi::class)
class SpeechDataSource private constructor(
	private val renderer: SpeechRenderer,
	private val trackAt: (messageId: String, index: Int) -> Track?,
) : BaseDataSource(/* isNetwork= */ false) {
	private val file = FileDataSource()
	private var uri: Uri? = null
	private var opened = false

	override fun open(dataSpec: DataSpec): Long {
		transferInitializing(dataSpec)
		uri = dataSpec.uri
		dataSpec.uri.getQueryParameter(SAY)?.let { throw SpeechException(it) }
		val messageId = checkNotNull(dataSpec.uri.authority)
		val index = checkNotNull(dataSpec.uri.lastPathSegment).toInt()
		val track = trackAt(messageId, index) ?: throw SpeechException("This document is no longer on the phone.")
		val audio = try {
			runBlocking { renderer.file(messageId, index, track) }
		} catch (_: InterruptedException) {
			throw InterruptedIOException()
		}
		val length = file.open(dataSpec.withUri(Uri.fromFile(audio)))
		opened = true
		transferStarted(dataSpec)
		return length
	}

	override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
		val count = file.read(buffer, offset, length)
		if (count != C.RESULT_END_OF_INPUT) bytesTransferred(count)
		return count
	}

	override fun getUri(): Uri? = uri

	override fun close() {
		uri = null
		file.close()
		if (opened) {
			opened = false
			transferEnded()
		}
	}

	class Factory(private val renderer: SpeechRenderer, private val trackAt: (messageId: String, index: Int) -> Track?) : DataSource.Factory {
		override fun createDataSource(): DataSource = SpeechDataSource(renderer, trackAt)
	}
}
