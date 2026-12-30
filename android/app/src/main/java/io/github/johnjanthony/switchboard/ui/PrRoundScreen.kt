package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.PrAction
import io.github.johnjanthony.switchboard.PrPast
import io.github.johnjanthony.switchboard.PrPress
import io.github.johnjanthony.switchboard.PrRound
import io.github.johnjanthony.switchboard.PrRoundState
import io.github.johnjanthony.switchboard.PrSaid
import io.github.johnjanthony.switchboard.PrSent
import io.github.johnjanthony.switchboard.PrTriage
import io.github.johnjanthony.switchboard.isAllowedLinkScheme
import io.github.johnjanthony.switchboard.prConfirm
import io.github.johnjanthony.switchboard.prPressAction
import io.github.johnjanthony.switchboard.prPressCommand
import io.github.johnjanthony.switchboard.prPressName
import io.github.johnjanthony.switchboard.ui.theme.Amber
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

// Where on the screen something is asked, and so where its outcome shows.
private const val PRESS = "press"
private const val STATE = "state"
private const val RELAY = "relay"
private const val EARLIER = "earlier"

// How much of a long failure shows until it is opened.
private const val CUT_LINES = 4

private fun placeOf(action: PrAction): String = when (action) {
	PrAction.APPROVE, PrAction.SEND, PrAction.RESOLVE -> PRESS
	PrAction.RETRY, PrAction.DROP, PrAction.END_HANDOFF -> STATE
	PrAction.DECLINE -> RELAY
}

/**
 * One respond round, as the findings pane's triage screen shows it, with the press it waits for and the next triage at the
 * bottom. [notice] is why the round may not be current, null when it is. [onGoToSession] is null when the phone knows no such
 * session. [onStartTriage] gets the place the triage's outcome shows at.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PrRoundScreen(
	state: PrRoundState, summaryHidden: Boolean, onToggleSummary: () -> Unit, sent: Map<String, PrSent>, notice: String?,
	onAsk: (place: String, action: String, args: JSONObject, phase: String?) -> Boolean, onForget: (place: String) -> Unit,
	onGoToSession: (() -> Unit)?, onStartTriage: (place: String, triage: PrTriage) -> Unit, onBack: () -> Unit,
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
	// One that went has nothing left to say yes to.
	LaunchedEffect(state.round == null) { if (state.round == null) asking = null }

	Scaffold(
		topBar = {
			TopAppBar(
				title = {
					Column {
						KeyTitle(state.key.orEmpty(), round?.ticketUrl)
						if (round != null) {
							// A round that could not be read has no title of its own.
							Text(
								round.title.joinToString(" · ").ifEmpty { round.phaseWords }, style = MaterialTheme.typography.bodySmall,
								color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
							)
						}
					}
				},
				navigationIcon = {
					IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") }
				},
			)
		},
		bottomBar = { PressBar(round, ask, onStartTriage) { r, action -> asking = r to action } },
	) { padding ->
		Column(
			modifier = Modifier.fillMaxSize().padding(padding).imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
		) {
			if (notice != null) Text(notice, color = Amber, style = MaterialTheme.typography.bodyMedium)
			when {
				state.gone -> Text("This round is no longer listed.", color = Amber, style = MaterialTheme.typography.bodyMedium)
				round == null -> Text("Loading...", color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			if (round != null) {
				RoundStatus(round, ask, onGoToSession) { action -> asking = round to action }
				RoundBody(round, ask, summary = { Summary(round, summaryHidden, onToggleSummary) })
			}
		}
	}

	asking?.let { (drawn, action) ->
		val confirm = prConfirm(drawn, action)
		PrConfirmDialog(confirm, onDismiss = { asking = null }, onConfirm = {
			asking = null
			val (name, args) = prPressCommand(drawn, action, confirm.mayResume)
			ask.ask(placeOf(action), name, args)
		})
	}
}

/**
 * The press the round waits for, off while it cannot be made, with the reason among the lines under it; then the next triage,
 * or why it cannot be started. Nothing when the round has neither and neither was asked for.
 */
@Composable
private fun PressBar(round: PrRound?, ask: PrAsk, onStartTriage: (place: String, triage: PrTriage) -> Unit, onPress: (PrRound, PrAction) -> Unit) {
	val press = round?.press
	// One that waits for a teammate is told of in the round's lines; one the phone cannot start says why here, as on the list.
	val next = round?.next?.takeIf { it.busy == null }?.triage
	val triage = next?.takeIf { it.why == null }
	if (press == null && next == null && ask.state(PRESS) == PrPress.Idle && ask.state(TRIAGE) == PrPress.Idle) return
	Surface(tonalElevation = 2.dp) {
		Column(modifier = Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp)) {
			PrOutcome(ask, PRESS, Modifier.padding(vertical = 4.dp))
			if (press != null) {
				val action = prPressAction(press)
				val onClick = { if (action != null) onPress(round, action) }
				val enabled = press.ok && action != null && !ask.busy(PRESS)
				// One filled button at most: beside a next triage the press is the lesser of the two.
				if (triage == null) Button(onClick, Modifier.fillMaxWidth(), enabled) { Text(prPressName(press)) }
				else OutlinedButton(onClick, Modifier.fillMaxWidth(), enabled) { Text(prPressName(press)) }
				// What it grants is under the button and in its colour, so the button itself holds the press's name alone.
				for (line in press.under) {
					Text(
						line.text, color = if (line.warn) Amber else MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall,
						modifier = Modifier.padding(top = 4.dp),
					)
				}
			}
			PrOutcome(ask, TRIAGE, Modifier.padding(vertical = 4.dp))
			next?.last?.let { Text("The last triage was not started: $it", color = Amber, style = MaterialTheme.typography.bodySmall) }
			next?.why?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall) }
			if (triage != null) Button({ onStartTriage(ask.at(TRIAGE), triage) }, Modifier.fillMaxWidth(), enabled = !ask.busy(TRIAGE)) { Text("Triage") }
		}
	}
}

/** The round's key, which opens its ticket when it has one. */
@Composable
private fun KeyTitle(key: String, ticketUrl: String?) {
	val browser = LocalUriHandler.current
	val url = ticketUrl?.takeIf(::isAllowedLinkScheme)
	if (url == null) Text(key, maxLines = 1)
	else Text(
		key, maxLines = 1, textDecoration = TextDecoration.Underline,
		modifier = Modifier.clickable(onClickLabel = "Open the ticket") { browser.openUri(url) },
	)
}

/** One line of the round's state; a long one that may be cut shows its first lines until it is opened. */
@Composable
private fun StateLine(line: PrSaid) {
	var open by rememberSaveable { mutableStateOf(false) }
	var long by remember { mutableStateOf(false) }
	val color = if (line.warn) Amber else if (line.dim) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface
	Text(
		line.text, style = MaterialTheme.typography.bodyMedium, color = color, maxLines = if (line.cut && !open) CUT_LINES else Int.MAX_VALUE,
		overflow = TextOverflow.Ellipsis, onTextLayout = { long = it.hasVisualOverflow || it.lineCount > CUT_LINES },
	)
	if (line.cut && long) TextButton(onClick = { open = !open }) { Text(if (open) "Hide" else "Show") }
}

/** How the round stands and the ways out of it, with what a press that has not reached its session asks. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RoundStatus(round: PrRound, ask: PrAsk, onGoToSession: (() -> Unit)?, onAction: (PrAction) -> Unit) {
	if (round.problem != null) {
		// What was read before it stays, and with it anything half typed; a press on it is still held to what it was drawn from.
		val shown = round.rows.isNotEmpty() || round.prs.isNotEmpty()
		Text("This round could not be read${if (shown) ", so it is shown as it was" else ""}: ${round.problem}", color = Amber, style = MaterialTheme.typography.bodyMedium)
	}
	// Known by its text, not its place, so an opened line stays open when one comes before it.
	for (line in round.lines) key(line.text) { StateLine(line) }

	val way = round.way
	FlowRow {
		if (way?.retry == true) TextButton(onClick = { onAction(PrAction.RETRY) }, enabled = !ask.busy(STATE)) { Text("Retry") }
		if (way?.drop == true) TextButton(onClick = { onAction(PrAction.DROP) }, enabled = !ask.busy(STATE)) { Text("Drop") }
		if (way?.endHandoff == true) TextButton(onClick = { onAction(PrAction.END_HANDOFF) }, enabled = !ask.busy(STATE)) { Text("End handoff") }
		if (onGoToSession != null && !round.over) TextButton(onClick = onGoToSession) { Text("Go to session") }
	}
	PrOutcome(ask, STATE)

	val relay = round.relay
	if (relay != null) {
		// The state lines hold it already, unless they could not be made.
		if (round.lines.none { it.text == relay.line }) StateLine(PrSaid(relay.line, relay.warn, dim = !relay.warn))
		val yes = relay.yes
		if (relay.id != null) {
			FlowRow {
				if (yes != null) {
					TextButton(onClick = { ask.ask(RELAY, "yes", JSONObject().put("request_id", relay.id)) }, enabled = !ask.busy(RELAY)) { Text(yes) }
				}
				if (relay.no) TextButton(onClick = { onAction(PrAction.DECLINE) }, enabled = !ask.busy(RELAY)) { Text("Don't send") }
			}
		}
	}
	PrOutcome(ask, RELAY)
}

/** What the session says of the round, under a title that shows and hides it; nothing for a round without one. */
@Composable
private fun Summary(round: PrRound, hidden: Boolean, onToggle: () -> Unit) {
	val text = round.summary ?: return
	PrFold("Round ${round.round} summary", open = !hidden, onToggle)
	if (!hidden) SelectionContainer { Text(text, style = MaterialTheme.typography.bodyMedium) }
}

@Composable
private fun RoundBody(round: PrRound, ask: PrAsk, summary: @Composable () -> Unit) {
	val dim = MaterialTheme.colorScheme.onSurfaceVariant
	round.presses?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = dim) }
	summary()
	// What came of a round that is over leads.
	if (round.over) round.report?.let { PrReport(it, round.whyNot) }
	Questions(round, ask)
	PrRoundContent(
		PrScope(round, ask), round.prs, round.rows, round.replies, round.resets, round.tickets, round.topComment,
		report = round.report.takeIf { !round.over }, whyNot = round.whyNot,
	)
	if (round.also.isNotEmpty()) {
		Column(modifier = Modifier.padding(top = 20.dp)) {
			for (pr in round.also) Text("Also on ${round.key}: $pr", style = MaterialTheme.typography.bodyMedium)
		}
	}
	if (round.earlierCount > 0) EarlierRounds(round, ask)
}

@Composable
private fun Questions(round: PrRound, ask: PrAsk) {
	val open = round.openQuestions
	if (open.isNotEmpty()) {
		PrHeading("Open questions (${open.size})")
		val ready = open.filter { it.recommendation != null }
		if (ready.size > 1 && round.takesAnswers) {
			TextButton(
				onClick = { ask.ask("all", "recommended", JSONObject().put("round", round.round).put("questions", JSONArray(ready.map { it.id }))) }, enabled = !ask.busy("all"),
			) { Text("All ${ready.size} as recommended") }
		}
		PrOutcome(ask, "all")
		// Each is known by its id, not its place: an answer takes one out, and typed text must stay with its own.
		for (q in open) key(q.id) { PrQuestionPart(round, q, ask) }
	}
	val resolved = round.questions - open.toSet()
	if (resolved.isNotEmpty()) {
		// Null until it is tapped: folded while a question still asks for an answer.
		var shown by rememberSaveable("${round.key}#${round.round}") { mutableStateOf<Boolean?>(null) }
		val isShown = shown ?: open.isEmpty()
		PrFold("Resolved questions (${resolved.size})", isShown) { shown = !isShown }
		if (isShown) for (q in resolved) key(q.id) { PrQuestionPart(round, q, ask) }
	}
}

/** The key's earlier rounds, only to be read. They come with the round once they were asked for: from then on Show only unfolds. */
@Composable
private fun EarlierRounds(round: PrRound, ask: PrAsk) {
	var shown by rememberSaveable("${round.key}#${round.round}") { mutableStateOf(false) }
	val earlier = round.earlier
	// The answer comes ahead of the rounds themselves, so Show stays off until they are here.
	val asked = ask.state(EARLIER)
	val isComing = earlier == null && (asked == PrPress.Sending || asked is PrPress.Ended && asked.state == "done")
	Row(modifier = Modifier.padding(top = 20.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(
			"${round.earlierCount} earlier round${if (round.earlierCount == 1) "" else "s"}", style = MaterialTheme.typography.titleMedium,
			color = MaterialTheme.colorScheme.primary, modifier = Modifier.weight(1f),
		)
		TextButton(
			onClick = { shown = if (earlier == null) ask.ask(EARLIER, "earlier", JSONObject().put("round", round.round)) else !shown },
			enabled = !isComing,
		) { Text(if (earlier != null && shown) "Hide" else "Show") }
	}
	PrOutcome(ask, EARLIER)
	if (earlier != null && earlier.isEmpty() && shown) {
		Text("None of them could be read.", color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
	}
	if (earlier != null && shown) for (past in earlier) key(past.round) { PastRound(round.key, past) }
}

@Composable
private fun PastRound(key: String, past: PrPast) {
	Column(modifier = Modifier.padding(start = 12.dp)) {
		PrHeading(past.label)
		if (past.problem != null) {
			Text(past.problem.orEmpty(), color = Amber, style = MaterialTheme.typography.bodyMedium)
			return@Column
		}
		past.presses?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
		past.summary?.let { SelectionContainer { Text(it, style = MaterialTheme.typography.bodyMedium) } }
		PrRoundContent(
			PrScope(key, past.round), past.prs, past.rows, past.replies, past.resets, past.tickets, past.topComment, past.report, past.whyNot,
		)
	}
}
