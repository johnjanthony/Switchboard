package io.github.johnjanthony.switchboard.reply

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.DatabaseReference
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.ValueEventListener
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val TAG = "Switchboard"
private const val SEND_WORK = "replies"
private const val KEY = "key"
private const val READ_TIMEOUT_MS = 20_000L
private const val RECEIPT_TIMEOUT_MS = 60_000L
private const val RETRY_SECONDS = 30L

/** Store a reply, then have it sent in the background. Returns once it is on disk. */
fun enqueueReply(context: Context, to: ReplyTo, text: String, note: String?, spokenAtMs: Long, shownId: String) {
	val key = checkNotNull(FirebaseDatabase.getInstance().getReference("message_commands").push().key)
	ReplyOutbox.of(context).add(OutboxReply(key, to, text, note, spokenAtMs, shownId = shownId))
	// REPLACE starts at once, where appending would wait out the last attempt's delay. What it
	// interrupts is taken up again from the outbox, under the same keys.
	sendReplies(context, ExistingWorkPolicy.REPLACE)
	checkLater(context, "late-$key", key, REPLY_LATE_MS)
}

/** For a process that died after storing a reply and before starting its work, or its check. */
fun resumeReplies(context: Context) {
	val stored = ReplyOutbox.of(context).all()
	if (stored.isEmpty()) return
	sendReplies(context, ExistingWorkPolicy.KEEP)
	for (reply in stored.filterNot { it.toldLate }) checkLater(context, "late-${reply.key}", reply.key, lateCheckDelay(reply, System.currentTimeMillis()))
}

private fun sendReplies(context: Context, policy: ExistingWorkPolicy) {
	val request = OneTimeWorkRequestBuilder<ReplyWorker>()
		.setConstraints(Constraints(requiredNetworkType = NetworkType.CONNECTED))
		.setBackoffCriteria(BackoffPolicy.LINEAR, RETRY_SECONDS, TimeUnit.SECONDS)
		// Before Android 12 expedited work needs a foreground notification of its own.
		.apply { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST) }
		.build()
	WorkManager.getInstance(context).enqueueUniqueWork(SEND_WORK, policy, request)
}

/**
 * Looks at a reply again after [delayMs]. The alarm runs while the phone dozes, as it can in a
 * car with its screen off, where background work is held back. The work outlasts a reboot,
 * where the alarm does not. Whichever comes second finds nothing left to do.
 */
private fun checkLater(context: Context, name: String, key: String, delayMs: Long) {
	val request = OneTimeWorkRequestBuilder<LateReplyWorker>()
		.setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
		.setInputData(workDataOf(KEY to key))
		.build()
	WorkManager.getInstance(context).enqueueUniqueWork(name, ExistingWorkPolicy.REPLACE, request)
	val alarm = PendingIntent.getBroadcast(
		context, name.hashCode(), Intent(context, LateReplyReceiver::class.java).putExtra(KEY, key),
		PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
	)
	context.getSystemService(AlarmManager::class.java)
		.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + delayMs, alarm)
}

/**
 * Sends the stored replies, oldest first and one at a time, so that the parts of one answer
 * arrive in order. A reply is dealt with only once its receipt has been read. The receipt is
 * left for the server to clear away: the database may send an entry again whose arrival it never
 * heard confirmed, and the receipt is what keeps that from being delivered twice.
 */
class ReplyWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

	override suspend fun doWork(): Result = SENDING.withLock { sendAll() }

	private suspend fun sendAll(): Result {
		if (FirebaseAuth.getInstance().currentUser == null) {
			Log.w(TAG, "Replies wait: not signed in")
			return Result.retry()
		}
		while (true) {
			val reply = ReplyOutbox.of(applicationContext).all().firstOrNull() ?: return Result.success()
			if (!trySettle(reply)) return Result.retry()
		}
	}

	private suspend fun trySettle(reply: OutboxReply): Boolean = try {
		settle(reply)
	} catch (e: TimeoutCancellationException) {
		Log.w(TAG, "Reply ${reply.key} waits: the database did not answer")
		false
	} catch (e: CancellationException) {
		throw e
	} catch (e: Exception) {
		Log.w(TAG, "Reply ${reply.key} waits: $e")
		false
	}

	/** True once the reply has left the outbox. */
	private suspend fun settle(reply: OutboxReply): Boolean {
		val database = FirebaseDatabase.getInstance()
		val receiptRef = database.getReference("reply_results/${reply.key}")
		val entryRef = database.getReference("message_commands/${reply.key}")
		var receipt = withTimeout(READ_TIMEOUT_MS) { stateOf(receiptRef.get().await()) }
		val queued = receipt == null && withTimeout(READ_TIMEOUT_MS) { entryRef.get().await().exists() }
		when (nextStep(reply, receipt, queued, System.currentTimeMillis())) {
			SendStep.EXPIRE -> receipt = "expired"
			SendStep.FINISH -> {}
			SendStep.WAIT -> receipt = awaitReceipt(receiptRef)
			SendStep.WRITE -> {
				// Not awaited: offline it would never return. The receipt says it arrived.
				entryRef.setValue(replyCommand(reply.to, reply.text, isoOf(reply.spokenAtMs), reply.note))
					.addOnFailureListener { Log.w(TAG, "Reply ${reply.key} was refused: $it") }
				receipt = awaitReceipt(receiptRef)
			}
		}
		val state = receipt ?: return false
		tellOutcome(applicationContext, reply, state)
		ReplyOutbox.of(applicationContext).remove(reply.key)
		Log.i(TAG, "Reply ${reply.key} settled: $state")
		return true
	}

	private suspend fun awaitReceipt(ref: DatabaseReference): String? {
		val found = CompletableDeferred<String>()
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) { stateOf(snapshot)?.let(found::complete) }
			override fun onCancelled(error: DatabaseError) { found.completeExceptionally(error.toException()) }
		}
		ref.addValueEventListener(listener)
		try {
			return withTimeoutOrNull(RECEIPT_TIMEOUT_MS) { found.await() }
		} finally {
			ref.removeEventListener(listener)
		}
	}

	private fun stateOf(snapshot: DataSnapshot): String? = snapshot.child("state").getValue(String::class.java)

	private companion object {
		// A replaced worker may still be running when its successor starts.
		val SENDING = Mutex()
	}
}

/** Tells John about a reply the server has not confirmed, with or without a network. */
private fun checkLate(context: Context, key: String?) {
	val outbox = ReplyOutbox.of(context)
	val reply = outbox.all().firstOrNull { it.key == key } ?: return
	val left = reply.spokenAtMs + REPLY_LIFETIME_MS - System.currentTimeMillis()
	if (left <= 0) {
		tellOutcome(context, reply, "expired")
		outbox.remove(reply.key)
	} else if (!reply.toldLate) {
		tellOutcome(context, reply, "late")
		outbox.update(reply.copy(toldLate = true))
		checkLater(context, "expire-${reply.key}", reply.key, left)
	}
}

class LateReplyWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
	override suspend fun doWork(): Result {
		checkLate(applicationContext, inputData.getString(KEY))
		return Result.success()
	}
}

class LateReplyReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		val pending = goAsync()
		thread(name = "late-reply") {
			try {
				checkLate(context.applicationContext, intent.getStringExtra(KEY))
			} finally {
				pending.finish()
			}
		}
	}
}

/** One notice per reply: what became of it replaces an earlier "has not reached Switchboard yet". */
private fun tellOutcome(context: Context, reply: OutboxReply, state: String) {
	val notice = replyNotice(state, reply.to.sender, reply.text)
	// The message he answered has shown his words until now.
	if (state != "late") MessageNotifier.clear(context, reply.shownId)
	if (endsQuestion(state)) OpenQuestions.of(context).remove(reply.to.messageId)
	if (notice == null) MessageNotifier.cancelNotice(context, reply.key) else MessageNotifier.postNotice(context, reply.key, reply.to, notice)
}
