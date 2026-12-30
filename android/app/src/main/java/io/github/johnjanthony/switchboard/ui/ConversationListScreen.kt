package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import io.github.johnjanthony.switchboard.listRowContextRing
import io.github.johnjanthony.switchboard.network.ConversationRow
import io.github.johnjanthony.switchboard.network.WidgetRing

@Composable
fun ConversationListScreen(
	rows: List<ConversationRow>,
	hiddenRows: List<ConversationRow>,
	adminRow: ConversationRow?,
	showHidden: Boolean,
	onSessionClick: (ConversationRow) -> Unit,
	onAdminClick: (ConversationRow) -> Unit,
	onToggleShowHidden: () -> Unit,
	onHideConversation: (ConversationRow) -> Unit,
	onUnhideConversation: (ConversationRow) -> Unit,
	onSpawnClick: () -> Unit,
	resumableByConvId: Map<String, Boolean> = emptyMap(),
	onResumeClick: (conversationId: String) -> Unit = {},
	onEndClick: (conversationId: String) -> Unit = {},
	rings: Map<String, WidgetRing> = emptyMap(),
	authState: io.github.johnjanthony.switchboard.AuthUiState = io.github.johnjanthony.switchboard.AuthUiState.SIGNED_IN,
	onRetrySignIn: () -> Unit = {},
) {
	// A keyed LazyColumn keeps the first visible item's key in view when rows are inserted
	// above it, so a new newest row (a fresh conversation, one bumped by activity, the Admin
	// row returning) would land just above the viewport. While the list sits at the very top,
	// pin the next remeasure to item 0 instead; a user scrolled down is left where they are.
	val listState = rememberLazyListState()
	val atTop by remember {
		derivedStateOf { listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0 }
	}
	SideEffect {
		if (atTop) listState.requestScrollToItem(0)
	}

	val hasContent = rows.isNotEmpty() || hiddenRows.isNotEmpty() || adminRow != null
	when (io.github.johnjanthony.switchboard.emptyStateFor(hasContent, authState)) {
		io.github.johnjanthony.switchboard.EmptyStateKind.SIGN_IN_FAILED ->
			Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
				Column(
					horizontalAlignment = Alignment.CenterHorizontally,
					verticalArrangement = Arrangement.spacedBy(12.dp),
				) {
					Text("Sign-in failed", style = MaterialTheme.typography.titleMedium)
					Text(
						"Couldn't reach Google sign-in.",
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					Button(onClick = onRetrySignIn) { Text("Sign in") }
				}
			}
		io.github.johnjanthony.switchboard.EmptyStateKind.LOADING ->
			Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
				Text("Connecting…", color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
		io.github.johnjanthony.switchboard.EmptyStateKind.NO_CONVERSATIONS ->
			Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
				Column(
					horizontalAlignment = Alignment.CenterHorizontally,
					verticalArrangement = Arrangement.spacedBy(12.dp),
				) {
					Text("No conversations yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
					Button(onClick = onSpawnClick) { Text("Spawn new session") }
				}
			}
		io.github.johnjanthony.switchboard.EmptyStateKind.NONE ->
			LazyColumn(modifier = Modifier.fillMaxSize(), state = listState) {
				if (adminRow != null) {
					item(key = "_admin_row") {
						AdminRow(row = adminRow, onClick = { onAdminClick(adminRow) })
						HorizontalDivider()
					}
				}
				items(rows, key = { it.id }) { row ->
					ConversationRow(
						row = row,
						resumable = resumableByConvId[row.id] ?: false,
						onClick = { onSessionClick(row) },
						onHide = { onHideConversation(row) },
						onUnhide = { onUnhideConversation(row) },
						onResumeClick = onResumeClick,
						onEndClick = onEndClick,
						contextRing = listRowContextRing(row.members, rings),
					)
					HorizontalDivider()
				}
				if (hiddenRows.isNotEmpty()) {
					item(key = "_hidden_header") {
						Text(
							text = if (showHidden) "▾ HIDDEN (${hiddenRows.size})" else "▸ HIDDEN (${hiddenRows.size})",
							style = MaterialTheme.typography.labelSmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
							modifier = Modifier
								.fillMaxWidth()
								.clickable { onToggleShowHidden() }
								.background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.3f))
								.padding(horizontal = 16.dp, vertical = 8.dp),
						)
					}
					if (showHidden) {
						items(hiddenRows, key = { it.id }) { row ->
							ConversationRow(
								row = row,
								resumable = resumableByConvId[row.id] ?: false,
								onClick = { onSessionClick(row) },
								onHide = { onHideConversation(row) },
								onUnhide = { onUnhideConversation(row) },
								onResumeClick = onResumeClick,
								onEndClick = onEndClick,
								contextRing = listRowContextRing(row.members, rings),
							)
							HorizontalDivider()
						}
					}
				}
			}
	}
}
