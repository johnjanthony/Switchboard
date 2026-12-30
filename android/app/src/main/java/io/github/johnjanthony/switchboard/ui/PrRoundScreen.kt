package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.PrAction
import io.github.johnjanthony.switchboard.PrPress
import io.github.johnjanthony.switchboard.PrRound
import io.github.johnjanthony.switchboard.PrRoundState
import io.github.johnjanthony.switchboard.PrSent
import io.github.johnjanthony.switchboard.prConfirm
import io.github.johnjanthony.switchboard.prPhaseWords
import io.github.johnjanthony.switchboard.prPressCommand
import io.github.johnjanthony.switchboard.prPressGrants
import io.github.johnjanthony.switchboard.prPressName
import io.github.johnjanthony.switchboard.ui.theme.Amber
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

private const val PRESS = "press"

/**
 * One respond round, as the findings pane's triage screen shows it, with the one press it waits for at the bottom. [notice]
 * is why the round may not be current, null when it is.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PrRoundScreen(
	state: PrRoundState, summaryHidden: Boolean, onToggleSummary: () -> Unit, sent: Map<String, PrSent>, notice: String?,
	onAsk: (place: String, action: String, args: JSONObject, phase: String?) -> Boolean, onForget: (place: String) -> Unit, onBack: () -> Unit,
) {
	// An answer that never comes is said by the clock, though nothing arrives.
	var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
	LaunchedEffect(sent) {
		while (true) {
			nowMs = System.currentTimeMillis()
			delay(2_000L)
		}
	}
	// A round that goes while its screen is open stays readable, with nothing left to press.
	var last by remember(state.key) { mutableStateOf<PrRound?>(null) }
	LaunchedEffect(state.round) { state.round?.let { last = it } }
	val round = state.round ?: last?.toReadOnly()
	val ask = PrAsk(state.key.orEmpty(), round?.round, round?.phase, sent, nowMs, onAsk, onForget)
	// The round as it was drawn when the button was tapped: the press goes out for that one, whatever arrives meanwhile.
	var asking by remember { mutableStateOf<Pair<PrRound, PrAction>?>(null) }

	Scaffold(
		topBar = {
			TopAppBar(
				title = {
					Column {
						Text(state.key.orEmpty(), maxLines = 1)
						if (round != null) Text(prPhaseWords(round.phase), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				},
				navigationIcon = {
					IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") }
				},
			)
		},
		bottomBar = { PressBar(round, ask) { r, action -> asking = r to action } },
	) { padding ->
		Column(
			modifier = Modifier.fillMaxSize().padding(padding).imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
		) {
			if (notice != null) Text(notice, color = Amber, style = MaterialTheme.typography.bodyMedium)
			when {
				state.gone -> Text("This round is no longer listed.", color = Amber, style = MaterialTheme.typography.bodyMedium)
				round == null -> Text("Loading...", color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			if (round != null) RoundBody(round, ask, summary = { Summary(round, summaryHidden, onToggleSummary) }) { action -> asking = round to action }
		}
	}

	asking?.let { (drawn, action) ->
		val confirm = prConfirm(drawn, action)
		PrConfirmDialog(confirm, onDismiss = { asking = null }, onConfirm = {
			asking = null
			val (name, args) = prPressCommand(drawn, action, confirm.mayResume)
			ask.ask(if (action == PrAction.RETRY || action == PrAction.DROP) "state" else PRESS, name, args)
		})
	}
}

/** The press the round waits for, off with cerebro's reason while it cannot be made; nothing when it waits for none. */
@Composable
private fun PressBar(round: PrRound?, ask: PrAsk, onPress: (PrRound, PrAction) -> Unit) {
	val press = round?.press
	if (press == null && ask.state(PRESS) == PrPress.Idle) return
	Surface(tonalElevation = 2.dp) {
		Column(modifier = Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp)) {
			PrOutcome(ask, PRESS, Modifier.padding(vertical = 4.dp))
			if (press == null) return@Column
			if (!press.ok) Text(press.why.orEmpty(), color = Amber, style = MaterialTheme.typography.bodySmall)
			Button(
				onClick = { onPress(round, PrAction.valueOf(press.which.uppercase())) }, enabled = press.ok && !ask.busy(PRESS), modifier = Modifier.fillMaxWidth(),
			) { Text(prPressName(press)) }
			// What it grants, under the button and in its colour, so the button itself stays one word.
			prPressGrants(press)?.let { Text(it, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 4.dp)) }
		}
	}
}

/** What the session says of the round, under a title that shows and hides it; nothing for a round without one. */
@Composable
private fun Summary(round: PrRound, hidden: Boolean, onToggle: () -> Unit) {
	val text = round.summary ?: return
	Row(modifier = Modifier.fillMaxWidth().clickable(onClickLabel = if (hidden) "Show" else "Hide", onClick = onToggle), verticalAlignment = Alignment.Bottom) {
		Box(modifier = Modifier.weight(1f)) { PrHeading("Round ${round.round} summary") }
		Icon(
			if (hidden) Icons.Filled.KeyboardArrowDown else Icons.Filled.KeyboardArrowUp, contentDescription = null,
			tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 4.dp),
		)
	}
	if (!hidden) SelectionContainer { Text(text, style = MaterialTheme.typography.bodyMedium) }
}

@Composable
private fun RoundBody(round: PrRound, ask: PrAsk, summary: @Composable () -> Unit, onAction: (PrAction) -> Unit) {
	val dim = MaterialTheme.colorScheme.onSurfaceVariant
	val small = MaterialTheme.typography.bodySmall
	if (round.problem != null) {
		// What was read before it stays, and with it anything half typed; a press on it is still held to what it was drawn from.
		val shown = round.rows.isNotEmpty() || round.prs.isNotEmpty()
		Text("This round could not be read${if (shown) ", so it is shown as it was" else ""}: ${round.problem}", color = Amber, style = MaterialTheme.typography.bodyMedium)
	}
	round.presses?.let { Text(it, style = small, color = dim) }
	if (round.handoff != null) Text("Being handed off to a new session, which acts on it once it has taken over.", style = small, color = Amber)
	round.failure?.let { Text("Failed at $it", style = MaterialTheme.typography.bodyMedium, color = Amber) }
	if (round.stuck == "stalled") Text("Its session has not taken this up.", style = MaterialTheme.typography.bodyMedium, color = Amber)
	round.relay?.let { relay ->
		Text(relay.line, style = MaterialTheme.typography.bodyMedium, color = if (relay.warn) Amber else dim)
		val yes = relay.yes
		if (yes != null && relay.id != null) {
			TextButton(onClick = { ask.ask("relay", "yes", JSONObject().put("request_id", relay.id)) }, enabled = !ask.busy("relay")) { Text(yes) }
		}
	}
	PrOutcome(ask, "relay")
	if (round.stuck != null) {
		Row {
			TextButton(onClick = { onAction(PrAction.RETRY) }, enabled = !ask.busy("state")) { Text("Retry") }
			TextButton(onClick = { onAction(PrAction.DROP) }, enabled = !ask.busy("state")) { Text("Drop") }
		}
	}
	PrOutcome(ask, "state")

	// Each part is known by its id, not its place: an answer reorders the questions, and typed text must stay with its own.
	for (pr in round.prs) key(pr.pr) { PrPrPart(round, pr, ask) }
	if (round.beforeSent) for (branch in round.pushes) Text("Pushes $branch", style = small, color = dim)
	summary()

	if (round.questions.isNotEmpty()) {
		val open = round.openQuestions
		PrHeading(if (open.isEmpty()) "Questions" else "Open questions (${open.size})")
		val ready = open.filter { it.recommendation != null }
		if (ready.size > 1) {
			TextButton(
				onClick = { ask.ask("all", "recommended", JSONObject().put("round", round.round).put("questions", JSONArray(ready.map { it.id }))) }, enabled = !ask.busy("all"),
			) { Text("All ${ready.size} as recommended") }
			PrOutcome(ask, "all")
		}
		for (q in open + (round.questions - open.toSet())) key(q.id) { PrQuestionPart(round, q, ask) }
	}

	if (round.rows.isNotEmpty()) {
		PrHeading("Comments (${round.rows.size})")
		for (row in round.rows) key(row.id) { PrRowPart(round, row, ask) }
	}

	if (round.replies.isNotEmpty() || round.resets.isNotEmpty() || round.tickets.isNotEmpty()) {
		PrHeading("Replies (${round.replies.size})")
		if (round.phase == "replies-ready" && round.autoSendReasons.isNotEmpty()) {
			Text("They wait for your Send: ${round.autoSendReasons.joinToString("; ")}", style = small, color = dim)
		}
		for (reply in round.replies) key(reply.id) { PrReplyPart(round, reply, ask) }
		for (reset in round.resets) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				Text(
					"${if (reset.struck) "Keeps" else "Resets"} ${reset.reviewer}'s approval${reset.reason?.let { ": $it" }.orEmpty()}",
					style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f).padding(vertical = 8.dp),
				)
				if (round.phase == "replies-ready") {
					TextButton(
						onClick = { ask.ask(reset.id, "strike", JSONObject().put("round", round.round).put("target", reset.id).put("undo", reset.struck)) }, enabled = !ask.busy(reset.id),
					) { Text(if (reset.struck) "Put back" else "Strike") }
				}
			}
			PrOutcome(ask, reset.id)
		}
		for (ticket in round.tickets) Text(ticket.replaceFirstChar(Char::uppercase), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(vertical = 4.dp))
		round.topComment?.let { Text("Also posts: $it", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(vertical = 4.dp)) }
	}

	if (round.report != null) {
		PrHeading("Report")
		Text(round.report.orEmpty(), style = MaterialTheme.typography.bodyMedium)
		for (why in round.whyNot) Text(why, style = small, color = dim)
	}
}
