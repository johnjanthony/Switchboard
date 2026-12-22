package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ControlRequest
import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.network.SpawnCliOptions
import io.github.johnjanthony.switchboard.network.SpawnModelOption
import io.github.johnjanthony.switchboard.network.SpawnOptions
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionControlPolicyTest {
	private val options = SpawnOptions(claude = SpawnCliOptions(listOf(
		SpawnModelOption("opus", listOf("low", "max")), SpawnModelOption("tiny", listOf("low")),
	)))

	@Test
	fun onlyARunningSessionWithASupportingModCanChange() {
		val rec = RegistrySession(state = "awaiting_human", controlSupported = true)
		assertTrue(SessionControlPolicy.canChange(rec, options))
		assertFalse(SessionControlPolicy.canChange(rec.copy(controlSupported = false), options))
		assertFalse(SessionControlPolicy.canChange(rec.copy(state = "ended"), options))
		assertFalse(SessionControlPolicy.canChange(rec.copy(state = "lost"), options))
		assertFalse(SessionControlPolicy.canChange(rec, null))
		assertFalse(SessionControlPolicy.canChange(null, options))
	}

	@Test
	fun theSheetOpensOnTheRequestUnderWayElseThePickInForce() {
		val rec = RegistrySession(controlModel = "opus", controlEffort = "max")
		assertEquals("opus" to "max", SessionControlPolicy.current(rec))
		assertEquals(null to "low", SessionControlPolicy.current(rec.copy(controlRequest = ControlRequest(effort = "low"))))
		assertEquals(null to null, SessionControlPolicy.current(RegistrySession()))
	}

	@Test
	fun anEffortTheNewModelLacksIsDropped() {
		assertEquals("low", SessionControlPolicy.keepEffort(options, "tiny", "low"))
		assertNull(SessionControlPolicy.keepEffort(options, "tiny", "max"))
		assertEquals("max", SessionControlPolicy.keepEffort(options, null, "max"))
		assertNull(SessionControlPolicy.keepEffort(options, "opus", null))
	}
}
