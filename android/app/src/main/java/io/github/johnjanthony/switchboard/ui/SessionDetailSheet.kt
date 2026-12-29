package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.LastWords
import io.github.johnjanthony.switchboard.MarkdownText
import io.github.johnjanthony.switchboard.lastLineOf
import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.replyHint
import io.github.johnjanthony.switchboard.sessionBoardLabel
import io.github.johnjanthony.switchboard.sessionStateText
import io.github.johnjanthony.switchboard.sessionModelDetail
import kotlin.math.roundToInt

/**
 * Provenance surface for a single session row: every field the registry tracks, laid out as
 * label/value pairs. Resume wiring lands in a later task - onResume stays nullable so the
 * button only shows once a caller has one to offer.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionDetailSheet(
	rec: RegistrySession,
	conversationTitle: String?,
	onDismiss: () -> Unit,
	onOpenConversation: (String) -> Unit,
	onResume: (() -> Unit)?,
	onChangeModel: (() -> Unit)? = null,
	stopping: Boolean = false,
	onStop: (() -> Unit)? = null,
	onHandOff: (() -> Unit)? = null,
	lastWords: LastWords? = null,
	onReply: (String) -> Unit = {},
) {
	val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

	ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState) {
		Column(
			modifier = Modifier
				.fillMaxWidth()
				.verticalScroll(rememberScrollState())
				.padding(horizontal = 20.dp)
				.padding(bottom = 24.dp),
			verticalArrangement = Arrangement.spacedBy(4.dp),
		) {
			Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
				Text(text = sessionBoardLabel(rec), style = MaterialTheme.typography.titleMedium)
				if (!rec.nameSource.isNullOrBlank()) {
					Text(
						text = "  (${rec.nameSource})",
						style = MaterialTheme.typography.labelSmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
			}
			if (conversationTitle != null) {
				Text(
					text = conversationTitle,
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.secondary,
				)
			}

			// A session on an older mod reports none, and could not be told apart from a silent one.
			if (lastLineOf(rec) != null) LastWordsSection(rec, lastWords, onReply)

			Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
				DetailRow("State", sessionStateText(rec, stopping), Modifier.weight(1f))
				if (!stopping && onStop != null) TextButton(onClick = onStop) { Text("Stop") }
			}
			DetailRow("Provenance", rec.lastTransitionSource ?: "-")
			Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
				DetailRow("Model", if (rec.controlRequest != null) "Switching..." else sessionModelDetail(rec), Modifier.weight(1f))
				if (onChangeModel != null) TextButton(onClick = onChangeModel) { Text("Change") }
			}
			DetailRow("Context", rec.contextPct?.let { "${(it * 100).roundToInt()}%" } ?: "-")
			DetailRow("Path", rec.cwd)
			DetailRow("Surface", rec.surface)
			DetailRow("Session ID", rec.cliSessionId, monospace = true)
			DetailRow("Started", formatBubbleTimestamp(rec.startedAt))
			DetailRow("Last event", formatBubbleTimestamp(rec.lastEventAt))
			if (rec.endReason != null) {
				DetailRow("End reason", rec.endReason!!)
			}

			Row(
				modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
				horizontalArrangement = Arrangement.End,
			) {
				if (onHandOff != null) {
					TextButton(onClick = onHandOff) { Text("Hand off") }
				}
				if (rec.conversationId != null) {
					TextButton(onClick = { onOpenConversation(rec.conversationId!!) }) {
						Text("Open conversation")
					}
				}
				if (onResume != null) {
					Button(onClick = onResume) { Text("Resume…") }
				}
			}
		}
	}
}

/** What the session last said, its end in view since a question stands there, and a reply to this session alone. */
@Composable
private fun LastWordsSection(rec: RegistrySession, words: LastWords?, onReply: (String) -> Unit) {
	var draft by rememberSaveable(rec.cliSessionId) { mutableStateOf("") }
	// What he sent in answer to these very words.
	var sent by rememberSaveable(rec.cliSessionId, rec.lastSaidAt) { mutableStateOf<String?>(null) }
	Text(
		text = (if (words?.failed == true) "Stopped" else "Last words") + ", " + formatBubbleTimestamp(words?.saidAt ?: rec.lastSaidAt.orEmpty()),
		style = MaterialTheme.typography.labelMedium,
		color = if (words?.failed == true) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
		modifier = Modifier.padding(top = 8.dp),
	)
	Surface(
		modifier = Modifier.fillMaxWidth(),
		color = MaterialTheme.colorScheme.surfaceVariant,
		shape = RoundedCornerShape(10.dp),
	) {
		// Anew for each text, so that each opens at its end.
		key(words?.saidAt) {
			val scroll = rememberScrollState(Int.MAX_VALUE)
			val isDragged by scroll.interactionSource.collectIsDraggedAsState()
			var hasScrolled by remember { mutableStateOf(false) }
			if (isDragged) hasScrolled = true
			// A table gets its height after the first layout, which pushes the end out of view again.
			LaunchedEffect(scroll.maxValue) { if (!hasScrolled) scroll.scrollTo(scroll.maxValue) }
			Column(Modifier.heightIn(max = 320.dp).verticalScroll(scroll).padding(12.dp)) {
				if (words?.cut == true) Text("(the start is cut)", style = MaterialTheme.typography.labelSmall)
				MarkdownText(
					content = words?.text ?: lastLineOf(rec).orEmpty(),
					format = if (words?.failed == true) "plain" else "markdown",
					color = MaterialTheme.colorScheme.onSurface,
				)
			}
		}
	}
	Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
		OutlinedTextField(
			value = draft,
			onValueChange = { draft = it },
			placeholder = { Text("Reply to this session") },
			modifier = Modifier.weight(1f),
			maxLines = 4,
		)
		TextButton(
			onClick = { onReply(draft.trim()); sent = draft.trim(); draft = "" },
			enabled = draft.isNotBlank(),
		) { Text("Send") }
	}
	Text(
		text = sent?.let { "Sent: $it" } ?: replyHint(rec),
		style = MaterialTheme.typography.labelSmall,
		color = MaterialTheme.colorScheme.onSurfaceVariant,
		modifier = Modifier.padding(bottom = 8.dp),
	)
}

@Composable
private fun DetailRow(label: String, value: String, modifier: Modifier = Modifier, monospace: Boolean = false) {
	Row(modifier = modifier.fillMaxWidth().padding(vertical = 2.dp)) {
		Text(
			text = "$label: ",
			style = MaterialTheme.typography.bodySmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
		Text(
			text = value,
			style = MaterialTheme.typography.bodySmall,
			fontFamily = if (monospace) FontFamily.Monospace else null,
		)
	}
}
