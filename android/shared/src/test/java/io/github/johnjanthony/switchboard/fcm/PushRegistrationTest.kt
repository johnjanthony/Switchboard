package io.github.johnjanthony.switchboard.fcm

import org.junit.Assert.assertEquals
import org.junit.Test

class PushRegistrationTest {
	@Test fun `the record is what the server reads`() = assertEquals(
		mapOf("token" to "t", "updated_at" to 1_700_000_000.5, "build" to "1.0-abc1234", "notifications_allowed" to true, "is_emulator" to false),
		pushRecord("t", 1_700_000_000_500, "1.0-abc1234", true, "tensor"),
	)

	@Test fun `an emulator says so`() = listOf("ranchu", "goldfish").forEach {
		assertEquals(it, true, pushRecord("t", 0, "1.0-abc1234", true, it)["is_emulator"])
	}
}
