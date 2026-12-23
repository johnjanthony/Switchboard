package io.github.johnjanthony.switchboard.reply

import java.time.Instant

/**
 * A reply on its way: [key] is its message_commands entry, and so its receipt's, from the start.
 * [shownId] is the notification it was given to: the message's own, or a notice about it.
 */
data class OutboxReply(
	val key: String,
	val to: ReplyTo,
	val text: String,
	val note: String?,
	val spokenAtMs: Long,
	val toldLate: Boolean = false,
	val shownId: String = to.messageId,
)

enum class SendStep { WRITE, WAIT, FINISH, EXPIRE }

// The server's own limit for a reply (server/command_freshness.py).
const val REPLY_LIFETIME_MS = 24 * 60 * 60 * 1000L
const val REPLY_LATE_MS = 10 * 60 * 1000L

/**
 * What to do about a stored reply, given its receipt and whether its entry still waits for the
 * server. One that is in neither place is written, under the same key, so the server delivers it
 * once however often that happens.
 */
fun nextStep(reply: OutboxReply, receipt: String?, queued: Boolean, nowMs: Long): SendStep = when {
	receipt != null -> SendStep.FINISH
	nowMs - reply.spokenAtMs >= REPLY_LIFETIME_MS -> SendStep.EXPIRE
	queued -> SendStep.WAIT
	else -> SendStep.WRITE
}

/** How long from now until John is told that a reply has not got through. */
fun lateCheckDelay(reply: OutboxReply, nowMs: Long): Long = maxOf(0L, reply.spokenAtMs + REPLY_LATE_MS - nowMs)

fun isoOf(epochMs: Long): String = Instant.ofEpochMilli(epochMs).toString()
