package io.github.johnjanthony.switchboard.reply

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ReplyOutboxTest {

	@get:Rule val folder = TemporaryFolder()
	private lateinit var file: File
	private val logged = mutableListOf<String>()

	private fun outbox() = ReplyOutbox(file) { logged.add(it) }
	private fun reply(key: String, text: String = "hi") =
		OutboxReply(key, ReplyTo("c1", "-O1", "question", "ab12", "sid-1", "Claude \"Win\"", "Usage page"), text, "a note", 5L)

	@Before fun setUp() { file = File(folder.root, "replies.json") }

	@Test fun `an outbox that was never used is empty`() {
		assertEquals(emptyList<OutboxReply>(), outbox().all())
		assertEquals(emptyList<String>(), logged)
	}

	@Test fun `replies are kept whole and in order, also by the next process`() {
		val bare = OutboxReply("-K2", ReplyTo("c1", "-O2", "notify", null, null, "B", null), "two\nlines", null, 6L, toldLate = true, shownId = "notice--K1")
		outbox().add(reply("-K1"))
		outbox().add(bare)
		assertEquals(listOf(reply("-K1"), bare), outbox().all())
	}

	@Test fun `removing one leaves the others`() {
		for (key in listOf("-K1", "-K2", "-K3")) outbox().add(reply(key))
		outbox().remove("-K2")
		assertEquals(listOf("-K1", "-K3"), outbox().all().map { it.key })
	}

	@Test fun `an update changes one in its place, and none that is gone`() {
		for (key in listOf("-K1", "-K2")) outbox().add(reply(key))
		outbox().update(reply("-K1").copy(toldLate = true))
		outbox().update(reply("-K9"))
		assertEquals(listOf("-K1" to true, "-K2" to false), outbox().all().map { it.key to it.toldLate })
	}

	@Test fun `a damaged file is set aside, not emptied`() {
		file.writeText("[{\"key\": \"-K1\", \"te")
		assertEquals(emptyList<OutboxReply>(), outbox().all())
		val aside = folder.root.listFiles()!!.single { it.name.startsWith("replies.json.damaged") }
		assertEquals("[{\"key\": \"-K1\", \"te", aside.readText())
		assertTrue(logged.single().contains(aside.name))
		outbox().add(reply("-K2"))
		assertEquals(listOf("-K2"), outbox().all().map { it.key })
	}

	@Test fun `replies added at once are all kept`() {
		val threads = (1..8).map { n -> Thread { outbox().add(reply("-K$n")) }.apply { start() } }
		threads.forEach { it.join() }
		assertEquals((1..8).map { "-K$it" }.toSet(), outbox().all().map { it.key }.toSet())
	}
}
