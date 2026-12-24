package io.github.johnjanthony.switchboard.fcm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WaitingTest {
	private fun push(id: String, type: String = "notify", conv: String = "c1", sender: String = "Claude Win", requestId: String? = null) =
		PushMessage(conv, id, type = type, sender = sender, body = "text of $id", requestId = requestId)

	private fun waiting(id: String, type: String = "notify", heard: Boolean = false) =
		Waiting(push(id, type, requestId = if (type == "question") "r-$id" else null), id.last().code.toLong(), heard)

	private fun ids(all: List<Waiting>) = all.map { it.push.messageId + if (it.heard) " heard" else "" }

	private fun texts(all: List<Waiting>, inCar: Boolean, length: Int = 10) = linesFor(all, inCar) { it.messageId + "x".repeat(length - it.messageId.length) }.map { it.text }

	@Test fun `each agent has a group in each conversation`() {
		assertEquals("group:c1/Claude Win", groupOf(push("-1")))
		assertNotEquals(groupOf(push("-1")), groupOf(push("-1", conv = "c2")))
		assertNotEquals(groupOf(push("-1")), groupOf(push("-1", sender = "Claude Win 2")))
	}

	@Test fun `a permission request belongs to none`() {
		assertNull(groupOf(push("-1", "question", requestId = "apr-12")))
	}

	@Test fun `what he has heard goes, but an open question stays as heard`() {
		val all = listOf(waiting("-1"), waiting("-2", "question"), waiting("-3"))
		assertEquals(listOf("-2 heard"), ids(afterHearing(all, "-3")))
	}

	@Test fun `what came after he pressed play is still unheard`() {
		val all = listOf(waiting("-1"), waiting("-2", "question"), waiting("-3"))
		assertEquals(listOf("-2", "-3"), ids(afterHearing(all, "-1")))
		assertEquals(listOf("-3"), ids(afterClearing(all, "-2")))
	}

	@Test fun `news of a message that is no longer there changes nothing`() {
		val all = listOf(waiting("-1"), waiting("-2"))
		assertEquals(all, afterHearing(all, "-9"))
		assertEquals(all, afterClearing(all, "-9"))
	}

	@Test fun `clearing takes questions too`() {
		assertEquals(emptyList<String>(), ids(afterClearing(listOf(waiting("-1", "question"), waiting("-2")), "-2")))
	}

	@Test fun `the car does not read a question again with the next message`() {
		val all = listOf(waiting("-1", "question", heard = true), waiting("-2"))
		assertEquals(listOf("-2xxxxxxxx"), texts(all, inCar = true))
		assertEquals("the phone shows both", 2, texts(all, inCar = false).size)
		assertEquals("alone it can still be played", listOf("-1xxxxxxxx"), texts(all.take(1), inCar = true))
	}

	@Test fun `in the car the newest are read and the rest is counted`() {
		val all = listOf(waiting("-1"), waiting("-2"), waiting("-3"))
		val texts = texts(all, inCar = true, length = 800)
		assertEquals("1 earlier message is in the app.", texts[0])
		assertEquals(listOf("-2", "-3"), texts.drop(1).map { it.take(2) })
		assertEquals("2 earlier messages are in the app.", texts(all, inCar = true, length = 1000)[0])
		assertEquals("up to the limit all are read", 3, texts(all, inCar = true, length = 600).size)
	}

	@Test fun `the last message is there however long it is`() {
		assertEquals(1, texts(listOf(waiting("-1")), inCar = true, length = 5000).size)
	}

	@Test fun `on the phone the newest 25 show`() {
		val all = List(30) { Waiting(push("-m$it"), it.toLong()) }
		val lines = linesFor(all, inCar = false) { it.messageId }
		assertEquals(25, lines.size)
		assertEquals("-m29", lines.last().text)
	}

	@Test fun `an answer to a later message leaves an earlier question open`() {
		val all = listOf(waiting("-1"), waiting("-2", "question"), waiting("-3"), waiting("-4"))
		assertEquals(listOf("-2 heard", "-4"), ids(afterAnswer(all, "-3")))
		assertEquals("the answered question itself goes", listOf("-3", "-4"), ids(afterAnswer(all, "-2")))
		assertEquals(all, afterAnswer(all, "-9"))
	}

	@Test fun `a question that is left out is named`() {
		val all = listOf(waiting("-1", "question"), waiting("-2"), waiting("-3"))
		assertEquals("2 earlier messages are in the app, one of them a question.", texts(all, inCar = true, length = 1000)[0])
		assertEquals("1 earlier message is in the app, a question.", texts(all, inCar = true, length = 800)[0])
	}

	@Test fun `a swipe clears the unread mark unless something came after it`() {
		assertTrue(clearsUnread("-M2", mapOf("-M1" to "notify", "-M2" to "question")))
		assertFalse(clearsUnread("-M2", mapOf("-M2" to "question", "-M3" to "notify")))
		assertTrue("what he wrote himself, and what the server notes, count for nothing", clearsUnread("-M2", mapOf("-M3" to "human", "-M4" to "system")))
	}
}
