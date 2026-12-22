package io.github.johnjanthony.switchboard.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import io.github.johnjanthony.switchboard.SessionStopPolicy
import io.github.johnjanthony.switchboard.network.RegistrySession

/** The one confirming tap before a session is stopped. */
@Composable
fun StopSessionDialog(rec: RegistrySession, onDismiss: () -> Unit, onStop: () -> Unit) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Stop this session?") },
		text = { Text(SessionStopPolicy.consequence(rec)) },
		confirmButton = { TextButton(onClick = onStop) { Text("Stop") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}
