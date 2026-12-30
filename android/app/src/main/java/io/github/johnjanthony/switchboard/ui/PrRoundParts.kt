package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.MarkdownText
import io.github.johnjanthony.switchboard.PR_VERDICTS
import io.github.johnjanthony.switchboard.PrConfirm
import io.github.johnjanthony.switchboard.PrLocation
import io.github.johnjanthony.switchboard.PrPress
import io.github.johnjanthony.switchboard.PrQuestion
import io.github.johnjanthony.switchboard.PrReply
import io.github.johnjanthony.switchboard.PrReset
import io.github.johnjanthony.switchboard.PrRound
import io.github.johnjanthony.switchboard.PrRoundPr
import io.github.johnjanthony.switchboard.PrRow
import io.github.johnjanthony.switchboard.PrSent
import io.github.johnjanthony.switchboard.PrTopComment
import io.github.johnjanthony.switchboard.PrTriage
import io.github.johnjanthony.switchboard.isAllowedLinkScheme
import io.github.johnjanthony.switchboard.prPlace
import io.github.johnjanthony.switchboard.prPressState
import io.github.johnjanthony.switchboard.prShortName
import io.github.johnjanthony.switchboard.prTriageArgs
import io.github.johnjanthony.switchboard.prTriageConfirm
import io.github.johnjanthony.switchboard.prVerdictWords
import io.github.johnjanthony.switchboard.ui.theme.Amber
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

/** Where a triage's outcome shows, on the list's line of its key as on its round. */
const val TRIAGE = "triage"

// How long an outcome that needs nothing more stays on screen.
private const val DONE_SHOWN_MS = 12_000L

/**
 * What the parts of a round's screen share: the outcomes so far, the time, and how to ask something of the round. [round] and
 * [phase] are null on the list, whose lines ask about no round yet.
 */
class PrAsk(
	private val key: String, private val round: Int?, private val phase: String?, private val sent: Map<String, PrSent>, private val nowMs: Long,
	private val send: (place: String, action: String, args: JSONObject, phase: String?) -> Boolean, private val clear: (place: String) -> Unit,
) {
	/** The name [place] is sent and looked up under. */
	fun at(place: String) = prPlace(key, round, place)
	fun state(place: String): PrPress = prPressState(sent[at(place)], nowMs, phase)
	fun busy(place: String): Boolean = state(place) == PrPress.Sending
	fun forget(place: String) = clear(at(place))

	/** Whether it was sent. [args] go out with the key; the caller adds the round they were drawn on. */
	fun ask(place: String, action: String, args: JSONObject): Boolean = send(at(place), action, args.put("key", key), phase)
}

/**
 * What became of the last thing asked at [place]: nothing while there is nothing to say. [failures]: whether to say those;
 * [unknown]: what to say when no answer came.
 */
@Composable
fun PrOutcome(
	ask: PrAsk, place: String, modifier: Modifier = Modifier, failures: Boolean = true,
	unknown: String = "No answer from your PC. Look at the round before pressing again.",
) {
	val state = ask.state(place)
	if (!failures && (state == PrPress.Unknown || state is PrPress.Ended && state.state != "done")) return
	LaunchedEffect(state) {
		if (state is PrPress.Ended && state.state == "done") {
			delay(DONE_SHOWN_MS)
			ask.forget(place)
		}
	}
	val (text, color) = when (state) {
		PrPress.Idle -> return
		PrPress.Sending -> "Sending..." to MaterialTheme.colorScheme.onSurfaceVariant
		PrPress.Unknown -> unknown to Amber
		is PrPress.Ended -> state.text to if (state.state == "done") MaterialTheme.colorScheme.secondary else Amber
	}
	Text(text, style = MaterialTheme.typography.bodySmall, color = color, modifier = modifier)
}

@Composable
fun PrConfirmDialog(confirm: PrConfirm, onConfirm: () -> Unit, onDismiss: () -> Unit) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(confirm.title) },
		text = { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { for (line in confirm.lines) Text(line) } },
		confirmButton = { TextButton(onClick = onConfirm) { Text(confirm.button) } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

/**
 * What a Triage button calls: it asks first where a new session should start, for a ticket no session has worked, then for
 * the yes. The button hands over the triage as it is drawn and the place its outcome shows at (`PrAsk.at`); [onStart] gets
 * that place back with the arguments of the command.
 */
@Composable
fun rememberStartTriage(onStart: (place: String, args: JSONObject) -> Unit): (place: String, triage: PrTriage) -> Unit {
	var starting by remember { mutableStateOf<Pair<String, PrTriage>?>(null) }
	// Where, once that is chosen.
	var startIn by remember { mutableStateOf<String?>(null) }
	starting?.let { (place, triage) ->
		StartTriage(
			triage, startIn, onEnv = { startIn = it }, onDismiss = { starting = null },
			onStart = { args ->
				starting = null
				onStart(place, args)
			},
		)
	}
	return { place, triage ->
		starting = place to triage
		startIn = triage.offer.singleOrNull()
	}
}

@Composable
private fun StartTriage(triage: PrTriage, env: String?, onEnv: (String) -> Unit, onStart: (JSONObject) -> Unit, onDismiss: () -> Unit) {
	if (triage.target == null && env == null) {
		AlertDialog(
			onDismissRequest = onDismiss,
			title = { Text("Where should a session for ${triage.key} start?") },
			text = {
				Column {
					for (offered in triage.offer) TextButton(onClick = { onEnv(offered) }) { Text(if (offered == "WIN") "On Windows" else "In WSL") }
				}
			},
			confirmButton = {},
			dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
		)
		return
	}
	val chosen = env.takeIf { triage.target == null }
	val confirm = prTriageConfirm(triage, chosen)
	PrConfirmDialog(confirm, onConfirm = { onStart(prTriageArgs(triage, chosen, confirm.mayResume)) }, onDismiss = onDismiss)
}

@Composable
fun PrHeading(text: String) {
	Text(text, style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(top = 20.dp, bottom = 4.dp))
}

/** A heading that shows and hides what is under it; a plain one, with no arrow, when [onToggle] is null. */
@Composable
fun PrFold(title: String, open: Boolean, onToggle: (() -> Unit)?) {
	if (onToggle == null) {
		PrHeading(title)
		return
	}
	Row(
		modifier = Modifier.fillMaxWidth().clickable(onClickLabel = if (open) "Hide" else "Show", onClick = onToggle),
		verticalAlignment = Alignment.Bottom,
	) {
		Box(modifier = Modifier.weight(1f)) { PrHeading(title) }
		Icon(
			if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, contentDescription = null,
			tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 4.dp),
		)
	}
}

@Composable
private fun Small(text: String, color: Color = MaterialTheme.colorScheme.onSurfaceVariant, modifier: Modifier = Modifier) {
	Text(text, style = MaterialTheme.typography.bodySmall, color = color, modifier = modifier)
}

/** A named passage: `Why: ...`. Nothing when there is none. */
@Composable
private fun Passage(name: String, text: String?) {
	if (text.isNullOrBlank()) return
	Small(name)
	Text(text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(bottom = 4.dp))
}

/**
 * A button that opens a field, and sends what is typed there. Until it has been taken, the text is kept through a rotation
 * and through every update of the round that still draws the field; one that no longer does loses it. [rev] is what the text
 * answers: it goes out as it was when the field was opened, so it is refused over a change the phone has not shown yet. Once
 * a change is on screen, nothing goes until John says his text stands for that too. [offered]: whether the button is drawn;
 * a field that is open stays without it.
 */
@Composable
private fun PrTextEntry(
	ask: PrAsk, place: String, button: String, action: String, stateKey: String, rev: Int, enabled: Boolean, initial: String = "", send: String = "Send",
	offered: Boolean = true, args: (text: String, rev: Int) -> JSONObject,
) {
	var open by rememberSaveable(stateKey) { mutableStateOf(false) }
	var text by rememberSaveable(stateKey) { mutableStateOf("") }
	var typedAt by rememberSaveable(stateKey) { mutableIntStateOf(rev) }
	// Whether the outcome at this place is of this field: other buttons share the place.
	var mine by rememberSaveable(stateKey) { mutableStateOf(false) }
	val focus = remember { FocusRequester() }
	// Set by the tap alone: a field that is drawn open again, after a rotation say, leaves the focus where it is.
	var takesFocus by remember { mutableStateOf(false) }
	val state = ask.state(place)
	LaunchedEffect(state) {
		if (!mine || state !is PrPress.Ended) return@LaunchedEffect
		mine = false
		if (state.state == "done") {
			open = false
			text = ""
		}
	}
	if (!open) {
		if (!enabled || !offered) return
		TextButton(
			onClick = {
				open = true
				takesFocus = true
				text = initial
				typedAt = rev
			},
			enabled = !ask.busy(place),
		) { Text(button) }
		return
	}
	LaunchedEffect(Unit) {
		if (takesFocus) focus.requestFocus()
		takesFocus = false
	}
	Column(modifier = Modifier.fillMaxWidth()) {
		OutlinedTextField(
			value = text, onValueChange = { text = it }, modifier = Modifier.fillMaxWidth().focusRequester(focus), minLines = 2,
		)
		Row {
			TextButton(
				onClick = {
					mine = ask.ask(place, action, args(text, typedAt))
				},
				enabled = enabled && text.isNotBlank() && !ask.busy(place) && rev == typedAt,
			) { Text(send) }
			TextButton(onClick = { open = false }) { Text("Cancel") }
		}
		if (enabled && rev != typedAt) {
			Small("What this answers has changed since you opened it. The new version is shown above.", Amber)
			TextButton(onClick = { typedAt = rev }) { Text("Keep my text for the new version") }
		}
		if (!enabled) Small("The round has moved on, so this cannot be sent. Your text is still here to copy.", Amber)
	}
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PrQuestionPart(round: PrRound, q: PrQuestion, ask: PrAsk) {
	Column(modifier = Modifier.padding(vertical = 6.dp)) {
		Text(listOfNotNull(q.id, q.row, q.text).joinToString("  "), style = MaterialTheme.typography.bodyMedium, fontWeight = if (q.answer == null) FontWeight.SemiBold else null)
		if (q.recommendation != null && q.recommendation != q.answer) Small("Recommended: ${q.recommendation}")
		if (q.answer != null) {
			Small("Answered${if (q.answer == q.recommendation) " as recommended" else ""}: ${q.answer}")
			return@Column
		}
		FlowRow {
			if (q.recommendation != null && round.takesAnswers) {
				TextButton(
					onClick = { ask.ask(q.id, "recommended", JSONObject().put("round", round.round).put("questions", JSONArray(listOf(q.id)))) },
					enabled = !ask.busy(q.id),
				) { Text("As recommended") }
			}
			PrTextEntry(
				ask, q.id, "Answer...", "answer", "${round.key}#${round.round}#${q.id}", 0, enabled = round.takesAnswers,
			) { text, _ -> JSONObject().put("round", round.round).put("question", q.id).put("text", text) }
		}
		PrOutcome(ask, q.id)
	}
}

// The phases the store takes a question about a row in.
private val ASK_PHASES = setOf("triaging", "triage-ready", "fixing", "replies-ready")

/** Which round the parts are of, and what it takes. [ask] is null for one only to be read: nothing is then drawn that asks. */
class PrScope(
	val key: String, val round: Int, val ask: PrAsk? = null, val phase: String? = null,
	val editable: Boolean = false, val beforeSent: Boolean = false,
) {
	constructor(round: PrRound, ask: PrAsk) : this(round.key, round.round, ask, round.phase, round.editable, round.beforeSent)

	/** What a part's own state is kept under: ids repeat from round to round. */
	fun state(part: String) = "$key#$round#$part"

	/** The arguments of what is asked of this round. */
	fun args(): JSONObject = JSONObject().put("round", round)
}

/**
 * What a round holds under its questions, the current one's and an earlier one's alike. [report] is null when there is none
 * or it is drawn elsewhere.
 */
@Composable
fun PrRoundContent(
	scope: PrScope, prs: List<PrRoundPr>, rows: List<PrRow>, replies: List<PrReply>,
	resets: List<PrReset>, tickets: List<String>, topComment: PrTopComment?, report: String?, whyNot: List<String> = emptyList(),
) {
	if (resets.isNotEmpty()) {
		PrHeading("Approvals to clear")
		for (reset in resets) key(reset.id) { ResetPart(scope, reset) }
	}
	if (tickets.isNotEmpty()) {
		PrHeading("Tickets")
		for (ticket in tickets) Text(ticket, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(vertical = 4.dp))
	}
	if (topComment != null) {
		PrHeading("Top-level comment")
		Small(prShortName(topComment.pr))
		Posted(scope, topComment.id, topComment.rev, topComment.text, topComment.whose)
	}

	// Each part is known by its id, not its place, so that typed text stays with its own.
	for (pr in prs) key(pr.pr) { PrPart(scope, pr, rows.filter { it.pr == pr.pr }) }
	// A row on a pull request the round does not list is still a row of it.
	val listed = prs.map { it.pr }.toSet()
	for ((pr, theirs) in rows.filter { it.pr !in listed }.groupBy { it.pr }) key(pr) {
		PrHeading(prShortName(pr))
		for (row in theirs) key(row.id) { RowPart(scope, row) }
	}
	if (report != null) PrReport(report, whyNot)

	if (replies.isNotEmpty()) {
		PrHeading("Replies (${replies.size})")
		for (reply in replies) key(reply.id) {
			Column(modifier = Modifier.padding(vertical = 8.dp)) {
				Small("To ${reply.rows.joinToString(", ").ifEmpty { "the pull request" }} on ${prShortName(reply.pr)}")
				val posts = reply.edit?.takeIf { reply.whose == "current" } ?: reply.reply
				Posted(scope, reply.id, reply.rev, posts, reply.whose, reply.edit, reply.facts)
			}
			HorizontalDivider(color = MaterialTheme.colorScheme.outline)
		}
	}
}

@Composable
fun PrReport(text: String, whyNot: List<String>) {
	PrHeading("Report")
	Text(text, style = MaterialTheme.typography.bodyMedium)
	for (why in whyNot) Small(why)
}

@Composable
private fun ResetPart(scope: PrScope, reset: PrReset) {
	Row(verticalAlignment = Alignment.CenterVertically) {
		Text(
			reset.line, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f).padding(vertical = 8.dp),
			color = if (reset.struck) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
		)
		if (scope.ask != null && scope.editable) {
			TextButton(
				onClick = { scope.ask.ask(reset.id, "strike", scope.args().put("target", reset.id).put("undo", reset.struck)) },
				enabled = !scope.ask.busy(reset.id),
			) { Text(if (reset.struck) "Clear it" else "Keep approval") }
		}
	}
	if (scope.ask != null) PrOutcome(scope.ask, reset.id)
}

/** A reply or the top-level comment: the text that posts, whose words those are, and changing them while they wait. */
@Composable
private fun Posted(
	scope: PrScope, id: String, rev: Int, text: String, whose: String, edit: String? = null, facts: List<String> = emptyList(),
) {
	Text(text, style = MaterialTheme.typography.bodyMedium)
	if (whose == "current") Small("Your edit")
	if (whose == "stale") {
		Small("Your edit is stale: the session rewrote it, so its text posts", Amber)
		edit?.let { Small(it) }
	}
	for (fact in facts) Small(fact)
	val ask = scope.ask ?: return
	PrTextEntry(
		ask, id, "Edit...", "edit", scope.state(id), rev, enabled = scope.editable, initial = text, send = "Save",
	) { typed, typedAt -> scope.args().put("reply", id).put("rev", typedAt).put("text", typed) }
	if (scope.editable && whose != "none") {
		TextButton(
			onClick = { ask.ask(id, "edit", scope.args().put("reply", id).put("rev", rev).put("text", JSONObject.NULL)) },
			enabled = !ask.busy(id),
		) { Text("Revert") }
	}
	PrOutcome(ask, id)
}

/** One pull request of the round, what the round does to it behind a tap, and its rows. */
@Composable
private fun PrPart(scope: PrScope, pr: PrRoundPr, rows: List<PrRow>) {
	var open by rememberSaveable(scope.state(pr.pr)) { mutableStateOf(false) }
	val place = "hold:${pr.pr}"
	val toggle = { open = !open }
	// An arrow that opens nothing reads as a part that failed to load.
	val holdsMore = pr.title != null || pr.details.isNotEmpty()
	PrFold(listOfNotNull(prShortName(pr.pr), pr.target?.let { "→ $it" }).joinToString(" "), open, toggle.takeIf { holdsMore })
	pr.stop?.let { Small(it, if (pr.stopWarn) Amber else MaterialTheme.colorScheme.onSurfaceVariant) }
	// Commits a push would carry along are to be seen before it is approved, and nothing else says them.
	if (scope.beforeSent) for (commit in pr.ahead) Small("Also pushes: $commit")
	if (open) {
		pr.title?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
		val strikable = scope.ask?.takeIf { pr.hold && pr.stop == null && scope.phase == "triage-ready" }
		pr.details.forEachIndexed { i, detail ->
			Row(verticalAlignment = Alignment.CenterVertically) {
				Small(detail, modifier = Modifier.weight(1f))
				// A hold is the first of the details.
				if (i == 0 && strikable != null) {
					TextButton(
						onClick = { strikable.ask(place, "strike", scope.args().put("target", place).put("undo", pr.holdStruck)) },
						enabled = !strikable.busy(place),
					) { Text(if (pr.holdStruck) "Put back" else "Strike") }
				}
			}
		}
	}
	if (scope.ask != null) PrOutcome(scope.ask, place)
	if (rows.isEmpty() && pr.stop == null && (scope.phase == "requested" || scope.phase == "triaging")) Small("comments not read yet")
	for (row in rows) key(row.id) { RowPart(scope, row) }
}

@Composable
private fun RowPart(scope: PrScope, row: PrRow) {
	var open by rememberSaveable(scope.state(row.id)) { mutableStateOf(false) }
	Column {
		Column(modifier = Modifier.fillMaxWidth().clickable { open = !open }.padding(vertical = 8.dp)) {
			Row {
				Text(
					"${row.id}  ${row.ask}", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f),
					textDecoration = if (row.gone) TextDecoration.LineThrough else null,
				)
				Text(
					prVerdictWords(row.effective), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold,
					color = if (row.needsVerdict) Amber else MaterialTheme.colorScheme.secondary, modifier = Modifier.padding(start = 12.dp),
				)
			}
			val saidColor = if (row.needsVerdict || row.rulingStale) Amber else MaterialTheme.colorScheme.onSurfaceVariant
			if (row.said.isNotEmpty()) Small(row.said.joinToString(" · "), saidColor)
			if (!open && row.queries.any { it.note == null }) Small("asked, waiting for the answer")
		}
		// A comment's Markdown is costly to draw, and a round can hold many: only an open row has its own.
		if (open) RowDetails(scope, row)
		if (scope.ask != null) {
			// Beside the details, not in them: folding the row must not lose what was typed.
			Column(modifier = Modifier.padding(start = 12.dp)) {
				PrTextEntry(
					scope.ask, row.id, "Ask about this...", "ask", scope.state(row.id), row.rev,
					enabled = scope.phase in ASK_PHASES, offered = open,
				) { text, rev -> scope.args().put("row", row.id).put("rev", rev).put("text", text) }
			}
			PrOutcome(scope.ask, row.id, Modifier.padding(bottom = 6.dp))
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outline)
	}
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RowDetails(scope: PrScope, row: PrRow) {
	val ask = scope.ask
	Column(modifier = Modifier.padding(start = 12.dp, bottom = 8.dp)) {
		Small(listOfNotNull(row.reviewer, prShortName(row.pr), row.kind).joinToString(" · "))
		row.location?.let { Location(it) }
		if (ask != null && row.rulable) {
			FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				for (verdict in PR_VERDICTS) {
					FilterChip(
						selected = row.effective == verdict, enabled = !ask.busy(row.id), label = { Text(prVerdictWords(verdict)) },
						onClick = { ask.ask(row.id, "rule", scope.args().put("row", row.id).put("rev", row.rev).put("verdict", verdict)) },
					)
				}
			}
		}
		Passage("Plan", row.plan)
		Passage(row.reasoningTitle, row.reasoning)
		if (!row.comment.isNullOrBlank()) {
			Small("Comment")
			MarkdownText(row.comment.orEmpty(), format = "markdown", color = MaterialTheme.colorScheme.onSurface)
		}
		for (note in row.notes) Passage("Note", note)
		for (query in row.queries) {
			Passage("You asked", query.text)
			Passage("Answer", query.note ?: "None yet.")
		}
	}
}

/** Where the comment stands in the code, which opens it when it has an address. */
@Composable
private fun Location(at: PrLocation) {
	val browser = LocalUriHandler.current
	val url = at.url?.takeIf(::isAllowedLinkScheme)
	Text(
		at.text, style = MaterialTheme.typography.bodySmall, textDecoration = if (url == null) null else TextDecoration.Underline,
		color = if (url == null) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary,
		modifier = if (url == null) Modifier else Modifier.clickable(onClickLabel = "Open the comment") { browser.openUri(url) },
	)
}
