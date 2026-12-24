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
import com.google.firebase.database.FirebaseDatabase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val CONV_ID = "conv_id"
private const val SWIPED_ID = "swiped_id"
private const val RETRY_SECONDS = 30L
private const val MANY = 50

/** He swiped a conversation's notification away, up to [swipedId]: clear its unread mark in the app too, once there is a network. */
fun clearUnread(context: Context, convId: String, swipedId: String) {
	val request = OneTimeWorkRequestBuilder<ClearUnreadWorker>()
		.setConstraints(Constraints(requiredNetworkType = NetworkType.CONNECTED))
		.setBackoffCriteria(BackoffPolicy.LINEAR, RETRY_SECONDS, TimeUnit.SECONDS)
		.setInputData(workDataOf(CONV_ID to convId, SWIPED_ID to swipedId))
		.build()
	WorkManager.getInstance(context).enqueueUniqueWork("unread-$convId", ExistingWorkPolicy.REPLACE, request)
}

/**
 * Asks the server itself, over HTTP. The database library would answer from the phone's own copy,
 * which may lag, and would send a write much later that found no connection now. Either could wipe
 * out the mark of a message he has not seen.
 */
class ClearUnreadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
	override suspend fun doWork(): Result {
		val convId = inputData.getString(CONV_ID) ?: return Result.success()
		val swipedId = inputData.getString(SWIPED_ID) ?: return Result.success()
		// Another agent of it, or a permission request, still has something to say.
		if (MessageNotifier.isShowing(applicationContext, convId)) return Result.success()
		val user = FirebaseAuth.getInstance().currentUser ?: return Result.retry()
		return try {
			val token = checkNotNull(user.getIdToken(false).await().token)
			withContext(Dispatchers.IO) { clear(convId, swipedId, token) }
			Result.success()
		} catch (e: IOException) {
			Log.w("Switchboard", "The unread mark of $convId waits to be cleared: ${e.message}")
			Result.retry()
		} catch (e: com.google.firebase.FirebaseException) {
			Log.w("Switchboard", "The unread mark of $convId waits to be cleared: ${e.message}")
			Result.retry()
		}
	}

	private fun clear(convId: String, swipedId: String, token: String) {
		fun at(path: String) = "${FirebaseDatabase.getInstance().reference}".trimEnd('/').plus("/$path.json").toHttpUrl().newBuilder().addQueryParameter("auth", token)
		// The server deletes an ended conversation, and writing to it would bring back an empty row.
		if (read(at("conversations/$convId/meta/state").build()) == "null") return
		val count = at("conversations/$convId/unread_count").build()
		val (unread, version) = call(Request.Builder().url(count).header("X-Firebase-ETag", "true").build())
		if (unread == "0" || unread == "null") return
		val since = at("messages/$convId").addQueryParameter("orderBy", "\"\$key\"").addQueryParameter("startAt", "\"$swipedId\"")
			.addQueryParameter("limitToFirst", "$MANY").build()
		val messages = read(since).takeIf { it != "null" }?.let(::JSONObject) ?: JSONObject()
		val types = messages.keys().asSequence().associateWith { messages.getJSONObject(it).optString("type") }
		if (!clearsUnread(swipedId, types)) return
		// Refused if a message has raised the count since it was read. Then all of it is looked at again.
		call(Request.Builder().url(count).header("if-match", version).put("0".toRequestBody()).build())
	}

	private fun read(url: HttpUrl): String = call(Request.Builder().url(url).build()).first

	/** The answer as JSON, and the value's version if that was asked for. */
	private fun call(request: Request): Pair<String, String> = CLIENT.newCall(request).execute().use { response ->
		if (!response.isSuccessful) throw IOException("the server answered ${response.code}")
		response.body?.string().orEmpty() to response.header("ETag").orEmpty()
	}

	private companion object {
		val CLIENT by lazy { OkHttpClient() }
	}
}
