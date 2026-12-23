package io.github.johnjanthony.switchboard.reply

import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.util.Log

/** Takes the Reply and Mark as read buttons of a message notification. */
class ReplyService : Service() {
	override fun onBind(intent: Intent?): IBinder? = null

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		Log.i("Switchboard", "notification action ${intent?.action} for ${intent?.let(::replyToOf)?.messageId}")
		stopSelf(startId)
		return START_NOT_STICKY
	}
}
