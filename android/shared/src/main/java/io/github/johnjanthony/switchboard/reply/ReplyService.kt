package io.github.johnjanthony.switchboard.reply

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.util.Log
import androidx.core.app.RemoteInput
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import io.github.johnjanthony.switchboard.fcm.WaitingMessages
import io.github.johnjanthony.switchboard.fcm.clearUnread
import io.github.johnjanthony.switchboard.listen.ListenStore
import kotlin.concurrent.thread

/** Takes the Reply and Mark as read buttons of a message notification. */
class ReplyService : Service() {
	override fun onBind(intent: Intent?): IBinder? = null

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		val spokenAtMs = System.currentTimeMillis()
		// Storing the reply and asking about the car both block.
		thread(name = "reply") {
			try {
				if (intent != null) handle(intent, spokenAtMs, again = flags and START_FLAG_REDELIVERY != 0)
			} finally {
				stopSelf(startId)
			}
		}
		// A reply cut short by the process's end is handed over again.
		return START_REDELIVER_INTENT
	}

	private fun handle(intent: Intent, spokenAtMs: Long, again: Boolean) {
		val to = replyToOf(intent) ?: return
		val shownId = shownIdOf(intent) ?: to.messageId
		when (intent.action) {
			ACTION_MARK_READ -> markRead(shownId, to)
			ACTION_CLEARED -> {
				clearUpTo(shownId, to)
				clearUnread(this, to.convId)
			}
			ACTION_REPLY -> {
				val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(MessageNotifier.REPLY_KEY)?.toString().orEmpty().trim()
				// The process may have died after storing it.
				val stored = again && ReplyOutbox.of(this).all().any { it.to == to && it.text == text }
				if (!stored) reply(this, to, text, spokenAtMs, shownId)
			}
		}
	}

	private fun reply(context: Context, to: ReplyTo, text: String, spokenAtMs: Long, shownId: String) {
		if (text.isEmpty()) {
			MessageNotifier.postNotice(context, to.messageId, to, "I did not catch that. Nothing was sent.")
			return
		}
		try {
			// Where he is in the document now, not when the reply gets through.
			val section = if (to.document != null) ListenStore.of(context).section(to.messageId) else null
			enqueueReply(context, to, text, replyNote(to, isCarConnected(context), section), spokenAtMs, shownId)
		} catch (e: Exception) {
			Log.e("Switchboard", "A reply could not be stored", e)
			MessageNotifier.postNotice(context, to.messageId, to, checkNotNull(replyNotice("failed", to.sender, text)))
			return
		}
		clearUpTo(shownId, to)
	}

	/** Done with the message [to] and what came before it. What came in since stays. */
	private fun clearUpTo(shownId: String, to: ReplyTo) {
		val waiting = WaitingMessages.of(this)
		waiting.clear(shownId, to.messageId)
		if (waiting.of(shownId).isNotEmpty()) MessageNotifier.refresh(this, shownId) else MessageNotifier.cancel(this, shownId)
	}

	/** A question stays, as its notification is its only sign on the phone. */
	private fun markRead(shownId: String, to: ReplyTo) {
		val waiting = WaitingMessages.of(this)
		val before = waiting.of(shownId)
		if (before.isEmpty()) {
			if (to.type != "question") MessageNotifier.cancel(this, shownId)
			return
		}
		waiting.heard(shownId, to.messageId)
		if (waiting.of(shownId).size != before.size) MessageNotifier.refresh(this, shownId)
	}
}
