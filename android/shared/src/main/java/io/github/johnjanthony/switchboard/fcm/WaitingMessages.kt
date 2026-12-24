package io.github.johnjanthony.switchboard.fcm

import android.content.Context
import android.util.Log
import io.github.johnjanthony.switchboard.JsonListFile
import org.json.JSONObject
import java.io.File

private const val LIFETIME_MS = 14L * 24 * 60 * 60 * 1000

/**
 * The messages he has neither heard nor cleared, oldest first. A group's notification is always
 * made from these, so it can be made anew when one of them goes. Permission requests are not kept.
 */
class WaitingMessages(file: File, private val now: () -> Long = System::currentTimeMillis, log: (String) -> Unit = { Log.e("Switchboard", it) }) {
	private val stored = JsonListFile(file, "The waiting messages", ::toJson, ::fromJson, log)

	/** At the end and unheard, also one that was there before. */
	fun add(push: PushMessage) = change { all -> all.filterNot { it.push.messageId == push.messageId } + Waiting(push, now()) }

	/** Takes out one that has ended, and names its group, or null when it was not there. */
	fun remove(messageId: String): String? = synchronized(LOCK) {
		val group = fresh().firstOrNull { it.push.messageId == messageId }?.let { groupOf(it.push) }
		change { all -> all.filterNot { it.push.messageId == messageId } }
		group
	}

	fun of(group: String): List<Waiting> = synchronized(LOCK) { fresh().filter { groupOf(it.push) == group } }

	/** He has heard [upTo] and what came before it. */
	fun heard(group: String, upTo: String) = changeGroup(group) { afterHearing(it, upTo) }

	/** He has answered [upTo]. */
	fun answered(group: String, upTo: String) = changeGroup(group) { afterAnswer(it, upTo) }

	/** He has swiped away [upTo] and what came before it. */
	fun clear(group: String, upTo: String) = changeGroup(group) { afterClearing(it, upTo) }

	/** He has opened the conversation. Names the groups that had something waiting. */
	fun clearConversation(convId: String): List<String> = synchronized(LOCK) {
		val groups = fresh().filter { it.push.convId == convId }.mapNotNull { groupOf(it.push) }.distinct()
		change { all -> all.filterNot { it.push.convId == convId } }
		groups
	}

	private fun fresh() = stored.read().filter { now() - it.atMs <= LIFETIME_MS }

	private fun changeGroup(group: String, edit: (List<Waiting>) -> List<Waiting>) = change { all ->
		val left = edit(all.filter { groupOf(it.push) == group }).associateBy { it.push.messageId }
		all.mapNotNull { if (groupOf(it.push) == group) left[it.push.messageId] else it }
	}

	private fun change(edit: (List<Waiting>) -> List<Waiting>) = synchronized(LOCK) {
		val before = stored.read()
		val after = edit(before.filter { now() - it.atMs <= LIFETIME_MS })
		if (after != before) stored.write(after)
	}

	companion object {
		private val LOCK = Any()

		fun of(context: Context) = WaitingMessages(File(context.noBackupFilesDir, "waiting.json"))
	}
}

private fun toJson(waiting: Waiting): JSONObject = pushToJson(waiting.push).put("atMs", waiting.atMs).put("heard", waiting.heard)

private fun fromJson(json: JSONObject) = Waiting(pushFromJson(json), json.getLong("atMs"), json.getBoolean("heard"))
