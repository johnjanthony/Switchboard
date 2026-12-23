package io.github.johnjanthony.switchboard.reply

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * John's replies until the server has accounted for them, oldest first. Each change replaces the
 * whole file in one step, so a process that dies leaves the last good one.
 */
class ReplyOutbox(private val file: File, private val log: (String) -> Unit = { Log.e("Switchboard", it) }) {

	fun add(reply: OutboxReply) = change { it + reply }

	fun all(): List<OutboxReply> = synchronized(LOCK) { read() }

	/** Replaces the stored reply of the same key; nothing if it is gone. */
	fun update(reply: OutboxReply) = change { stored -> stored.map { if (it.key == reply.key) reply else it } }

	fun remove(key: String) = change { stored -> stored.filterNot { it.key == key } }

	private fun change(edit: (List<OutboxReply>) -> List<OutboxReply>) = synchronized(LOCK) {
		val json = JSONArray(edit(read()).map(::toJson)).toString()
		val temporary = File(file.path + ".tmp")
		FileOutputStream(temporary).use {
			it.write(json.toByteArray())
			it.fd.sync()
		}
		Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
		Unit
	}

	private fun read(): List<OutboxReply> {
		if (!file.exists()) return emptyList()
		return try {
			val array = JSONArray(file.readText())
			List(array.length()) { fromJson(array.getJSONObject(it)) }
		} catch (e: Exception) {
			val aside = File("${file.path}.damaged-${System.currentTimeMillis()}")
			Files.move(file.toPath(), aside.toPath())
			log("The stored replies could not be read and were set aside as ${aside.name}: $e")
			emptyList()
		}
	}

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

private fun JSONObject.stringOrNull(name: String): String? = if (has(name)) getString(name) else null
