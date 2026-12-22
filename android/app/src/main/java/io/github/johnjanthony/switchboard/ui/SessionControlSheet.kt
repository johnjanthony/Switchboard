package io.github.johnjanthony.switchboard.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.johnjanthony.switchboard.SessionControlPolicy
import io.github.johnjanthony.switchboard.SpawnOptionsPolicy
import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.network.SpawnOptions
import io.github.johnjanthony.switchboard.sessionBoardLabel

/** Picks the model and effort of a running session; a null pick is the session's own. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionControlSheet(
	rec: RegistrySession,
	options: SpawnOptions?,
	onDismiss: () -> Unit,
	onApply: (model: String?, effort: String?) -> Unit,
) {
	val start = remember(rec.cliSessionId) { SessionControlPolicy.current(rec) }
	var model by remember(rec.cliSessionId) { mutableStateOf(start.first) }
	var effort by remember(rec.cliSessionId) { mutableStateOf(start.second) }

	ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
		Column(
			modifier = Modifier
				.fillMaxWidth()
				.verticalScroll(rememberScrollState())
				.padding(horizontal = 20.dp)
				.padding(bottom = 24.dp),
			verticalArrangement = Arrangement.spacedBy(8.dp),
		) {
			Text("Model and effort", style = MaterialTheme.typography.titleMedium)
			Text(sessionBoardLabel(rec), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
			PickRow("Model", SpawnOptionsPolicy.modelOptions(options), model) {
				model = it
				effort = SessionControlPolicy.keepEffort(options, it, effort)
			}
			PickRow("Effort", SpawnOptionsPolicy.effortOptions(options, model), effort) { effort = it }
			Text(
				"A new model re-reads the whole conversation, which uses more of your plan. The pick lasts until you change it or the session ends.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
				TextButton(onClick = onDismiss) { Text("Cancel") }
				Button(onClick = { onApply(model, effort) }, enabled = (model to effort) != start) { Text("Apply") }
			}
		}
	}
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PickRow(label: String, values: List<String>, picked: String?, onPick: (String?) -> Unit) {
	Text(label, style = MaterialTheme.typography.labelMedium)
	FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
		FilterChip(selected = picked == null, onClick = { onPick(null) }, label = { Text("Session's own") })
		values.forEach { value ->
			FilterChip(selected = picked == value, onClick = { onPick(value) }, label = { Text(value) })
		}
	}
}
