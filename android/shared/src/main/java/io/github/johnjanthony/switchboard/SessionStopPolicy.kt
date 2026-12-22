package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession

/** Pure rules for stopping a running session. Operator's canStop (dashboard/derive.js) is the same rule. */
object SessionStopPolicy {
	/** A live session that is working, or whose subagents are. A mod that never reported them cannot be stopped. */
	fun canStop(rec: RegistrySession?): Boolean {
		val agents = rec?.backgroundAgents ?: return false
		return rec.state != "ended" && rec.state != "lost" && (hasTurn(rec) || agents > 0)
	}

	/** What a stop ends, for the confirming dialog. */
	fun consequence(rec: RegistrySession): String {
		val agents = when (val count = rec.backgroundAgents ?: 0) {
			0 -> null
			1 -> "1 background agent"
			else -> "$count background agents"
		}
		val lost = if (rec.backgroundAgents == 1) "Its unfinished work is lost." else "Their unfinished work is lost."
		return when {
			agents == null -> "Ends its turn and the command it is running. Unfinished work is lost."
			hasTurn(rec) -> "Ends its turn, the command it is running and $agents. Their unfinished work is lost."
			rec.state == "awaiting_human" -> "Ends $agents and may cancel its question to you. $lost"
			else -> "Ends $agents. $lost"
		}
	}

	private fun hasTurn(rec: RegistrySession): Boolean = rec.state == "active" || rec.state == "awaiting_agent"
}
