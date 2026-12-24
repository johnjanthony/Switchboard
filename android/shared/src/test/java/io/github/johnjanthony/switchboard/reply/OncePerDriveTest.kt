package io.github.johnjanthony.switchboard.reply

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OncePerDriveTest {
	@Test fun `each thing comes up once until the car is left`() {
		val drive = OncePerDrive()
		assertTrue(drive.first("a"))
		assertFalse(drive.first("a"))
		assertTrue(drive.first("b"))
		drive.ended()
		assertTrue(drive.first("a"))
	}
}
