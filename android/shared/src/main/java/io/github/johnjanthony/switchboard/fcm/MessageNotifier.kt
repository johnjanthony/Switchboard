package io.github.johnjanthony.switchboard.fcm

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationCompat.Action
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.os.bundleOf
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_CAR
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_LISTENING
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.CHANNEL_QUESTIONS
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.EXTRA_AGENT_ID
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService.Companion.EXTRA_MESSAGE_ID
import io.github.johnjanthony.switchboard.listen.ListenEntry
import io.github.johnjanthony.switchboard.listen.whereTheRestIs
import io.github.johnjanthony.switchboard.reply.ACTION_CLEARED
import io.github.johnjanthony.switchboard.reply.ACTION_MARK_READ
import io.github.johnjanthony.switchboard.reply.ACTION_MARK_READ_KEEP
import io.github.johnjanthony.switchboard.reply.ACTION_REPLY
import io.github.johnjanthony.switchboard.reply.ReplyTo
import io.github.johnjanthony.switchboard.reply.isCarConnected
import io.github.johnjanthony.switchboard.reply.replyIntent
import io.github.johnjanthony.switchboard.reply.replyTo
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Conversation messages as messaging notifications: those of one agent in one conversation
 * together, a permission request alone. Android Auto reads one aloud and takes a spoken reply
 * only when it has the messaging style, a reply action with one text input, and a mark-as-read
 * action, neither of which opens a screen. The shade and a watch get the reply too.
 *
 * Every button names the last message its notification was built with, so what he does never
 * reaches one that came in while he was listening or speaking. Call all of it off the main
 * thread: it asks whether a car is connected, and taking one down can take seconds.
 */
object MessageNotifier {
	/** The text input's key in the reply action's result. */
	const val REPLY_KEY = "reply"

	// Notification.FLAG_LIFETIME_EXTENDED_BY_DIRECT_REPLY, which apps are not given by name.
	private const val KEPT_AFTER_REPLY = 0x00010000
	private const val CLEAR_ATTEMPTS = 8
	private const val CLEAR_WAIT_MS = 250L
	private const val SETTLE_MS = 2000L
	private const val SETTLE_ATTEMPTS = 5

	// What a notification shows, kept with it.
	private const val SHOWN_CONV = "switchboard.conversation"
	private const val SHOWN_GROUP = "switchboard.group"
	private const val SHOWN_LAST = "switchboard.last"
	private const val SHOWN_STATE = "switchboard.state"

	private val settling = Executors.newSingleThreadScheduledExecutor()

	private val john: Person = Person.Builder().setName("John").setKey("john").build()

	/** A message that has just come in, or a question that is asked again. */
	@Synchronized fun post(context: Context, push: PushMessage) {
		val group = groupOf(push)
		if (group != null) {
			try {
				WaitingMessages.of(context).add(push)
				return showGroup(context, group, quiet = false)
			} catch (e: IOException) {
				// A full disk must not keep it from him. It stands alone then.
				Log.e("Switchboard", "A message could not be stored", e)
			}
		}
		val inCar = isCarConnected(context)
		show(context, push.messageId, push, listOf(lineOf(push, inCar)), replyTo(push), channelFor(push.type, inCar))
	}

	/** A group's notification as it is now, without a sound, or none if nothing is left of it. One that is not showing stays away. */
	@Synchronized fun refresh(context: Context, group: String) {
		if (WaitingMessages.of(context).of(group).isEmpty()) clear(context, group) else if (shown(context, group) != null) showGroup(context, group, quiet = true)
	}

	/** A car was connected or left: what is read aloud is cut to what the car manages, and the phone shows all of it. */
	@Synchronized fun refreshAll(context: Context) = groupsShown(context).forEach { refresh(context, it) }

	/** A message that has ended, such as a question that was answered elsewhere. */
	@Synchronized fun ended(context: Context, messageId: String) {
		val group = WaitingMessages.of(context).remove(messageId)
		if (group != null) refresh(context, group) else clear(context, messageId)
	}

	/** He has opened the conversation, so there is nothing left to tell him about it. */
	@Synchronized fun clearConversation(context: Context, convId: String) {
		val waiting = WaitingMessages.of(context).clearConversation(convId)
		// One he answered in the car is still showing, with nothing waiting behind it.
		(waiting + groupsShown(context, convId)).distinct().forEach { clear(context, it) }
	}

	/** He has heard the notification [shownId] up to its message [to]. A question stays, as this is its only sign on the phone. */
	@Synchronized fun heard(context: Context, shownId: String, to: ReplyTo) {
		val waiting = WaitingMessages.of(context)
		val before = waiting.of(shownId)
		if (before.isEmpty()) {
			if (to.type != "question") cancel(context, shownId)
			return
		}
		waiting.heard(shownId, to.messageId)
		if (waiting.of(shownId).size != before.size) refresh(context, shownId)
	}

	/** He has answered it. What came in since, and an earlier question, stay. */
	@Synchronized fun answered(context: Context, shownId: String, to: ReplyTo) {
		WaitingMessages.of(context).answered(shownId, to.messageId)
		showRest(context, shownId)
	}

	/** He has swiped it away. What came in since stays. */
	@Synchronized fun swiped(context: Context, shownId: String, to: ReplyTo) {
		WaitingMessages.of(context).clear(shownId, to.messageId)
		showRest(context, shownId)
	}

	private fun showRest(context: Context, shownId: String) =
		if (WaitingMessages.of(context).of(shownId).isEmpty()) cancel(context, shownId) else refresh(context, shownId)

	/** Whether any message of the conversation shows, a permission request included. */
	fun isShowing(context: Context, convId: String): Boolean = manager(context).activeNotifications.any { it.notification.extras.getString(SHOWN_CONV) == convId }

	private fun groupsShown(context: Context, convId: String? = null): List<String> =
		manager(context).activeNotifications.map { it.notification.extras }.filter { convId == null || it.getString(SHOWN_CONV) == convId }.mapNotNull { it.getString(SHOWN_GROUP) }

	private fun shown(context: Context, shownId: String): Notification? {
		val id = notificationIdFor(shownId, shownId)
		return manager(context).activeNotifications.firstOrNull { it.id == id && it.tag == null }?.notification
	}

	private fun showGroup(context: Context, group: String, quiet: Boolean, attempt: Int = 1) {
		val waiting = WaitingMessages.of(context).of(group)
		val last = waiting.lastOrNull()?.push ?: return clear(context, group)
		val inCar = isCarConnected(context)
		val lines = linesFor(waiting, inCar) { textFor(it, inCar) }
		show(context, group, last, lines, replyTo(last), channelFor(last.type, inCar, quiet), quiet, state = stateOf(waiting, inCar))
		settling.schedule({ settle(context, group, attempt) }, SETTLE_MS, TimeUnit.MILLISECONDS)
	}

	/**
	 * Android refuses to update a notification while an app posts many in a short time, as when the
	 * phone comes back online, and says nothing. So it is looked at again once things are quiet.
	 */
	@Synchronized private fun settle(context: Context, group: String, attempt: Int) {
		val waiting = WaitingMessages.of(context).of(group)
		val showing = shown(context, group)?.extras ?: return
		if (waiting.isEmpty() || showing.getInt(SHOWN_STATE) == stateOf(waiting, isCarConnected(context))) return
		Log.w("Switchboard", "A notification of ${waiting.size} messages was not updated, attempt $attempt")
		val hasLast = showing.getString(SHOWN_LAST) == waiting.last().push.messageId
		if (attempt < SETTLE_ATTEMPTS) showGroup(context, group, quiet = hasLast, attempt + 1)
	}

	private fun stateOf(waiting: List<Waiting>, inCar: Boolean): Int = (waiting.map { it.push.messageId to it.heard } to inCar).hashCode()

	private fun textFor(push: PushMessage, inCar: Boolean) = notificationText(push, inCar, whereTheRestIs(push))

	private fun lineOf(push: PushMessage, inCar: Boolean) = Line(textFor(push, inCar), System.currentTimeMillis())

	/**
	 * What became of a reply, from Switchboard itself. Answering it answers the same message
	 * again. It goes out as loud as a question: in the car nothing else says that a reply failed.
	 */
	fun postNotice(context: Context, key: String, to: ReplyTo, text: String) {
		val push = PushMessage(to.convId, noticeId(key), body = text)
		show(context, push.messageId, push, listOf(lineOf(push, isCarConnected(context))), to, CHANNEL_QUESTIONS)
	}

	/**
	 * A document's own message once more while he listens to it, so that he can send a thought
	 * about it. The car goes on taking answers to it.
	 */
	fun postListening(context: Context, entry: ListenEntry) {
		val push = PushMessage(
			entry.convId, entry.messageId, type = "document", sender = entry.sender, sessionId = entry.sessionId,
			body = "You are listening to ${entry.title}. Reply to send a thought about it.",
		)
		val to = replyTo(push).copy(document = entry.title)
		show(context, push.messageId, push, listOf(lineOf(push, isCarConnected(context))), to, CHANNEL_LISTENING, readAction = ACTION_MARK_READ_KEEP)
	}

	fun cancel(context: Context, shownId: String) = manager(context).cancel(notificationIdFor(shownId, shownId))

	/**
	 * Take down what has ended or been answered, unless more has come in for the group. Android
	 * keeps a notification that was replied to and ignores its app's cancel until the app has
	 * posted it again. In the car it is left to stay: the rest of a long answer is said to it.
	 */
	@Synchronized fun clear(context: Context, shownId: String) {
		if (WaitingMessages.of(context).of(shownId).isNotEmpty()) return
		val manager = manager(context)
		val id = notificationIdFor(shownId, shownId)
		val notification = shown(context, shownId) ?: return
		if (notification.flags and KEPT_AFTER_REPLY == 0) return manager.cancel(id)
		if (isCarConnected(context)) return
		manager.notify(id, Notification.Builder.recoverBuilder(context, notification).setOnlyAlertOnce(true).build())
		// Android takes a moment to post it, and until then ignores a cancel as before. It lists
		// the new one at once, so the only sign that a cancel took is that nothing is shown.
		for (attempt in 1..CLEAR_ATTEMPTS) {
			Thread.sleep(CLEAR_WAIT_MS)
			manager.cancel(id)
			Thread.sleep(CLEAR_WAIT_MS)
			if (shown(context, shownId) == null) return
		}
	}

	fun cancelNotice(context: Context, key: String) = cancel(context, noticeId(key))

	private fun noticeId(key: String) = "notice-$key"

	/** [shownId] is what the notification is known by: a group, or a message that stands alone. [last] is what a reply answers. */
	private fun show(
		context: Context, shownId: String, last: PushMessage, lines: List<Line>, to: ReplyTo, channel: String,
		quiet: Boolean = false, readAction: String = ACTION_MARK_READ, state: Int = 0,
	) {
		BaseSwitchboardMessagingService.ensureChannels(context)
		val sender = Person.Builder().setName(last.sender).setKey(last.sessionId ?: last.sender).build()
		// The title tells two agents of one name apart. Alone it would only repeat the sender.
		val title = last.conversationTitle?.takeIf { it != last.sender }
		val style = NotificationCompat.MessagingStyle(john).setConversationTitle(title).setGroupConversation(title != null)
		for (line in lines) style.addMessage(line.text, line.atMs, sender)
		val buttons = Buttons(context, shownId, last, to)
		val isGroup = shownId == groupOf(last)
		val shownAs = bundleOf(SHOWN_CONV to last.convId, SHOWN_GROUP to shownId.takeIf { isGroup }, SHOWN_LAST to last.messageId, SHOWN_STATE to state)
		val notification = NotificationCompat.Builder(context, channel)
			.setSmallIcon(android.R.drawable.ic_dialog_info)
			.setCategory(NotificationCompat.CATEGORY_MESSAGE)
			.setStyle(style)
			.setAutoCancel(true)
			.setOnlyAlertOnce(quiet)
			.setPriority(if (channel == CHANNEL_QUESTIONS || channel == CHANNEL_CAR) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
			.setContentIntent(buttons.open())
			// A permission request that is swiped away is still open, and so is its mark in the app.
			.setDeleteIntent(if (isGroup) buttons.cleared() else null)
			.addExtras(shownAs)
			.addAction(buttons.reply())
			.addInvisibleAction(buttons.markRead(readAction))
			.build()
		manager(context).notify(notificationIdFor(shownId, shownId), notification)
	}

	private fun manager(context: Context) = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

	/** What a notification can do. Android tells intents apart by [code], so one built later leaves an earlier one as it was. */
	private class Buttons(private val context: Context, private val shownId: String, private val last: PushMessage, private val to: ReplyTo) {
		private val code = "$shownId ${last.messageId}".hashCode()

		fun open(): PendingIntent {
			val intent = Intent()
				.setComponent(context.packageManager.getLaunchIntentForPackage(context.packageName)?.component)
				.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
				// A session may have no conversation to open.
				.putExtra(EXTRA_AGENT_ID, last.convId.ifEmpty { null })
				.putExtra(EXTRA_MESSAGE_ID, last.messageId)
			return PendingIntent.getActivity(context, code, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
		}

		fun reply(): Action {
			// Mutable, because the system writes the reply's text into it.
			val input = RemoteInput.Builder(REPLY_KEY).setLabel("Reply").apply {
				if (last.suggestions.isNotEmpty()) setChoices(last.suggestions.toTypedArray())
			}.build()
			return Action.Builder(android.R.drawable.ic_menu_send, "Reply", service(ACTION_REPLY, PendingIntent.FLAG_MUTABLE))
				.setSemanticAction(Action.SEMANTIC_ACTION_REPLY)
				.setShowsUserInterface(false)
				// Android Auto would offer answers of its own in place of the Reply button, and a "Yes"
				// that it made up must not be one tap away on a permission request.
				.setAllowGeneratedReplies(false)
				.addRemoteInput(input)
				.build()
		}

		fun markRead(action: String): Action =
			Action.Builder(android.R.drawable.ic_menu_view, "Mark as read", service(action, PendingIntent.FLAG_IMMUTABLE))
				.setSemanticAction(Action.SEMANTIC_ACTION_MARK_AS_READ)
				.setShowsUserInterface(false)
				.build()

		fun cleared(): PendingIntent = service(ACTION_CLEARED, PendingIntent.FLAG_IMMUTABLE)

		private fun service(action: String, mutability: Int): PendingIntent =
			PendingIntent.getService(context, code, replyIntent(context, action, to, shownId), mutability or PendingIntent.FLAG_UPDATE_CURRENT)
	}
}
