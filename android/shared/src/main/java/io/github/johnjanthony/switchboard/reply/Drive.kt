package io.github.johnjanthony.switchboard.reply

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.core.content.ContextCompat
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import kotlinx.coroutines.runBlocking
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/** What has been done since the car was connected. */
class OncePerDrive {
	private val done = ConcurrentHashMap.newKeySet<String>()

	/** Whether this is the first time for [what] on this drive. From now on it is not. */
	fun first(what: String): Boolean = done.add(what)

	fun ended() = done.clear()
}

/** This drive, for as long as the process lives. A process that is started anew takes it for a new one. */
val DRIVE = OncePerDrive()

/**
 * Android Auto sends this when a car is connected and when it is left. A process that Android
 * has frozen hears of both only later, so either one starts a new drive.
 */
fun watchDrives(context: Context) {
	val receiver = object : BroadcastReceiver() {
		override fun onReceive(context: Context, intent: Intent) {
			DRIVE.ended()
			thread(name = "drive") {
				MessageNotifier.refreshAll(context.applicationContext)
				runBlocking { postQuestionsOfTheDrive(context.applicationContext) }
			}
		}
	}
	ContextCompat.registerReceiver(
		context, receiver, IntentFilter("androidx.car.app.connection.action.CAR_CONNECTION_UPDATED"), ContextCompat.RECEIVER_EXPORTED,
	)
}

/**
 * The questions still open when he sets off, once per drive. Android Auto opens the audio player
 * a moment before it says that a car is connected, so both of them call this.
 */
suspend fun postQuestionsOfTheDrive(context: Context) {
	if (isCarConnected(context) && DRIVE.first("questions")) postOpenQuestions(context)
}
