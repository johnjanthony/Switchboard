package io.github.johnjanthony.switchboard.reply

import io.github.johnjanthony.switchboard.fcm.PushMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertNull
import org.junit.Test

class ReplyPolicyTest {

	private val question = ReplyTo("c1", "-O1", "question", "ab12", "sid-1", "Claude Win", null)
	private val document = ReplyTo("c1", "-O2", "document", null, "sid-1", "Claude Win", "Usage page design")
	private val ending = "More may follow. Keep any answer to a few plain spoken sentences."

	@Test fun `a push gives what its reply answers`() {
		val push = PushMessage("c1", "-O2", type = "document", sender = "Claude Win", body = "b", sessionId = "sid-1", filename = "2026-12-23-usage-page-design.md")
		assertEquals(document, replyTo(push))
		assertEquals(question, replyTo(PushMessage("c1", "-O1", type = "question", sender = "Claude Win", body = "b", requestId = "ab12", sessionId = "sid-1")))
	}

	@Test fun `the note says how and about what it was said`() {
		assertEquals("Dictated in the car. $ending", replyNote(question, inCar = true))
		assertEquals("Dictated in the car while listening to \"Usage page design\", section \"Goals\". $ending", replyNote(document, inCar = true, section = "Goals"))
		assertEquals("Dictated in the car while listening to \"Usage page design\". $ending", replyNote(document, inCar = true))
		assertEquals("About the document \"Usage page design\".", replyNote(document, inCar = false))
		assertNull(replyNote(question, inCar = false))
	}

	@Test fun `a permission reply never carries a note`() {
		val approval = question.copy(requestId = "apr-0123")
		assertNull(replyNote(approval, inCar = true))
		assertNull(replyNote(approval.copy(document = "x"), inCar = false))
	}

	@Test fun `the command has the shape the server reads`() {
		assertEquals(
			mapOf(
				"conversation_id" to "c1", "text" to "I think so", "issued_at" to "2026-12-23T14:05:00Z", "via" to "notification", "note" to "n",
				"reply_to" to mapOf("message_id" to "-O1", "type" to "question", "request_id" to "ab12", "session_id" to "sid-1", "sender" to "Claude Win"),
			),
			replyCommand(question, "I think so", "2026-12-23T14:05:00Z", "n"),
		)
		val bare = replyCommand(question.copy(requestId = null, sessionId = null), "x", "t", null)
		assertEquals(setOf("conversation_id", "text", "issued_at", "via", "reply_to"), bare.keys)
		assertEquals(mapOf("message_id" to "-O1", "type" to "question", "sender" to "Claude Win"), bare["reply_to"])
	}

	@Test fun `John is told what became of a reply unless it was delivered`() {
		fun told(state: String) = replyNotice(state, "Claude Win", "try the other one")
		assertNull(told("delivered"))
		assertEquals("Claude Win is not running. Your thought is saved, and it will get it if you resume the session. You said: try the other one", told("held"))
		assertEquals("That permission request was already over, so this changed nothing. You said: try the other one", told("ended"))
		assertEquals("You had already answered that permission request, so this was not passed on. You said: try the other one", told("answered"))
		assertEquals("That was not a clear yes, so the permission request is still open. Say allow or deny. You said: try the other one", told("unclear"))
		assertEquals("Your reply to Claude Win could not be delivered. You said: try the other one", told("failed"))
		assertEquals("Your reply to Claude Win has not reached Switchboard yet. It will keep trying for a day. You said: try the other one", told("late"))
		assertEquals("Your reply to Claude Win did not get through within a day, so it was dropped. You said: try the other one", told("expired"))
		assertEquals(told("failed"), told("something new"))
	}

	@Test fun `an offer that a question overtook was not sent, and the question stays`() {
		assertEquals("A has a question open for you, so this was not sent. Answer that question in its own message: a reply here would close it. You said: Merge it", replyNotice("overtaken", "A", "Merge it"))
		assertFalse(endsQuestion("overtaken"))
	}

	@Test fun `a question stays open until its answer has counted`() {
		for (state in listOf("delivered", "held", "answered", "ended")) assertTrue(state, endsQuestion(state))
		for (state in listOf("unclear", "failed", "late", "expired")) assertFalse(state, endsQuestion(state))
	}
}
