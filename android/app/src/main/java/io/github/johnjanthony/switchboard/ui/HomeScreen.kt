package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.CallMerge
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.AwayModePillChip
import io.github.johnjanthony.switchboard.OnlineOfflinePillChip
import io.github.johnjanthony.switchboard.SwitchboardStalePillChip
import io.github.johnjanthony.switchboard.countLabel
import io.github.johnjanthony.switchboard.msUntilStale
import io.github.johnjanthony.switchboard.network.WidgetQuota
import io.github.johnjanthony.switchboard.network.WidgetStatus
import io.github.johnjanthony.switchboard.widgetStale
import kotlinx.coroutines.delay

enum class HomeTab { CHATS, SESSIONS, PRS }

/**
 * The start of the back stack: one header over whichever of the three lists is selected. The tabs are state of this page
 * rather than pages of their own, so system back leaves the app from each of them.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
	tab: HomeTab,
	onTab: (HomeTab) -> Unit,
	chatsWaiting: Int,
	sessionsWaiting: Int,
	prWaiting: Int,
	globalAway: Boolean,
	onEnterGlobalAway: () -> Unit,
	onExitGlobalAway: () -> Unit,
	quota: WidgetQuota?,
	claudeStatus: WidgetStatus?,
	serverSeenAt: String?,
	onCheckStatus: () -> Unit,
	onStopStatus: () -> Unit,
	onSpawnClick: () -> Unit,
	onUsageClick: () -> Unit,
	chats: @Composable () -> Unit,
	sessions: @Composable () -> Unit,
	pullRequests: @Composable () -> Unit,
) {
	var menuExpanded by remember { mutableStateOf(false) }

	// With the server down no new heartbeat arrives to recompose this screen, so the stale pill
	// and the header's greyed bars would never appear. Wake once, at the moment the latest
	// heartbeat crosses the stale threshold; a new heartbeat restarts the wait.
	var staleClockMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
	LaunchedEffect(serverSeenAt) {
		staleClockMs = System.currentTimeMillis()
		val wait = msUntilStale(staleClockMs, serverSeenAt) ?: return@LaunchedEffect
		delay(wait)
		staleClockMs = System.currentTimeMillis()
	}
	val nowMs = maxOf(staleClockMs, System.currentTimeMillis())

	Scaffold(
		topBar = {
			Column {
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
										onClick = { onCheckStatus(); menuExpanded = false },
									)
									if (claudeStatus?.watchState == "watching") {
										DropdownMenuItem(
											text = { Text("Stop status watch") },
											onClick = { onStopStatus(); menuExpanded = false },
										)
									}
									HorizontalDivider()
									DropdownMenuItem(
										text = { Text("Spawn new session") },
										onClick = { onSpawnClick(); menuExpanded = false },
									)
									DropdownMenuItem(
										text = { Text("Usage") },
										onClick = { onUsageClick(); menuExpanded = false },
									)
								}
							}
							TabButton(Icons.AutoMirrored.Filled.Chat, "Chats", chatsWaiting, tab == HomeTab.CHATS) { onTab(HomeTab.CHATS) }
							TabButton(Icons.Default.Terminal, "Sessions", sessionsWaiting, tab == HomeTab.SESSIONS) { onTab(HomeTab.SESSIONS) }
							TabButton(Icons.AutoMirrored.Filled.CallMerge, "Pull requests", prWaiting, tab == HomeTab.PRS) { onTab(HomeTab.PRS) }
						}
					},
					title = {},
					actions = {
						SwitchboardStalePillChip(stale = serverSeenAt != null && widgetStale(nowMs, serverSeenAt))
						OnlineOfflinePillChip(status = claudeStatus)
						AwayModePillChip(
							active = globalAway,
							onLongPress = if (globalAway) onExitGlobalAway else onEnterGlobalAway,
						)
					},
				)
				// The Scaffold insets its body, not its top bar: without this the bars run under a navigation bar at the side.
				Box(Modifier.windowInsetsPadding(ScaffoldDefaults.contentWindowInsets.only(WindowInsetsSides.Horizontal))) {
					WidgetStatusHeader(
						quota = quota,
						serverSeenAt = serverSeenAt,
						nowMs = nowMs,
						onClick = onUsageClick,
					)
				}
			}
		},
	) { padding ->
		// Keeps the scroll position and open sections of a tab that is not shown.
		val holder = rememberSaveableStateHolder()
		Box(modifier = Modifier.fillMaxSize().padding(padding)) {
			holder.SaveableStateProvider(tab.name) {
				when (tab) {
					HomeTab.CHATS -> chats()
					HomeTab.SESSIONS -> sessions()
					HomeTab.PRS -> pullRequests()
				}
			}
		}
	}
}

/** A tab of the header, with the number of things behind it that wait for John. */
@Composable
private fun TabButton(icon: ImageVector, name: String, count: Int, selected: Boolean, onClick: () -> Unit) {
	val label = countLabel(count)
	val brass = MaterialTheme.colorScheme.primary
	Box(contentAlignment = Alignment.BottomCenter) {
		IconButton(
			onClick = { if (!selected) onClick() },
			// Compose reports a selected node that is not a Tab as a checked one.
			modifier = Modifier.semantics {
				role = Role.Tab
				this.selected = selected
			},
		) {
			BadgedBox(badge = { if (label != null) Badge { Text(label) } }) {
				Icon(
					icon,
					contentDescription = if (label != null) "$name, $label waiting" else name,
					tint = if (selected) brass else MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		}
		if (selected) {
			Box(Modifier.padding(bottom = 6.dp).size(width = 24.dp, height = 2.dp).background(brass))
		}
	}
}
