package io.github.johnjanthony.switchboard

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** One pull request; [verdict] is `approved`, `needs_work` or null, [tone] `activity`, `warn`, `dim` or null. */
data class PrLine(
	val project: String, val repo: String, val id: Int, val title: String, val author: String?, val verdict: String?,
	val status: String, val tone: String?, val atMs: Long?,
)

/**
 * One line of a list: a pull request, or a ticket ([kind] `ticket`) with its pull requests. [roundOpen]: its round can be
 * opened; [triage]: what starting one takes, null when the pane offers none.
 */
data class PrItem(
	val kind: String, val key: String?, val status: String, val tone: String?, val yours: Boolean, val roundKey: String?,
	val prs: List<PrLine>, val roundOpen: Boolean = false, val triage: PrTriage? = null,
)

/**
 * One list. [items] is null when it has never been read; [error] says why the last read failed, the items then being the
 * ones [readAt] brought; [note] is what a read beside this one could not add. [all] is the list with the [hidden] rows the
 * pane leaves out until Show (drafts, claimed PRs and the like) in their places; null when it hides none.
 */
data class PrList(
	val items: List<PrItem>?, val all: List<PrItem>?, val hidden: Int, val error: String?, val readAt: String?, val note: String?,
) {
	/** The rows to draw. */
	fun shown(showHidden: Boolean): List<PrItem>? = if (showHidden) all ?: items else items
}

/** The findings pane's three lists as the PR bridge last posted them; [codeError] when cerebro's code could not make them. */
data class PrInbox(val mine: PrList, val asked: PrList, val bot: PrList, val codeError: String?)

/** What pr_inbox holds: the lists (null before the first), whether the bridge is polling, and how much waits on John. */
data class PrInboxState(val inbox: PrInbox? = null, val bridgeAlive: Boolean = true, val waiting: Int = 0)

private const val OLD_AFTER_MS = 15L * 60_000L

/** The posted snapshot, or null when there is none, it is not JSON, or it is of a version this app does not know. */
fun parsePrInbox(body: String?): PrInbox? {
	if (body.isNullOrBlank()) return null
	return try {
		val root = JSONObject(body)
		if (root.optInt("v") != 1) return null
		val lists = root.getJSONObject("lists")
		val errors = root.optJSONObject("errors") ?: JSONObject()
		val hidden = root.optJSONObject("hidden") ?: JSONObject()
		val all = root.optJSONObject("all") ?: JSONObject()
		val readAt = root.optJSONObject("read_at") ?: JSONObject()
		// Your own pull requests and those asked of you come from one read.
		fun list(name: String, read: String, note: String? = null) =
			PrList(
				lists.optJSONArray(name)?.objects()?.map(::item), all.optJSONArray(name)?.objects()?.map(::item),
				hidden.optInt(name), errors.text(read), readAt.text(read), note,
			)
		PrInbox(
			mine = list("mine", "mine", errors.text("rounds")?.let { "Rounds are as last read: $it" }),
			asked = list("asked", "mine", errors.text("jira")?.let { "Jira was not read, so tickets may be split: $it" }),
			bot = list("bot", "bot"),
			codeError = errors.text("cerebro"),
		)
	} catch (_: JSONException) {
		null
	}
}

private fun item(o: JSONObject) = PrItem(
	o.getString("kind"), o.text("key"), o.optString("status"), o.text("tone"), o.optBoolean("yours"), o.text("round_key"),
	o.getJSONArray("prs").objects().map(::line), o.optBoolean("round_open"), o.optJSONObject("triage")?.let(::prTriage),
)

private fun line(o: JSONObject) = PrLine(
	o.getString("project"), o.getString("repo"), o.getInt("id"), o.optString("title"), o.text("author"), o.text("verdict"),
	o.optString("status"), o.text("tone"), if (o.isNull("at")) null else o.getLong("at"),
)

internal fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }

/** A string field, or null when it is absent, null or empty. */
internal fun JSONObject.text(name: String): String? = if (isNull(name)) null else getString(name).ifEmpty { null }

/** "2:32 PM", led by the date when it is not today's; null when there is no time. */
internal fun clock(iso: String?, nowMs: Long, zone: ZoneId): String? = parseIsoMs(iso)?.let { clockAt(it, nowMs, zone) }

internal fun clockAt(atMs: Long, nowMs: Long, zone: ZoneId): String {
	val at = Instant.ofEpochMilli(atMs).atZone(zone)
	val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate() == at.toLocalDate()
	return DateTimeFormatter.ofPattern(if (today) "h:mm a" else "MMM d, h:mm a", Locale.US).format(at)
}

/** What the screen says above the lists when they cannot be taken as current; null when they can. */
fun prInboxNotice(
	inbox: PrInbox?, bridgeAlive: Boolean, serverStale: Boolean, nowMs: Long, zone: ZoneId = ZoneId.systemDefault(),
): String? {
	if (inbox == null) return "No lists yet. The PR bridge on your PC has not reported."
	val from = clock(inbox.mine.readAt, nowMs, zone)
	val dated = if (from == null) "" else " These lists are from $from."
	return when {
		serverStale -> "The Switchboard server is not answering.$dated"
		!bridgeAlive -> "The PR bridge on your PC is not running.$dated"
		inbox.codeError != null ->
			"cerebro's code could not be read${if (from == null) "" else ", so these lists are from $from"}: ${inbox.codeError}"
		from != null && nowMs - (parseIsoMs(inbox.mine.readAt) ?: nowMs) > OLD_AFTER_MS -> dated.trim()
		else -> null
	}
}

/** What the button that shows or hides a list's hidden rows says; null when it hides none. */
fun prHiddenLabel(list: PrList, showHidden: Boolean): String? = when {
	list.all == null || list.hidden == 0 -> null
	showHidden -> "Hide ${list.hidden}"
	else -> "Show ${list.hidden} hidden"
}

/** The small lines under a list's title, in order. */
fun prSectionNotes(list: PrList, showHidden: Boolean, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): List<String> {
	val since = if (list.items == null) null else clock(list.readAt, nowMs, zone)
	return listOfNotNull(
		list.error?.let { if (since == null) "Not read: $it" else "Not read since $since: $it" },
		if (list.error == null && list.shown(showHidden)?.isEmpty() == true) "Nothing here." else null,
		list.note,
	)
}

/** How long ago, in one unit: "now", "25m", "2h", "3d"; empty when unknown. */
fun prAge(atMs: Long?, nowMs: Long): String {
	val minutes = (nowMs - (atMs ?: return "")).coerceAtLeast(0L) / 60_000L
	return when {
		minutes < 1L -> "now"
		minutes < 60L -> "${minutes}m"
		minutes < 24L * 60L -> "${minutes / 60L}h"
		else -> "${minutes / (24L * 60L)}d"
	}
}

/** How much longer to wait for a refresh asked for at [askedMs], so that leaving the screen does not start the wait anew. */
fun refreshWaitLeft(nowMs: Long, askedMs: Long, givesUpMs: Long): Long =
	(givesUpMs - (nowMs - askedMs)).coerceIn(0L, givesUpMs)
