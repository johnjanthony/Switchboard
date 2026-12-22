package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.SessionHandoffPolicy
import io.github.johnjanthony.switchboard.SessionStopPolicy
import io.github.johnjanthony.switchboard.ringForMember
import io.github.johnjanthony.switchboard.network.ConversationRow
import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.network.WidgetRing

@Composable
fun TabInfoPopover(
	row: ConversationRow,
	awayActive: Boolean,
	rings: Map<String, WidgetRing>,
	sessions: Map<String, RegistrySession>,
	onDismiss: () -> Unit,
	onToggleHidden: () -> Unit,
	onToggleAway: () -> Unit,
	canChangeModel: (RegistrySession?) -> Boolean = { false },
	onChangeModel: (RegistrySession) -> Unit = {},
	onStop: (RegistrySession) -> Unit = {},
	onHandOff: (RegistrySession) -> Unit = {},
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(row.title) },
		text = {
			Column {
				val members = row.members
				if (members.isEmpty()) {
					val roster = row.memberRoster
					if (roster.isNotEmpty()) {
						Text(roster, style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				} else {
					members.forEach { member ->
						val session = sessions[member.cliSessionId]
						val ring = ringForMember(member, rings)
						// The name gets a line of its own: beside the chip and two buttons it has no room.
						Column(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
							Row(verticalAlignment = Alignment.CenterVertically) {
								Text(
									member.sender,
									style = MaterialTheme.typography.bodyMedium,
									maxLines = 1,
									overflow = TextOverflow.Ellipsis,
									modifier = Modifier.weight(1f),
								)
								if (ring != null) {
									ContextBadge(pct = ring.pct)
								}
							}
							if (session != null) {
								Row(verticalAlignment = Alignment.CenterVertically) {
									ModelChip(session)
									Spacer(Modifier.weight(1f))
									if (canChangeModel(session)) {
										TextButton(onClick = { onChangeModel(session) }) { Text("Change") }
									}
								}
								Row(verticalAlignment = Alignment.CenterVertically) {
									Spacer(Modifier.weight(1f))
									if (SessionHandoffPolicy.isHandingOff(session)) {
										Text("Handing off...", style = MaterialTheme.typography.bodySmall)
									} else if (SessionHandoffPolicy.canHandOff(session)) {
										TextButton(onClick = { onHandOff(session) }) { Text("Hand off") }
									}
									if (session.stopPending) {
										Text("Stopping...", style = MaterialTheme.typography.bodySmall)
									} else if (SessionStopPolicy.canStop(session)) {
										TextButton(onClick = { onStop(session) }) { Text("Stop") }
									}
								}
							}
						}
					}
				}
				Spacer(Modifier.height(12.dp))
				Row(verticalAlignment = Alignment.CenterVertically) {
					Text("Hidden", modifier = Modifier.weight(1f))
					Switch(checked = row.hidden, onCheckedChange = { onToggleHidden() })
				}
				Row(verticalAlignment = Alignment.CenterVertically) {
					Text("Away mode", modifier = Modifier.weight(1f))
					Switch(checked = awayActive, onCheckedChange = { onToggleAway() })
				}
			}
		},
		confirmButton = { TextButton(onClick = onDismiss) { Text("Close") } },
	)
}
