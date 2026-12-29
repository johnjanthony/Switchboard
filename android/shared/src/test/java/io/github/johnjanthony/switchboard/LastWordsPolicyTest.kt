package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.reply.ReplyTo
import io.github.johnjanthony.switchboard.reply.replyCommand
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LastWordsPolicyTest {
	private val rec = RegistrySession(cliSessionId = "S1", state = "idle", name = "RGO-189", cwd = "C:/Work/rpdm")

	@Test fun `the node as the server writes it`() = assertEquals(
		LastWords("Shall I push?", failed = false, cut = true, saidAt = "2026-12-29T15:00:00+00:00"),
		lastWordsOf(mapOf("text" to "Shall I push?", "failed" to false, "cut" to true, "said_at" to "2026-12-29T15:00:00+00:00")),
	)

	@Test fun `a node without words is none`() {
		assertNull(lastWordsOf(null))
		assertNull(lastWordsOf(mapOf("text" to 3)))
		assertNull(lastWordsOf(mapOf("text" to " ")))
	}

	@Test fun `a session that has reported nothing has no line`() {
		assertNull(lastLineOf(rec))
		assertNull(lastLineOf(rec.copy(lastLine = " ")))
		assertEquals("Shall I push?", lastLineOf(rec.copy(lastLine = "Shall I push?")))
	}

	@Test fun `a reply names the session, with its conversation or without`() {
		assertEquals(ReplyTo("", "last-S1", "last", null, "S1", "RGO-189", null), sessionReplyTo(rec))
		// The server looks for a successor under the agent's own name.
		assertEquals(ReplyTo("conv-1", "last-S1", "last", null, "S1", "Claude Win", null), sessionReplyTo(rec.copy(conversationId = "conv-1", sender = "Claude Win")))
		val command = replyCommand(sessionReplyTo(rec), "Yes", "2026-12-29T15:00:00Z", null)
		assertEquals("", command["conversation_id"])
		assertEquals(mapOf("message_id" to "last-S1", "type" to "last", "session_id" to "S1", "sender" to "RGO-189"), command["reply_to"])
	}

	@Test fun `he is told when the session gets it`() {
		assertEquals("Idle. Your reply starts its next turn.", replyHint(rec))
		assertEquals("Working. It gets your reply during its turn.", replyHint(rec.copy(state = "active")))
		for (state in listOf("ended", "lost")) assertEquals("Not running. It gets your reply when you resume it.", replyHint(rec.copy(state = state)))
		assertEquals("It has a question open, and your reply goes to it instead of an answer.", replyHint(rec.copy(state = "awaiting_human")))
		assertTrue(replyHint(rec.copy(state = "active", waitingFor = "permission prompt")).startsWith("Waiting at its terminal"))
		assertTrue(replyHint(rec.copy(state = "active", awaitingApproval = true)).startsWith("Waiting at its terminal"))
	}

	@Test fun `a badge counts to nine`() = assertEquals(listOf(null, "1", "9", "9+"), listOf(0, 1, 9, 10).map(::countLabel))
}
