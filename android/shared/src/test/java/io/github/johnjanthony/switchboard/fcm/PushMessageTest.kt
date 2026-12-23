package io.github.johnjanthony.switchboard.fcm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushMessageTest {

	private fun push(body: String, type: String = "notify", format: String = "plain", cut: Boolean = false, spoken: String? = null, suggestions: List<String> = emptyList()) =
		PushMessage("c1", "-O1", type = type, sender = "A", body = body, format = format, cut = cut, spoken = spoken, suggestions = suggestions)

	// -- the payload

	@Test fun `a push is read whole`() {
		val data = mapOf(
			"conv_id" to "c1", "sb_message_type" to "question", "message_id" to "-O1", "request_id" to "ab12",
			"title" to "Question from A", "body" to "Deploy?", "sender" to "A", "conversation_title" to "Usage page",
			"session_id" to "sid-1", "format" to "markdown", "cut" to "1", "spoken" to "Say it", "suggestions" to "[\"Yes\", \"No\"]",
			"filename" to "design.md",
		)
		assertEquals(
			PushMessage(
				"c1", "-O1", "question", "A", "Usage page", "Question from A", "Deploy?", "markdown", true, "Say it",
				listOf("Yes", "No"), "ab12", "sid-1", "design.md",
			),
			parsePush(data),
		)
	}

	@Test fun `an older server's push still has a sender`() {
		val old = mapOf("conv_id" to "c1", "sb_message_type" to "question", "message_id" to "-O1", "title" to "Question from Claude Win", "body" to "b")
		val push = parsePush(old)!!
		assertEquals("Claude Win", push.sender)
		assertEquals("plain", push.format)
		assertNull(push.sessionId)
		assertFalse(push.cut)
		assertEquals("B", parsePush(old + ("title" to "Update from B"))!!.sender)
		assertEquals("Switchboard", parsePush(old - "title")!!.sender)
	}

	@Test fun `a push that is no message is refused`() {
		val whole = mapOf("conv_id" to "c1", "message_id" to "-O1", "body" to "b")
		assertEquals("notify", parsePush(whole)!!.type)
		for (key in whole.keys) assertNull(key, parsePush(whole - key))
		assertNull(parsePush(whole + ("sb_message_type" to "dismiss")))
	}

	@Test fun `suggestions that cannot be read are left out`() {
		val push = parsePush(mapOf("conv_id" to "c1", "message_id" to "-O1", "body" to "b", "suggestions" to "[oops"))!!
		assertEquals(emptyList<String>(), push.suggestions)
	}

	// -- what the car reads

	private val sentence = "This sentence has exactly fifty characters in it.. " // 50 and a space

	@Test fun `a message of 800 characters is read whole`() {
		val body = "a".repeat(800)
		assertEquals(body, notificationText(push(body), inCar = true))
	}

	@Test fun `a longer one is read to the end of a sentence and says so`() {
		val body = sentence.repeat(16) + "x"
		assertTrue(body.length > 800)
		assertEquals(sentence.repeat(5).trim() + " The full message is on your phone.", notificationText(push(body), inCar = true))
	}

	@Test fun `a sentence that ends on the last character read is kept`() {
		val body = "b".repeat(299) + ". " + "c".repeat(600)
		assertEquals("b".repeat(299) + ". The full message is on your phone.", notificationText(push(body), inCar = true))
	}

	@Test fun `a point inside a number is no sentence end`() {
		val body = "word ".repeat(40) + "v1.2 " + "word ".repeat(200)
		val text = notificationText(push(body), inCar = true)
		assertEquals(body.substring(0, 299).trim() + "... The full message is on your phone.", text)
	}

	@Test fun `with no space to cut at it is cut at 300`() {
		assertEquals("a".repeat(300) + "... The full message is on your phone.", notificationText(push("a".repeat(801)), inCar = true))
	}

	@Test fun `a message the server cut is always long`() {
		assertEquals("Short. The full message is in the list.", notificationText(push("Short. And then", cut = true), inCar = true, restIsIn = "in the list"))
	}

	@Test fun `it is measured as it is read, not as it is written`() {
		val body = "See [the page](https://example.com/" + "x".repeat(900) + ")."
		assertEquals("See the page.", notificationText(push(body, format = "markdown"), inCar = true))
	}

	@Test fun `code and tables are announced in the car and shown on the phone`() {
		val body = "Run:\n\n```\nls\n```"
		assertEquals("Run:\nCode block, 1 line, not read.", notificationText(push(body, format = "markdown"), inCar = true))
		assertEquals("Run:\nls", notificationText(push(body, format = "markdown"), inCar = false))
	}

	@Test fun `suggested answers follow a question`() {
		fun said(vararg s: String) = notificationText(push("Deploy?", type = "question", suggestions = s.toList()), inCar = true)
		assertEquals("Deploy?\nSuggested answers: Yes, No, or Later.", said("Yes", "No", "Later"))
		assertEquals("Deploy?\nSuggested answers: Yes or No.", said("Yes", "No."))
		assertEquals("Deploy?\nSuggested answer: Yes.", said("Yes"))
		assertEquals("Deploy?", said())
		assertEquals("Hi", notificationText(push("Hi", suggestions = listOf("Yes")), inCar = true))
	}

	@Test fun `a permission request is read as the server wrote it`() {
		val push = push("**Approve**", type = "question", format = "markdown", spoken = "Wants to run a command.", suggestions = listOf("Allow", "Deny"))
		assertEquals("Wants to run a command.", notificationText(push, inCar = true))
		assertEquals("Approve", notificationText(push, inCar = false))
	}

	@Test fun `on the phone nothing is shortened and a cut shows`() {
		val body = sentence.repeat(18).trim()
		assertEquals(body, notificationText(push(body), inCar = false))
		assertEquals("half a mess...\n(This is not the whole message.)", notificationText(push("half a mess", cut = true), inCar = false))
	}

	@Test fun `a cut permission request says so in words, since a car may read it later`() {
		val push = push("rm -rf bui", type = "question", spoken = "Wants to run a command.", cut = true)
		assertEquals("rm -rf bui...\n(This is not the whole request.)", notificationText(push, inCar = false))
	}

	@Test fun `a message that is only markup is shown as it came`() {
		assertEquals("<!-- x -->", notificationText(push("<!-- x -->", format = "markdown"), inCar = true))
	}
}
