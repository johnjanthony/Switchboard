package io.github.johnjanthony.switchboard.listen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SectionStepTest {
	// Section 0 in one track, section 1 in three (1 to 3), section 2 in one.
	private val tracks = listOf(0 to 1, 1 to 3, 2 to 1).flatMap { (section, parts) -> List(parts) { Track(section, it, parts, "S$section", "text") } }

	@Test fun `next goes to the next section from any part of this one`() {
		assertEquals(1, nextSection(tracks, 0))
		assertEquals(4, nextSection(tracks, 1))
		assertEquals(4, nextSection(tracks, 3))
	}

	@Test fun `after the last section there is no next`() {
		assertNull(nextSection(tracks, 4))
		assertNull(nextSection(tracks.take(4), 2))
		assertNull(nextSection(emptyList(), 0))
	}

	@Test fun `previous goes to the start of this section once it is under way`() {
		assertEquals(4, previousSection(tracks, 4, 3001))
		assertEquals(1, previousSection(tracks, 1, 3001))
		assertEquals("a later part is under way from its start", 1, previousSection(tracks, 3, 0))
	}

	@Test fun `at a section's start previous goes to the one before`() {
		assertEquals(1, previousSection(tracks, 4, 3000))
		assertEquals(0, previousSection(tracks, 1, 0))
		assertEquals(0, previousSection(tracks, 0, 0))
	}

	@Test fun `in a document of one section they go by its parts`() {
		val parts = List(4) { Track(0, it, 4, "Notes", "text") }
		assertEquals(1, nextSection(parts, 0))
		assertEquals(3, nextSection(parts, 2))
		assertNull(nextSection(parts, 3))
		assertEquals(2, previousSection(parts, 2, 3001))
		assertEquals(1, previousSection(parts, 2, 3000))
		assertEquals(0, previousSection(parts, 0, 0))
	}
}
