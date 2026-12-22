package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.SlashCommand
import io.github.johnjanthony.switchboard.SlashCommandPolicy

/**
 * A one-line-high text box with its [trailing] button, and above it the slash
 * commands matching what is typed, or the argument hint of the one picked.
 */
@Composable
fun SlashCommandField(
	text: String,
	onTextChange: (String) -> Unit,
	placeholder: String,
	commands: List<SlashCommand>,
	trailing: @Composable () -> Unit,
) {
	// The box needs its own cursor: with a plain String, text filled in from
	// outside leaves the cursor where it was, in the middle of the command.
	var field by remember { mutableStateOf(TextFieldValue(text, TextRange(text.length))) }
	if (field.text != text) field = TextFieldValue(text, TextRange(text.length))

	val matches = SlashCommandPolicy.matches(text, commands)
	val hint = SlashCommandPolicy.chosen(text, commands)?.argumentHint
	Column(modifier = Modifier.fillMaxWidth()) {
		if (matches.isNotEmpty()) {
			// A new list per text, so each keystroke shows the best matches from the top.
			key(text) {
				LazyColumn(modifier = Modifier.fillMaxWidth().heightIn(max = 240.dp).padding(bottom = 8.dp)) {
					items(matches) { command ->
						CommandRow(command) { onTextChange(SlashCommandPolicy.fill(command)) }
						HorizontalDivider()
					}
				}
			}
		} else if (hint != null) {
			Text(
				text = hint,
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
				modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp),
			)
		}
		Row(verticalAlignment = Alignment.CenterVertically) {
			OutlinedTextField(
				value = field,
				onValueChange = {
					// Against the field, not `text`: two edits can land before `text` catches up.
					val edited = it.text != field.text
					field = it
					if (edited) onTextChange(it.text)
				},
				modifier = Modifier.weight(1f),
				placeholder = { Text(placeholder) },
				maxLines = 4,
				shape = RoundedCornerShape(24.dp),
			)
			trailing()
		}
	}
}

@Composable
private fun CommandRow(command: SlashCommand, onPick: () -> Unit) {
	Column(modifier = Modifier.fillMaxWidth().clickable(onClick = onPick).padding(horizontal = 16.dp, vertical = 8.dp)) {
		val muted = MaterialTheme.colorScheme.onSurfaceVariant
		Text(
			text = buildAnnotatedString {
				append("/${command.name}")
				command.argumentHint?.let {
					withStyle(MaterialTheme.typography.bodySmall.toSpanStyle().copy(color = muted)) { append("  $it") }
				}
			},
			style = MaterialTheme.typography.bodyMedium,
			maxLines = 1,
			overflow = TextOverflow.Ellipsis,
		)
		if (command.description.isNotEmpty()) {
			Text(command.description, style = MaterialTheme.typography.bodySmall, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
		}
	}
}
