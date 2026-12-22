package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionHandoffPolicyTest {
	private val ready = RegistrySession(state = "idle", canHandOff = true)

	@Test
	fun aLiveSessionThatCanIsOffered() {
		for (state in listOf("idle", "active", "awaiting_human", "awaiting_agent")) assertTrue(SessionHandoffPolicy.canHandOff(ready.copy(state = state)))
		assertFalse(SessionHandoffPolicy.canHandOff(ready.copy(canHandOff = false)))
		assertFalse(SessionHandoffPolicy.canHandOff(ready.copy(state = "ended")))
		assertFalse(SessionHandoffPolicy.canHandOff(ready.copy(state = "lost")))
		assertFalse(SessionHandoffPolicy.canHandOff(null))
	}

	@Test
	fun aHandoffUnderWayIsShownInsteadOfOffered() {
		val underWay = ready.copy(handoffRequestedAt = "2026-12-22T12:00:00+00:00")
		assertFalse(SessionHandoffPolicy.canHandOff(underWay))
		assertTrue(SessionHandoffPolicy.isHandingOff(underWay))
		assertFalse(SessionHandoffPolicy.isHandingOff(ready))
		assertFalse(SessionHandoffPolicy.isHandingOff(underWay.copy(state = "ended")))
	}
}
