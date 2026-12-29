package io.github.johnjanthony.switchboard.fcm

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeout
import java.util.concurrent.TimeUnit

private const val TAG = "Switchboard"
private const val WORK = "push-token"
private const val WRITE_TIMEOUT_MS = 30_000L
private const val RETRY_SECONDS = 30L

/** Write down where pushes reach this phone, in the background: at once, or as soon as there is a connection. */
fun registerForPushes(context: Context) {
	val request = OneTimeWorkRequestBuilder<RegisterPushWorker>()
		.setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
		.setBackoffCriteria(BackoffPolicy.EXPONENTIAL, RETRY_SECONDS, TimeUnit.SECONDS)
		.build()
	WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.REPLACE, request)
}

/**
 * Writes `push_tokens/<installation id>`, which the server sends every push to. A new token of the
 * same installation takes the old one's place. Never log the token: whoever has it can be sent to.
 */
class RegisterPushWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
	override suspend fun doWork(): Result {
		// Only a signed-in user may write. A sign-in starts this work again at once.
		if (FirebaseAuth.getInstance().currentUser == null) return Result.retry()
		return try {
			val token = FirebaseMessaging.getInstance().token.await()
			val id = FirebaseInstallations.getInstance().id.await()
			val build = applicationContext.packageManager.getPackageInfo(applicationContext.packageName, 0).versionName.orEmpty()
			val allowed = NotificationManagerCompat.from(applicationContext).areNotificationsEnabled()
			val record = pushRecord(token, System.currentTimeMillis(), build, allowed, Build.HARDWARE)
			withTimeout(WRITE_TIMEOUT_MS) { FirebaseDatabase.getInstance().getReference("push_tokens/$id").setValue(record).await() }
			Result.success()
		} catch (e: TimeoutCancellationException) {
			Log.w(TAG, "The server did not confirm the registration for pushes in time")
			Result.retry()
		} catch (e: CancellationException) {
			throw e
		} catch (e: Exception) {
			Log.w(TAG, "Registering for pushes failed", e)
			Result.retry()
		}
	}
}

/** The record as server/push_tokens.py reads it. An emulator says that it is one, so that the server never takes it for John's phone. */
fun pushRecord(token: String, atMs: Long, build: String, notificationsAllowed: Boolean, hardware: String): Map<String, Any> = mapOf(
	"token" to token,
	"updated_at" to atMs / 1000.0,
	"build" to build,
	"notifications_allowed" to notificationsAllowed,
	"is_emulator" to (hardware == "ranchu" || hardware == "goldfish"),
)
