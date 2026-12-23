package io.github.johnjanthony.switchboard.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechTextTest {

	@Test fun `markdown is read without its symbols or link addresses`() {
		val md = "## Result\n\nThe **build** passed, see [the log](https://example.com/x) and `run.sh`.\n\n- first\n- ~~second~~"
		assertEquals(
			listOf("Result", "The build passed, see the log and run.sh.", "first", "second"),
			speechParts(md, "markdown"),
		)
	}

	@Test fun `a table is read row by row`() {
		assertEquals(
			listOf("Line, State", "develop, green"),
			speechParts("| Line | State |\n|---|---|\n| develop | green |", "markdown"),
		)
	}

	@Test fun `code is read, since a permission question carries its command there`() {
		assertEquals(listOf("Allow?", "rm out.txt"), speechParts("Allow?\n\n```\nrm out.txt\n```", "markdown"))
	}

	@Test fun `a wrapped paragraph is one part`() {
		assertEquals(listOf("one two"), speechParts("one\ntwo", "markdown"))
	}

	@Test fun `plain text is read as written, line by line`() {
		assertEquals(listOf("a *b*", "c"), speechParts("a *b*\n\nc\n", "plain"))
	}

	@Test fun `a long part is split between words and loses nothing`() {
		val text = List(50) { "word$it" }.joinToString(" ")
		val parts = speechParts(text, "plain", maxLength = 60)
		assertTrue(parts.all { it.length <= 60 })
		assertEquals(text, parts.joinToString(" "))
	}

	@Test fun `a run with no spaces is still split`() {
		assertEquals(listOf("aaaa", "aaaa", "aa"), speechParts("a".repeat(10), "plain", maxLength = 4))
	}
}
