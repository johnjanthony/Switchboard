package io.github.johnjanthony.switchboard.fcm

import io.github.johnjanthony.switchboard.speech.speechParts
import org.json.JSONArray

/** A conversation message as its push carries it (server/push_text.py). */
data class PushMessage(
	val convId: String,
	val messageId: String,
	val type: String = "notify",
	val sender: String = "Switchboard",
	val conversationTitle: String? = null,
	val title: String? = null,
	val body: String = "",
	val format: String = "plain",
	/** The body is not the whole message. */
	val cut: Boolean = false,
	/** What the car reads in place of the body: a permission request's spoken form. */
	val spoken: String? = null,
	val suggestions: List<String> = emptyList(),
	val requestId: String? = null,
	val sessionId: String? = null,
	val filename: String? = null,
)

/**
 * Null for a payload that is no conversation message: a dismissal, or a pull request notice.
 * An older server names the sender only in the title.
 */
fun parsePush(data: Map<String, String>): PushMessage? {
	val type = data["sb_message_type"] ?: "notify"
	if (type == "dismiss") return null
	val title = data["title"]
	return PushMessage(
		convId = data["conv_id"] ?: return null,
		messageId = data["message_id"] ?: return null,
		type = type,
		sender = data["sender"] ?: title?.removePrefix("Question from ")?.removePrefix("Update from ") ?: "Switchboard",
		conversationTitle = data["conversation_title"],
		title = title,
		body = data["body"] ?: return null,
		format = data["format"] ?: "plain",
		cut = data["cut"] == "1",
		spoken = data["spoken"],
		suggestions = parseSuggestions(data["suggestions"]),
		requestId = data["request_id"],
		sessionId = data["session_id"],
		filename = data["filename"],
	)
}

private fun parseSuggestions(json: String?): List<String> = try {
	if (json == null) emptyList() else JSONArray(json).let { array -> List(array.length()) { array.getString(it) } }
} catch (_: Exception) {
	emptyList()
}

/** A longer message is only begun in the car, and joins the list to listen to. */
const val READ_WHOLE_CHARS = 800
private const val OPENING_CHARS = 300

/**
 * The message as the notification says it. The car reads it aloud, so there it is speech: code
 * and tables are announced, a long message is read only to the end of a sentence near its start,
 * which it says, and a question's suggested answers follow it. On the phone it is the message's
 * text without its markdown, and says in words when it was cut, since a car that is connected
 * later may read it. [restIsIn] is where a long message can be had in full.
 */
fun notificationText(push: PushMessage, inCar: Boolean, restIsIn: String = "on your phone"): String {
	if (!inCar) return asText(push, skipBlocks = false) + if (push.cut) "...\n(This is not the whole ${if (push.spoken != null) "request" else "message"}.)" else ""
	push.spoken?.let { return it }
	val text = asText(push, skipBlocks = true)
	val said = if (push.cut || text.length > READ_WHOLE_CHARS) "${opening(text)} The full message is $restIsIn." else text
	return if (push.type == "question" && push.suggestions.isNotEmpty()) "$said\n${suggested(push.suggestions)}" else said
}

private fun asText(push: PushMessage, skipBlocks: Boolean): String =
	speechParts(push.body, push.format, skipBlocks = skipBlocks).joinToString("\n").ifEmpty { push.body }

/** To the last sentence end within [OPENING_CHARS], else to the last space, else that many characters. */
private fun opening(text: String): String {
	val sentenceEnd = (minOf(OPENING_CHARS, text.length) downTo 1).firstOrNull { end ->
		text[end - 1] in ".!?" && (end == text.length || text[end].isWhitespace())
	}
	if (sentenceEnd != null) return text.substring(0, sentenceEnd)
	if (text.length <= OPENING_CHARS) return "${text.trim()}..."
	val space = (OPENING_CHARS downTo 1).firstOrNull { text[it].isWhitespace() } ?: OPENING_CHARS
	return "${text.substring(0, space).trim()}..."
}

private fun suggested(suggestions: List<String>): String {
	val answers = suggestions.map { it.trim().trimEnd('.') }
	return when (answers.size) {
		1 -> "Suggested answer: ${answers[0]}."
		2 -> "Suggested answers: ${answers[0]} or ${answers[1]}."
		else -> "Suggested answers: ${answers.dropLast(1).joinToString(", ")}, or ${answers.last()}."
	}
}
