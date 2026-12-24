package io.github.johnjanthony.switchboard.fcm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class WaitingMessagesTest {
	@get:Rule val folder = TemporaryFolder()
	private var now = 1_000L

	private fun store() = WaitingMessages(File(folder.root, "waiting.json"), now = { now++ }, log = {})
	private fun push(id: String, conv: String = "c1", sender: String = "Claude Win") = PushMessage(conv, id, sender = sender, body = "b", suggestions = listOf("Yes"))
	private val group = "group:c1/Claude Win"
	private fun WaitingMessages.ids(group: String) = of(group).map { it.push.messageId }

	@Test fun `messages wait in order for the next process`() {
		store().apply { add(push("-1")); add(push("-2")); add(push("-3", sender = "Other")) }
		assertEquals(listOf(Waiting(push("-1"), 1_000L), Waiting(push("-2"), 1_002L)).map { it.push }, store().of(group).map { it.push })
		assertEquals(listOf("-3"), store().ids("group:c1/Other"))
	}

	@Test fun `one that is asked again comes last and is unheard`() {
		val store = store()
		store.add(push("-1").copy(type = "question", requestId = "r"))
		store.add(push("-2"))
		store.heard(group, "-2")
		store.add(push("-1").copy(type = "question", requestId = "r"))
		assertEquals(listOf("-1"), store.ids(group))
		assertFalse(store.of(group).single().heard)
	}

	@Test fun `one that ended names its group`() {
		val store = store()
		store.add(push("-1"))
		store.add(push("-2"))
		assertEquals(group, store.remove("-1"))
		assertNull(store.remove("-1"))
		assertEquals(listOf("-2"), store.ids(group))
	}

	@Test fun `clearing one group leaves the others`() {
		val store = store()
		store.add(push("-1"))
		store.add(push("-2", sender = "Other"))
		store.clear(group, "-1")
		assertEquals(emptyList<String>(), store.ids(group))
		assertTrue(store.hasAny("c1"))
		store.clear("group:c1/Other", "-2")
		assertFalse(store.hasAny("c1"))
	}

	@Test fun `opening a conversation clears all its groups`() {
		val store = store()
		store.add(push("-1"))
		store.add(push("-2", sender = "Other"))
		store.add(push("-3", conv = "c2"))
		assertEquals(setOf(group, "group:c1/Other"), store.clearConversation("c1").toSet())
		assertFalse(store.hasAny("c1"))
		assertTrue(store.hasAny("c2"))
		assertEquals(emptyList<String>(), store.clearConversation("c1"))
	}

	@Test fun `after 14 days it is let go`() {
		store().add(push("-1"))
		now += 14L * 24 * 60 * 60 * 1000 + 10
		assertEquals(emptyList<String>(), store().ids(group))
	}
}
