package io.github.johnjanthony.switchboard.fcm

import android.app.Notification
import android.app.NotificationManager
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.os.bundleOf
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.firebase.database.FirebaseDatabase
import io.github.johnjanthony.switchboard.reply.ReplyOutbox
import io.github.johnjanthony.switchboard.reply.ReplyTo
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

/** One notification per agent and conversation, on a real shade. Run with `am instrument` (see ListenServiceTest). */
@RunWith(AndroidJUnit4::class)
class GroupedNotificationTest {
	private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
	private val manager = context.getSystemService(NotificationManager::class.java)
	private val conv = "conv-test-${System.nanoTime()}"
	private val alone = mutableListOf<String>()

	private fun push(id: String, type: String = "notify", sender: String = "Tester", conversation: String = conv) =
		PushMessage(conversation, "$conversation$id", type = type, sender = sender, body = "Text $id", requestId = if (type == "question") "r$id" else null)

	private fun send(id: String, type: String = "notify", sender: String = "Tester") = MessageNotifier.post(context, push(id, type, sender))

	private fun shown(shownId: String): Notification? {
		SystemClock.sleep(400)
		return manager.activeNotifications.firstOrNull { it.id == notificationIdFor(shownId, shownId) && it.tag == null }?.notification
	}

	private fun group(sender: String = "Tester") = shown(groupOf(conv, sender))

	private fun texts(notification: Notification?) =
		notification?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it) }?.messages?.map { it.text.toString() }

	private fun markRead(notification: Notification) {
		NotificationCompat.getInvisibleActions(notification).single().actionIntent!!.send()
		SystemClock.sleep(800)
	}

	@After fun clear() {
		MessageNotifier.clearConversation(context, conv)
		alone.forEach { MessageNotifier.cancel(context, it) }
	}

	@Test fun messagesOfOneAgentAreOneNotification() {
		send("1"); send("2", "question"); send("3")
		send("4", sender = "Other")
		assertEquals(listOf("Text 1", "Text 2", "Text 3"), texts(group()))
		assertEquals(listOf("Text 4"), texts(group("Other")))
	}

	@Test fun onceHeardOnlyTheOpenQuestionStays() {
		send("1"); send("2", "question"); send("3")
		markRead(group()!!)
		assertEquals(listOf("Text 2"), texts(group()))
		send("5")
		assertEquals(listOf("Text 2", "Text 5"), texts(group()))
	}

	@Test fun onceHeardANotificationWithoutAQuestionGoes() {
		send("1"); send("2")
		markRead(group()!!)
		assertNull(group())
	}

	@Test fun whatArrivesWhileHeListensIsNotTakenForHeard() {
		send("1"); send("2")
		val playing = group()!!
		send("3")
		markRead(playing)
		assertEquals(listOf("Text 3"), texts(group()))
	}

	@Test fun aQuestionThatEndsLeavesTheRest() {
		send("1"); send("2", "question")
		MessageNotifier.ended(context, push("2").messageId)
		assertEquals(listOf("Text 1"), texts(group()))
		MessageNotifier.ended(context, push("1").messageId)
		assertNull(group())
	}

	@Test fun aPermissionRequestAndANoticeStandAlone() {
		send("1")
		val request = push("2", "question").copy(requestId = "apr-1", spoken = "Wants to run a command.")
		alone += request.messageId
		MessageNotifier.post(context, request)
		assertEquals(listOf("Text 1"), texts(group()))
		assertEquals(listOf("Text 2"), texts(shown(request.messageId)))
		MessageNotifier.postNotice(context, conv, ReplyTo(conv, "x", "notify", null, null, "Tester", null), "It did not get through.")
		assertEquals(listOf("Text 1"), texts(group()))
		assertNotNull(shown("notice-$conv"))
		MessageNotifier.cancelNotice(context, conv)
		MessageNotifier.ended(context, request.messageId)
		assertNull(shown(request.messageId))
	}

	/** Offline, so that nothing leaves the device before the test has taken the reply out again. */
	@Test fun aReplyAnswersTheMessageThatWasLastWhenHeAnswered() {
		FirebaseDatabase.getInstance().goOffline()
		try {
			send("1", "question"); send("2")
			val answering = group()!!
			send("3", "question")
			val action = answering.actions.single()
			val words = Intent().also { RemoteInput.addResultsToIntent(action.remoteInputs, it, bundleOf(MessageNotifier.REPLY_KEY to "my answer")) }
			action.actionIntent.send(context, 0, words)
			SystemClock.sleep(1000)
			val outbox = ReplyOutbox.of(context)
			val reply = outbox.all().single { it.to.convId == conv }
			outbox.remove(reply.key)
			assertEquals(push("2").messageId, reply.to.messageId)
			assertEquals("my answer", reply.text)
			assertEquals("the first question went with it, the new one waits", listOf("Text 3"), texts(group()))
		} finally {
			FirebaseDatabase.getInstance().goOnline()
		}
	}

	private fun swipe(notification: Notification) {
		notification.deleteIntent!!.send()
		SystemClock.sleep(800)
	}

	@Test fun aSwipeClearsQuestionsToo() {
		send("1", "question"); send("2")
		swipe(group()!!)
		assertNull(group())
		send("3")
		assertEquals(listOf("Text 3"), texts(group()))
	}

	@Test fun aSwipeDoesNotTakeWhatCameAfterIt() {
		send("1")
		val swiped = group()!!
		send("2")
		swipe(swiped)
		assertEquals(listOf("Text 2"), texts(group()))
	}

	@Test fun aSwipedPermissionRequestIsStillOpen() {
		val request = push("9", "question").copy(requestId = "apr-9")
		alone += request.messageId
		MessageNotifier.post(context, request)
		assertNull(shown(request.messageId)!!.deleteIntent)
	}

	@Test fun openingTheConversationTakesItsNotificationsDown() {
		send("1"); send("2", sender = "Other")
		MessageNotifier.clearConversation(context, conv)
		assertNull(group())
		assertNull(group("Other"))
	}
}
