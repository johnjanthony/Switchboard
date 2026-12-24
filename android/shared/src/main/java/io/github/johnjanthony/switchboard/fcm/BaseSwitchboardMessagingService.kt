package io.github.johnjanthony.switchboard.fcm

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import io.github.johnjanthony.switchboard.listen.ListenStore
import io.github.johnjanthony.switchboard.listen.entryFor
import io.github.johnjanthony.switchboard.listen.fetchText
import io.github.johnjanthony.switchboard.reply.OpenQuestions

/**
 * FCM handling for the phone app; the subclass supplies the activity a
 * notification tap opens. A paired Wear OS watch shows these notifications
 * through Wear OS bridging, so the watch runs no app of its own.
 */
abstract class BaseSwitchboardMessagingService : FirebaseMessagingService() {

	companion object {
		const val CHANNEL_QUESTIONS = "switchboard_questions"
		const val CHANNEL_DOCUMENTS = "switchboard_documents"
		const val CHANNEL_UPDATES = "switchboard_updates"
		// Android Auto announces only what comes in at high importance; anything less
		// just raises the count on its screen.
		const val CHANNEL_CAR = "switchboard_car"
		// Shown in the car without a sound over what is being read. Lower importance than this
		// has not been seen to show there.
		const val CHANNEL_LISTENING = "switchboard_listening"
		// Values intentionally match the server's FCM data keys (server/firebase.py).
		// When the app is in foreground, our showNotification() attaches these as
		// intent extras. When the app is in background/killed, Android handles the
		// notification itself and attaches the FCM data fields as intent extras
		// using the original key names - so we must read the same names in both paths.
		// EXTRA_AGENT_ID carries conv_id (server standardized on this in Fix 9).
		const val EXTRA_AGENT_ID = "conv_id"
		const val EXTRA_MESSAGE_ID = "message_id"
		// Set on a pull request notification: the screen its tap opens ("list").
		const val EXTRA_PR_TARGET = "pr_target"

		fun ensureChannels(context: Context) {
			if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
				val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
				manager.createNotificationChannel(
					NotificationChannel(CHANNEL_QUESTIONS, "Questions", NotificationManager.IMPORTANCE_HIGH).apply {
						description = "Agent questions requiring a response"
					}
				)
				manager.createNotificationChannel(
					NotificationChannel(CHANNEL_DOCUMENTS, "Documents", NotificationManager.IMPORTANCE_DEFAULT).apply {
						description = "Documents delivered by agents"
					}
				)
				manager.createNotificationChannel(
					NotificationChannel(CHANNEL_UPDATES, "Updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
						description = "Agent status updates and collab relay messages"
					}
				)
				manager.createNotificationChannel(
					NotificationChannel(CHANNEL_CAR, "In the car", NotificationManager.IMPORTANCE_HIGH).apply {
						description = "Updates and documents that arrive while the phone is connected to a car"
					}
				)
				manager.createNotificationChannel(
					NotificationChannel(CHANNEL_LISTENING, "Listening", NotificationManager.IMPORTANCE_DEFAULT).apply {
						description = "The document being read aloud in the car, to send a thought about it. Makes no sound"
						setSound(null, null)
						enableVibration(false)
					}
				)
			}
		}
	}

	/** The activity a notification tap opens (the app's MainActivity). */
	protected abstract val mainActivityClass: Class<*>

	override fun onMessageReceived(remoteMessage: RemoteMessage) {
		// A question that ended, however it ended: cancel its notification. Wear OS
		// bridging clears the watch's copy.
		val dismissed = dismissedMessageId(remoteMessage.data)
		if (dismissed != null) {
			MessageNotifier.clear(this, dismissed)
			OpenQuestions.of(this).remove(dismissed)
			return
		}
		// Server sends data-only messages so this runs in foreground, background,
		// and killed states. Title/body live in the data dict, not remoteMessage.notification.
		val title = remoteMessage.data["title"] ?: "Switchboard"
		val body = remoteMessage.data["body"] ?: return
		val convId = remoteMessage.data["conv_id"]
		val messageId = remoteMessage.data["message_id"]
		val messageType = remoteMessage.data["sb_message_type"] ?: "notify"

		// Warm up database connection and sync the specific conversation immediately
		if (convId != null) {
			com.google.firebase.database.FirebaseDatabase.getInstance()
				.getReference("conversations/$convId")
				.keepSynced(true)
			com.google.firebase.database.FirebaseDatabase.getInstance()
				.getReference("messages/$convId")
				.keepSynced(true)
		}

		val push = parsePush(remoteMessage.data)
		if (push != null) {
			// Before anything is stored, which may fail.
			MessageNotifier.post(this, push)
			OpenQuestions.of(this).add(push)
			entryFor(push, System.currentTimeMillis())?.let {
				ListenStore.of(this).add(it)
				fetchText(this, it.messageId)
			}
		} else {
			showNotification(title, body, convId, messageId, messageType, remoteMessage.data["pr_target"])
		}
	}

	override fun onNewToken(token: String) {
		// Topic-based messaging - token not needed by server
	}

	/** A notice that is no conversation message, and so has nothing to reply to. */
	private fun showNotification(
		title: String, body: String, channelId: String?, messageId: String?, messageType: String, prTarget: String?,
	) {
		val tag = notificationIdFor(messageId, body)
		val intent = Intent(this, mainActivityClass).apply {
			addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
			if (channelId != null) putExtra(EXTRA_AGENT_ID, channelId)
			if (messageId != null) putExtra(EXTRA_MESSAGE_ID, messageId)
			if (prTarget != null) putExtra(EXTRA_PR_TARGET, prTarget)
		}
		val pendingIntent = PendingIntent.getActivity(
			this, tag, intent,
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
		)

		val notificationChannelId = when (messageType) {
			"question" -> CHANNEL_QUESTIONS
			"document" -> CHANNEL_DOCUMENTS
			else -> CHANNEL_UPDATES
		}
		val priority = if (messageType == "question") NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT

		val builder = NotificationCompat.Builder(this, notificationChannelId)
			.setSmallIcon(android.R.drawable.ic_dialog_info)
			.setContentTitle(title)
			.setContentText(body)
			.setStyle(NotificationCompat.BigTextStyle().bigText(body))
			.setAutoCancel(true)
			.setPriority(priority)
			.setContentIntent(pendingIntent)
		val notification = builder.build()

		val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
		ensureChannels(this)
		manager.notify(tag, notification)
	}
}
