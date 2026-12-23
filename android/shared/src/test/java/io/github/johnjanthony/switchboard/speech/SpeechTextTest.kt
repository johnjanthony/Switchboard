package io.github.johnjanthony.switchboard.speech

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

	@Test fun `blocks can be announced instead of read`() {
		val md = "Run this:\n\n```sh\ncd x\nls\n```\n\n| Line | State |\n|---|---|\n| a | b |\n| c | d |\n\nDone."
		assertEquals(
			listOf("Run this:", "Code block, 2 lines, not read.", "Table, 2 rows, not read.", "Done."),
			speechParts(md, "markdown", skipBlocks = true),
		)
	}

	@Test fun `one line and one row are counted in the singular`() {
		assertEquals(
			listOf("Code block, 1 line, not read.", "Table, 1 row, not read."),
			speechParts("```\nls\n```\n\n| a |\n|---|\n| b |", "markdown", skipBlocks = true),
		)
		assertEquals(listOf("x", "Code block, 1 line, not read."), speechParts("x\n\n    indented", "markdown", skipBlocks = true))
	}

	@Test fun `words in angle brackets are kept, and page markup is not read`() {
		assertEquals(
			listOf("Copy it to <repo>/bin and return List<String>."),
			speechParts("Copy it to <repo>/bin and return List<String>.", "markdown"),
		)
		assertEquals(listOf("one", "two bold"), speechParts("one<br>two <b>bold</b><!-- hidden -->", "markdown"))
		assertEquals(
			listOf("How it works", "The gate waits.", "After."),
			speechParts("<details>\n<summary>How it works</summary>\nThe gate waits.\n</details>\n\nAfter.", "markdown", skipBlocks = true),
		)
	}

	@Test fun `a document is named by its file name in words`() {
		assertEquals("Phone usage page design", documentTitle("2026-12-23-phone-usage-page-design.md"))
		assertEquals("README", documentTitle("README.md"))
		assertEquals("Notes for v1.2", documentTitle("notes_for_v1.2.txt"))
		assertEquals("2026-12-23", documentTitle("2026-12-23.md"))
	}
}
