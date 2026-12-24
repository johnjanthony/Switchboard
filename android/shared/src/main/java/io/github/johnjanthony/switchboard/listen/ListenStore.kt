package io.github.johnjanthony.switchboard.listen

import android.content.Context
import android.util.Log
import io.github.johnjanthony.switchboard.JsonListFile
import io.github.johnjanthony.switchboard.stringOrNull
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONObject
import java.io.File

/**
 * What there is to listen to, newest first, with each entry's text and audio in a folder of its
 * own. An entry that drops off the list takes its folder with it. One store per process: use [of].
 */
class ListenStore(
	private val dir: File,
	private val now: () -> Long = System::currentTimeMillis,
	log: (String) -> Unit = { Log.e("Switchboard", it) },
) {
	private val file = JsonListFile(File(dir, "list.json"), "The things to listen to", ::toJson, ::fromJson, log)
	private val current: MutableStateFlow<List<ListenEntry>>

	val entries: StateFlow<List<ListenEntry>> get() = current

	init {
		dir.mkdirs()
		current = MutableStateFlow(kept(file.read(), now()))
		val folders = current.value.map { folder(it.messageId).name }
		dir.listFiles { found -> found.isDirectory && found.name !in folders }?.forEach { it.deleteRecursively() }
	}

	/** One that is there already stays as it is, with its place. */
	fun add(entry: ListenEntry) = change { all -> if (all.any { it.messageId == entry.messageId }) all else all + entry }

	/** Where an entry's text and audio live. */
	fun folder(messageId: String): File = File(dir, messageId.replace(Regex("[^A-Za-z0-9_-]"), "_"))

	fun setText(messageId: String, text: String) = synchronized(this) {
		val entry = current.value.firstOrNull { it.messageId == messageId } ?: return@synchronized
		textFile(messageId).apply { parentFile?.mkdirs() }.writeText(text)
		edit(messageId) { it.copy(state = TextState.READY, seconds = listenSeconds(text, entry.format)) }
	}

	fun text(messageId: String): String? = textFile(messageId).takeIf { it.exists() }?.readText()

	fun setPlace(messageId: String, track: Int, positionMs: Long) = edit(messageId) { it.copy(track = track, positionMs = positionMs) }

	fun fail(messageId: String) = edit(messageId) { it.copy(state = TextState.FAILED) }

	/** It is to be fetched once more. */
	fun retry(messageId: String) = edit(messageId) { it.copy(state = TextState.WAITING) }

	private fun textFile(messageId: String) = File(folder(messageId), "text")

	private fun edit(messageId: String, edit: (ListenEntry) -> ListenEntry) =
		change { all -> all.map { if (it.messageId == messageId) edit(it) else it } }

	private fun change(edit: (List<ListenEntry>) -> List<ListenEntry>) = synchronized(this) {
		val before = current.value
		val after = kept(edit(before), now())
		if (after == before) return@synchronized
		file.write(after)
		current.value = after
		val left = after.map { it.messageId }
		before.filter { it.messageId !in left }.forEach { folder(it.messageId).deleteRecursively() }
	}

	companion object {
		@Volatile private var instance: ListenStore? = null

		/** Reads the list from disk at its first use. */
		fun of(context: Context): ListenStore = instance ?: synchronized(this) {
			instance ?: ListenStore(File(context.noBackupFilesDir, "listen")).also { instance = it }
		}
	}
}

private fun toJson(entry: ListenEntry) = JSONObject()
	.put("messageId", entry.messageId).put("convId", entry.convId).put("kind", entry.kind.name)
	.put("title", entry.title).put("sender", entry.sender).putOpt("sessionId", entry.sessionId)
	.put("format", entry.format).put("receivedAtMs", entry.receivedAtMs).putOpt("seconds", entry.seconds)
	.put("state", entry.state.name).put("track", entry.track).put("positionMs", entry.positionMs)

private fun fromJson(json: JSONObject) = ListenEntry(
	messageId = json.getString("messageId"),
	convId = json.getString("convId"),
	kind = ListenKind.valueOf(json.getString("kind")),
	title = json.getString("title"),
	sender = json.getString("sender"),
	sessionId = json.stringOrNull("sessionId"),
	format = json.getString("format"),
	receivedAtMs = json.getLong("receivedAtMs"),
	seconds = if (json.has("seconds")) json.getInt("seconds") else null,
	state = TextState.valueOf(json.getString("state")),
	track = json.getInt("track"),
	positionMs = json.getLong("positionMs"),
)
