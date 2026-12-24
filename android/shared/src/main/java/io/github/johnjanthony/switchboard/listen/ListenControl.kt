package io.github.johnjanthony.switchboard.listen

import android.content.ComponentName
import android.content.Context
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * The app's own hold on [ListenService], for as long as a screen is showing. Main thread only.
 * What is asked before the connection stands is done once it does.
 */
@OptIn(UnstableApi::class)
class ListenControl(private val context: Context) {
	private val connecting = MediaController.Builder(context, SessionToken(context, ComponentName(context, ListenService::class.java))).buildAsync()
	private val playingId = MutableStateFlow<String?>(null)

	/** The document or message being read, or null. */
	val playing: StateFlow<String?> get() = playingId

	init {
		whenConnected { controller ->
			controller.addListener(object : Player.Listener {
				override fun onEvents(player: Player, events: Player.Events) = show(player)
			})
			show(controller)
		}
	}

	/** Pause it if it is being read, else read it, from where he stopped. */
	fun toggle(messageId: String) = whenConnected { controller ->
		if (controller.currentMediaItem?.let { messageIdOf(it.mediaId) } == messageId) Util.handlePlayPauseButtonAction(controller)
		else play(controller, MediaItem.Builder().setMediaId(entryItemId(messageId)).build())
	}

	/** Read what matches a spoken request. */
	fun playFromSearch(query: String) = whenConnected { controller ->
		play(controller, MediaItem.Builder().setRequestMetadata(MediaItem.RequestMetadata.Builder().setSearchQuery(query).build()).build())
	}

	fun release() {
		playingId.value = null
		MediaController.releaseFuture(connecting)
	}

	private fun show(player: Player) {
		playingId.value = if (player.playWhenReady && player.playerError == null) player.currentMediaItem?.let { messageIdOf(it.mediaId) } else null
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
