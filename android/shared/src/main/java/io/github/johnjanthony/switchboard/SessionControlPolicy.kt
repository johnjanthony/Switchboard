package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.network.SpawnOptions

/** Pure rules for changing a running session's model and effort. Null means the session's own. */
object SessionControlPolicy {
	/** A running session whose mod can take a pick, with a catalog to pick from. */
	fun canChange(rec: RegistrySession?, options: SpawnOptions?): Boolean =
		rec != null && rec.controlSupported && rec.state != "ended" && rec.state != "lost" &&
			SpawnOptionsPolicy.modelOptions(options).isNotEmpty()

	/** What the sheet opens on: the pick on its way to the session, else the one in force. */
	fun current(rec: RegistrySession): Pair<String?, String?> =
		rec.controlRequest?.let { it.model to it.effort } ?: (rec.controlModel to rec.controlEffort)

	/** [effort] if [model] takes it, else the session's own. */
	fun keepEffort(options: SpawnOptions?, model: String?, effort: String?): String? =
		effort?.takeIf { it in SpawnOptionsPolicy.effortOptions(options, model) }
}
