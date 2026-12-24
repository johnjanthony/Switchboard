package io.github.johnjanthony.switchboard.listen

import android.content.ComponentName
import android.content.Context
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** What the player has in hand. [waiting]: its text is still being fetched. */
data class ListenState(val messageId: String, val waiting: Boolean)

/**
 * The app's own hold on [ListenService], for as long as a screen is showing. Main thread only.
 * What is asked before the connection stands is done once it does.
 */
@OptIn(UnstableApi::class)
class ListenControl(private val context: Context) {
	private val connecting = MediaController.Builder(context, SessionToken(context, ComponentName(context, ListenService::class.java))).buildAsync()
	private val scope = MainScope()
	private val current = MutableStateFlow<ListenState?>(null)

	/** What is being read or fetched, or null. */
	val state: StateFlow<ListenState?> get() = current

	init {
		whenConnected { controller ->
			controller.addListener(object : Player.Listener {
				override fun onEvents(player: Player, events: Player.Events) = show(player)

				override fun onPlayerError(error: PlaybackException) {
					// While the text is on its way there is nothing to report yet.
					if (controller.currentMediaItem?.let { awaitedIdOf(it.mediaId) } == null) Toast.makeText(context, error.message, Toast.LENGTH_LONG).show()
				}
			})
			show(controller)
		}
	}

	/** Pause it if it is being read, else read it from where he stopped. It joins the list if it is not there. */
	fun toggle(entry: ListenEntry) {
		scope.launch {
			withContext(Dispatchers.IO) {
				val store = ListenStore.of(context)
				store.add(entry)
				// He asks for it again, so it is tried again.
				if (store.entries.value.any { it.messageId == entry.messageId && it.state == TextState.FAILED }) store.retry(entry.messageId)
			}
			whenConnected { controller ->
				if (controller.currentMediaItem?.let { messageIdOf(it.mediaId) } == entry.messageId) Util.handlePlayPauseButtonAction(controller)
				else play(controller, MediaItem.Builder().setMediaId(entryItemId(entry.messageId)).build())
			}
		}
	}

	/** Read what matches a spoken request. */
	fun playFromSearch(query: String) = whenConnected { controller ->
		play(controller, MediaItem.Builder().setRequestMetadata(MediaItem.RequestMetadata.Builder().setSearchQuery(query).build()).build())
	}

	fun release() {
		scope.cancel()
		current.value = null
		MediaController.releaseFuture(connecting)
	}

	private fun show(player: Player) {
		val mediaId = player.currentMediaItem?.mediaId
		val awaited = mediaId?.let(::awaitedIdOf)
		val reading = mediaId?.let(::messageIdOf)?.takeIf { player.playWhenReady && player.playerError == null }
		current.value = awaited?.let { ListenState(it, waiting = true) } ?: reading?.let { ListenState(it, waiting = false) }
	}

	private fun play(controller: MediaController, item: MediaItem) {
		controller.setMediaItem(item)
		controller.prepare()
		controller.play()
	}

	private fun whenConnected(act: (MediaController) -> Unit) = connecting.addListener({
		if (!connecting.isCancelled) act(connecting.get())
	}, ContextCompat.getMainExecutor(context))
}
