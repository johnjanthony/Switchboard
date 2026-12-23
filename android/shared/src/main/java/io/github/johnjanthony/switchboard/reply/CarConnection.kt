package io.github.johnjanthony.switchboard.reply

import android.content.Context
import android.net.Uri

private val CONNECTION: Uri = Uri.parse("content://androidx.car.app.connection")
private const val STATE_COLUMN = "CarConnectionState"
private const val NOT_CONNECTED = 0

/**
 * Whether the phone is showing on a car's screen, as Android Auto's own provider says. Not a
 * phone in its reach, or no Android Auto at all, is no car. Reads across processes, so call it
 * off the main thread.
 */
fun isCarConnected(context: Context): Boolean = try {
	context.contentResolver.query(CONNECTION, arrayOf(STATE_COLUMN), null, null, null)?.use { cursor ->
		val column = cursor.getColumnIndex(STATE_COLUMN)
		column >= 0 && cursor.moveToNext() && cursor.getInt(column) != NOT_CONNECTED
	} ?: false
} catch (_: Exception) {
	false
}
