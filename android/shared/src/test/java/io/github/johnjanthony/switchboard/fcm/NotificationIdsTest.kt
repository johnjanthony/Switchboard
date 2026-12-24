package io.github.johnjanthony.switchboard.fcm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotificationIdsTest {
	@Test
	fun `same message id yields the same notification id across calls`() {
		assertEquals(notificationIdFor("-OQabc123", "body"), notificationIdFor("-OQabc123", "other body"))
	}

	@Test
	fun `distinct message ids yield distinct notification ids`() {
		assertNotEquals(notificationIdFor("-OQabc123", "b"), notificationIdFor("-OQabc124", "b"))
	}

	@Test
	fun `null message id falls back to the fallback text deterministically`() {
		assertEquals(notificationIdFor(null, "same body"), notificationIdFor(null, "same body"))
		assertNotEquals(notificationIdFor(null, "body one"), notificationIdFor(null, "body two"))
	}

	@Test
	fun `a dismiss names the question it clears`() {
		val data = mapOf("sb_message_type" to "dismiss", "message_id" to "-OQabc123", "conv_id" to "conv-1")
		assertEquals("-OQabc123", dismissedMessageId(data))
	}

	@Test
	fun `a question payload is not a dismiss`() {
		val data = mapOf("sb_message_type" to "question", "message_id" to "-OQabc123", "body" to "Deploy?")
		assertNull(dismissedMessageId(data))
	}

	@Test
	fun `in the car every message is loud enough to be announced`() {
		assertEquals("switchboard_questions", channelFor("question", inCar = true))
		for (type in listOf("notify", "document", "agent_msg")) assertEquals("switchboard_car", channelFor(type, inCar = true))
		assertEquals("switchboard_questions", channelFor("question", inCar = false))
		assertEquals("switchboard_documents", channelFor("document", inCar = false))
		assertEquals("switchboard_updates", channelFor("notify", inCar = false))
	}

	@Test
	fun `a dismiss without a message id cancels nothing`() {
		assertNull(dismissedMessageId(mapOf("sb_message_type" to "dismiss", "conv_id" to "conv-1")))
	}

	@Test fun `a quiet change is not announced in the car`() {
		// Android Auto announces what comes in at high importance, whatever else the notification says.
		assertEquals(BaseSwitchboardMessagingService.CHANNEL_UPDATES, channelFor("question", inCar = true, quiet = true))
		assertEquals(BaseSwitchboardMessagingService.CHANNEL_UPDATES, channelFor("notify", inCar = true, quiet = true))
		assertEquals("on the phone it stays where it was", BaseSwitchboardMessagingService.CHANNEL_QUESTIONS, channelFor("question", inCar = false, quiet = true))
		assertEquals(BaseSwitchboardMessagingService.CHANNEL_CAR, channelFor("notify", inCar = true, quiet = false))
	}
}
