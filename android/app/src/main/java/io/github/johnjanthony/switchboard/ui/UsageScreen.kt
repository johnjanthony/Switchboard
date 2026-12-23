package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.AUTO_PLACES
import io.github.johnjanthony.switchboard.AutoLimit
import io.github.johnjanthony.switchboard.AutoPage
import io.github.johnjanthony.switchboard.AutoPart
import io.github.johnjanthony.switchboard.AutoTeam
import io.github.johnjanthony.switchboard.PrSent
import io.github.johnjanthony.switchboard.TeamMate
import io.github.johnjanthony.switchboard.autoBlocked
import io.github.johnjanthony.switchboard.autoConfirm
import io.github.johnjanthony.switchboard.autoLimitPlace
import io.github.johnjanthony.switchboard.autoNextText
import io.github.johnjanthony.switchboard.cushionLabel
import io.github.johnjanthony.switchboard.formatAsOf
import io.github.johnjanthony.switchboard.network.WidgetQuota
import io.github.johnjanthony.switchboard.shownCushion
import io.github.johnjanthony.switchboard.ui.theme.Amber
import io.github.johnjanthony.switchboard.usageWindows
import io.github.johnjanthony.switchboard.widgetStale
import io.github.johnjanthony.switchboard.windowName
import kotlinx.coroutines.delay
import org.json.JSONObject

private const val REFRESH_GIVES_UP_MS = 15_000L

private class AutoSwitch(val which: String, val name: String, val does: String)

private val REVIEW_SWITCHES = listOf(
	AutoSwitch("review", "Review", "Reviews pull requests that wait on you."), AutoSwitch("send", "Send", "Posts the review bot's reviews when they finish."),
)
private val TRIAGE_SWITCHES = listOf(
	AutoSwitch("triage", "Triage", "Starts a triage of new feedback."), AutoSwitch("replies", "Respond", "Posts approved replies."),
)

/**
 * The plan's usage, and the findings pane's auto mode: when the next review or triage would start, the switches and limits,
 * and the team. The usage figures are the ones the bar on the conversation list draws, and need no PR bridge.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UsageScreen(
	quota: WidgetQuota?, page: AutoPage?, bridgeAlive: Boolean, connected: Boolean, serverSeenAt: String?, sent: Map<String, PrSent>, drafts: Map<String, Int>,
	onRefresh: () -> Unit, onAsk: (place: String, action: String, args: JSONObject, phase: String?) -> Boolean, onForget: (place: String) -> Unit,
	onStep: (set: String, window: String, held: Int, up: Boolean) -> Unit, onBack: () -> Unit,
) {
	var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
	val waiting = sent.values.any { it.result == null }
	LaunchedEffect(page, quota, serverSeenAt, sent) {
		while (true) {
			nowMs = System.currentTimeMillis()
			delay(if (waiting) 2_000L else 15_000L)
		}
	}
	// When the page had been read as John pulled; the spinner turns until that moves or the wait is given up.
	var pulled by remember { mutableStateOf<String?>(null) }
	LaunchedEffect(pulled) {
		if (pulled != null) {
			delay(REFRESH_GIVES_UP_MS)
			pulled = null
		}
	}
	val readAt = "${page?.readAt}"
	val blocked = autoBlocked(page, bridgeAlive, widgetStale(nowMs, serverSeenAt), connected)
	val ask = PrAsk(AUTO_PLACES, null, null, sent, nowMs, onAsk, onForget)

	Scaffold(
		topBar = {
			TopAppBar(
				title = { Text("Usage") },
				navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
			)
		},
	) { padding ->
		PullToRefreshBox(
			isRefreshing = pulled == readAt,
			onRefresh = {
				pulled = readAt
				onRefresh()
			},
			modifier = Modifier.fillMaxSize().padding(padding),
		) {
			Column(modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 32.dp)) {
				Windows(quota, nowMs)
				blocked?.let { Text(it, color = Amber, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 16.dp)) }
				if (page?.paneOpen == false) {
					Text(
						"No findings pane is open on your PC, so nothing will start until one is.",
						color = Amber, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 16.dp),
					)
				}
				page?.reviews?.let { Half("Reviews", "review", "reviews", REVIEW_SWITCHES, it, page, nowMs, ask, drafts, blocked == null, onStep) }
				page?.triage?.let { Half("Triage", "triage", "triage", TRIAGE_SWITCHES, it, page, nowMs, ask, drafts, blocked == null, onStep) }
				page?.team?.let { Team(it) }
				page?.readAt?.let { Dim("Auto mode ${formatAsOf(nowMs, it)}", modifier = Modifier.padding(top = 20.dp)) }
			}
		}
	}
}

@Composable
private fun Dim(text: String, color: Color = MaterialTheme.colorScheme.onSurfaceVariant, modifier: Modifier = Modifier) {
	Text(text, style = MaterialTheme.typography.bodySmall, color = color, modifier = modifier)
}

@Composable
private fun Windows(quota: WidgetQuota?, nowMs: Long) {
	PrHeading("Plan usage")
	for (window in usageWindows(quota, nowMs)) {
		Row(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
			Text(window.label, modifier = Modifier.widthIn(min = 72.dp), fontWeight = FontWeight.Medium)
			Column {
				if (window.used == null) Dim("No reading yet") else {
					Text("${window.used}% used, ${window.left}% left")
					Dim(listOfNotNull(window.elapsed?.let { "$it of the time gone" }, window.resets?.let { "resets $it" }).joinToString(" · "))
				}
			}
		}
	}
	formatAsOf(nowMs, quota?.polledAt).takeIf { it.isNotEmpty() }?.let { Dim(it) }
}

/** Reviews or triage: its switches, what comes next, and its limits. [set] names its limits to the bridge, [pair] its stop. */
@Composable
private fun Half(
	title: String, set: String, pair: String, switches: List<AutoSwitch>, part: AutoPart, page: AutoPage, nowMs: Long, ask: PrAsk,
	drafts: Map<String, Int>, enabled: Boolean, onStep: (set: String, window: String, held: Int, up: Boolean) -> Unit,
) {
	PrHeading(title)
	Row(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(
			autoNextText(part.next, page.paneOpen, page.readAt, nowMs), modifier = Modifier.weight(1f), fontWeight = FontWeight.Medium,
			color = if (part.stopped != null) Amber else MaterialTheme.colorScheme.onSurface,
		)
		if (part.stopped != null) {
			val place = "resume-$pair"
			OutlinedButton(enabled = enabled && !ask.busy(place), onClick = { ask.ask(place, "auto_resume", JSONObject().put("which", pair).put("at", part.stoppedAt)) }) { Text("Resume") }
		}
	}
	PrOutcome(ask, "resume-$pair", unknown = NO_ANSWER)
	for (switch in switches) SwitchRow(switch, part.on[switch.which] == true, ask, enabled)
	Dim("What must be left of each window before one starts. Raise it to keep more for yourself.", modifier = Modifier.padding(top = 8.dp, bottom = 4.dp))
	for (limit in part.limits) LimitRow(set, limit, ask, drafts[autoLimitPlace(set, limit.window)], enabled, onStep)
	HorizontalDivider(modifier = Modifier.padding(top = 12.dp))
}

private const val NO_ANSWER = "No answer from your PC. What is shown here is what it last reported."

@Composable
private fun SwitchRow(switch: AutoSwitch, on: Boolean, ask: PrAsk, enabled: Boolean) {
	val place = "switch-${switch.which}"
	var asking by rememberSaveable { mutableStateOf(false) }
	val set = { to: Boolean -> ask.ask(place, "auto_switch", JSONObject().put("which", switch.which).put("on", to)) }
	Row(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
		Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
			Text(switch.name)
			Dim(switch.does)
			PrOutcome(ask, place, unknown = NO_ANSWER)
		}
		Switch(
			colors = SwitchDefaults.colors(uncheckedThumbColor = MaterialTheme.colorScheme.onSurfaceVariant, uncheckedBorderColor = MaterialTheme.colorScheme.onSurfaceVariant),
			checked = on, enabled = enabled && !ask.busy(place), modifier = Modifier.semantics { contentDescription = switch.name },
			onCheckedChange = { to -> if (autoConfirm(switch.which, to) != null) asking = true else set(to) },
		)
	}
	val confirm = if (asking) autoConfirm(switch.which, true) else null
	if (confirm != null) PrConfirmDialog(confirm, onConfirm = { asking = false; set(true) }, onDismiss = { asking = false })
}

@Composable
private fun LimitRow(set: String, limit: AutoLimit, ask: PrAsk, draft: Int?, enabled: Boolean, onStep: (set: String, window: String, held: Int, up: Boolean) -> Unit) {
	val place = "limit-$set-${limit.window}"
	val shown = shownCushion(limit.cushion, draft, ask.state(place))
	val name = "${windowName(limit.window)} limit"
	val steps = enabled && !ask.busy(place)
	Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Column(modifier = Modifier.weight(1f)) {
			Text(windowName(limit.window))
			Dim("needs ${limit.needs?.let { "$it% left" } ?: "a reading"}", color = if (limit.under) Amber else MaterialTheme.colorScheme.onSurfaceVariant)
		}
		TextButton(enabled = steps, onClick = { onStep(set, limit.window, limit.cushion, false) }, modifier = Modifier.semantics { contentDescription = "Lower the $name" }) { Text("-", style = MaterialTheme.typography.titleLarge) }
		Text(cushionLabel(shown), textAlign = TextAlign.Center, modifier = Modifier.widthIn(min = 40.dp), color = if (shown == limit.cushion) Color.Unspecified else MaterialTheme.colorScheme.primary)
		TextButton(enabled = steps, onClick = { onStep(set, limit.window, limit.cushion, true) }, modifier = Modifier.semantics { contentDescription = "Raise the $name" }) { Text("+", style = MaterialTheme.typography.titleLarge) }
	}
	PrOutcome(ask, place, unknown = NO_ANSWER)
}

@Composable
private fun Team(team: AutoTeam) {
	PrHeading("Team")
	team.note?.let { Dim(it) }
	team.next?.let { Text(it, modifier = Modifier.padding(vertical = 4.dp)) }
	for (mate in team.rows) Mate(mate)
	team.error?.let { Dim(it, color = Amber, modifier = Modifier.padding(top = 4.dp)) }
}

/** One teammate's availability; a tap shows the figures behind it. */
@Composable
private fun Mate(mate: TeamMate) {
	var open by rememberSaveable(mate.name) { mutableStateOf(false) }
	Column(modifier = Modifier.fillMaxWidth().clickable { open = !open }.padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
		Text(mate.name, color = if (mate.warn) Amber else MaterialTheme.colorScheme.onSurface)
		Dim(
			mate.status,
			color = when (mate.tone) {
				"ok" -> MaterialTheme.colorScheme.secondary
				"warn" -> Amber
				else -> MaterialTheme.colorScheme.onSurfaceVariant
			},
		)
		if (open) for (line in mate.detail) Dim(line, modifier = Modifier.padding(start = 12.dp))
	}
}
