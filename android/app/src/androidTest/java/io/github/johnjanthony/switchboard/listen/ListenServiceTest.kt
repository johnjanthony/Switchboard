package io.github.johnjanthony.switchboard.listen

import android.content.ComponentName
import android.app.Notification
import android.app.NotificationManager
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.support.v4.media.MediaBrowserCompat
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaControllerCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.session.MediaBrowser
import androidx.media3.session.SessionToken
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.johnjanthony.switchboard.fcm.PushMessage
import io.github.johnjanthony.switchboard.fcm.notificationIdFor
import io.github.johnjanthony.switchboard.reply.OpenQuestions
import io.github.johnjanthony.switchboard.reply.postOpenQuestions
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val DAY_MS = 24 * 60 * 60 * 1000L

/**
 * The player with the device's real voice, driven as Android Auto drives it. Needs an emulator:
 * it adds entries to the app's own list, which age out of it within the hour. Run it with
 * `am instrument`, not with Gradle's connected tests, which uninstall the app and its sign-in.
 */
@RunWith(AndroidJUnit4::class)
class ListenServiceTest {
	private val instrumentation = InstrumentationRegistry.getInstrumentation()
	private val context: Context = instrumentation.targetContext
	private val store = ListenStore.of(context)
	private lateinit var browser: MediaBrowser

	private val sentences = List(4) { "This is sentence number $it of the section, and it says nothing of note." }.joinToString(" ")
	private val short = "# Goals\n\nOne short line.\n\n# Testing\n\nAnother short line.\n\n# End\n\nThe last line."
	private val long = "# Goals\n\n${List(8) { sentences }.joinToString("\n\n")}\n\n# Testing\n\n$sentences"

	private fun <T> main(work: () -> T): T {
		var result: Result<T>? = null
		instrumentation.runOnMainSync { result = runCatching(work) }
		return checkNotNull(result).getOrThrow()
	}

	private fun waitFor(what: String, limitMs: Long = 10_000, met: () -> Boolean): Long {
		val startedAt = SystemClock.elapsedRealtime()
		while (!main(met)) {
			if (SystemClock.elapsedRealtime() - startedAt > limitMs) throw AssertionError("Not within $limitMs ms: $what. ${main { state() }}")
			SystemClock.sleep(20)
		}
		return SystemClock.elapsedRealtime() - startedAt
	}

	private fun state() = "${browser.currentMediaItem?.mediaId} \"${title()}\" at ${browser.currentPosition}, playing=${browser.isPlaying}, state=${browser.playbackState}, error=${browser.playerError?.message}"

	private fun title() = browser.mediaMetadata.title?.toString()

	private fun entry(text: String?, title: String = "Test document", state: TextState = TextState.WAITING): String {
		val id = "-Otest${System.nanoTime()}"
		store.add(ListenEntry(id, "conv-test", ListenKind.DOCUMENT, title, "Tester", null, "markdown", System.currentTimeMillis() - 14 * DAY_MS + 3_600_000, null, TextState.WAITING))
		if (text != null) store.setText(id, text)
		if (state == TextState.FAILED) store.fail(id)
		return id
	}

	private fun pick(id: String) = main {
		browser.setMediaItem(MediaItem.Builder().setMediaId(entryItemId(id)).build())
		browser.prepare()
		browser.play()
	}

	@Before fun connect() {
		val token = SessionToken(context, ComponentName(context, ListenService::class.java))
		browser = main { MediaBrowser.Builder(context, token).buildAsync() }.get(10, TimeUnit.SECONDS)
	}

	@After fun leave() {
		main {
			browser.stop()
			browser.clearMediaItems()
			browser.release()
		}
		setCar(connected = false)
	}

	/** See FakeCar. */
	private fun setCar(connected: Boolean) {
		val values = ContentValues().apply { put("CarConnectionState", if (connected) 2 else 0) }
		context.contentResolver.update(Uri.parse("content://androidx.car.app.connection"), values, null, null)
		SystemClock.sleep(500)
	}

	private fun shown(messageId: String): Notification? =
		context.getSystemService(NotificationManager::class.java).activeNotifications.firstOrNull { it.id == notificationIdFor(messageId, "") }?.notification

	private fun textOf(notification: Notification) =
		NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(notification)!!.messages.last().text.toString()

	@Test fun inTheCarADocumentCanBeAnsweredWhileItPlays() {
		setCar(connected = true)
		val id = entry(long, "Usage page")
		pick(id)
		waitFor("the message to answer") { shown(id) != null }
		val notification = shown(id)!!
		assertEquals("You are listening to Usage page. Reply to send a thought about it.", textOf(notification))
		assertEquals("switchboard_listening", notification.channelId)
		// The car marks a message as read once it has read it out. He may answer it after that.
		NotificationCompat.getInvisibleActions(notification).single().actionIntent!!.send()
		SystemClock.sleep(1000)
		assertNotNull("still there once read", shown(id))
		val manager = context.getSystemService(NotificationManager::class.java)
		manager.cancel(notificationIdFor(id, ""))
		main { browser.pause() }
		main { browser.play() }
		waitFor("playing") { browser.isPlaying }
		SystemClock.sleep(500)
		assertNull("once per drive", shown(id))
		setCar(connected = false)
		setCar(connected = true)
		main { browser.pause() }
		waitFor("a pause") { !browser.isPlaying }
		main { browser.play() }
		waitFor("the message again on the next drive") { shown(id) != null }
		manager.cancel(notificationIdFor(id, ""))
	}

	/** Android Auto speaks Android's older media interface, not Media3's. */
	@Test fun anOlderClientBrowsesPlaysSearchesAndReadsTheError() {
		val id = entry(short, "Okapi facts")
		val gone = entry(null, "Gone", TextState.FAILED)
		val connected = CountDownLatch(1)
		val old = main {
			lateinit var made: MediaBrowserCompat
			made = MediaBrowserCompat(context, ComponentName(context, ListenService::class.java), object : MediaBrowserCompat.ConnectionCallback() {
				override fun onConnected() = connected.countDown()
			}, null)
			made.also { it.connect() }
		}
		assertTrue(connected.await(10, TimeUnit.SECONDS))
		var lines = emptyList<String>()
		main {
			old.subscribe("documents", object : MediaBrowserCompat.SubscriptionCallback() {
				override fun onChildrenLoaded(parentId: String, children: MutableList<MediaBrowserCompat.MediaItem>) {
					lines = children.map { "${it.description.title}: ${it.description.subtitle}" }
				}
			})
		}
		waitFor("the list") { lines.any { it.startsWith("Okapi facts: Tester, 13 days ago, ") } }
		val controller = main { MediaControllerCompat(context, old.sessionToken) }
		main { controller.transportControls.playFromMediaId(entryItemId(gone), null) }
		waitFor("the error in words") { controller.playbackState?.errorMessage == "This document has not downloaded yet." }
		assertEquals(PlaybackStateCompat.STATE_ERROR, controller.playbackState?.state)
		main { controller.transportControls.playFromSearch("okapi", null) }
		waitFor("what he named") { controller.playbackState?.state == PlaybackStateCompat.STATE_PLAYING && title() == "Goals" }
		assertEquals(id, main { messageIdOf(browser.currentMediaItem!!.mediaId) })
		main { controller.transportControls.skipToNext() }
		waitFor("the next section") { controller.metadata?.getString(MediaMetadataCompat.METADATA_KEY_TITLE) == "Testing" }
		val late = "Late ${System.nanoTime()}"
		entry(null, late)
		waitFor("the list to follow") { lines.any { it.startsWith(late) } }
		main { old.disconnect() }
	}

	@Test fun aCarThatConnectsWhileItPlaysGetsTheMessageWithTheNextTrack() {
		val id = entry(short)
		pick(id)
		waitFor("playing") { browser.isPlaying }
		SystemClock.sleep(500)
		assertNull(shown(id))
		setCar(connected = true)
		waitFor("the message to answer") { shown(id) != null }
		context.getSystemService(NotificationManager::class.java).cancel(notificationIdFor(id, ""))
	}

	@Test fun onThePhoneNoMessageComesUp() {
		val id = entry(short)
		pick(id)
		waitFor("playing") { browser.isPlaying }
		SystemClock.sleep(500)
		assertNull(shown(id))
	}

	/** Needs a network and the app signed in. */
	@Test fun aQuestionTheServerNoLongerListsIsNotAskedAgain() {
		val questions = OpenQuestions.of(context)
		val id = "-Oquestion${System.nanoTime()}"
		questions.add(PushMessage("conv-test", id, type = "question", sender = "Tester", body = "Deploy?", requestId = "test"))
		runBlocking { postOpenQuestions(context) }
		assertNull(shown(id))
		// Its end is told by a push of its own, so the phone does not forget it on this evidence.
		assertTrue(questions.all().any { it.messageId == id })
		questions.remove(id)
	}

	@Test fun startsWithinThreeSecondsAndMovesBySection() {
		val id = entry(long)
		pick(id)
		val took = waitFor("playing") { browser.isPlaying }
		assertTrue("started after $took ms", took < 3000)
		assertTrue(main { title() }!!.startsWith("Goals (1 of "))
		main { browser.seekToNext() }
		waitFor("the next section") { title() == "Testing" && browser.isPlaying }
		assertTrue("there is no section after it", main { !browser.isCommandAvailable(Player.COMMAND_SEEK_TO_NEXT) })
		main { browser.seekToPrevious() }
		waitFor("the first part of the section before") { title()!!.startsWith("Goals (1 of ") && browser.isPlaying }
	}

	@Test fun readsOnFromTrackToTrackWithoutAGapAndStopsAtTheEnd() {
		val id = entry(short)
		pick(id)
		waitFor("playing") { browser.isPlaying }
		var last = SystemClock.elapsedRealtime()
		var gap = 0L
		waitFor("the end", 40_000) {
			val now = SystemClock.elapsedRealtime()
			if (browser.isPlaying) { gap = maxOf(gap, now - last); last = now }
			title() == "Goals" && !browser.playWhenReady
		}
		assertTrue("silent for $gap ms between tracks", gap < 500)
		waitFor("it to start over next time") { store.entries.value.first { it.messageId == id }.track == 0 }
		assertEquals("End", store.section(id))
		main { browser.prepare(); browser.play() }
		waitFor("it to start over") { title() == "Goals" && browser.isPlaying }
	}

	@Test fun goesOnWhereHeStopped() {
		val first = entry(long, "First")
		val second = entry(short, "Second")
		pick(first)
		waitFor("playing") { browser.isPlaying }
		main { browser.seekToNext() }
		waitFor("some way into the section") { title() == "Testing" && browser.currentPosition > 1500 }
		pick(second)
		waitFor("the other document") { title() == "Goals" && browser.isPlaying }
		pick(first)
		waitFor("the place he left") { title() == "Testing" && browser.isPlaying }
		assertTrue(main { state() }, main { browser.currentPosition } > 1000)
		assertEquals("Testing", store.section(first))
	}

	@Test fun playWithNothingLoadedGoesOnWithTheLastDocument() {
		val id = entry(short)
		pick(id)
		waitFor("playing") { browser.isPlaying && browser.currentPosition > 300 }
		main { browser.pause() }
		waitFor("the place to be stored") { store.entries.value.first { it.messageId == id }.playedAtMs > 0 }
		main { browser.stop(); browser.clearMediaItems() }
		waitFor("nothing loaded") { browser.mediaItemCount == 0 }
		main { browser.play() }
		waitFor("the document again") { browser.isPlaying && messageIdOf(browser.currentMediaItem!!.mediaId) == id }
	}

	@Test fun saysWhyItCannotPlay() {
		fun errorFor(id: String): String? {
			pick(id)
			waitFor("an error") { browser.playerError != null }
			return main { browser.playerError?.message }
		}
		val failed = entry(null, state = TextState.FAILED)
		assertEquals("a pick tries it again", "This document has not downloaded yet.", errorFor(failed))
		store.fail(failed)
		waitFor("that it failed again") { browser.playerError?.message == "This document could not be downloaded." }
		assertEquals("There is nothing to read in this document.", errorFor(entry("")))
		main {
			browser.setMediaItem(MediaItem.Builder().setRequestMetadata(MediaItem.RequestMetadata.Builder().setSearchQuery("giraffe crossing").build()).build())
			browser.prepare()
		}
		waitFor("the search to fail") { browser.playerError?.message == "Nothing here matches \"giraffe crossing\"." }
	}

	@Test fun playsADocumentWhoseTextArrivesJustAfterItWasPicked() {
		val id = entry(null)
		pick(id)
		waitFor("the news") { browser.playerError?.message == "This document has not downloaded yet." }
		store.setText(id, short)
		waitFor("the document") { title() == "Goals" && browser.isPlaying }
		assertNull(main { browser.playerError })
	}

	@Test fun listsWhatThereIsAndPlaysItByName() {
		val id = entry(short, "Zebra stripes")
		val root = main { browser.getLibraryRoot(null) }.get(5, TimeUnit.SECONDS).value!!
		val tabs = main { browser.getChildren(root.mediaId, 0, Int.MAX_VALUE, null) }.get(5, TimeUnit.SECONDS).value!!
		assertEquals(listOf("Documents", "Messages"), tabs.map { it.mediaMetadata.title.toString() })
		val documents = main { browser.getChildren(tabs[0].mediaId, 0, Int.MAX_VALUE, null) }.get(5, TimeUnit.SECONDS).value!!
		assertTrue(documents.any { it.mediaId == entryItemId(id) && it.mediaMetadata.subtitle!!.startsWith("Tester, 13 days ago, less than a minute") })
		main {
			browser.setMediaItem(MediaItem.Builder().setRequestMetadata(MediaItem.RequestMetadata.Builder().setSearchQuery("the zebra stripes").build()).build(), C.TIME_UNSET)
			browser.prepare()
			browser.play()
		}
		waitFor("it to play") { browser.isPlaying && messageIdOf(browser.currentMediaItem!!.mediaId) == id }
	}
}
