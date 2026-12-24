package io.github.johnjanthony.switchboard.listen

import androidx.annotation.OptIn
import androidx.media3.common.ForwardingSimpleBasePlayer
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

// As music players do: later than this, previous means the start of what is playing.
private const val UNDER_WAY_MS = 3000L

// A document without headings would have nowhere to go, so there its parts do.
private fun hasOneSection(tracks: List<Track>) = tracks.isNotEmpty() && tracks.last().section == 0

/** The first track of the section after the one [current] is in, or null in the last. */
fun nextSection(tracks: List<Track>, current: Int): Int? {
	if (hasOneSection(tracks)) return (current + 1).takeIf { it in tracks.indices }
	val section = tracks.getOrNull(current)?.section ?: return null
	return tracks.indexOfFirst { it.section > section }.takeIf { it >= 0 }
}

/** The start of this section, or of the one before when this one has only begun. */
fun previousSection(tracks: List<Track>, current: Int, positionMs: Long): Int {
	val track = tracks.getOrNull(current) ?: return 0
	if (hasOneSection(tracks)) return if (positionMs > UNDER_WAY_MS) current else maxOf(0, current - 1)
	val underWay = track.part > 0 || positionMs > UNDER_WAY_MS
	val section = if (underWay) track.section else maxOf(0, track.section - 1)
	return tracks.indexOfFirst { it.section == section }
}

/**
 * The player as the car and the phone's media controls see it: next and previous move by
 * section over the parts of a long one, and an error is told in the words of its
 * [SpeechException]. [tracks] are those of the document that is loaded, none for a notice.
 */
@OptIn(UnstableApi::class)
class SectionPlayer(player: Player, private val tracks: () -> List<Track>) : ForwardingSimpleBasePlayer(player) {

	override fun getState(): State {
		val state = super.getState()
		val changed = state.buildUpon()
		state.playerError?.let { changed.setPlayerError(inWords(it)) }
		if (nextSection(tracks(), player.currentMediaItemIndex) == null) {
			changed.setAvailableCommands(state.availableCommands.buildUpon().removeAll(COMMAND_SEEK_TO_NEXT, COMMAND_SEEK_TO_NEXT_MEDIA_ITEM).build())
		}
		return changed.build()
	}

	override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
		val target = when (seekCommand) {
			COMMAND_SEEK_TO_NEXT, COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> nextSection(tracks(), player.currentMediaItemIndex)
			COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> previousSection(tracks(), player.currentMediaItemIndex, player.currentPosition)
			else -> return super.handleSeek(mediaItemIndex, positionMs, seekCommand)
		}
		return if (target == null) Futures.immediateVoidFuture() else super.handleSeek(target, 0, COMMAND_SEEK_TO_MEDIA_ITEM)
	}

	private fun inWords(error: PlaybackException): PlaybackException {
		val speech = generateSequence<Throwable>(error) { it.cause }.firstOrNull { it is SpeechException } ?: return error
		return PlaybackException(speech.message, speech, error.errorCode)
	}
}
