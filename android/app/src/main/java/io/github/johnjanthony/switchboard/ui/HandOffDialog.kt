package io.github.johnjanthony.switchboard.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable

/** The one confirming tap before a session is handed off. */
@Composable
fun HandOffDialog(onDismiss: () -> Unit, onHandOff: () -> Unit) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Hand off this session?") },
		text = { Text("It saves its notes, then a fresh session takes over here. You keep this conversation.") },
		confirmButton = { TextButton(onClick = onHandOff) { Text("Hand off") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}
