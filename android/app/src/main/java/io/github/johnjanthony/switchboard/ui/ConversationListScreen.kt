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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.CallMerge
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import io.github.johnjanthony.switchboard.AwayModePillChip
import io.github.johnjanthony.switchboard.listRowContextRing
import io.github.johnjanthony.switchboard.network.ConversationRow
import io.github.johnjanthony.switchboard.network.WidgetQuota
import io.github.johnjanthony.switchboard.network.WidgetRing
import io.github.johnjanthony.switchboard.network.WidgetStatus
import kotlinx.coroutines.delay
import io.github.johnjanthony.switchboard.ui.theme.Jade

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationListScreen(
	rows: List<ConversationRow>,
	hiddenRows: List<ConversationRow>,
	adminRow: ConversationRow?,
	showHidden: Boolean,
	globalAway: Boolean,
	onSessionClick: (ConversationRow) -> Unit,
	onAdminClick: (ConversationRow) -> Unit,
	onToggleShowHidden: () -> Unit,
	onEnterGlobalAway: () -> Unit,
	onExitGlobalAway: () -> Unit,
	onHideConversation: (ConversationRow) -> Unit,
	onUnhideConversation: (ConversationRow) -> Unit,
	onSpawnClick: () -> Unit,
	sessionsWaiting: Int = 0,
	onSessionsClick: () -> Unit = {},
	prWaiting: Int = 0,
	onPullRequestsClick: () -> Unit = {},
	resumableByConvId: Map<String, Boolean> = emptyMap(),
	onResumeClick: (conversationId: String) -> Unit = {},
	onCombineClick: (conversationId: String) -> Unit = {},
	onEndClick: (conversationId: String) -> Unit = {},
	rings: Map<String, WidgetRing> = emptyMap(),
	quota: WidgetQuota? = null,
	onUsageClick: () -> Unit = {},
	claudeStatus: WidgetStatus? = null,
	serverSeenAt: String? = null,
	onCheckStatus: () -> Unit = {},
	onStopStatus: () -> Unit = {},
	authState: io.github.johnjanthony.switchboard.AuthUiState = io.github.johnjanthony.switchboard.AuthUiState.SIGNED_IN,
	onRetrySignIn: () -> Unit = {},
) {
	var menuExpanded by remember { mutableStateOf(false) }

	// With the server down no new heartbeat arrives to recompose this screen, so the stale pill
	// and the header's greyed bars would never appear. Wake once, at the moment the latest
	// heartbeat crosses the stale threshold; a new heartbeat restarts the wait.
	var staleClockMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
	LaunchedEffect(serverSeenAt) {
		staleClockMs = System.currentTimeMillis()
		val wait = io.github.johnjanthony.switchboard.msUntilStale(staleClockMs, serverSeenAt) ?: return@LaunchedEffect
		delay(wait)
		staleClockMs = System.currentTimeMillis()
	}
	val nowMs = maxOf(staleClockMs, System.currentTimeMillis())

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

	Scaffold(
		topBar = {
			CenterAlignedTopAppBar(
				navigationIcon = {
					Row(verticalAlignment = Alignment.CenterVertically) {
						Box {
							IconButton(onClick = { menuExpanded = true }) {
								Icon(Icons.Default.MoreVert, contentDescription = "More")
							}
							DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
								DropdownMenuItem(
									text = { Text("Check status") },
									onClick = { onCheckStatus(); menuExpanded = false }
								)
								if (claudeStatus?.watchState == "watching") {
									DropdownMenuItem(
										text = { Text("Stop status watch") },
										onClick = { onStopStatus(); menuExpanded = false }
									)
								}
								HorizontalDivider()
								DropdownMenuItem(
									text = { Text("Sessions") },
									onClick = { onSessionsClick(); menuExpanded = false }
								)
								DropdownMenuItem(
									text = { Text(io.github.johnjanthony.switchboard.prMenuLabel(prWaiting)) },
									onClick = { onPullRequestsClick(); menuExpanded = false }
								)
							}
						}
						IconButton(onClick = onSpawnClick) {
							Icon(Icons.Default.Add, contentDescription = "Spawn")
						}
						CountedButton(Icons.Default.Terminal, "Sessions", sessionsWaiting, onSessionsClick)
						CountedButton(Icons.AutoMirrored.Filled.CallMerge, "Pull requests", prWaiting, onPullRequestsClick)
					}
				},
				title = {},
				actions = {
					val stale = serverSeenAt != null && io.github.johnjanthony.switchboard.widgetStale(nowMs, serverSeenAt)
					io.github.johnjanthony.switchboard.SwitchboardStalePillChip(stale = stale)
					io.github.johnjanthony.switchboard.OnlineOfflinePillChip(status = claudeStatus)
					AwayModePillChip(
						active = globalAway,
						onLongPress = if (globalAway) onExitGlobalAway else onEnterGlobalAway,
					)
				},
			)
		},
	) { padding ->
		Column(modifier = Modifier.fillMaxSize().padding(padding)) {
		WidgetStatusHeader(
			quota = quota,
			serverSeenAt = serverSeenAt,
			nowMs = nowMs,
			onClick = onUsageClick,
		)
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
							onCombineClick = onCombineClick,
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
									onCombineClick = onCombineClick,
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
	}

}

/** A button of the top bar, with the number of things behind it that wait for John. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CountedButton(icon: ImageVector, name: String, count: Int, onClick: () -> Unit) {
	val label = io.github.johnjanthony.switchboard.countLabel(count)
	IconButton(onClick = onClick) {
		BadgedBox(badge = { if (label != null) Badge { Text(label) } }) {
			Icon(icon, contentDescription = if (label != null) "$name, $label waiting" else name)
		}
	}
}
