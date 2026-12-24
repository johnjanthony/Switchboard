package io.github.johnjanthony.switchboard.fcm

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationCompat.Action
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_CAR
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_LISTENING
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_QUESTIONS
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.EXTRA_AGENT_ID
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.EXTRA_MESSAGE_ID
import io.github.johnjanthony.switchboard.listen.ListenEntry
import io.github.johnjanthony.switchboard.listen.whereTheRestIs
import io.github.johnjanthony.switchboard.reply.ACTION_MARK_READ
import io.github.johnjanthony.switchboard.reply.ACTION_MARK_READ_KEEP
import io.github.johnjanthony.switchboard.reply.ACTION_REPLY
import io.github.johnjanthony.switchboard.reply.ReplyTo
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

	// Notification.FLAG_LIFETIME_EXTENDED_BY_DIRECT_REPLY, which apps are not given by name.
	private const val KEPT_AFTER_REPLY = 0x00010000
	private const val CLEAR_ATTEMPTS = 8
	private const val CLEAR_WAIT_MS = 250L

	private val john: Person = Person.Builder().setName("John").setKey("john").build()

	/** Call off the main thread: it asks whether a car is connected. */
	fun post(context: Context, push: PushMessage, silent: Boolean = false) {
		val inCar = isCarConnected(context)
		show(context, push, replyTo(push), channelFor(push.type, inCar), inCar, silent)
	}

	/**
	 * What became of a reply, from Switchboard itself. Answering it answers the same message
	 * again. It goes out as loud as a question: in the car nothing else says that a reply failed.
	 */
	fun postNotice(context: Context, key: String, to: ReplyTo, text: String) =
		show(context, PushMessage(to.convId, noticeId(key), body = text), to, CHANNEL_QUESTIONS, isCarConnected(context), silent = false)

	/**
	 * A document's own message once more while he listens to it, so that he can send a thought
	 * about it. The car goes on taking answers to it.
	 */
	fun postListening(context: Context, entry: ListenEntry) {
		val push = PushMessage(
			entry.convId, entry.messageId, type = "document", sender = entry.sender, sessionId = entry.sessionId,
			body = "You are listening to ${entry.title}. Reply to send a thought about it.",
		)
		show(context, push, replyTo(push).copy(document = entry.title), CHANNEL_LISTENING, isCarConnected(context), silent = false, readAction = ACTION_MARK_READ_KEEP)
	}

	fun cancel(context: Context, messageId: String) = manager(context).cancel(notificationIdFor(messageId, messageId))

	/**
	 * Take down a message that has ended or been answered. Android keeps a notification that was
	 * replied to and ignores its app's cancel until the app has posted it again. In the car it is
	 * left to stay: the rest of a long answer is said to the same message. Call off the main thread.
	 */
	fun clear(context: Context, messageId: String) {
		val manager = manager(context)
		val id = notificationIdFor(messageId, messageId)
		fun shown() = manager.activeNotifications.firstOrNull { it.id == id && it.tag == null }?.notification
		val notification = shown() ?: return
		if (notification.flags and KEPT_AFTER_REPLY == 0) return manager.cancel(id)
		if (isCarConnected(context)) return
		manager.notify(id, Notification.Builder.recoverBuilder(context, notification).setOnlyAlertOnce(true).build())
		// Android takes a moment to post it, and until then ignores a cancel as before. It lists
		// the new one at once, so the only sign that a cancel took is that nothing is shown.
		for (attempt in 1..CLEAR_ATTEMPTS) {
			Thread.sleep(CLEAR_WAIT_MS)
			manager.cancel(id)
			Thread.sleep(CLEAR_WAIT_MS)
			if (shown() == null) return
		}
	}

	fun cancelNotice(context: Context, key: String) = cancel(context, noticeId(key))

	private fun noticeId(key: String) = "notice-$key"

	private fun show(
		context: Context, push: PushMessage, to: ReplyTo, channel: String, inCar: Boolean, silent: Boolean, readAction: String = ACTION_MARK_READ,
	) {
		BaseSwitchboardMessagingService.ensureChannels(context)
		val id = notificationIdFor(push.messageId, push.body)
		val text = notificationText(push, inCar, whereTheRestIs(push))
		val sender = Person.Builder().setName(push.sender).setKey(push.sessionId ?: push.sender).build()
		// The title tells two agents of one name apart. Alone it would only repeat the sender.
		val title = push.conversationTitle?.takeIf { it != push.sender }
		val style = NotificationCompat.MessagingStyle(john)
			.setConversationTitle(title)
			.setGroupConversation(title != null)
			.addMessage(text, System.currentTimeMillis(), sender)
		val notification = NotificationCompat.Builder(context, channel)
			.setSmallIcon(android.R.drawable.ic_dialog_info)
			.setCategory(NotificationCompat.CATEGORY_MESSAGE)
			.setStyle(style)
			.setAutoCancel(true)
			.setSilent(silent)
			.setPriority(if (channel == CHANNEL_QUESTIONS || channel == CHANNEL_CAR) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
			.setContentIntent(openIntent(context, push, id))
			.addAction(replyAction(context, to, push, id))
			.addInvisibleAction(markReadAction(context, push, id, readAction))
			.build()
		manager(context).notify(id, notification)
	}

	private fun manager(context: Context) = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

	private fun openIntent(context: Context, push: PushMessage, id: Int): PendingIntent {
		val intent = Intent()
			.setComponent(context.packageManager.getLaunchIntentForPackage(context.packageName)?.component)
			.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
			.putExtra(EXTRA_AGENT_ID, push.convId)
			.putExtra(EXTRA_MESSAGE_ID, push.messageId)
		return PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
	}

	private fun replyAction(context: Context, to: ReplyTo, push: PushMessage, id: Int): Action {
		// Mutable, because the system writes the reply's text into it.
		val intent = PendingIntent.getService(
			context, id, replyIntent(context, ACTION_REPLY, to, push.messageId), PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
		val input = RemoteInput.Builder(REPLY_KEY).setLabel("Reply").apply {
			if (push.suggestions.isNotEmpty()) setChoices(push.suggestions.toTypedArray())
		}.build()
		return Action.Builder(android.R.drawable.ic_menu_send, "Reply", intent)
			.setSemanticAction(Action.SEMANTIC_ACTION_REPLY)
			.setShowsUserInterface(false)
			// Android Auto would offer answers of its own in place of the Reply button, and a "Yes"
			// that it made up must not be one tap away on a permission request.
			.setAllowGeneratedReplies(false)
			.addRemoteInput(input)
			.build()
	}

	private fun markReadAction(context: Context, push: PushMessage, id: Int, action: String): Action {
		val intent = PendingIntent.getService(
			context, id, replyIntent(context, action, replyTo(push), push.messageId), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
		return Action.Builder(android.R.drawable.ic_menu_view, "Mark as read", intent)
			.setSemanticAction(Action.SEMANTIC_ACTION_MARK_AS_READ)
			.setShowsUserInterface(false)
			.build()
	}
}
