package io.github.johnjanthony.switchboard.reply

import android.content.Context
import android.util.Log
import com.google.firebase.database.DatabaseException
import com.google.firebase.database.FirebaseDatabase
import io.github.johnjanthony.switchboard.JsonListFile
import io.github.johnjanthony.switchboard.awaitDatabase
import io.github.johnjanthony.switchboard.awaitExisting
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import io.github.johnjanthony.switchboard.fcm.PushMessage
import io.github.johnjanthony.switchboard.stringOrNull
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

private const val TAG = "Switchboard"

// The server lets a question go after this long (conversation retention).
private const val LIFETIME_MS = 72 * 60 * 60 * 1000L
private const val CONNECT_TIMEOUT_MS = 10_000L
private const val LOOK_TIMEOUT_MS = 5000L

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
 * One the server does not list is passed over, but not forgotten: its end is told by a push.
 * Without word from the server all are posted, since a question asked twice does less harm
 * than one he never hears.
 */
suspend fun postOpenQuestions(context: Context) {
	val questions = OpenQuestions.of(context)
	val asked = questions.all()
	if (asked.isEmpty()) return
	val connected = awaitDatabase(CONNECT_TIMEOUT_MS)
	val open = if (!connected) asked else coroutineScope { asked.map { async { it.takeIf { isListed(it) } } }.awaitAll() }.filterNotNull()
	Log.i(TAG, "Open questions for the car: ${open.size} of ${asked.size}, server ${if (connected) "asked" else "out of reach"}")
	// Some may have ended meanwhile, and his answer to another may still be on its way.
	val left = questions.all().map { it.messageId } - ReplyOutbox.of(context).all().map { it.to.messageId }.toSet()
	open.filter { it.messageId in left }.forEach { MessageNotifier.post(context, it) }
}

private suspend fun isListed(push: PushMessage): Boolean = try {
	FirebaseDatabase.getInstance().getReference("conversations/${push.convId}/pending_questions/${push.requestId}").awaitExisting(LOOK_TIMEOUT_MS) != null
} catch (e: DatabaseException) {
	Log.w(TAG, "Question ${push.requestId} could not be looked up: $e")
	true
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
