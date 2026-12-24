package io.github.johnjanthony.switchboard.listen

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
import com.google.firebase.database.FirebaseDatabase
import io.github.johnjanthony.switchboard.awaitExisting
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val TAG = "Switchboard"
private const val MESSAGE_ID = "message_id"
private const val READ_TIMEOUT_MS = 20_000L
private const val RETRY_SECONDS = 30L
private const val LOOKS = 5
private const val MAX_BYTES = 5L * 1024 * 1024

/** Get an entry's text in the background, as soon as there is a network. */
fun fetchText(context: Context, messageId: String, policy: ExistingWorkPolicy = ExistingWorkPolicy.KEEP) {
	val request = OneTimeWorkRequestBuilder<FetchTextWorker>()
		.setConstraints(Constraints(requiredNetworkType = NetworkType.CONNECTED))
		.setBackoffCriteria(BackoffPolicy.LINEAR, RETRY_SECONDS, TimeUnit.SECONDS)
		.setInputData(workDataOf(MESSAGE_ID to messageId))
		.build()
	WorkManager.getInstance(context).enqueueUniqueWork("listen-$messageId", policy, request)
}

/** For a process that died after listing an entry and before starting its work. */
fun resumeFetches(context: Context) =
	ListenStore.of(context).entries.value.filter { it.state == TextState.WAITING }.forEach { fetchText(context, it.messageId) }

/** Gets the whole text of one entry: a document's file, or a long message from the database. */
class FetchTextWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

	override suspend fun doWork(): Result {
		val store = ListenStore.of(applicationContext)
		val entry = store.entries.value.firstOrNull { it.messageId == inputData.getString(MESSAGE_ID) } ?: return Result.success()
		if (entry.state == TextState.READY) return Result.success()
		if (FirebaseAuth.getInstance().currentUser == null) {
			Log.w(TAG, "${entry.messageId} waits to be fetched: not signed in")
			return Result.retry()
		}
		return try {
			store.setText(entry.messageId, textFor(entry))
			Result.success()
		} catch (e: NotThereException) {
			Log.w(TAG, "${entry.messageId} cannot be listened to: ${e.message}")
			store.fail(entry.messageId)
			Result.success()
		} catch (e: CancellationException) {
			throw e
		} catch (e: Exception) {
			Log.w(TAG, "${entry.messageId} waits to be fetched: $e")
			Result.retry()
		}
	}

	private suspend fun textFor(entry: ListenEntry): String {
		val message = FirebaseDatabase.getInstance().getReference("messages/${entry.convId}/${entry.messageId}").awaitExisting(READ_TIMEOUT_MS)
			// The phone's copy of the conversation may lag, so it takes several looks to believe that it is gone.
			?: throw if (runAttemptCount < LOOKS) IOException("the database has not shown its message yet") else NotThereException("its message is gone")
		val field = if (entry.kind == ListenKind.DOCUMENT) "url" else "text"
		val value = message.child(field).getValue(String::class.java) ?: throw NotThereException("its message has no $field")
		return if (entry.kind == ListenKind.DOCUMENT) withContext(Dispatchers.IO) { download(value) } else value
	}

	private fun download(url: String): String {
		if (!url.startsWith("https://")) throw NotThereException("its address is no https address")
		CLIENT.newCall(Request.Builder().url(url).build()).execute().use { response ->
			// The link has run out, or the file has gone. Anything else may pass.
			if (response.code in listOf(400, 401, 403, 404, 410)) throw NotThereException("the server answered ${response.code}")
			if (!response.isSuccessful) throw IOException("the server answered ${response.code}")
			val source = checkNotNull(response.body).source()
			if (source.request(MAX_BYTES + 1)) throw NotThereException("it is over $MAX_BYTES bytes")
			return textOf(source.readByteArray()) ?: throw NotThereException("it is not UTF-8 text")
		}
	}

	private class NotThereException(message: String) : Exception(message)

	private companion object {
		val CLIENT by lazy { OkHttpClient() }
	}
}
