package io.github.johnjanthony.switchboard.fcm

/**
 * Notification id derived from the FCM message_id (the RTDB push key - present
 * on every push and globally unique). A process-lifetime counter resets after
 * the routine kill of the FCM service process, so a new question would reuse
 * id 1 and REPLACE a still-unread question in the tray - in away mode that
 * loses a pending question's only visible signal. String.hashCode is stable
 * across processes; 32-bit collisions are negligible at phone scale.
 */
fun notificationIdFor(messageId: String?, fallback: String): Int =
	(messageId ?: fallback).hashCode()

/**
 * The message whose notification an FCM data payload clears. When a question ends, by
 * any path, the server sends sb_message_type "dismiss" with the question card's
 * message_id, the id the question's notification was posted under. Null for any
 * other payload, and for a dismiss without a message_id.
 */
fun dismissedMessageId(data: Map<String, String>): String? =
	if (data["sb_message_type"] == "dismiss") data["message_id"] else null

/**
 * The channel, and so how loudly, a conversation message is posted. A [quiet] change is no news.
 * In the car it goes to a channel of default importance, since Android Auto announces whatever
 * comes in at a higher one, and lists the rest.
 */
fun channelFor(type: String, inCar: Boolean, quiet: Boolean = false): String = when {
	inCar && quiet -> BaseSwitchboardMessagingService.CHANNEL_UPDATES
	type == "question" -> BaseSwitchboardMessagingService.CHANNEL_QUESTIONS
	inCar -> BaseSwitchboardMessagingService.CHANNEL_CAR
	type == "document" -> BaseSwitchboardMessagingService.CHANNEL_DOCUMENTS
	else -> BaseSwitchboardMessagingService.CHANNEL_UPDATES
}
