package io.github.johnjanthony.switchboard.reply

import android.content.Context
import android.util.Log
import io.github.johnjanthony.switchboard.JsonListFile
import io.github.johnjanthony.switchboard.stringOrNull
import org.json.JSONObject
import java.io.File

/** John's replies until the server has accounted for them, oldest first. */
class ReplyOutbox(file: File, log: (String) -> Unit = { Log.e("Switchboard", it) }) {
	private val stored = JsonListFile(file, "The stored replies", ::toJson, ::fromJson, log)

	fun add(reply: OutboxReply) = change { it + reply }

	fun all(): List<OutboxReply> = synchronized(LOCK) { stored.read() }

	/** Replaces the stored reply of the same key; nothing if it is gone. */
	fun update(reply: OutboxReply) = change { all -> all.map { if (it.key == reply.key) reply else it } }

	fun remove(key: String) = change { all -> all.filterNot { it.key == key } }

	private fun change(edit: (List<OutboxReply>) -> List<OutboxReply>) = synchronized(LOCK) { stored.write(edit(stored.read())) }

	companion object {
		// The service and the workers each open the outbox.
		private val LOCK = Any()

		fun of(context: Context) = ReplyOutbox(File(context.filesDir, "replies.json"))
	}
}

private fun toJson(reply: OutboxReply) = JSONObject()
	.put("key", reply.key).put("text", reply.text).putOpt("note", reply.note)
	.put("spokenAtMs", reply.spokenAtMs).put("toldLate", reply.toldLate).put("shownId", reply.shownId)
	.put(
		"to",
		JSONObject()
			.put("convId", reply.to.convId).put("messageId", reply.to.messageId).put("type", reply.to.type)
			.putOpt("requestId", reply.to.requestId).putOpt("sessionId", reply.to.sessionId)
			.put("sender", reply.to.sender).putOpt("document", reply.to.document),
	)

private fun fromJson(json: JSONObject): OutboxReply {
	val to = json.getJSONObject("to")
	return OutboxReply(
		key = json.getString("key"),
		to = ReplyTo(
			to.getString("convId"), to.getString("messageId"), to.getString("type"), to.stringOrNull("requestId"),
			to.stringOrNull("sessionId"), to.getString("sender"), to.stringOrNull("document"),
		),
		text = json.getString("text"),
		note = json.stringOrNull("note"),
		spokenAtMs = json.getLong("spokenAtMs"),
		toldLate = json.getBoolean("toldLate"),
		shownId = json.getString("shownId"),
	)
}
