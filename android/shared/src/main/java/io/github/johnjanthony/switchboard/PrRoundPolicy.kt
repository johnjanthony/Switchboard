package io.github.johnjanthony.switchboard

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** The session a press goes to; [running] is null when nobody on that side can tell. [env] is cerebro's `WIN` or `WSL`. */
data class PrSession(val env: String, val name: String, val running: Boolean?, val id: String? = null)

/**
 * What starting a triage of [key] takes: its pull requests, and the session recorded for it, or with none the environments
 * in [offer] a new one can start in. [why] it cannot be started here; [last], why the one before was refused. [receiver]:
 * whether a cerebro session is open there to pass the press on.
 */
data class PrTriage(
	val key: String, val prs: List<String>, val target: PrSession?, val receiver: Boolean, val offer: List<String>, val why: String?, val last: String?,
)

/** A line of text about the round: [warn] and [dim] are its colour, and [cut] says a long one may be shortened. */
data class PrSaid(val text: String, val warn: Boolean, val dim: Boolean = false, val cut: Boolean = false)

/** The ways out of the round as it stands. */
data class PrWay(val retry: Boolean, val drop: Boolean, val endHandoff: Boolean)

/** The next triage: under way ([starting]), waiting for a teammate ([busy]), or to be started with [triage]. */
data class PrNext(val starting: Boolean, val busy: String?, val triage: PrTriage?)

/** [stop] is why it is left out, a warning only when [stopWarn]; [details] is what the round does to it, a line each. */
data class PrRoundPr(
	val pr: String, val title: String?, val source: String?, val target: String?, val hold: Boolean, val holdStruck: Boolean, val stop: String?,
	val stopWarn: Boolean, val details: List<String>, val ahead: List<String>,
)

data class PrQuestion(val id: String, val row: String?, val text: String, val recommendation: String?, val answer: String?)

/** Something asked about a row; [note] is the session's answer, null until there is one. */
data class PrQuery(val text: String, val note: String?)

/** Where in the code a comment stands, and the link to it when there is one. */
data class PrLocation(val text: String, val url: String?)

/**
 * A reviewer's point as the session judged it. [effective] is John's ruling while one stands, else [verdict]; [rulingStale]
 * once the session wrote the row again after his ruling, which then counts no more. [said]: the short notes beside it;
 * [kind]: `task` or `comment`.
 */
data class PrRow(
	val id: String, val rev: Int, val pr: String, val ask: String, val reviewer: String?, val comment: String?, val reasoning: String?, val plan: String?,
	val verdict: String, val effective: String, val overruled: Boolean, val rulingStale: Boolean, val needsVerdict: Boolean, val rulable: Boolean, val gone: Boolean, val defer: String?,
	val queries: List<PrQuery>, val notes: List<String>, val said: List<String>, val kind: String, val location: PrLocation?, val reasoningTitle: String,
)

/**
 * [whose] words post: `current` when they are John's edit, `stale` when his edit no longer counts, `none` without one.
 * [facts]: what goes with the reply, a line each. [led]: whether a row leads to it.
 */
data class PrReply(
	val id: String, val rev: Int, val pr: String, val rows: List<String>, val reply: String, val edit: String?, val editStale: Boolean,
	val whose: String, val facts: List<String>, val led: Boolean,
)

/** The comment the round posts on a pull request itself. [text] is what posts, [own] the session's words, [whose] as a reply's. */
data class PrTopComment(val id: String, val rev: Int, val pr: String, val text: String, val own: String, val whose: String)

/** An approval the round clears, unless [struck]; [line] words the whole of it. */
data class PrReset(val id: String, val pr: String, val reviewer: String, val reason: String?, val struck: Boolean, val line: String)

/** The press the round waits for, as cerebro words it. [pins] go back exactly as they came: they say what was on screen. */
data class PrRoundPress(
	val which: String, val label: String?, val ok: Boolean, val pins: Map<String, Int>, val coversSend: Boolean,
	/** The lines under its button: what it grants, then why it waits. */
	val under: List<PrSaid>,
)

/**
 * Where a press that has not reached its session stands; [yes] is the button that answers it, null when it asks nothing,
 * and [no] whether it can be withdrawn instead.
 */
data class PrRelay(val id: String?, val line: String, val yes: String?, val no: Boolean, val warn: Boolean)

/** An earlier round of the same key, only to be read; one with a [problem] could not be, and holds nothing else. */
data class PrPast(
	val round: Int, val label: String, val presses: String?, val summary: String?, val problem: String?, val prs: List<PrRoundPr>, val rows: List<PrRow>,
	val replies: List<PrReply>, val resets: List<PrReset>, val tickets: List<String>, val topComment: PrTopComment?, val report: String?,
)

/**
 * [title]: what stands after the key, a part each. [lines]: the round's state, in order. [tickets]: a line each. [also]:
 * the key's pull requests that are not in the round. [earlier] is null until it was asked for, and then newest first.
 */
data class PrRound(
	val key: String, val round: Int, val rev: Int, val phase: String, val problem: String?, val prs: List<PrRoundPr>, val pushes: List<String>,
	val phaseWords: String, val title: List<String>, val lines: List<PrSaid>, val way: PrWay?, val next: PrNext?, val ticketUrl: String?,
	val questions: List<PrQuestion>, val rows: List<PrRow>, val replies: List<PrReply>, val resets: List<PrReset>,
	val tickets: List<String>, val topComment: PrTopComment?, val report: String?, val whyNot: List<String>, val press: PrRoundPress?,
	val presses: String?, val relay: PrRelay?, val session: PrSession?, val receiver: Boolean,
	val also: List<String>, val earlierCount: Int, val earlier: List<PrPast>?, val summary: String? = null,
) {
	val openQuestions: List<PrQuestion> get() = questions.filter { it.answer == null }

	/** Whether its questions can still be answered: until it is over, a failed one included. */
	val takesAnswers: Boolean get() = phase !in OVER

	/** Whether the pushes and draft holds are still to come, or to be lifted: a round that has sent its replies is past both. */
	val beforeSent: Boolean get() = phase !in OVER && phase != "resolving"

	/** Whether the replies and the top-level comment can still be edited. */
	val editable: Boolean get() = phase == "replies-ready"

	/** The round with nothing left to press, for one that went while its screen was open. */
	fun toReadOnly(): PrRound = copy(
		phase = GONE, phaseWords = GONE, title = listOf(GONE), lines = emptyList(), press = null, way = null, next = null, relay = null,
		rows = rows.map { it.copy(rulable = false) }, earlierCount = earlier?.size ?: 0,
	)
}

/** The open round's screen: [round] is null before it arrived, and [gone] once it is not listed any more. */
data class PrRoundState(val key: String? = null, val round: PrRound? = null, val gone: Boolean = false)

enum class PrAction { APPROVE, SEND, RESOLVE, RETRY, DROP, DECLINE, END_HANDOFF }

/** What is asked before a press; [mayResume] says the yes covers starting a closed session. */
data class PrConfirm(val title: String, val lines: List<String>, val button: String, val mayResume: Boolean)

data class PrResult(val state: String, val text: String)

/** Something asked of the PR bridge while its round was in [phase] (null: asked of no round), and what became of it once known. */
data class PrSent(val action: String, val sentAtMs: Long, val phase: String?, val result: PrResult?)

sealed interface PrPress {
	data object Idle : PrPress
	data object Sending : PrPress
	/** No answer came: it may have been carried out all the same. */
	data object Unknown : PrPress
	/** [state] is `done`, `refused` or `failed`. */
	data class Ended(val state: String, val text: String) : PrPress
}

private const val GONE = "over"
private const val TOP_COMMENT = "@top-comment"
private val OVER = setOf("sent", "resolved", "done", "dropped", GONE)

private const val NO_ANSWER_AFTER_MS = 90_000L

/** [phase]: the round's now. One that moved on while no answer came shows what happened better than any line could. */
fun prPressState(sent: PrSent?, nowMs: Long, phase: String?): PrPress = when {
	sent == null -> PrPress.Idle
	sent.result != null -> PrPress.Ended(sent.result.state, sent.result.text)
	nowMs - sent.sentAtMs >= NO_ANSWER_AFTER_MS -> if (phase == sent.phase) PrPress.Unknown else PrPress.Idle
	else -> PrPress.Sending
}

/** Where on the screens something is asked: a place on one round, `<key>#<round>:<place>`, or `<key>:<place>` on its line. */
fun prPlace(key: String, round: Int?, place: String): String = if (round == null) "$key:$place" else "$key#$round:$place"

/** [sent] with something new asked at [place]. What was settled on the same round goes: it is not about the round as it is now. */
fun prSentAfter(sent: Map<String, PrSent>, place: String, new: PrSent): Map<String, PrSent> {
	val round = place.substringBefore(':')
	return sent.filterNot { (at, before) -> before.result != null && at.substringBefore(':') == round } + (place to new)
}

/** The round to show when [now] arrived over [last]: one that cannot be read for a moment keeps what was there, with the reason. */
fun prKeepReadable(last: PrRound?, now: PrRound): PrRound =
	if (now.problem != null && last != null && last.key == now.key && last.round == now.round) last.copy(problem = now.problem) else now

/** Which screen holds the open round's listener: the one that opened last, since the one it replaced goes away after it came. */
class PrRoundWatch {
	private var owner: Any? = null
	var key: String? = null
		private set

	/** Takes over for [by]; true when [key] is another round than the one listened to. */
	fun claim(by: Any, key: String): Boolean {
		owner = by
		val changed = key != this.key
		this.key = key
		return changed
	}

	/** True when [by] still holds it, and the listener is to go. */
	fun release(by: Any): Boolean {
		if (owner !== by) return false
		owner = null
		key = null
		return true
	}
}

/** The round `pr_rounds` holds, or null when there is none, it is not JSON, or it is of a version this app does not know. */
fun parsePrRound(body: String?): PrRound? {
	if (body.isNullOrBlank()) return null
	return try {
		val o = JSONObject(body)
		if (o.optInt("v") != 2) null else round(o)
	} catch (_: JSONException) {
		null
	}
}

// Only what names a thing may fail to be read: the round without anything else is still worth showing.
private fun round(o: JSONObject): PrRound {
	val report = o.optJSONObject("report")
	val phase = o.getString("phase")
	return PrRound(
		key = o.getString("key"), round = o.getInt("round"), rev = o.getInt("rev"), phase = phase, problem = o.text("problem"),
		prs = o.each("prs", ::pull), pushes = o.strings("pushes"),
		phaseWords = o.text("phase_words") ?: phase, title = o.strings("title"), lines = o.each("lines", ::said),
		way = o.optJSONObject("way")?.let { PrWay(it.optBoolean("retry"), it.optBoolean("drop"), it.optBoolean("end_handoff")) },
		next = next(o), ticketUrl = o.text("ticket_url"),
		questions = o.each("questions") { PrQuestion(it.getString("id"), it.text("row"), it.text("text").orEmpty(), it.text("recommendation"), it.text("answer")) },
		rows = o.each("rows", ::row), replies = o.each("replies", ::reply), resets = o.each("resets", ::reset), tickets = ticketLines(o),
		topComment = topComment(o), report = report?.text("text"), whyNot = report?.strings("why_not").orEmpty(),
		press = o.optJSONObject("press")?.let(::press), presses = o.text("presses"),
		relay = o.optJSONObject("relay")?.let { PrRelay(it.text("id"), it.text("line").orEmpty(), it.text("yes"), it.optBoolean("no"), it.optBoolean("warn")) },
		session = o.optJSONObject("session")?.let(::prSession), receiver = o.optBoolean("receiver", true),
		also = o.strings("also"), earlierCount = o.optInt("earlier_count"), earlier = o.optJSONArray("earlier")?.objects()?.map(::past), summary = o.text("summary"),
	)
}

private fun past(o: JSONObject): PrPast {
	val round = o.getInt("round")
	return PrPast(
		round, o.text("label") ?: "Round $round", o.text("presses"), o.text("summary"), o.text("problem"), o.each("prs", ::pull),
		o.each("rows", ::row).map { it.copy(rulable = false) }, o.each("replies", ::reply), o.each("resets", ::reset), ticketLines(o), topComment(o), o.optJSONObject("report")?.text("text"),
	)
}

private fun said(o: JSONObject) = PrSaid(o.text("text").orEmpty(), o.optBoolean("warn"), o.optBoolean("dim"), o.optBoolean("cut"))

private fun next(o: JSONObject): PrNext? = when (val next = o.opt("next")) {
	"starting" -> PrNext(starting = true, busy = null, triage = null)
	is JSONObject -> PrNext(starting = false, busy = next.text("busy"), triage = next.optJSONObject("triage")?.let(::prTriage))
	else -> null
}

private fun pull(o: JSONObject) = PrRoundPr(
	o.getString("pr"), o.text("title"), o.text("source"), o.text("target"), o.optBoolean("hold"), o.optBoolean("hold_struck"), o.text("stop"),
	o.optBoolean("stop_warn"), o.strings("details"), o.each("ahead") { it.text("subject").orEmpty() },
)

private fun row(o: JSONObject): PrRow {
	val defer = o.optJSONObject("defer")
	val verdict = o.text("verdict").orEmpty()
	return PrRow(
		o.getString("id"), o.optInt("rev"), o.text("pr").orEmpty(), o.text("ask").orEmpty(), o.text("reviewer"), o.text("comment"), o.text("reasoning"), o.text("plan"),
		verdict, o.text("effective") ?: verdict, o.optBoolean("overruled"), o.optBoolean("ruling_stale"), o.optBoolean("needs_verdict"),
		o.optBoolean("rulable"), o.optBoolean("gone"),
		defer?.let { it.text("ticket") ?: "new in ${it.text("project").orEmpty()}" }, o.each("queries") { PrQuery(it.text("text").orEmpty(), it.text("note")) }, o.strings("notes"),
		o.strings("said"), o.text("kind") ?: "comment", o.optJSONObject("location")?.let { at -> at.text("text")?.let { PrLocation(it, at.text("url")) } },
		o.text("reasoning_title") ?: "Reasoning",
	)
}

private fun reply(o: JSONObject) = PrReply(
	o.getString("id"), o.optInt("rev"), o.text("pr").orEmpty(), o.strings("rows"), o.text("reply").orEmpty(), o.text("edit"), o.optBoolean("edit_stale"),
	o.text("whose") ?: "none", o.strings("facts"), o.optBoolean("led"),
)

private fun reset(o: JSONObject) =
	PrReset(o.getString("id"), o.text("pr").orEmpty(), o.text("reviewer").orEmpty(), o.text("reason"), o.optBoolean("struck"), o.text("line").orEmpty())

private fun ticketLines(o: JSONObject): List<String> = o.each("tickets") { it.text("line") }.filterNotNull()

private fun topComment(o: JSONObject): PrTopComment? = o.optJSONObject("top_comment")?.let {
	PrTopComment(
		it.text("id") ?: TOP_COMMENT, it.optInt("rev"), it.text("pr").orEmpty(), it.text("text").orEmpty(), it.text("own").orEmpty(), it.text("whose") ?: "none",
	)
}

/** Null without its pins: they hold a press to what was on screen, so one that has none is not offered. */
private fun press(o: JSONObject): PrRoundPress? {
	val which = o.text("which") ?: return null
	val pins = o.optJSONObject("pins") ?: return null
	return PrRoundPress(
		which, o.text("label"), o.optBoolean("ok"), pins.keys().asSequence().associateWith(pins::getInt), o.optBoolean("covers_send"),
		o.each("under", ::said),
	)
}

/** Null without the environment it runs in: nothing can be sent to it then. */
internal fun prSession(o: JSONObject): PrSession? =
	o.text("env")?.let { env -> PrSession(env, o.optString("name"), if (o.isNull("running")) null else o.getBoolean("running"), o.text("id")) }

/** Null without its key, or with a session that cannot be read: it would else be offered as one no session has worked. */
internal fun prTriage(o: JSONObject): PrTriage? {
	val key = o.text("key") ?: return null
	val session = o.optJSONObject("target")
	val target = session?.let(::prSession)
	if (session != null && target == null) return null
	return PrTriage(key, o.strings("prs"), target, o.optBoolean("receiver", true), o.strings("offer"), o.text("why"), o.text("last"))
}

private fun <T> JSONObject.each(name: String, make: (JSONObject) -> T): List<T> = optJSONArray(name)?.objects().orEmpty().map(make)

private fun JSONObject.strings(name: String): List<String> = optJSONArray(name)?.let { a -> List(a.length()) { a.getString(it) } }.orEmpty()

/** cerebro's label without the word it leads with (`APPROVED: `), since the button and the title say that. */
private fun grants(label: String?): String? = label?.replace(Regex("^(?:APPROVED|SEND|RESOLVE):?\\s*"), "")?.ifBlank { null }

/** The one button's text: the press alone, named as the pane names it. */
fun prPressName(press: PrRoundPress): String = when (press.which) {
	"approve" -> "Approve"
	"send" -> "Respond"
	"resolve" -> "Merge & Resolve"
	else -> press.which.replaceFirstChar(Char::uppercase)
}

/** What the button does, or null for a press this app does not know. */
fun prPressAction(press: PrRoundPress): PrAction? = when (press.which) {
	"approve" -> PrAction.APPROVE
	"send" -> PrAction.SEND
	"resolve" -> PrAction.RESOLVE
	else -> null
}

private fun where(env: String) = if (env == "WIN") "on Windows" else "in WSL"

/** What to know of the session a press goes to, before it is made; empty when it is open and can be told. */
private fun sessionLines(session: PrSession?, receiver: Boolean): List<String> = when {
	session == null -> emptyList()
	session.running == false -> listOf("Its session is closed. This starts it in the background ${where(session.env)}.")
	!receiver -> listOf("No cerebro session is open ${where(session.env)}, so this waits until one is.")
	else -> emptyList()
}

fun prConfirm(round: PrRound, action: PrAction): PrConfirm {
	val key = round.key
	val granted = listOfNotNull(grants(round.press?.label))
	val told = sessionLines(round.session, round.receiver)
	val mayResume = round.session?.running == false
	return when (action) {
		PrAction.APPROVE -> {
			val sends = if (round.press?.coversSend == true) listOf("Sends the replies by itself when they hold nothing this triage did not show.") else emptyList()
			PrConfirm("Approve $key's triage?", granted + sends + told, "Approve", mayResume)
		}
		PrAction.SEND -> PrConfirm("Respond on $key?", granted + told, "Respond", mayResume)
		PrAction.RESOLVE -> PrConfirm("Merge and resolve $key?", granted + "This cannot be undone from here." + told, "Merge & Resolve", mayResume)
		PrAction.RETRY -> PrConfirm("Tell $key's session again?", told, "Retry", mayResume)
		// Nobody is told of a drop.
		PrAction.DROP -> PrConfirm("Drop this round?", listOf("What it has written so far is kept, and a new triage can start."), "Drop", false)
		// Neither of these is for the session, so neither may start it.
		PrAction.DECLINE -> PrConfirm("Withdraw this press?", listOf("Nothing is sent to the session. What you pressed stays recorded."), "Don't send", false)
		PrAction.END_HANDOFF -> PrConfirm("End the handoff of $key?", listOf("A new triage can then start from the list."), "End it", false)
	}
}

/** [env]: where to start a new session, for a ticket with none; null otherwise. */
fun prTriageConfirm(triage: PrTriage, env: String?): PrConfirm {
	val prs = triage.prs.map(::prShortName)
	val told = if (env != null) listOf("Starts a new session in the background ${where(env)}.") else sessionLines(triage.target, triage.receiver)
	return PrConfirm("Start a triage of ${triage.key}?", prs + told, "Start", env == null && triage.target?.running == false)
}

/** `rpdmx #712`, from `DM/rpdmx/712`. */
fun prShortName(pr: String): String = pr.split('/').let { if (it.size == 3) "${it[1]} #${it[2]}" else pr }

/** The command a confirmed [action] writes: its name and arguments, held to the round as it was drawn. */
fun prPressCommand(round: PrRound, action: PrAction, mayResume: Boolean): Pair<String, JSONObject> {
	val args = JSONObject().put("key", round.key)
	// A relayed press is known by its own id, whichever round it was made on.
	if (action != PrAction.DECLINE) args.put("round", round.round)
	when (action) {
		PrAction.APPROVE, PrAction.SEND, PrAction.RESOLVE -> args.put("pins", JSONObject(round.press?.pins.orEmpty())).put("may_resume", mayResume)
		PrAction.RETRY -> args.put("rev", round.rev).put("may_resume", mayResume)
		PrAction.DROP -> args.put("rev", round.rev)
		PrAction.DECLINE -> args.put("request_id", round.relay?.id)
		PrAction.END_HANDOFF -> Unit
	}
	if (action == PrAction.APPROVE) args.put("covers_send", round.press?.coversSend == true)
	return action.name.lowercase() to args
}

fun prTriageArgs(triage: PrTriage, env: String?, mayResume: Boolean): JSONObject =
	JSONObject().put("key", triage.key).put("prs", JSONArray(triage.prs)).put("env", env ?: JSONObject.NULL).put("may_resume", mayResume)

fun prVerdictWords(verdict: String): String = if (verdict == "ask") "ask reviewer" else verdict.replace('-', ' ')

/** The verdicts John can rule, in the pane's order. */
val PR_VERDICTS = listOf("fix", "refuted", "push-back", "defer", "ask", "no-reply")

/** The node of `pr_rounds` that holds a round: a key may hold a dot, which the database refuses, and never a comma. */
fun prRoundNode(key: String): String = key.replace('.', ',')

/** The round a notification names (`round:<key>`), or null for one about the lists. */
fun prTargetRound(target: String?): String? = target?.takeIf { it.startsWith("round:") }?.removePrefix("round:")?.ifEmpty { null }
