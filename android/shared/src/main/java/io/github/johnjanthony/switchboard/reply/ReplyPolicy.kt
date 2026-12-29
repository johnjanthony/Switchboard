package io.github.johnjanthony.switchboard.reply

import io.github.johnjanthony.switchboard.fcm.PushMessage
import io.github.johnjanthony.switchboard.fcm.isApproval
import io.github.johnjanthony.switchboard.speech.documentTitle

/** The message a reply answers. [document] is the title of the document it sent, if it sent one. */
data class ReplyTo(
	val convId: String,
	val messageId: String,
	val type: String,
	val requestId: String?,
	val sessionId: String?,
	val sender: String,
	val document: String?,
)

fun replyTo(push: PushMessage) = ReplyTo(
	push.convId, push.messageId, push.type, push.requestId, push.sessionId, push.sender,
	document = if (push.type == "document") push.filename?.let(::documentTitle) else null,
)

/**
 * What the agent is told about a reply beside its words. Nothing for a permission request,
 * whose answer must be the bare words: a note around a yes would turn it into a no.
 */
fun replyNote(to: ReplyTo, inCar: Boolean, section: String? = null): String? {
	if (isApproval(to.requestId)) return null
	val about = to.document?.let { "\"$it\"" + if (section != null) ", section \"$section\"" else "" }
	return when {
		inCar -> "Dictated in the car${if (about != null) " while listening to $about" else ""}. " +
			"More may follow. Keep any answer to a few plain spoken sentences."
		about != null -> "About the document $about."
		else -> null
	}
}

/** The message_commands entry for a reply (server/notification_replies.py). */
fun replyCommand(to: ReplyTo, text: String, spokenAtIso: String, note: String?): Map<String, Any> {
	val replyTo = buildMap<String, Any> {
		put("message_id", to.messageId)
		put("type", to.type)
		to.requestId?.let { put("request_id", it) }
		to.sessionId?.let { put("session_id", it) }
		put("sender", to.sender)
	}
	return buildMap {
		put("conversation_id", to.convId)
		put("text", text)
		put("issued_at", spokenAtIso)
		put("via", "notification")
		note?.let { put("note", it) }
		put("reply_to", replyTo)
	}
}

/** Whether a question is dealt with once its reply has come to [state]. "Unclear" leaves it open, and a reply that failed was no answer. */
fun endsQuestion(state: String): Boolean = state in setOf("delivered", "held", "answered", "ended")

/**
 * What John is told about a reply, with his words, or null when it was delivered. [state] is
 * the server's receipt, or "late" or "expired" when none has come.
 */
fun replyNotice(state: String, sender: String, text: String): String? {
	val news = when (state) {
		"delivered" -> return null
		"held" -> "$sender is not running. Your thought is saved, and it will get it if you resume the session."
		"answered" -> "You had already answered that permission request, so this was not passed on."
		"unclear" -> "That was not a clear yes, so the permission request is still open. Say allow or deny."
		"ended" -> "That permission request was already over, so this changed nothing."
		"overtaken" -> "$sender has a question open for you, so this was not sent. Answer that question in its own message: a reply here would close it."
		"late" -> "Your reply to $sender has not reached Switchboard yet. It will keep trying for a day."
		"expired" -> "Your reply to $sender did not get through within a day, so it was dropped."
		else -> "Your reply to $sender could not be delivered."
	}
	return "$news You said: $text"
}
