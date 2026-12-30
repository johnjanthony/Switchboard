package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.isSessionResumable
import io.github.johnjanthony.switchboard.network.ConversationSummary
import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.partitionSessionBoard
import io.github.johnjanthony.switchboard.sessionNeedsAttention

@Composable
fun SessionsBoardScreen(
	sessions: Map<String, RegistrySession>,
	acks: Map<String, String>,
	activeConversations: List<ConversationSummary>,
	onRowClick: (RegistrySession) -> Unit,
	onDetails: (RegistrySession) -> Unit,
	onResume: (RegistrySession) -> Unit,
) {
	var menuForId by remember { mutableStateOf<String?>(null) }
	var endedExpanded by rememberSaveable { mutableStateOf(false) }

	val (live, ended) = partitionSessionBoard(sessions, acks)

	if (sessions.isEmpty()) {
		Box(
			modifier = Modifier.fillMaxSize(),
			contentAlignment = Alignment.Center,
		) {
			Text(
				text = "Sessions appear here as Claude Code runs them.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
		}
		return
	}

	LazyColumn(modifier = Modifier.fillMaxSize()) {
		item(key = "_live_header") {
			Text(
				text = "LIVE - ${live.size}",
				style = MaterialTheme.typography.labelSmall,
				color = MaterialTheme.colorScheme.primary,
				modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
			)
		}
		items(live, key = { it.cliSessionId }) { rec ->
			SessionBoardRowWithMenu(
				rec = rec,
				needsAttention = sessionNeedsAttention(rec, acks[rec.cliSessionId]),
				conversationTitle = rec.conversationId?.let { cid ->
					activeConversations.firstOrNull { it.id == cid }?.title
				},
				menuOpen = menuForId == rec.cliSessionId,
				onOpenMenu = { menuForId = rec.cliSessionId },
				onDismissMenu = { menuForId = null },
				onClick = { onRowClick(rec) },
				onDetails = onDetails,
				onResume = onResume,
			)
			HorizontalDivider()
		}
		if (ended.isNotEmpty()) {
			item(key = "_ended_header") {
				Text(
					text = if (endedExpanded) "▾ RECENTLY ENDED" else "▸ RECENTLY ENDED (${ended.size})",
					style = MaterialTheme.typography.labelSmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
					modifier = Modifier
						.fillMaxWidth()
						.clickable { endedExpanded = !endedExpanded }
						.background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.3f))
						.padding(horizontal = 16.dp, vertical = 8.dp),
				)
			}
			if (endedExpanded) {
				items(ended, key = { it.cliSessionId }) { rec ->
					SessionBoardRowWithMenu(
						rec = rec,
						needsAttention = sessionNeedsAttention(rec, acks[rec.cliSessionId]),
						conversationTitle = rec.conversationId?.let { cid ->
							activeConversations.firstOrNull { it.id == cid }?.title
						},
						menuOpen = menuForId == rec.cliSessionId,
						onOpenMenu = { menuForId = rec.cliSessionId },
						onDismissMenu = { menuForId = null },
						onClick = { onRowClick(rec) },
						onDetails = onDetails,
						onResume = onResume,
					)
					HorizontalDivider()
				}
			}
		}
	}
}

// Wraps a row with its long-press context menu, mirroring the ConversationRow idiom (Box hosting
// both the row content and a DropdownMenu anchored to it).
@Composable
private fun SessionBoardRowWithMenu(
	rec: RegistrySession,
	needsAttention: Boolean,
	conversationTitle: String?,
	menuOpen: Boolean,
	onOpenMenu: () -> Unit,
	onDismissMenu: () -> Unit,
	onClick: () -> Unit,
	onDetails: (RegistrySession) -> Unit,
	onResume: (RegistrySession) -> Unit,
) {
	Box {
		RegistrySessionRow(
			rec = rec,
			needsAttention = needsAttention,
			conversationTitle = conversationTitle,
			onClick = onClick,
			onLongPress = onOpenMenu,
			onLastWords = { onDetails(rec) },
		)
		DropdownMenu(expanded = menuOpen, onDismissRequest = onDismissMenu) {
			DropdownMenuItem(
				text = { Text("Details") },
				onClick = { onDetails(rec); onDismissMenu() },
			)
			if (isSessionResumable(rec)) {
				DropdownMenuItem(
					text = { Text("Resume…") },
					onClick = { onResume(rec); onDismissMenu() },
				)
			}
		}
	}
}
