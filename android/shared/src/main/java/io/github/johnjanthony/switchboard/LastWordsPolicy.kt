package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.reply.ReplyTo

/** What a session last said, or why its turn [failed]: its node session_last/<sid>. */
data class LastWords(val text: String, val failed: Boolean, val cut: Boolean, val saidAt: String)

fun lastWordsOf(node: Map<*, *>?): LastWords? {
	val text = (node?.get("text") as? String)?.takeIf { it.isNotBlank() } ?: return null
	return LastWords(text, node["failed"] == true, node["cut"] == true, node["said_at"] as? String ?: "")
}

/** The end of it for the board; null for a session that has reported none, such as one on an older mod. */
fun lastLineOf(rec: RegistrySession): String? = rec.lastLine?.takeIf { it.isNotBlank() }

/** Who a reply goes to: this session alone, whatever conversation it is in. */
fun sessionReplyTo(rec: RegistrySession) = ReplyTo(
	convId = rec.conversationId.orEmpty(), messageId = "last-${rec.cliSessionId}", type = "last", requestId = null,
	sessionId = rec.cliSessionId, sender = rec.sender?.takeIf { it.isNotBlank() } ?: sessionBoardLabel(rec), document = null,
)

/** When the session gets a reply sent now. */
fun replyHint(rec: RegistrySession): String = when {
	rec.state == "ended" || rec.state == "lost" -> "Not running. It gets your reply when you resume it."
	rec.awaitingApproval || rec.waitingFor != null -> "Waiting at its terminal. It gets your reply once that is settled."
	rec.state == "awaiting_human" -> "It has a question open, and your reply goes to it instead of an answer."
	rec.state == "idle" -> "Idle. Your reply starts its next turn."
	else -> "Working. It gets your reply during its turn."
}

/** What a button's badge says of [count] things that wait, or null for none. */
fun countLabel(count: Int): String? = if (count <= 0) null else if (count > 9) "9+" else "$count"
