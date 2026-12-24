package io.github.johnjanthony.switchboard.listen

import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi

const val ROOT_ID = "root"

/** The two tabs in the car. */
enum class ListenTab(val id: String, val title: String, val kind: ListenKind) {
	DOCUMENTS("documents", "Documents", ListenKind.DOCUMENT),
	MESSAGES("messages", "Messages", ListenKind.MESSAGE),
}

private const val ENTRY = "entry/"
private const val TRACK = "track/"
private const val WAITING = "waiting/"

fun entryItemId(messageId: String) = ENTRY + messageId

/** The document or message a list line or a playing track belongs to, by its media id. */
fun messageIdOf(mediaId: String): String? = when {
	mediaId.startsWith(ENTRY) -> mediaId.removePrefix(ENTRY)
	mediaId.startsWith(TRACK) -> mediaId.removePrefix(TRACK).substringBeforeLast('/')
	else -> null
}

/** The entry whose text the player is waiting for. */
fun awaitedIdOf(mediaId: String): String? = if (mediaId.startsWith(WAITING)) mediaId.removePrefix(WAITING) else null

@OptIn(UnstableApi::class)
private fun folder(id: String, title: String) = MediaItem.Builder().setMediaId(id).setMediaMetadata(
	MediaMetadata.Builder().setTitle(title).setIsBrowsable(true).setIsPlayable(false).setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED).build(),
).build()

fun rootItem(): MediaItem = folder(ROOT_ID, "Switchboard")

/** The root or a tab by its id. Media3 looks one up before it lets a client follow its lines. */
fun folderItem(id: String): MediaItem? =
	if (id == ROOT_ID) rootItem() else ListenTab.entries.firstOrNull { it.id == id }?.let { folder(it.id, it.title) }

/** The lines under [parentId], or null when there is no such list. */
fun childItems(parentId: String, entries: List<ListenEntry>, nowMs: Long): List<MediaItem>? {
	if (parentId == ROOT_ID) return ListenTab.entries.map { folder(it.id, it.title) }
	val tab = ListenTab.entries.firstOrNull { it.id == parentId } ?: return null
	return entries.filter { it.kind == tab.kind }.map { entryItem(it, nowMs) }.ifEmpty { listOf(line("Nothing to listen to yet.")) }
}

private fun line(text: String) = MediaItem.Builder().setMediaId("line").setMediaMetadata(
	MediaMetadata.Builder().setTitle(text).setIsBrowsable(false).setIsPlayable(false).build(),
).build()

@OptIn(UnstableApi::class)
fun entryItem(entry: ListenEntry, nowMs: Long): MediaItem = MediaItem.Builder().setMediaId(entryItemId(entry.messageId)).setMediaMetadata(
	MediaMetadata.Builder().setTitle(entry.title).setSubtitle(subtitle(entry, nowMs)).setArtist(subtitle(entry, nowMs))
		.setIsBrowsable(false).setIsPlayable(true).setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK).build(),
).build()

@OptIn(UnstableApi::class)
fun trackItem(entry: ListenEntry, index: Int, track: Track): MediaItem = MediaItem.Builder()
	.setMediaId("$TRACK${entry.messageId}/$index")
	.setUri(trackUri(entry.messageId, index))
	.setMediaMetadata(
		MediaMetadata.Builder().setTitle(track.title).setArtist(entry.title).setAlbumTitle(entry.title).setTrackNumber(index + 1)
			.setIsBrowsable(false).setIsPlayable(true).setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK_CHAPTER).build(),
	).build()

/** An item that cannot play, only say why. [awaited] is the entry whose text is on its way. */
fun noticeItem(title: String, text: String, awaited: String? = null): MediaItem = MediaItem.Builder()
	.setMediaId(if (awaited != null) WAITING + awaited else "notice")
	.setUri(noticeUri(text))
	.setMediaMetadata(MediaMetadata.Builder().setTitle(title).setArtist(text).setIsBrowsable(false).setIsPlayable(true).build())
	.build()
