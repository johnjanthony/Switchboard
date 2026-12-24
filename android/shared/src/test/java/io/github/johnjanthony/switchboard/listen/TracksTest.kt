package io.github.johnjanthony.switchboard.listen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TracksTest {
	private fun tracks(text: String, format: String = "markdown") = tracksOf("Usage page", text, format)

	private fun words(tracks: List<Track>) = tracks.flatMap { it.text.split(Regex("\\s+")) }

	@Test fun `each heading of any level starts a section, and is said first`() {
		val tracks = tracks("# A\n\none\n\n## B\n\ntwo")
		assertEquals(listOf("A", "B"), tracks.map { it.heading })
		assertEquals(listOf("A.\none", "B.\ntwo"), tracks.map { it.text })
		assertEquals(listOf(0, 1), tracks.map { it.section })
	}

	@Test fun `a heading that ends its own sentence gets no second full stop`() {
		assertEquals("Why now?\none", tracks("# Why now?\n\none").single().text)
	}

	@Test fun `text before the first heading is a section named after the document`() {
		val tracks = tracks("Hello there.\n\n# A\n\none")
		assertEquals(listOf("Usage page", "A"), tracks.map { it.heading })
		assertEquals("Hello there.", tracks[0].text)
	}

	@Test fun `blank lines before the first heading make no section`() {
		assertEquals(listOf("A"), tracks("\n\n  \n# A\n\none").map { it.heading })
	}

	@Test fun `a comment in a code block is no heading, and the block is not read`() {
		val track = tracks("# A\n\n```sh\n# comment\n```\n\nafter").single()
		assertEquals("A.\nCode block, 1 line, not read.\nafter", track.text)
	}

	@Test fun `a long section is split at paragraph ends and loses nothing`() {
		val paragraph = List(50) { "word$it" }.joinToString(" ")
		val body = List(12) { paragraph }.joinToString("\n\n")
		assertTrue(body.length > 4000)
		val tracks = tracks("# Goals\n\n$body\n\n# Short\n\nend")
		val goals = tracks.filter { it.section == 0 }
		assertTrue(goals.size >= 4)
		assertTrue(goals.all { it.text.length <= MAX_TRACK_CHARS })
		assertEquals("Goals. $body".split(Regex("\\s+")), words(goals))
		assertTrue("each part ends with a whole paragraph", goals.all { it.text.endsWith("word49") })
		assertEquals("Goals (1 of ${goals.size})", goals[0].title)
		assertEquals("Goals (2 of ${goals.size})", goals[1].title)
		assertEquals("Short", tracks.last().title)
	}

	@Test fun `one long paragraph is split at sentence ends`() {
		val paragraph = List(200) { "Sentence number $it is here." }.joinToString(" ")
		val tracks = tracks(paragraph)
		assertTrue(tracks.all { it.text.length <= MAX_TRACK_CHARS && it.text.endsWith(".") })
		assertEquals(paragraph.split(" "), words(tracks))
	}

	@Test fun `a paragraph without a sentence end is split between words`() {
		val paragraph = List(600) { "word$it" }.joinToString(" ")
		val tracks = tracks(paragraph)
		assertTrue(tracks.all { it.text.length <= MAX_TRACK_CHARS })
		assertEquals(paragraph.split(" "), words(tracks))
	}

	@Test fun `a document without headings is one section in parts`() {
		val text = List(40) { "Paragraph number $it, which goes on for long enough to matter when there are forty of them in a row." }.joinToString("\n\n")
		val tracks = tracks(text)
		assertTrue(tracks.size > 1)
		assertEquals(setOf(0), tracks.map { it.section }.toSet())
		assertEquals("Usage page (1 of ${tracks.size})", tracks[0].title)
	}

	@Test fun `a heading with nothing under it is said with the next section`() {
		val track = tracks("# A\n\n## B\n\ntwo").single()
		assertEquals("B", track.heading)
		assertEquals("A.\nB.\ntwo", track.text)
	}

	@Test fun `a last heading with nothing under it is said with the section before`() {
		val track = tracks("# A\n\none\n\n# B\n").single()
		assertEquals("A", track.heading)
		assertEquals("A.\none\nB.", track.text)
	}

	@Test fun `a document of headings alone is still said`() {
		assertEquals("A.\nB.", tracks("# A\n\n# B").single().text)
	}

	@Test fun `very many empty headings still keep to the length of a track`() {
		val tracks = tracks(List(300) { "# Heading $it" }.joinToString("\n\n") + "\n\nend")
		assertTrue(tracks.all { it.text.length <= MAX_TRACK_CHARS })
	}

	@Test fun `a heading keeps some of a long first paragraph with it`() {
		val paragraph = List(46) { "Sentence number $it is here." }.joinToString(" ")
		assertTrue(paragraph.length in MAX_TRACK_CHARS - 30..MAX_TRACK_CHARS)
		val tracks = tracks("# A heading that is some words in length\n\n$paragraph")
		assertTrue(tracks[0].text.startsWith("A heading that is some words in length.\nSentence number 0"))
		assertTrue(tracks.all { it.text.length <= MAX_TRACK_CHARS })
	}

	@Test fun `plain text has no headings`() {
		val track = tracks("# A\n\none", "plain").single()
		assertEquals("Usage page", track.heading)
		assertEquals("# A\none", track.text)
	}

	@Test fun `an empty document has no tracks`() {
		assertEquals(emptyList<Track>(), tracks(""))
		assertEquals(emptyList<Track>(), tracks(" \n\n", "plain"))
	}

	@Test fun `a real design document is read without symbols`() {
		val text = checkNotNull(javaClass.getResource("/2026-12-23-phone-usage-page-design.md")).readText()
		val tracks = tracks(text)
		assertTrue(tracks.size > 5)
		for (track in tracks) for (symbol in listOf("|", "**", "`")) assertFalse("$symbol in ${track.title}", symbol in track.text)
		assertTrue(tracks.all { it.text.length <= MAX_TRACK_CHARS })
	}

	@Test fun `the length is estimated at 15 characters a second`() {
		assertEquals(10, listenSeconds("x".repeat(150), "plain"))
		assertEquals(0, listenSeconds("", "markdown"))
	}
}
