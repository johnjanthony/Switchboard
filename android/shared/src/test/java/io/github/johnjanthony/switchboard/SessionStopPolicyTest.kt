package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionStopPolicyTest {
	private fun rec(state: String, agents: Int?) = RegistrySession(state = state, backgroundAgents = agents)

	@Test
	fun stopShowsOnlyWhileSomethingRuns() {
		assertTrue(SessionStopPolicy.canStop(rec("active", 0)))
		assertTrue(SessionStopPolicy.canStop(rec("awaiting_agent", 0)))
		assertTrue(SessionStopPolicy.canStop(rec("idle", 1)))
		assertTrue(SessionStopPolicy.canStop(rec("awaiting_human", 1)))
		assertFalse(SessionStopPolicy.canStop(rec("idle", 0)))
		assertFalse(SessionStopPolicy.canStop(rec("awaiting_human", 0)))
	}

	@Test
	fun aGoneSessionOrOneOnAnOlderModCannotBeStopped() {
		assertFalse(SessionStopPolicy.canStop(rec("active", null)))
		assertFalse(SessionStopPolicy.canStop(rec("ended", 2)))
		assertFalse(SessionStopPolicy.canStop(rec("lost", 2)))
		assertFalse(SessionStopPolicy.canStop(null))
	}

	@Test
	fun theDialogNamesWhatEnds() {
		assertEquals("Ends its turn and the command it is running. Unfinished work is lost.", SessionStopPolicy.consequence(rec("active", 0)))
		assertEquals(
			"Ends its turn, the command it is running and 2 background agents. Their unfinished work is lost.",
			SessionStopPolicy.consequence(rec("active", 2)),
		)
		assertEquals("Ends 1 background agent. Its unfinished work is lost.", SessionStopPolicy.consequence(rec("idle", 1)))
		// Its question to John is cancelled only while the turn that asked it still runs.
		assertEquals(
			"Ends 2 background agents and may cancel its question to you. Their unfinished work is lost.",
			SessionStopPolicy.consequence(rec("awaiting_human", 2)),
		)
	}
}
