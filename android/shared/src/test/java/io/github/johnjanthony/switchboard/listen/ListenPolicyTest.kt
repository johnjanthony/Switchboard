package io.github.johnjanthony.switchboard.listen

import io.github.johnjanthony.switchboard.fcm.PushMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val MINUTE = 60_000L
private const val HOUR = 60 * MINUTE
private const val DAY = 24 * HOUR
private const val NOW = 100 * DAY

class ListenPolicyTest {
	private fun document(filename: String) = PushMessage("c1", "-O1", type = "document", sender = "Claude Win", body = "Here it is", sessionId = "sid-1", filename = filename)

	private fun message(body: String, cut: Boolean = false, format: String = "plain") =
		PushMessage("c1", "-O2", sender = "Claude Win", title = "Update from Claude Win", body = body, cut = cut, format = format)

	private fun entry(id: String, title: String = "A title", at: Long = NOW, kind: ListenKind = ListenKind.DOCUMENT, seconds: Int? = 960, state: TextState = TextState.READY) =
		ListenEntry(id, "c1", kind, title, "Claude Win", null, "markdown", at, seconds, state)

	@Test fun `a document of text joins the list, whatever its extension's case`() {
		assertEquals(
			ListenEntry("-O1", "c1", ListenKind.DOCUMENT, "Usage page", "Claude Win", "sid-1", "markdown", NOW, null, TextState.WAITING),
			entryFor(document("2026-12-23-usage-page.MD"), NOW),
		)
		assertEquals("markdown", entryFor(document("a.markdown"), NOW)?.format)
		assertEquals("plain", entryFor(document("a.txt"), NOW)?.format)
	}

	@Test fun `the phone offers to read the same documents`() {
		for (name in listOf("a.md", "A.MARKDOWN", "notes.txt")) assertTrue(name, canListen(name))
		for (name in listOf("a.pdf", "a.html", "md", "", null)) assertFalse("$name", canListen(name))
	}

	@Test fun `any other document does not`() {
		assertNull(entryFor(document("a.pdf"), NOW))
		assertNull(entryFor(document("md"), NOW))
	}

	@Test fun `a message over 800 characters joins the list`() {
		assertNull(entryFor(message("a".repeat(800)), NOW))
		val entry = checkNotNull(entryFor(message("Word ".repeat(161)), NOW))
		assertEquals(ListenKind.MESSAGE, entry.kind)
		assertEquals(ListenKind.MESSAGE, entryFor(message("short", cut = true), NOW)?.kind)
	}

	@Test fun `a long message is called by its opening words, without markup`() {
		val body = "## All **tests** pass now\n\n" + "Word ".repeat(200)
		assertEquals("All tests pass now", entryFor(message(body, format = "markdown"), NOW)?.title)
		assertEquals("Word Word Word Word Word Word Word Word Word Word Word Word...", entryFor(message("Word ".repeat(200)), NOW)?.title)
	}

	@Test fun `a permission request is never listed`() {
		assertNull(entryFor(message("a".repeat(900)).copy(type = "question", requestId = "apr-1"), NOW))
	}

	@Test fun `the car sends him to the list only for what is in it`() {
		assertEquals("in the Switchboard audio list", whereTheRestIs(message("a".repeat(801))))
		assertEquals("on your phone", whereTheRestIs(document("a.md").copy(body = "a".repeat(801))))
	}

	@Test fun `the newest 30 are kept, newest first, for 14 days`() {
		val entries = List(31) { entry("-O$it", at = NOW - it * MINUTE) }
		assertEquals(entries.take(30), kept(entries.shuffled(), NOW))
		val old = entry("-A", at = NOW - 14 * DAY - 1)
		val justNotOld = entry("-B", at = NOW - 14 * DAY)
		assertEquals(listOf(justNotOld), kept(listOf(old, justNotOld), NOW))
	}

	@Test fun `what he asks for by name is found by the words of its title`() {
		val usage = entry("-1", "Phone usage page design", at = 1)
		val phone = entry("-2", "Phone pull requests", at = 2)
		val message = entry("-3", "Other words", at = 3, kind = ListenKind.MESSAGE)
		val all = listOf(message, phone, usage)
		assertEquals(usage, bestMatch("usage page", all))
		assertEquals(usage, bestMatch("the Usage Page!", all))
		assertEquals("the newest of two equals", phone, bestMatch("phone", all))
		assertEquals(message, bestMatch("words", all))
		assertNull(bestMatch("weekly report", all))
		assertEquals("nothing named: the newest document", phone, bestMatch(" ", all))
		assertNull(bestMatch("", emptyList()))
	}

	@Test fun `a word that every title may have names nothing`() {
		assertNull(bestMatch("the weekly report", listOf(entry("-1", "What the agents do"))))
	}

	@Test fun `the line under a title says who sent it, when, and how long it is`() {
		assertEquals("Claude Win, 16 min", subtitle(entry("-1"), NOW))
		assertEquals("Claude Win, 1 minute ago, 16 min", subtitle(entry("-1", at = NOW - MINUTE), NOW))
		assertEquals("Claude Win, 3 hours ago, 16 min", subtitle(entry("-1", at = NOW - 3 * HOUR - 5), NOW))
		assertEquals("Claude Win, 2 days ago, not downloaded yet", subtitle(entry("-1", at = NOW - 2 * DAY, seconds = null, state = TextState.WAITING), NOW))
		assertEquals("Claude Win, could not be downloaded", subtitle(entry("-1", seconds = null, state = TextState.FAILED), NOW))
		assertEquals("Claude Win, less than a minute", subtitle(entry("-1", seconds = 59), NOW))
	}

	@Test fun `only text in UTF-8 of a sane size can be read`() {
		assertEquals("naïve", textOf("naïve".toByteArray()))
		assertEquals("a mark at the start of the file is dropped", "a", textOf(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte(), 'a'.code.toByte())))
		assertNull(textOf(byteArrayOf(0xFF.toByte(), 0xFE.toByte(), 65, 0)))
		assertNull(textOf(byteArrayOf(65, 0, 66)))
	}
}
