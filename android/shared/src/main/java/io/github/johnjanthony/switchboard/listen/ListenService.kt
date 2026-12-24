package io.github.johnjanthony.switchboard.listen

import android.app.PendingIntent
import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy.LoadErrorInfo
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSession.ControllerInfo
import androidx.media3.session.MediaSession.MediaItemsWithStartPosition
import androidx.media3.session.SessionError
import androidx.work.ExistingWorkPolicy
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import io.github.johnjanthony.switchboard.reply.DRIVE
import io.github.johnjanthony.switchboard.reply.isCarConnected
import io.github.johnjanthony.switchboard.reply.postOpenQuestions
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

private const val TAG = "Switchboard"
private const val SAVE_EVERY_MS = 10_000L

// Text that arrives this soon after he picked it is still what he wants to hear.
private const val PATIENCE_MS = 20_000L

// Android Auto, Google's assistants, which ask for what he names, and his watch's controls. Android
// itself, and any app he lets control media, counts as trusted.
private const val ANDROID_AUTO = "com.google.android.projection.gearhead"
private val WELCOME = setOf(
	ANDROID_AUTO, "com.google.android.googlequicksearchbox", "com.google.android.carassistant",
	"com.google.android.apps.wear.companion",
)

/** The audio player for documents and long messages, on the phone and in Android Auto. */
@OptIn(UnstableApi::class)
class ListenService : MediaLibraryService() {
	private val scope = MainScope()
	private val loaded = ConcurrentHashMap<String, List<Track>>()
	private lateinit var store: ListenStore
	private lateinit var renderer: SpeechRenderer
	private lateinit var player: ExoPlayer
	private lateinit var session: MediaLibrarySession
	private var saving: Job? = null
	@Volatile private var awaitedSinceMs = 0L

	override fun onGetSession(controllerInfo: ControllerInfo): MediaLibrarySession = session

	override fun onCreate() {
		super.onCreate()
		store = ListenStore.of(this)
		renderer = SpeechRenderer(this, store::folder)
		// Audio left by a process that was killed.
		val left = store.entries.value.map { it.messageId }
		DISK.launch { left.forEach(renderer::forget) }
		val sources = DefaultMediaSourceFactory(SpeechDataSource.Factory(renderer) { messageId, index -> loaded[messageId]?.getOrNull(index) })
			.setLoadErrorHandlingPolicy(NoRetryOfSpeech)
		player = ExoPlayer.Builder(this, sources)
			.setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), /* handleAudioFocus= */ true)
			.setHandleAudioBecomingNoisy(true)
			.setWakeMode(C.WAKE_MODE_LOCAL)
			.build()
		player.addListener(Listener())
		session = MediaLibrarySession.Builder(this, SectionPlayer(player) { player.currentMediaItem?.let(::tracksFor).orEmpty() }, Callback())
			.apply {
				packageManager.getLaunchIntentForPackage(packageName)?.let {
					setSessionActivity(PendingIntent.getActivity(this@ListenService, 0, it, PendingIntent.FLAG_IMMUTABLE))
				}
			}
			.build()
		scope.launch { followStore() }
	}

	override fun onDestroy() {
		scope.cancel()
		val messageId = player.currentMediaItem?.let { messageIdOf(it.mediaId) }
		session.release()
		player.release()
		DISK.launch {
			messageId?.let(renderer::forget)
			renderer.close()
		}
		super.onDestroy()
	}

	private fun tracksFor(item: MediaItem): List<Track>? = messageIdOf(item.mediaId)?.let(loaded::get)

	/** Keeps the lists in the car up to date, and loads a document he picked before it had arrived. */
	private suspend fun followStore() {
		// Where he is in a document shows nowhere in the lists.
		store.entries.map { all -> all.map { it.copy(track = 0, positionMs = 0, section = null, playedAtMs = 0) } }.distinctUntilChanged().drop(1).collect { all ->
			for (tab in ListenTab.entries) session.notifyChildrenChanged(tab.id, all.count { it.kind == tab.kind }.coerceAtLeast(1), null)
			val awaited = player.currentMediaItem?.let { awaitedIdOf(it.mediaId) } ?: return@collect
			val entry = store.entries.value.firstOrNull { it.messageId == awaited }?.takeIf { it.state != TextState.WAITING } ?: return@collect
			val start = withContext(Dispatchers.IO) { startOf(entry, picked = false) }
			// He may have picked something else meanwhile.
			if (player.currentMediaItem?.let { awaitedIdOf(it.mediaId) } != awaited) return@collect
			// Much later it would speak up out of nowhere, so then it only stands ready.
			if (SystemClock.elapsedRealtime() - awaitedSinceMs > PATIENCE_MS) player.pause()
			player.setMediaItems(start.mediaItems, start.startIndex, start.startPositionMs)
			player.prepare()
		}
	}

	/**
	 * All tracks of an entry, from where he stopped, or one item that says why there are none.
	 * One that could not be fetched is tried again when he has [picked] it.
	 */
	private fun startOf(asked: ListenEntry, picked: Boolean = true): MediaItemsWithStartPosition {
		val retry = picked && asked.state == TextState.FAILED
		if (retry) store.retry(asked.messageId)
		val entry = if (retry) asked.copy(state = TextState.WAITING) else asked
		val kind = if (entry.kind == ListenKind.DOCUMENT) "document" else "message"
		return when (entry.state) {
			TextState.WAITING -> {
				awaitedSinceMs = SystemClock.elapsedRealtime()
				fetchText(this, entry.messageId, ExistingWorkPolicy.REPLACE)
				notice(entry.title, "This $kind has not downloaded yet.", awaited = entry.messageId)
			}
			TextState.FAILED -> notice(entry.title, "This $kind could not be downloaded.")
			TextState.READY -> {
				val tracks = loaded.getOrPut(entry.messageId) { tracksOf(entry.title, store.text(entry.messageId).orEmpty(), entry.format) }
				if (tracks.isEmpty()) return notice(entry.title, "There is nothing to read in this $kind.")
				val place = entry.track.takeIf { it in tracks.indices }
				MediaItemsWithStartPosition(tracks.mapIndexed { index, track -> trackItem(entry, index, track) }, place ?: 0, if (place == null) 0 else entry.positionMs)
			}
		}
	}

	private fun notice(title: String, text: String, awaited: String? = null) =
		MediaItemsWithStartPosition(listOf(noticeItem(title, text, awaited)), 0, 0)

	private fun startFor(asked: MediaItem?): MediaItemsWithStartPosition {
		val entries = store.entries.value
		val query = asked?.requestMetadata?.searchQuery
		if (query != null) {
			val found = bestMatch(query, entries)
			return when {
				found != null -> startOf(found)
				query.isBlank() -> notice("Switchboard", "Nothing to listen to yet.")
				else -> notice("Switchboard", "Nothing here matches \"$query\".")
			}
		}
		val messageId = asked?.let { messageIdOf(it.mediaId) }
		return entries.firstOrNull { it.messageId == messageId }?.let { startOf(it) } ?: notice("Switchboard", "This is no longer on the phone.")
	}

	/** Remember where he is. A notice, and a document that has ended, have no place. */
	private fun savePlace(item: MediaItem?, positionMs: Long) {
		val messageId = item?.let { messageIdOf(it.mediaId) } ?: return
		val index = item.mediaId.substringAfterLast('/').toInt()
		val track = loaded[messageId]?.getOrNull(index) ?: return
		// What stands before the first heading is called by the document's name, which is no section.
		val section = track.heading.takeIf { it != item.mediaMetadata.albumTitle?.toString() }
		DISK.launch { store.setPlace(messageId, index, positionMs, section) }
	}

	/** In the car: the document's message once more, for his thoughts about it. */
	private fun offerReply(messageId: String?) {
		val entry = store.entries.value.firstOrNull { it.messageId == messageId && it.kind == ListenKind.DOCUMENT } ?: return
		DISK.launch {
			if (isCarConnected(this@ListenService) && DRIVE.first("listening to $messageId")) MessageNotifier.postListening(this@ListenService, entry)
		}
	}

	private inner class Listener : Player.Listener {
		override fun onIsPlayingChanged(isPlaying: Boolean) {
			Log.i(TAG, "Listening: playing=$isPlaying at ${player.currentMediaItem?.mediaId} ${player.currentPosition} ms")
			saving?.cancel()
			if (player.playbackState != Player.STATE_ENDED) savePlace(player.currentMediaItem, player.currentPosition)
			if (isPlaying) player.currentMediaItem?.let { offerReply(messageIdOf(it.mediaId)) }
			if (isPlaying) saving = scope.launch {
				while (true) {
					delay(SAVE_EVERY_MS)
					savePlace(player.currentMediaItem, player.currentPosition)
				}
			}
		}

		override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
			Log.i(TAG, "Listening: on to ${mediaItem?.mediaId} \"${mediaItem?.mediaMetadata?.title}\"")
			if (player.playWhenReady) savePlace(mediaItem, player.currentPosition)
			val messageId = mediaItem?.let { messageIdOf(it.mediaId) } ?: return
			// The car may have been connected since it began to play.
			if (player.isPlaying) offerReply(messageId)
			val index = player.currentMediaItemIndex
			DISK.launch { renderer.keepNear(messageId, index) }
		}

		override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
			val left = old.mediaItem?.let { messageIdOf(it.mediaId) } ?: return
			if (left == new.mediaItem?.let { messageIdOf(it.mediaId) }) return
			// He went over to something else while this was playing.
			if (player.playWhenReady) savePlace(old.mediaItem, old.positionMs)
			DISK.launch { renderer.forget(left) }
		}

		override fun onPlaybackStateChanged(playbackState: Int) {
			val messageId = player.currentMediaItem?.let { messageIdOf(it.mediaId) } ?: return
			when (playbackState) {
				Player.STATE_ENDED -> {
					DISK.launch { store.finish(messageId) }
					// Ready to start over, without going on to anything else. Not at once: what else
					// the player has to say about the end should find it still there.
					scope.launch {
						if (player.playbackState != Player.STATE_ENDED) return@launch
						player.pause()
						player.seekTo(0, 0)
						player.stop()
					}
				}
				Player.STATE_IDLE -> DISK.launch { renderer.forget(messageId) }
			}
		}

		override fun onPlayerError(error: PlaybackException) {
			Log.w(TAG, "Listening: stopped by an error: ${error.cause ?: error}")
		}
	}

	private inner class Callback : MediaLibrarySession.Callback {
		override fun onConnect(session: MediaSession, controller: ControllerInfo): MediaSession.ConnectionResult {
			// The lists show what his agents wrote, which is not for every app on the phone.
			val welcome = controller.packageName == packageName || controller.isTrusted || controller.packageName in WELCOME
			Log.i(TAG, "Listening: ${controller.packageName} ${if (welcome) "connected" else "was turned away"}")
			if (controller.packageName == ANDROID_AUTO) scope.launch(Dispatchers.IO) {
				if (isCarConnected(this@ListenService) && DRIVE.first("questions")) {
					// In case the news of the car did not reach the app.
					MessageNotifier.refreshAll(this@ListenService)
					postOpenQuestions(this@ListenService)
				}
			}
			return if (welcome) super.onConnect(session, controller) else MediaSession.ConnectionResult.reject()
		}

		override fun onGetLibraryRoot(session: MediaLibrarySession, browser: ControllerInfo, params: LibraryParams?) =
			Futures.immediateFuture(LibraryResult.ofItem(rootItem(), params))

		override fun onGetItem(session: MediaLibrarySession, browser: ControllerInfo, mediaId: String): ListenableFuture<LibraryResult<MediaItem>> {
			val item = folderItem(mediaId)
				?: store.entries.value.firstOrNull { it.messageId == messageIdOf(mediaId) }?.let { entryItem(it, System.currentTimeMillis()) }
			return Futures.immediateFuture(if (item == null) LibraryResult.ofError(SessionError.ERROR_BAD_VALUE) else LibraryResult.ofItem(item, null))
		}

		override fun onGetChildren(
			session: MediaLibrarySession, browser: ControllerInfo, parentId: String, page: Int, pageSize: Int, params: LibraryParams?,
		): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
			val items = childItems(parentId, store.entries.value, System.currentTimeMillis())
				?: return Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_BAD_VALUE))
			return Futures.immediateFuture(LibraryResult.ofItemList(items.chunked(pageSize).getOrNull(page).orEmpty(), params))
		}

		/** Whatever was picked, or asked for by voice, plays as the whole document. */
		override fun onSetMediaItems(
			mediaSession: MediaSession, controller: ControllerInfo, mediaItems: List<MediaItem>, startIndex: Int, startPositionMs: Long,
		): ListenableFuture<MediaItemsWithStartPosition> = inBackground { startFor(mediaItems.firstOrNull()) }

		/** Play was pressed with nothing loaded: what he last listened to. */
		override fun onPlaybackResumption(
			mediaSession: MediaSession, controller: ControllerInfo, isForPlayback: Boolean,
		): ListenableFuture<MediaItemsWithStartPosition> = inBackground {
			store.entries.value.filter { it.playedAtMs > 0 }.maxByOrNull { it.playedAtMs }?.let { startOf(it) } ?: notice("Switchboard", "Nothing to listen to yet.")
		}

		private fun inBackground(work: () -> MediaItemsWithStartPosition): ListenableFuture<MediaItemsWithStartPosition> {
			val future = SettableFuture.create<MediaItemsWithStartPosition>()
			scope.launch(Dispatchers.IO) {
				try {
					future.set(work())
				} catch (e: Exception) {
					Log.e(TAG, "What to play could not be read", e)
					future.set(notice("Switchboard", "This could not be read from the phone."))
				}
			}
			return future
		}
	}

	private object NoRetryOfSpeech : DefaultLoadErrorHandlingPolicy() {
		// It would only fail again, and he would wait for the news.
		override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorInfo): Long =
			if (loadErrorInfo.exception is SpeechException) C.TIME_UNSET else super.getRetryDelayMsFor(loadErrorInfo)
	}

	private companion object {
		// One at a time and in order, and not cut short by the service's end.
		val DISK = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))
	}
}
