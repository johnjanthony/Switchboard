package io.github.johnjanthony.switchboard.reply

import android.content.Context
import android.content.Intent
import android.net.Uri

const val ACTION_REPLY = "io.github.johnjanthony.switchboard.REPLY"
const val ACTION_MARK_READ = "io.github.johnjanthony.switchboard.MARK_READ"

/** Swiped away, on the phone or in the car. */
const val ACTION_CLEARED = "io.github.johnjanthony.switchboard.CLEARED"

/** Marked as read, but to stay: he may answer it later. */
const val ACTION_MARK_READ_KEEP = "io.github.johnjanthony.switchboard.MARK_READ_KEEP"

private const val CONV_ID = "conv_id"
private const val MESSAGE_ID = "message_id"
private const val TYPE = "type"
private const val REQUEST_ID = "request_id"
private const val SESSION_ID = "session_id"
private const val SENDER = "sender"
private const val DOCUMENT = "document"
private const val SHOWN_ID = "shown_id"

/**
 * What a button of the notification [shownId] sends to [ReplyService]. Its address differs from
 * message to message. Android would otherwise take the button of an updated notification for the
 * same one, and move a reply that is being typed to a message he has not seen.
 */
fun replyIntent(context: Context, action: String, to: ReplyTo, shownId: String): Intent =
	Intent(context, ReplyService::class.java).setAction(action).setData(Uri.fromParts("switchboard", "$shownId/${to.messageId}", null))
		.putExtra(CONV_ID, to.convId).putExtra(MESSAGE_ID, to.messageId).putExtra(TYPE, to.type)
		.putExtra(REQUEST_ID, to.requestId).putExtra(SESSION_ID, to.sessionId)
		.putExtra(SENDER, to.sender).putExtra(DOCUMENT, to.document).putExtra(SHOWN_ID, shownId)

fun shownIdOf(intent: Intent): String? = intent.getStringExtra(SHOWN_ID)

fun replyToOf(intent: Intent): ReplyTo? {
	return ReplyTo(
		convId = intent.getStringExtra(CONV_ID) ?: return null,
		messageId = intent.getStringExtra(MESSAGE_ID) ?: return null,
		type = intent.getStringExtra(TYPE) ?: return null,
		requestId = intent.getStringExtra(REQUEST_ID),
		sessionId = intent.getStringExtra(SESSION_ID),
		sender = intent.getStringExtra(SENDER) ?: return null,
		document = intent.getStringExtra(DOCUMENT),
	)
}
