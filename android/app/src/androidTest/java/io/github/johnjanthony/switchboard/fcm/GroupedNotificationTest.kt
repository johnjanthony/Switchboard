package io.github.johnjanthony.switchboard.fcm

import android.app.Notification
import android.app.NotificationManager
import android.app.RemoteInput
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.os.bundleOf
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.WorkManager
import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.ValueEventListener
import io.github.johnjanthony.switchboard.reply.OpenQuestions
import io.github.johnjanthony.switchboard.reply.ReplyOutbox
import io.github.johnjanthony.switchboard.reply.ACTION_REPLY
import io.github.johnjanthony.switchboard.reply.ReplyTo
import io.github.johnjanthony.switchboard.reply.ReplyWorker
import io.github.johnjanthony.switchboard.reply.replyIntent
import io.github.johnjanthony.switchboard.reply.replyTo
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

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

	/** Android holds updates back that come too fast, and the app then tries again. */
	private fun waitUntil(what: String, met: () -> Boolean) {
		val until = SystemClock.elapsedRealtime() + 16_000
		while (!met()) if (SystemClock.elapsedRealtime() > until) throw AssertionError("Never came: $what. Shown: ${texts(group())}")
	}

	private fun assertShows(expected: List<String>, sender: String = "Tester") = waitUntil("$expected") { texts(group(sender)) == expected }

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
		assertShows(listOf("Text 1", "Text 2", "Text 3"))
		assertShows(listOf("Text 4"), "Other")
	}

	@Test fun onceHeardOnlyTheOpenQuestionStays() {
		send("1"); send("2", "question"); send("3")
		markRead(group()!!)
		assertShows(listOf("Text 2"))
		send("5")
		assertShows(listOf("Text 2", "Text 5"))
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
		assertShows(listOf("Text 3"))
	}

	@Test fun aQuestionThatEndsLeavesTheRest() {
		send("1"); send("2", "question")
		MessageNotifier.ended(context, push("2").messageId)
		assertShows(listOf("Text 1"))
		MessageNotifier.ended(context, push("1").messageId)
		assertNull(group())
	}

	@Test fun aPermissionRequestAndANoticeStandAlone() {
		send("1")
		val request = push("2", "question").copy(requestId = "apr-1", spoken = "Wants to run a command.")
		alone += request.messageId
		MessageNotifier.post(context, request)
		assertShows(listOf("Text 1"))
		assertEquals(listOf("Text 2"), texts(shown(request.messageId)))
		MessageNotifier.postNotice(context, conv, ReplyTo(conv, "x", "notify", null, null, "Tester", null), "It did not get through.")
		assertShows(listOf("Text 1"))
		assertNotNull(shown("notice-$conv"))
		MessageNotifier.cancelNotice(context, conv)
		MessageNotifier.ended(context, request.messageId)
		assertNull(shown(request.messageId))
	}

	/** Whether the app puts [key] in the queue the server reads, now or in the next seconds. */
	private fun isSent(key: String): Boolean {
		val sent = CountDownLatch(1)
		val entry = FirebaseDatabase.getInstance().getReference("message_commands/$key")
		val listener = entry.addValueEventListener(object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) { if (snapshot.exists()) sent.countDown() }
			override fun onCancelled(error: DatabaseError) = throw error.toException()
		})
		return sent.await(5, TimeUnit.SECONDS).also { entry.removeEventListener(listener) }
	}

	/** Offline, so that nothing leaves the device before the test has taken the reply out again. */
	@Test fun aReplyAnswersTheMessageThatWasLastWhenHeAnswered() {
		val key: String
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
			key = reply.key
			outbox.remove(key)
			assertEquals(push("2").messageId, reply.to.messageId)
			assertEquals("my answer", reply.text)
			// The earlier question may still be open, and the new one waits.
			assertShows(listOf("Text 1", "Text 3"))
		} finally {
			// The worker holds the reply by now, and would send it once the database is back.
			WorkManager.getInstance(context).cancelAllWorkByTag(ReplyWorker::class.java.name).result.get()
			FirebaseDatabase.getInstance().purgeOutstandingWrites()
			FirebaseDatabase.getInstance().goOnline()
		}
		assertFalse("The test's reply went to the real server", isSent(key))
	}

	@Test fun theRepliesAMessageOffersAreTheChoicesOfItsReply() {
		fun choices() = group()!!.actions.single().remoteInputs.single().choices?.map { it.toString() }
		send("1")
		assertNull(choices())
		MessageNotifier.post(context, push("2").copy(suggestions = listOf("Merge it", "Leave it")))
		assertShows(listOf("Text 1", "Text 2"))
		assertEquals(listOf("Merge it", "Leave it"), choices())
		send("3")
		assertShows(listOf("Text 1", "Text 2", "Text 3"))
		assertNull(choices())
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
		assertShows(listOf("Text 3"))
	}

	@Test fun aSwipeDoesNotTakeWhatCameAfterIt() {
		send("1")
		val swiped = group()!!
		send("2")
		swipe(swiped)
		assertShows(listOf("Text 2"))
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

	/** Android refuses updates of a notification that come too fast, and says nothing. */
	@Test fun afterABurstTheNewestMessageShows() {
		for (i in 1..40) send("b$i")
		waitUntil("the last of them") { texts(group())?.last() == "Text b40" }
	}

	/** Android moves a reply that is being typed to the updated notification if the intents are alike. */
	@Test fun aReplyToOneMessageIsNotAlikeOneToAnother() {
		val intents = listOf("1", "2").map { replyIntent(context, ACTION_REPLY, replyTo(push(it)), groupOf(conv, "Tester")) }
		assertFalse(intents[0].filterEquals(intents[1]))
	}

	@Test fun whenTheCarIsConnectedAGroupIsCutToWhatItReads() {
		try {
			for (i in 1..5) MessageNotifier.post(context, push("$i").copy(body = "$i" + " word".repeat(140)))
			waitUntil("all five") { texts(group())?.size == 5 }
			setCar(true)
			waitUntil("the car's version") { texts(group())?.first() == "3 earlier messages are in the app." }
		} finally {
			setCar(false)
		}
		waitUntil("all five again") { texts(group())?.size == 5 }
	}

	private fun setCar(connected: Boolean) {
		val values = ContentValues().apply { put("CarConnectionState", if (connected) 2 else 0) }
		context.contentResolver.update(Uri.parse("content://androidx.car.app.connection"), values, null, null)
	}

	@Test fun whatNoLongerShowsDoesNotComeBackWhenAnotherMessageEnds() {
		send("1"); send("2", "question")
		MessageNotifier.cancel(context, groupOf(conv, "Tester"))
		waitUntil("it to go") { group() == null }
		MessageNotifier.ended(context, push("2").messageId)
		assertNull(group())
	}

	@Test fun anAnsweredNotificationThatStayedGoesWithItsConversation() {
		send("1")
		WaitingMessages.of(context).clear(groupOf(conv, "Tester"), push("1").messageId)
		MessageNotifier.clearConversation(context, conv)
		assertNull(group())
	}

	/** Offline, where every question the phone knows of is asked again. */
	@Test fun openQuestionsComeBackWhenACarIsConnected() {
		FirebaseDatabase.getInstance().goOffline()
		try {
			OpenQuestions.of(context).add(push("1", "question"))
			assertNull(group())
			setCar(true)
			waitUntil("the question") { texts(group()) == listOf("Text 1") }
		} finally {
			OpenQuestions.of(context).remove(push("1").messageId)
			setCar(false)
			FirebaseDatabase.getInstance().goOnline()
		}
	}
}
