package io.github.johnjanthony.switchboard.reply

import org.junit.Assert.assertEquals
import org.junit.Test

class ReplySendingTest {

	private val spoken = 1_000_000L
	private val reply = OutboxReply("-K1", ReplyTo("c1", "-O1", "notify", null, "sid-1", "A", null), "hi", null, spoken)
	private val day = 24 * 60 * 60 * 1000L

	@Test fun `a receipt ends it, whatever else is true`() {
		for (queued in listOf(true, false)) for (at in listOf(spoken, spoken + 3 * day)) {
			assertEquals(SendStep.FINISH, nextStep(reply, "held", queued, at))
		}
	}

	@Test fun `one the server has not taken yet is waited for`() {
		assertEquals(SendStep.WAIT, nextStep(reply, null, queued = true, nowMs = spoken + 1))
	}

	@Test fun `one that is nowhere is written, again if need be`() {
		assertEquals(SendStep.WRITE, nextStep(reply, null, queued = false, nowMs = spoken + 1))
		assertEquals(SendStep.WRITE, nextStep(reply, null, queued = false, nowMs = spoken + day - 1))
	}

	@Test fun `after a day without a receipt it is given up`() {
		assertEquals(SendStep.EXPIRE, nextStep(reply, null, queued = false, nowMs = spoken + day))
		assertEquals(SendStep.EXPIRE, nextStep(reply, null, queued = true, nowMs = spoken + day))
	}

	@Test fun `a stored reply is looked at again ten minutes after it was spoken`() {
		val minute = 60 * 1000L
		assertEquals(4 * minute, lateCheckDelay(reply, spoken + 6 * minute))
		assertEquals(0L, lateCheckDelay(reply, spoken + 60 * minute))
	}

	@Test fun `the time it was spoken is sent in UTC`() {
		assertEquals("1970-01-01T00:16:40Z", isoOf(spoken))
	}
}
