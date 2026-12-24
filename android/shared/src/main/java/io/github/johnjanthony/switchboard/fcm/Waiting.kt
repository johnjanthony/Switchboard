package io.github.johnjanthony.switchboard.fcm

/** A message he has not dealt with. [heard] marks a question that was read out and is still open. */
data class Waiting(val push: PushMessage, val atMs: Long, val heard: Boolean = false)

/** One message as a notification shows it. */
data class Line(val text: String, val atMs: Long)

/** The most the car reads in one go. Near 3,000 characters Android Auto was seen to stop, without a word. */
const val CAR_CHARS = 1800

/** Android shows no more in one notification. */
const val SHOWN_MESSAGES = 25

// The id prefix of the server's approval cards (server/approvals.py).
private const val APPROVAL_PREFIX = "apr-"

fun isApproval(requestId: String?): Boolean = requestId?.startsWith(APPROVAL_PREFIX) == true

/**
 * The messages that share a notification: those of one agent in one conversation. By name, since
 * a session he hands off goes on under the same one. Null for a permission request, which stands
 * alone, so that a yes can only be meant for it.
 */
fun groupOf(push: PushMessage): String? = if (isApproval(push.requestId)) null else groupOf(push.convId, push.sender)

fun groupOf(convId: String, sender: String): String = "group:$convId/$sender"

/** After [upTo] and all before it were read out: an open question stays, marked as heard. */
fun afterHearing(all: List<Waiting>, upTo: String): List<Waiting> {
	val last = all.indexOfFirst { it.push.messageId == upTo }
	return all.mapIndexedNotNull { index, it -> if (index > last) it else if (it.push.type == "question") it.copy(heard = true) else null }
}

/**
 * After he has answered [upTo]: all before it goes, but an earlier question stays as heard. The
 * server ends a question the agent is waiting on, and says so. One asked in the background it does not.
 */
fun afterAnswer(all: List<Waiting>, upTo: String): List<Waiting> = afterHearing(all, upTo).filterNot { it.push.messageId == upTo }

/** After [upTo] and all before it were swiped away. */
fun afterClearing(all: List<Waiting>, upTo: String): List<Waiting> = all.drop(all.indexOfFirst { it.push.messageId == upTo } + 1)

/**
 * What a group's notification shows, oldest first. In the car that is what gets read out: not
 * what he has heard, unless there is nothing else, and no more than [CAR_CHARS], which it says.
 */
fun linesFor(all: List<Waiting>, inCar: Boolean, textOf: (PushMessage) -> String): List<Line> {
	if (!inCar) return all.takeLast(SHOWN_MESSAGES).map { Line(textOf(it.push), it.atMs) }
	val unheard = all.filterNot { it.heard }.ifEmpty { all }
	var chars = 0
	val read = unheard.map { Line(textOf(it.push), it.atMs) }.takeLastWhile { line ->
		val isLast = chars == 0
		chars += line.text.length
		isLast || chars <= CAR_CHARS
	}
	val left = unheard.dropLast(read.size)
	if (left.isEmpty()) return read
	return listOf(Line(noteOn(left), read.first().atMs)) + read
}

/**
 * Whether swiping [swiped] away clears its conversation's unread mark: not when a message came
 * after it. [messages] are the conversation's from there on, id to type. Ids sort by time. What he
 * wrote himself and the server's notes do not count as unread.
 */
fun clearsUnread(swiped: String, messages: Map<String, String>): Boolean =
	messages.none { (id, type) -> id > swiped && type != "human" && type != "system" }

private fun noteOn(left: List<Waiting>): String {
	val questions = left.count { it.push.type == "question" }
	if (left.size == 1) return if (questions == 1) "1 earlier message is in the app, a question." else "1 earlier message is in the app."
	return "${left.size} earlier messages are in the app" + when (questions) {
		0 -> "."
		1 -> ", one of them a question."
		else -> ", $questions of them questions."
	}
}
