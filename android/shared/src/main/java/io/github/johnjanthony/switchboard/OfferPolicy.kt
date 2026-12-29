package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ChannelMessage
import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.Pending
import io.github.johnjanthony.switchboard.reply.ReplyTo

/**
 * The replies each message still offers, by message id: those of an agent's newest message, until
 * John sends anything, and never while that agent is one of [askingSenders]. A tapped offer must
 * not close a question. Operator's dashboard/derive.js has the same rule.
 *
 * [messages] may be in any order. The ids say which is newer, while on the screen an answer
 * stands under its question. [taken] are the messages whose offer he took on this phone.
 */
fun liveOffers(
	messages: List<Pair<String, ChannelMessage>>, askingSenders: Set<String>, taken: Set<String>, isSending: Boolean, isActive: Boolean,
): Map<String, List<String>> {
	if (!isActive || isSending) return emptyMap()
	val heardFrom = mutableSetOf<String>()
	val live = mutableMapOf<String, List<String>>()
	for ((id, message) in messages.sortedByDescending { it.first }) {
		if (message.type == "human") break
		val isNewest = heardFrom.add(message.sender)
		val replies = message.suggestions.orEmpty()
		if (isNewest && message.type == "notify" && replies.isNotEmpty() && id !in taken && message.sender !in askingSenders) live[id] = replies
	}
	return live
}

/** The agents with a question open that a message to them would close. One asked in the background stays open. */
fun askingSenders(questions: Collection<Pending>): Set<String> =
	questions.filter { !it.cancelled && !it.background }.mapTo(mutableSetOf()) { it.sender }

/** Whom a reply to the offer of [messageId] goes to: the one member of that name, if there is exactly one. Without one the server looks for the agent by its name. */
fun offerReplyTo(convId: String, messageId: String, sender: String, members: List<ConversationMember>): ReplyTo {
	val session = members.filter { it.sender == sender }.singleOrNull()?.cliSessionId?.ifBlank { null }
	return ReplyTo(convId, messageId, type = "notify", requestId = null, sessionId = session, sender = sender, document = null)
}

/** Whether words of his have yet to reach the conversation: a message typed in the app, or a reply from a notification or an offer ([isReplyQueued]). */
fun areWordsOnTheirWay(sends: List<PendingSend>, isReplyQueued: Boolean): Boolean =
	isReplyQueued || sends.any { it.state != PendingSendState.EXPIRED && it.state != PendingSendState.NOT_DELIVERED }

/** The conversation of a message_commands entry that is a reply to one agent. The list of pending sends leaves these out. */
fun queuedReplyConversation(entry: Any?): String? {
	val map = entry as? Map<*, *> ?: return null
	return (map["conversation_id"] as? String)?.takeIf { map["via"] == "notification" && it.isNotEmpty() }
}
