package io.github.johnjanthony.switchboard.fcm

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationCompat.Action
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_DOCUMENTS
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_QUESTIONS
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_UPDATES
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.EXTRA_AGENT_ID
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.EXTRA_MESSAGE_ID
import io.github.johnjanthony.switchboard.reply.ACTION_MARK_READ
import io.github.johnjanthony.switchboard.reply.ACTION_REPLY
import io.github.johnjanthony.switchboard.reply.isCarConnected
import io.github.johnjanthony.switchboard.reply.replyIntent
import io.github.johnjanthony.switchboard.reply.replyTo

/**
 * A conversation message as a messaging notification. Android Auto reads one aloud and takes a
 * spoken reply only when it has the messaging style, a reply action with one text input, and a
 * mark-as-read action, neither of which opens a screen. The shade and a watch get the reply too.
 */
object MessageNotifier {
	/** The text input's key in the reply action's result. */
	const val REPLY_KEY = "reply"

	private val john: Person = Person.Builder().setName("John").setKey("john").build()

	/** Call off the main thread: it asks whether a car is connected. */
	fun post(context: Context, push: PushMessage, silent: Boolean = false) {
		BaseSwitchboardMessagingService.ensureChannels(context)
		val id = notificationIdFor(push.messageId, push.body)
		val text = notificationText(push, isCarConnected(context))
		val sender = Person.Builder().setName(push.sender).setKey(push.sessionId ?: push.sender).build()
		// The title tells two agents of one name apart. Alone it would only repeat the sender.
		val title = push.conversationTitle?.takeIf { it != push.sender }
		val style = NotificationCompat.MessagingStyle(john)
			.setConversationTitle(title)
			.setGroupConversation(title != null)
			.addMessage(text, System.currentTimeMillis(), sender)
		val notification = NotificationCompat.Builder(context, channelFor(push.type))
			.setSmallIcon(android.R.drawable.ic_dialog_info)
			.setCategory(NotificationCompat.CATEGORY_MESSAGE)
			.setStyle(style)
			.setAutoCancel(true)
			.setSilent(silent)
			.setPriority(if (push.type == "question") NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
			.setContentIntent(openIntent(context, push, id))
			.addAction(replyAction(context, push, id))
			.addInvisibleAction(markReadAction(context, push, id))
			.build()
		manager(context).notify(id, notification)
	}

	fun cancel(context: Context, messageId: String) = manager(context).cancel(notificationIdFor(messageId, messageId))

	private fun manager(context: Context) = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

	private fun channelFor(type: String) = when (type) {
		"question" -> CHANNEL_QUESTIONS
		"document" -> CHANNEL_DOCUMENTS
		else -> CHANNEL_UPDATES
	}

	private fun openIntent(context: Context, push: PushMessage, id: Int): PendingIntent {
		val intent = Intent()
			.setComponent(context.packageManager.getLaunchIntentForPackage(context.packageName)?.component)
			.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
			.putExtra(EXTRA_AGENT_ID, push.convId)
			.putExtra(EXTRA_MESSAGE_ID, push.messageId)
		return PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
	}

	private fun replyAction(context: Context, push: PushMessage, id: Int): Action {
		// Mutable, because the system writes the reply's text into it.
		val intent = PendingIntent.getService(
			context, id, replyIntent(context, ACTION_REPLY, replyTo(push)), PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
		val input = RemoteInput.Builder(REPLY_KEY).setLabel("Reply").apply {
			if (push.suggestions.isNotEmpty()) setChoices(push.suggestions.toTypedArray())
		}.build()
		return Action.Builder(android.R.drawable.ic_menu_send, "Reply", intent)
			.setSemanticAction(Action.SEMANTIC_ACTION_REPLY)
			.setShowsUserInterface(false)
			.addRemoteInput(input)
			.build()
	}

	private fun markReadAction(context: Context, push: PushMessage, id: Int): Action {
		val intent = PendingIntent.getService(
			context, id, replyIntent(context, ACTION_MARK_READ, replyTo(push)), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
		return Action.Builder(android.R.drawable.ic_menu_view, "Mark as read", intent)
			.setSemanticAction(Action.SEMANTIC_ACTION_MARK_AS_READ)
			.setShowsUserInterface(false)
			.build()
	}
}
