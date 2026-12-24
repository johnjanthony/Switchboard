package io.github.johnjanthony.switchboard.listen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ListenStoreTest {
	@get:Rule val folder = TemporaryFolder()
	private var now = 1_000_000L

	private fun store() = ListenStore(folder.root, now = { now }, log = {})

	private fun entry(id: String, at: Long = now) =
		ListenEntry(id, "c1", ListenKind.DOCUMENT, "Usage page", "Claude \"Win\"", null, "markdown", at, null, TextState.WAITING)

	@Test fun `what was added is there for the next process`() {
		store().apply {
			add(entry("-O1", at = 1).copy(sessionId = "sid-1"))
			add(entry("-O2", at = 2))
			setText("-O1", "x".repeat(150))
			setPlace("-O1", 3, 4500L, "Goals")
			fail("-O2")
		}
		assertEquals(
			listOf(
				entry("-O2", at = 2).copy(state = TextState.FAILED),
				entry("-O1", at = 1).copy(sessionId = "sid-1", state = TextState.READY, seconds = 10, track = 3, positionMs = 4500L, section = "Goals", playedAtMs = now),
			),
			store().entries.value,
		)
		assertEquals("x".repeat(150), store().text("-O1"))
		assertNull(store().text("-O2"))
	}

	@Test fun `two of one name keep their own places`() {
		val store = store()
		store.add(entry("-O1", at = 1))
		store.add(entry("-O2", at = 2))
		store.setPlace("-O1", 5, 100L, null)
		assertEquals(listOf(0, 5), store.entries.value.map { it.track })
	}

	@Test fun `one heard to its end starts over, and its last section is remembered`() {
		val store = store()
		store.add(entry("-O1"))
		assertNull(store.section("-O1"))
		store.setPlace("-O1", 5, 100L, "Testing")
		store.finish("-O1")
		assertEquals(0, store.entries.value.single().track)
		assertEquals(0L, store.entries.value.single().positionMs)
		assertEquals("Testing", store.section("-O1"))
		assertNull(store.section("-O9"))
	}

	@Test fun `one that is already there keeps its place`() {
		val store = store()
		store.add(entry("-O1"))
		store.setPlace("-O1", 5, 100L, null)
		store.add(entry("-O1"))
		assertEquals(5, store.entries.value.single().track)
	}

	@Test fun `what drops off the list leaves no files behind`() {
		val store = store()
		store.add(entry("-O0", at = 1))
		store.setText("-O0", "text")
		File(store.folder("-O0"), "0.wav").writeText("audio")
		assertTrue(store.folder("-O0").exists())
		for (i in 1..30) store.add(entry("-O$i", at = 1L + i))
		assertEquals(30, store.entries.value.size)
		assertFalse(store.folder("-O0").exists())
	}

	@Test fun `text that arrives after its entry has gone is not kept`() {
		val store = store()
		store.setText("-O1", "text")
		assertFalse(store.folder("-O1").exists())
	}

	@Test fun `files whose entry has gone are cleared at the next start`() {
		store().add(entry("-O1"))
		val stray = File(folder.root, "-O9").apply { mkdirs() }
		File(stray, "0.wav").writeText("audio")
		val store = store()
		assertFalse(stray.exists())
		assertEquals(1, store.entries.value.size)
	}

	@Test fun `what has grown old is gone at the next start`() {
		store().add(entry("-O1"))
		now += 15L * 24 * 60 * 60 * 1000
		assertEquals(emptyList<ListenEntry>(), store().entries.value)
	}

	@Test fun `a damaged list starts anew`() {
		store().add(entry("-O1"))
		File(folder.root, "list.json").writeText("{")
		assertEquals(emptyList<ListenEntry>(), store().entries.value)
	}
}
