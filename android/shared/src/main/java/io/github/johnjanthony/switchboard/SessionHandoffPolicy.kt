package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession

/** Pure rules for handing a session off. Operator's canHandOff and isHandingOff (dashboard/derive.js) are the same rules. */
object SessionHandoffPolicy {
	fun canHandOff(rec: RegistrySession?): Boolean = isLive(rec) && rec!!.canHandOff && rec.handoffRequestedAt == null

	/** Asked for, and the fresh session has not taken over yet. */
	fun isHandingOff(rec: RegistrySession?): Boolean = isLive(rec) && rec!!.handoffRequestedAt != null

	private fun isLive(rec: RegistrySession?): Boolean = rec != null && rec.state != "ended" && rec.state != "lost"
}
