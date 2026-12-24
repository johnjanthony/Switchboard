package io.github.johnjanthony.switchboard.fcm

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.DatabaseException
import com.google.firebase.database.FirebaseDatabase
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeout
import java.util.concurrent.TimeUnit

private const val CONV_ID = "conv_id"
private const val WRITE_TIMEOUT_MS = 20_000L
private const val RETRY_SECONDS = 30L

/** He swiped a conversation's notification away: clear its unread mark in the app too, once there is a network. */
fun clearUnread(context: Context, convId: String) {
	val request = OneTimeWorkRequestBuilder<ClearUnreadWorker>()
		.setConstraints(Constraints(requiredNetworkType = NetworkType.CONNECTED))
		.setBackoffCriteria(BackoffPolicy.LINEAR, RETRY_SECONDS, TimeUnit.SECONDS)
		.setInputData(workDataOf(CONV_ID to convId))
		.build()
	WorkManager.getInstance(context).enqueueUniqueWork("unread-$convId", ExistingWorkPolicy.REPLACE, request)
}

class ClearUnreadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
	override suspend fun doWork(): Result {
		val convId = inputData.getString(CONV_ID) ?: return Result.success()
		// Another agent of it still has something to say, or more has come in since the swipe.
		if (WaitingMessages.of(applicationContext).hasAny(convId)) return Result.success()
		if (FirebaseAuth.getInstance().currentUser == null) return Result.retry()
		return try {
			withTimeout(WRITE_TIMEOUT_MS) { FirebaseDatabase.getInstance().getReference("conversations/$convId/unread_count").setValue(0).await() }
			Result.success()
		} catch (e: TimeoutCancellationException) {
			Result.retry()
		} catch (e: DatabaseException) {
			Log.w("Switchboard", "The unread mark of $convId could not be cleared: $e")
			Result.success()
		}
	}
}
