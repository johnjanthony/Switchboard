package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.PR_VERDICTS
import io.github.johnjanthony.switchboard.PrConfirm
import io.github.johnjanthony.switchboard.PrPress
import io.github.johnjanthony.switchboard.PrQuestion
import io.github.johnjanthony.switchboard.PrReply
import io.github.johnjanthony.switchboard.PrRound
import io.github.johnjanthony.switchboard.PrRoundPr
import io.github.johnjanthony.switchboard.PrRow
import io.github.johnjanthony.switchboard.PrSent
import io.github.johnjanthony.switchboard.PrTriage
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
	private fun at(place: String) = prPlace(key, round, place)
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
 * the yes. [onStart] gets the triage as it was drawn when the button was tapped, and the arguments of its command.
 */
@Composable
fun rememberStartTriage(onStart: (PrTriage, JSONObject) -> Unit): (PrTriage) -> Unit {
	var starting by remember { mutableStateOf<PrTriage?>(null) }
	// Where, once that is chosen.
	var startIn by remember { mutableStateOf<String?>(null) }
	starting?.let { triage ->
		StartTriage(
			triage, startIn, onEnv = { startIn = it }, onDismiss = { starting = null },
			onStart = { args ->
				starting = null
				onStart(triage, args)
			},
		)
	}
	return {
		starting = it
		startIn = it.offer.singleOrNull()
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
 * A button that opens a field, and sends what is typed there. The text is kept through a rotation and every update of the
 * round, until it has been taken. [rev] is what the text answers: it goes out as it was when the field was opened, so it is
 * refused over a change the phone has not shown yet. Once a change is on screen, nothing goes until John says his text
 * stands for that too.
 */
@Composable
private fun PrTextEntry(
	ask: PrAsk, place: String, button: String, action: String, stateKey: String, rev: Int, enabled: Boolean, initial: String = "", send: String = "Send",
	args: (text: String, rev: Int) -> JSONObject,
) {
	var open by rememberSaveable(stateKey) { mutableStateOf(false) }
	var text by rememberSaveable(stateKey) { mutableStateOf("") }
	var typedAt by rememberSaveable(stateKey) { mutableIntStateOf(rev) }
	// Whether the outcome at this place is of this field: other buttons share the place.
	var mine by rememberSaveable(stateKey) { mutableStateOf(false) }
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
		if (!enabled) return
		TextButton(
			onClick = {
				open = true
				text = initial
				typedAt = rev
			},
			enabled = !ask.busy(place),
		) { Text(button) }
		return
	}
	Column(modifier = Modifier.fillMaxWidth()) {
		OutlinedTextField(value = text, onValueChange = { text = it }, modifier = Modifier.fillMaxWidth(), minLines = 2)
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

@Composable
fun PrPrPart(round: PrRound, pr: PrRoundPr, ask: PrAsk) {
	val place = "hold:${pr.pr}"
	Column(modifier = Modifier.padding(vertical = 6.dp)) {
		pr.title?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
		Small(listOfNotNull(prShortName(pr.pr), pr.target?.let { "into $it" }).joinToString(" "))
		if (pr.stop != null) Small("Left out: ${pr.stop}", Amber)
		if (round.beforeSent) for (commit in pr.ahead) Small("Also pushes: $commit")
		if (pr.hold && round.beforeSent) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				Small(
					if (pr.holdStruck) "Not held in draft" else "Held in draft until the replies post", modifier = Modifier.weight(1f),
				)
				if (round.phase == "triage-ready") {
					TextButton(
						onClick = { ask.ask(place, "strike", JSONObject().put("round", round.round).put("target", "hold:${pr.pr}").put("undo", pr.holdStruck)) },
						enabled = !ask.busy(place),
					) { Text(if (pr.holdStruck) "Put back" else "Strike") }
				}
			}
		}
		PrOutcome(ask, place)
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
		if (!round.takesAnswers) return@Column
		FlowRow {
			if (q.recommendation != null) {
				TextButton(
					onClick = { ask.ask(q.id, "recommended", JSONObject().put("round", round.round).put("questions", JSONArray(listOf(q.id)))) },
					enabled = !ask.busy(q.id),
				) { Text("As recommended") }
			}
			PrTextEntry(ask, q.id, "Answer...", "answer", "${round.key}#${round.round}#${q.id}", 0, enabled = true) { text, _ ->
				JSONObject().put("round", round.round).put("question", q.id).put("text", text)
			}
		}
		PrOutcome(ask, q.id)
	}
}

// The phases the store takes a question about a row in.
private val ASK_PHASES = setOf("triaging", "triage-ready", "fixing", "replies-ready")

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PrRowPart(round: PrRound, row: PrRow, ask: PrAsk) {
	val stateKey = "${round.key}#${round.round}#${row.id}"
	var open by rememberSaveable(stateKey) { mutableStateOf(false) }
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
			val notes = listOfNotNull(
				if (round.prs.size > 1) prShortName(row.pr) else null, if (row.overruled) "your ruling" else null,
				if (row.rulingStale) "changed since your ruling, which no longer counts" else null, if (row.needsVerdict) "needs your verdict" else null,
				row.defer.takeIf { row.effective == "defer" }, if (row.gone) "comment deleted" else null, if (row.queries.any { it.note == null }) "you asked" else null,
			)
			if (notes.isNotEmpty()) Small(notes.joinToString(" · "), if (row.needsVerdict || row.rulingStale) Amber else MaterialTheme.colorScheme.onSurfaceVariant)
		}
		if (open) {
			Column(modifier = Modifier.padding(start = 12.dp, bottom = 8.dp)) {
				Passage(row.reviewer ?: "Comment", row.comment)
				Passage("Why", row.reasoning)
				Passage("Plan", row.plan)
				for (note in row.notes) Passage("Note", note)
				for (query in row.queries) {
					Passage("You asked", query.text)
					Passage("Answer", query.note ?: "None yet.")
				}
				if (row.rulable) {
					FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
						for (verdict in PR_VERDICTS) {
							FilterChip(
								selected = row.effective == verdict, enabled = !ask.busy(row.id), label = { Text(prVerdictWords(verdict)) },
								onClick = { ask.ask(row.id, "rule", JSONObject().put("round", round.round).put("row", row.id).put("rev", row.rev).put("verdict", verdict)) },
							)
						}
					}
				}
				PrTextEntry(ask, row.id, "Ask about this...", "ask", stateKey, row.rev, enabled = round.phase in ASK_PHASES) { text, rev ->
					JSONObject().put("round", round.round).put("row", row.id).put("rev", rev).put("text", text)
				}
			}
		}
		PrOutcome(ask, row.id, Modifier.padding(bottom = 6.dp))
		HorizontalDivider(color = MaterialTheme.colorScheme.outline)
	}
}

@Composable
fun PrReplyPart(round: PrRound, reply: PrReply, ask: PrAsk) {
	val waits = round.phase == "replies-ready"
	Column {
		Column(modifier = Modifier.padding(vertical = 8.dp)) {
			Small(listOf("To ${reply.rows.joinToString(", ").ifEmpty { "the pull request" }}", prShortName(reply.pr)).joinToString(" on "))
			Text(reply.edit?.takeIf { !reply.editStale } ?: reply.reply, style = MaterialTheme.typography.bodyMedium)
			if (reply.edit != null) {
				if (reply.editStale) {
					Small("The session wrote this again after your edit, so your edit does not post. It was:", Amber)
					Small(reply.edit.orEmpty())
				} else {
					Small("Edited by you")
				}
			}
			if (reply.facts.isNotEmpty()) Small(reply.facts.joinToString(" · "))
			PrTextEntry(ask, reply.id, "Edit...", "edit", "${round.key}#${round.round}#${reply.id}", reply.rev, enabled = waits,
				initial = reply.edit?.takeIf { !reply.editStale } ?: reply.reply, send = "Save",
			) { text, rev ->
				JSONObject().put("round", round.round).put("reply", reply.id).put("rev", rev).put("text", text)
			}
			if (waits && reply.edit != null) {
				TextButton(
					onClick = { ask.ask(reply.id, "edit", JSONObject().put("round", round.round).put("reply", reply.id).put("rev", reply.rev).put("text", JSONObject.NULL)) },
					enabled = !ask.busy(reply.id),
				) { Text("Revert") }
			}
			PrOutcome(ask, reply.id)
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outline)
	}
}
