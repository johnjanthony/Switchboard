package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.WidgetQuota
import io.github.johnjanthony.switchboard.network.WidgetQuotaWindow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONException
import org.json.JSONObject
import kotlin.math.roundToInt
import java.time.ZoneId

/**
 * When the next automatic review or triage would start: [kind] as the bridge gives it (bridge/auto.js drawAuto), [atMs] the
 * moment a clock is waited for, [window] the usage window that holds it, and [text] why, where that needs words.
 */
data class AutoNext(val kind: String, val atMs: Long?, val window: String?, val text: String?)

/** What one usage window must have left ([needs], null when nobody can say), how far John moved that, and whether it has less. */
data class AutoLimit(val window: String, val needs: Int?, val cushion: Int, val under: Boolean)

/** One half of the auto mode: its two switches by name, why it [stopped] itself and when ([stoppedAt]), its limits, and what comes next. */
data class AutoPart(val on: Map<String, Boolean>, val stopped: String?, val stoppedAt: Long?, val limits: List<AutoLimit>, val next: AutoNext)

data class TeamMate(val name: String, val status: String, val tone: String?, val warn: Boolean, val detail: List<String>)

data class AutoTeam(val next: String?, val note: String?, val error: String?, val rows: List<TeamMate>)

/** The usage page as the PR bridge last posted it. The halves are null while the settings cannot be read, the team before its first read. */
data class AutoPage(
	val readAt: String?, val settingsError: String?, val codeError: String?, val paneOpen: Boolean?, val reviews: AutoPart?, val triage: AutoPart?, val team: AutoTeam?,
)

/** The posted page, or null when there is none, it is not JSON, or it is of a version this app does not know. */
fun parseAutoPage(body: String?): AutoPage? {
	if (body.isNullOrBlank()) return null
	return try {
		val root = JSONObject(body)
		if (root.optInt("v") != 1) return null
		val errors = root.optJSONObject("errors") ?: JSONObject()
		AutoPage(
			root.text("read_at"), errors.text("settings"), errors.text("cerebro"), if (root.isNull("pane_open")) null else root.getBoolean("pane_open"),
			root.optJSONObject("reviews")?.let(::part), root.optJSONObject("triage")?.let(::part), root.optJSONObject("team")?.let(::team),
		)
	} catch (_: JSONException) {
		null
	}
}

private fun part(o: JSONObject): AutoPart {
	val on = o.getJSONObject("on")
	val next = o.getJSONObject("next")
	return AutoPart(
		on.keys().asSequence().associateWith { on.getBoolean(it) }, o.text("stopped"), if (o.isNull("stopped_at")) null else o.getLong("stopped_at"),
		o.getJSONArray("limits").objects().map { AutoLimit(it.getString("window"), if (it.isNull("needs")) null else it.getInt("needs"), it.getInt("cushion"), it.optBoolean("under")) },
		AutoNext(next.getString("kind"), if (next.isNull("at")) null else next.getLong("at"), next.text("window"), next.text("text")),
	)
}

private fun team(o: JSONObject) = AutoTeam(
	o.text("next"), o.text("note"), o.text("error"),
	o.getJSONArray("rows").objects().map { r ->
		val detail = r.getJSONArray("detail")
		TeamMate(r.getString("name"), r.getString("status"), r.text("tone"), r.optBoolean("warn"), List(detail.length()) { detail.getString(it) })
	},
)

fun windowName(window: String?): String = if (window == "seven_day") "7-day" else "5-hour"

// The bridge reads the page every 5 minutes, so one this old has missed several reads.
private const val PAGE_OLD_MS = 15L * 60_000L

/**
 * When the next one would start, or why none will. A moment that has passed since the page was read is not said as if it
 * were to come, and nothing is said of what comes next from a page of long ago ([readAt]).
 */
fun autoNextText(next: AutoNext, paneOpen: Boolean?, readAt: String?, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): String {
	val ready = if (paneOpen == false) "Next: once a pane is open" else "Next: at the pane's next look, within 5 minutes"
	val at = next.atMs
	val old = parseIsoMs(readAt)?.takeIf { nowMs - it > PAGE_OLD_MS }
	if (old != null && next.kind !in setOf("off", "stopped")) return "What comes next is not known since ${clockAt(old, nowMs, zone)}."
	return when (next.kind) {
		"off" -> "Off"
		"nothing" -> "Next: nothing waiting"
		"ready" -> ready
		"quiet" -> if (at == null || at <= nowMs) ready else "Next: ${clockAt(at, nowMs, zone)} at the earliest"
		"floor" -> when {
			at == null -> "Held: ${next.text ?: "no reading"}"
			at <= nowMs -> "The limit freed at ${clockAt(at, nowMs, zone)}. Pull down to see what is next."
			else -> "Held until ${clockAt(at, nowMs, zone)} (${windowName(next.window)} limit)"
		}
		"stopped" -> "Stopped: ${next.text}"
		else -> next.text ?: "Not known"
	}
}

/** Why nothing on the page can be changed now; null when it can. */
fun autoBlocked(page: AutoPage?, bridgeAlive: Boolean, serverStale: Boolean, connected: Boolean): String? = when {
	!connected -> "You are offline, so nothing here can be changed."
	serverStale -> "The Switchboard server is not answering, so nothing here can be changed."
	!bridgeAlive -> "The PR bridge on your PC is not running, so nothing here can be changed."
	page == null -> "The PR bridge on your PC has not reported this page yet."
	page.codeError != null -> "cerebro's code for this page could not be read: ${page.codeError}"
	page.settingsError != null -> "The auto mode's settings could not be read: ${page.settingsError}"
	else -> null
}

/** What to ask before a switch goes on; null for one that goes at a tap. */
fun autoConfirm(which: String, on: Boolean): PrConfirm? = when {
	!on -> null
	which == "send" -> PrConfirm(
		"Turn on Send?",
		listOf(
			"Reviews for the review bot are then posted to Bitbucket as the review bot when they finish, with nobody reading them first.",
			"Reviews that have already finished stay unsent. At your desk, send each from its row, or untick Send and tick it again.",
		),
		"Turn on", false,
	)
	which == "replies" -> PrConfirm(
		"Turn on Respond?",
		listOf("Replies are then posted to Bitbucket under your name when they are ready, unless they hold something the triage did not show."),
		"Turn on", false,
	)
	else -> null
}

/** One usage window as the page draws it; null figures when no session has reported it. */
data class UsageWindow(val label: String, val used: Int?, val left: Int?, val elapsed: String?, val resets: String?)

/** The two windows from the reading the usage bar draws. */
fun usageWindows(quota: WidgetQuota?, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): List<UsageWindow> {
	fun window(label: String, reading: WidgetQuotaWindow?, hours: Long): UsageWindow {
		if (reading == null) return UsageWindow(label, null, null, null, null)
		val used = (reading.pct * 100).roundToInt()
		return UsageWindow(label, used, (100 - used).coerceAtLeast(0), formatTimeElapsedPercentage(nowMs, reading.resetsAt, hours * 3_600_000L), clock(reading.resetsAt, nowMs, zone))
	}
	return listOf(window("5-hour", quota?.session, 5L), window("7-day", quota?.weekly, 7L * 24L))
}

private const val CUSHION_STEP = 5
private const val CUSHION_MAX = 50

fun stepCushion(cushion: Int, up: Boolean): Int = (cushion + if (up) CUSHION_STEP else -CUSHION_STEP).coerceIn(-CUSHION_MAX, CUSHION_MAX)

fun cushionLabel(cushion: Int): String = if (cushion > 0) "+$cushion" else "$cushion"

/** The usage page's name among the places something is asked from (prPlace). */
const val AUTO_PLACES = "usage"

fun autoLimitPlace(set: String, window: String): String = prPlace(AUTO_PLACES, null, "limit-$set-$window")

/** The cushion to draw: the one tapped ([draft]) until its outcome is in, which settles it, else what the file holds. One that was never answered says nothing of the file. */
fun shownCushion(held: Int, draft: Int?, press: PrPress): Int = if (draft != null && press != PrPress.Unknown) draft else held

/**
 * The limits John is moving. Taps in a row go out as one change, [settleMs] after the last, wherever he has gone meanwhile:
 * [scope] outlives the page. [send] answers whether it was sent.
 */
class CushionDrafts(
	private val scope: CoroutineScope, private val settleMs: Long, private val send: (place: String, set: String, window: String, cushion: Int) -> Boolean,
) {
	private val _values = MutableStateFlow<Map<String, Int>>(emptyMap())
	/** What was tapped and is not settled yet, by place. */
	val values: StateFlow<Map<String, Int>> = _values.asStateFlow()
	private val waiting = mutableMapOf<String, Job>()

	/** One tap on + or -; [shown] is what the file holds. */
	fun tap(set: String, window: String, shown: Int, up: Boolean) {
		val place = autoLimitPlace(set, window)
		// Only a tap still waiting to go is built on; one that went and was never answered says nothing of the file.
		val before = if (waiting[place]?.isActive == true) _values.value[place] else null
		val value = stepCushion(before ?: shown, up)
		waiting.remove(place)?.cancel()
		if (value == shown) return settled(place)
		_values.update { it + (place to value) }
		waiting[place] = scope.launch {
			delay(settleMs)
			if (!send(place, set, window, value)) settled(place)
		}
	}

	/** The change at [place] has ended, one way or the other: the file is what counts again. */
	fun settled(place: String) = _values.update { it - place }
}
