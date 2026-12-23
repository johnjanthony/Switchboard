package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.PrInboxState
import io.github.johnjanthony.switchboard.PrItem
import io.github.johnjanthony.switchboard.PrLine
import io.github.johnjanthony.switchboard.PrList
import io.github.johnjanthony.switchboard.PrSent
import io.github.johnjanthony.switchboard.PrTriage
import io.github.johnjanthony.switchboard.prAge
import io.github.johnjanthony.switchboard.prHiddenLabel
import io.github.johnjanthony.switchboard.prInboxNotice
import io.github.johnjanthony.switchboard.prSectionNotes
import io.github.johnjanthony.switchboard.prTriageArgs
import io.github.johnjanthony.switchboard.prTriageConfirm
import io.github.johnjanthony.switchboard.ui.theme.Amber
import io.github.johnjanthony.switchboard.widgetStale
import kotlinx.coroutines.delay
import org.json.JSONObject

private const val REFRESH_GIVES_UP_MS = 30_000L

/**
 * The findings pane's three lists. A row of yours opens its respond round, or offers to start one; the two review lists do
 * nothing when tapped, since Bitbucket cannot be reached from the phone.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PullRequestsScreen(
	state: PrInboxState, serverSeenAt: String?, sent: Map<String, PrSent>, onRefresh: () -> Unit, onOpenRound: (key: String) -> Unit,
	onAsk: (place: String, action: String, args: JSONObject, phase: String?) -> Boolean, onForget: (place: String) -> Unit, onUsage: () -> Unit, onBack: () -> Unit,
) {
	// Ages and the "these lists are old" line move with the clock, though nothing arrives.
	var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
	val waiting = sent.values.any { it.result == null }
	LaunchedEffect(state, serverSeenAt, sent) {
		while (true) {
			nowMs = System.currentTimeMillis()
			delay(if (waiting) 2_000L else 30_000L)
		}
	}
	val inbox = state.inbox
	val readAt = "${inbox?.mine?.readAt} ${inbox?.bot?.readAt}"
	// What the lists' read times were when John pulled; the spinner turns until they move or the wait is given up.
	var askedAt by remember { mutableStateOf<String?>(null) }
	LaunchedEffect(askedAt) {
		if (askedAt != null) {
			delay(REFRESH_GIVES_UP_MS)
			askedAt = null
		}
	}
	var botOpen by rememberSaveable { mutableStateOf(false) }
	// Whether each list shows the rows the pane hides until Show.
	var mineWhole by rememberSaveable { mutableStateOf(false) }
	var askedWhole by rememberSaveable { mutableStateOf(false) }
	var botWhole by rememberSaveable { mutableStateOf(false) }
	// The triage about to be started, as it was drawn, and where, once that is chosen.
	var starting by remember { mutableStateOf<PrTriage?>(null) }
	var startIn by remember { mutableStateOf<String?>(null) }
	val rows = PrRowActions(
		ask = { key -> PrAsk(key, null, null, sent, nowMs, onAsk, onForget) }, open = onOpenRound,
		start = {
			starting = it
			startIn = it.offer.singleOrNull()
		},
	)

	Scaffold(
		topBar = {
			TopAppBar(
				title = { Text("Pull requests") },
				navigationIcon = {
					IconButton(onClick = onBack) {
						Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
					}
				},
				actions = { TextButton(onClick = onUsage) { Text("Usage") } },
			)
		},
	) { padding ->
		PullToRefreshBox(
			isRefreshing = askedAt == readAt,
			onRefresh = {
				askedAt = readAt
				onRefresh()
			},
			modifier = Modifier.fillMaxSize().padding(padding),
		) {
			LazyColumn(modifier = Modifier.fillMaxSize()) {
				prInboxNotice(inbox, state.bridgeAlive, widgetStale(nowMs, serverSeenAt), nowMs)?.let { notice ->
					item(key = "notice") {
						Text(
							text = notice,
							style = MaterialTheme.typography.bodyMedium,
							color = if (inbox == null) MaterialTheme.colorScheme.onSurfaceVariant else Amber,
							modifier = Modifier.fillMaxWidth().padding(16.dp),
						)
					}
				}
				if (inbox != null) {
					section("Your pull requests", inbox.mine, nowMs, mineWhole, onShowHidden = { mineWhole = it }, actions = rows)
					section("Asked of you", inbox.asked, nowMs, askedWhole, onShowHidden = { askedWhole = it })
					section(
						"Review bot", inbox.bot, nowMs, botWhole, onShowHidden = { botWhole = it },
						open = botOpen, onToggle = { botOpen = !botOpen },
					)
				}
			}
		}
	}

	starting?.let { triage ->
		StartTriage(
			triage, startIn, onEnv = { startIn = it }, onDismiss = { starting = null },
			onStart = { args ->
				starting = null
				rows.ask(triage.key).ask("triage", "triage", args)
			},
		)
	}
}

/** Starting a triage: for a ticket no session has worked, first where a new one should start; then the yes. */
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

/** One list: its title and count, the button for its hidden rows, its small lines, then its rows unless it is collapsed. */
private fun LazyListScope.section(
	title: String, list: PrList, nowMs: Long, showHidden: Boolean, onShowHidden: (Boolean) -> Unit,
	open: Boolean = true, onToggle: (() -> Unit)? = null, actions: PrRowActions? = null,
) {
	val rows = list.shown(showHidden)
	item(key = title) {
		Column(
			modifier = Modifier.fillMaxWidth()
				.then(if (onToggle == null) Modifier else Modifier.clickable(onClick = onToggle))
				.padding(start = 16.dp, end = 16.dp, top = 20.dp, bottom = 6.dp),
		) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				Text(
					text = if (rows == null) title else "$title (${rows.size})",
					style = MaterialTheme.typography.titleMedium,
					color = MaterialTheme.colorScheme.primary,
					modifier = Modifier.weight(1f),
				)
				val hiddenLabel = if (open) prHiddenLabel(list, showHidden) else null
				if (hiddenLabel != null) {
					TextButton(onClick = { onShowHidden(!showHidden) }) { Text(hiddenLabel) }
				}
				if (onToggle != null) {
					Icon(
						if (open) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
						contentDescription = if (open) "Collapse" else "Expand",
						tint = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
			}
			for (note in prSectionNotes(list, showHidden, nowMs)) {
				Text(
					text = note,
					style = MaterialTheme.typography.bodySmall,
					color = if (note.startsWith("Not read")) Amber else MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		}
	}
	if (open) {
		// Led by the position: cerebro can draw one PR twice (its stored session unreadable, say), and a repeated key crashes.
		itemsIndexed(rows.orEmpty(), key = { i, it -> "$title $i ${it.prs.joinToString(" ") { p -> "${p.project}/${p.repo}/${p.id}" }}" }) { _, item ->
			PrItemRow(item, nowMs, actions)
			HorizontalDivider(color = MaterialTheme.colorScheme.outline)
		}
	}
}

/** What the rows of your own pull requests do. */
private class PrRowActions(val ask: (key: String) -> PrAsk, val open: (key: String) -> Unit, val start: (PrTriage) -> Unit)

@Composable
private fun PrItemRow(item: PrItem, nowMs: Long, actions: PrRowActions?) {
	val weight = if (item.yours) FontWeight.SemiBold else FontWeight.Normal
	val round = item.roundKey?.takeIf { item.roundOpen && actions != null }
	Column(
		modifier = Modifier.fillMaxWidth().then(if (round == null) Modifier else Modifier.clickable { actions?.open?.invoke(round) }).padding(horizontal = 16.dp, vertical = 10.dp),
		verticalArrangement = Arrangement.spacedBy(6.dp),
	) {
		if (item.kind == "ticket") {
			Text(item.key.orEmpty(), style = MaterialTheme.typography.bodyLarge, fontWeight = weight)
			StatusText(item.status, item.tone, item.yours)
			for (pr in item.prs) PrLineRow(pr, FontWeight.Normal, yours = false, nowMs, Modifier.padding(start = 16.dp))
		} else {
			for (pr in item.prs) PrLineRow(pr, weight, item.yours, nowMs)
		}
		val triage = item.triage
		if (triage != null && actions != null) {
			val ask = actions.ask(triage.key)
			triage.last?.let { StatusText("The last triage was not started: $it", "warn", false) }
			triage.why?.let { StatusText(it, null, false) }
			if (triage.why == null) TextButton(onClick = { actions.start(triage) }, enabled = !ask.busy("triage")) { Text("Triage") }
		}
		// Once it is requested the line offers no other: how the triage goes on is then its round's to say.
		item.roundKey?.let { if (actions != null) PrOutcome(actions.ask(it), "triage", failures = item.triage != null) }
	}
}

@Composable
private fun PrLineRow(pr: PrLine, weight: FontWeight, yours: Boolean, nowMs: Long, modifier: Modifier = Modifier) {
	Column(modifier = modifier.fillMaxWidth()) {
		Text(
			text = pr.title, style = MaterialTheme.typography.bodyMedium, fontWeight = weight,
			maxLines = 2, overflow = TextOverflow.Ellipsis,
		)
		Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
			when (pr.verdict) {
				"approved" -> Text("✓", color = MaterialTheme.colorScheme.secondary, style = MaterialTheme.typography.bodySmall)
				"needs_work" -> Text("✗", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
			}
			Text(
				text = listOfNotNull("${pr.repo} #${pr.id}", pr.author, prAge(pr.atMs, nowMs).ifEmpty { null }).joinToString(" · "),
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
		}
		StatusText(pr.status, pr.tone, yours)
	}
}

@Composable
private fun StatusText(status: String, tone: String?, yours: Boolean) {
	if (status.isEmpty()) return
	val color: Color = when {
		tone == "warn" -> Amber
		tone == "activity" -> MaterialTheme.colorScheme.secondary
		yours -> MaterialTheme.colorScheme.tertiary
		else -> MaterialTheme.colorScheme.onSurfaceVariant
	}
	Text(text = status, style = MaterialTheme.typography.bodySmall, color = color)
}
