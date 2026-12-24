package io.github.johnjanthony.switchboard.reply

import android.content.Context
import android.util.Log
import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.ValueEventListener
import io.github.johnjanthony.switchboard.JsonListFile
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import io.github.johnjanthony.switchboard.fcm.PushMessage
import io.github.johnjanthony.switchboard.stringOrNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

private const val TAG = "Switchboard"

// The server lets a question go after this long (conversation retention).
private const val LIFETIME_MS = 72 * 60 * 60 * 1000L
private const val CHECK_TIMEOUT_MS = 10_000L

private data class Kept(val push: PushMessage, val atMs: Long)

/** The questions that have come in and not ended, as far as the phone has heard, oldest first. */
class OpenQuestions(file: File, private val now: () -> Long = System::currentTimeMillis, log: (String) -> Unit = { Log.e(TAG, it) }) {
	private val stored = JsonListFile(file, "The open questions", ::toJson, ::fromJson, log)

	fun add(push: PushMessage) {
		if (push.type != "question" || push.requestId == null) return
		change { all -> all.filterNot { it.push.messageId == push.messageId } + Kept(push, now()) }
	}

	fun remove(messageId: String) = change { all -> all.filterNot { it.push.messageId == messageId } }

	fun all(): List<PushMessage> = synchronized(LOCK) { fresh().map { it.push } }

	private fun fresh() = stored.read().filter { now() - it.atMs <= LIFETIME_MS }

	private fun change(edit: (List<Kept>) -> List<Kept>) = synchronized(LOCK) {
		val before = stored.read()
		val after = edit(before.filter { now() - it.atMs <= LIFETIME_MS })
		if (after != before) stored.write(after)
	}

	companion object {
		private val LOCK = Any()

		fun of(context: Context) = OpenQuestions(File(context.noBackupFilesDir, "questions.json"))
	}
}

/**
 * Posts every question still open once more, so that the car reads it out and takes an answer.
 * One the server no longer lists is dropped. Without word from the server all are posted: a
 * question asked twice does less harm than one he never hears.
 */
suspend fun postOpenQuestions(context: Context) {
	val questions = OpenQuestions.of(context)
	// His answer may still be on its way.
	val answered = ReplyOutbox.of(context).all().map { it.to.messageId }
	val asked = questions.all().filter { it.messageId !in answered }
	if (asked.isEmpty()) return
	val ended = withTimeoutOrNull(CHECK_TIMEOUT_MS) {
		// Without a connection the database would answer from what it last saw.
		awaitConnection()
		coroutineScope { asked.map { async { if (isListed(it)) null else it.messageId } }.awaitAll() }.filterNotNull()
	}
	Log.i(TAG, "Open questions for the car: ${asked.size}, ended since: ${ended?.size ?: "not known"}")
	ended?.forEach(questions::remove)
	asked.filter { it.messageId !in ended.orEmpty() }.forEach { MessageNotifier.post(context, it) }
}

private suspend fun isListed(push: PushMessage): Boolean = try {
	FirebaseDatabase.getInstance().getReference("conversations/${push.convId}/pending_questions/${push.requestId}").get().await().exists()
} catch (e: com.google.firebase.FirebaseException) {
	Log.w(TAG, "Question ${push.requestId} could not be looked up: $e")
	true
}

private suspend fun awaitConnection() {
	val ref = FirebaseDatabase.getInstance().getReference(".info/connected")
	val connected = CompletableDeferred<Unit>()
	val listener = object : ValueEventListener {
		override fun onDataChange(snapshot: DataSnapshot) { if (snapshot.getValue(Boolean::class.java) == true) connected.complete(Unit) }
		override fun onCancelled(error: DatabaseError) {}
	}
	ref.addValueEventListener(listener)
	try {
		connected.await()
	} finally {
		ref.removeEventListener(listener)
	}
}

private fun toJson(kept: Kept): JSONObject = with(kept.push) {
	JSONObject().put("atMs", kept.atMs)
		.put("convId", convId).put("messageId", messageId).put("type", type).put("sender", sender)
		.putOpt("conversationTitle", conversationTitle).putOpt("title", title).put("body", body).put("format", format).put("cut", cut)
		.putOpt("spoken", spoken).put("suggestions", JSONArray(suggestions)).putOpt("requestId", requestId)
		.putOpt("sessionId", sessionId).putOpt("filename", filename)
}

private fun fromJson(json: JSONObject) = Kept(
	PushMessage(
		convId = json.getString("convId"),
		messageId = json.getString("messageId"),
		type = json.getString("type"),
		sender = json.getString("sender"),
		conversationTitle = json.stringOrNull("conversationTitle"),
		title = json.stringOrNull("title"),
		body = json.getString("body"),
		format = json.getString("format"),
		cut = json.getBoolean("cut"),
		spoken = json.stringOrNull("spoken"),
		suggestions = json.getJSONArray("suggestions").let { array -> List(array.length()) { array.getString(it) } },
		requestId = json.stringOrNull("requestId"),
		sessionId = json.stringOrNull("sessionId"),
		filename = json.stringOrNull("filename"),
	),
	json.getLong("atMs"),
)
