package io.github.johnjanthony.switchboard.listen

import io.github.johnjanthony.switchboard.fcm.PushMessage
import io.github.johnjanthony.switchboard.fcm.READ_WHOLE_CHARS
import io.github.johnjanthony.switchboard.fcm.isApproval
import io.github.johnjanthony.switchboard.speech.documentTitle
import io.github.johnjanthony.switchboard.speech.speechParts
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException

enum class ListenKind { DOCUMENT, MESSAGE }

/** Whether the full text has been fetched. */
enum class TextState { WAITING, READY, FAILED }

/**
 * Something to listen to: a document an agent sent, or a long message. [seconds] is its length,
 * once its text is there to estimate it from. [track] and [positionMs] are where he stopped,
 * [section] the heading he last heard, and [playedAtMs] when that was, or 0.
 */
data class ListenEntry(
	val messageId: String,
	val convId: String,
	val kind: ListenKind,
	val title: String,
	val sender: String,
	val sessionId: String?,
	val format: String,
	val receivedAtMs: Long,
	val seconds: Int?,
	val state: TextState,
	val track: Int = 0,
	val positionMs: Long = 0,
	val section: String? = null,
	val playedAtMs: Long = 0,
)

private const val MAX_ENTRIES = 30
private const val MAX_AGE_MS = 14L * 24 * 60 * 60 * 1000
private const val TITLE_CHARS = 60

/** The entry a push makes, or null for one there is nothing to listen to in. */
fun entryFor(push: PushMessage, nowMs: Long): ListenEntry? {
	fun entry(kind: ListenKind, title: String, format: String) =
		ListenEntry(push.messageId, push.convId, kind, title, push.sender, push.sessionId, format, nowMs, null, TextState.WAITING)
	if (push.type == "document") {
		val filename = push.filename ?: return null
		return entry(ListenKind.DOCUMENT, documentTitle(filename), textFormat(filename) ?: return null)
	}
	if (push.spoken != null || isApproval(push.requestId)) return null
	if (!push.cut && push.body.length <= READ_WHOLE_CHARS) return null
	return entry(ListenKind.MESSAGE, openingWords(push), push.format)
}

/** Where a message that is only begun in the car can be had in full, as the car says it. */
fun whereTheRestIs(push: PushMessage): String =
	if (entryFor(push, 0)?.kind == ListenKind.MESSAGE) "in the Switchboard audio list" else "on your phone"

/** Whether a document can be read aloud. */
fun canListen(filename: String?): Boolean = filename != null && textFormat(filename) != null

private fun textFormat(filename: String): String? = when (filename.substringAfterLast('.', "").lowercase()) {
	"md", "markdown" -> "markdown"
	"txt" -> "plain"
	else -> null
}

private fun openingWords(push: PushMessage): String {
	val opening = speechParts(push.body, push.format, TITLE_CHARS, skipBlocks = true).firstOrNull() ?: return push.sender
	val line = speechParts(push.body, push.format, skipBlocks = true).first()
	return if (opening == line) line else "$opening..."
}

/** What stays on the list, newest first. */
fun kept(entries: List<ListenEntry>, nowMs: Long): List<ListenEntry> =
	entries.filter { nowMs - it.receivedAtMs <= MAX_AGE_MS }.sortedByDescending { it.receivedAtMs }.take(MAX_ENTRIES)

// Too common to tell one title from another.
private val FILLERS = setOf("a", "an", "the", "of", "on", "in", "to", "and", "for")

private fun wordsOf(text: String): Set<String> =
	text.lowercase().split(Regex("[^\\p{L}\\p{N}]+")).filterTo(mutableSetOf()) { it.isNotEmpty() && it !in FILLERS }

/**
 * What to play for a spoken request: the title with the most of its words, the newest of
 * several. One that names nothing gets the newest document.
 */
fun bestMatch(query: String, entries: List<ListenEntry>): ListenEntry? {
	val newestFirst = entries.sortedByDescending { it.receivedAtMs }
	val asked = wordsOf(query)
	if (asked.isEmpty()) return newestFirst.firstOrNull { it.kind == ListenKind.DOCUMENT }
	return newestFirst.map { it to wordsOf(it.title).count(asked::contains) }.filter { it.second > 0 }.maxByOrNull { it.second }?.first
}

/** The line under a title. The time tells two documents of one name apart. */
fun subtitle(entry: ListenEntry, nowMs: Long): String {
	val length = when (entry.state) {
		TextState.WAITING -> "not downloaded yet"
		TextState.FAILED -> "could not be downloaded"
		TextState.READY -> entry.seconds.let { if (it == null || it < 60) "less than a minute" else "${it / 60} min" }
	}
	return listOfNotNull(entry.sender, age((nowMs - entry.receivedAtMs) / 60_000), length).joinToString(", ")
}

private fun age(minutes: Long): String? {
	fun ago(count: Long, unit: String) = "$count $unit${if (count == 1L) "" else "s"} ago"
	return when {
		minutes < 1 -> null
		minutes < 60 -> ago(minutes, "minute")
		minutes < 24 * 60 -> ago(minutes / 60, "hour")
		else -> ago(minutes / (24 * 60), "day")
	}
}

/** The text of a downloaded file, or null when it is no UTF-8 text. */
fun textOf(bytes: ByteArray): String? = try {
	Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString().removePrefix("\uFEFF").takeIf { '\u0000' !in it }
} catch (_: CharacterCodingException) {
	null
}
