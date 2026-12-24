package io.github.johnjanthony.switchboard

import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.DatabaseReference
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.ValueEventListener
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * What stands at this place, or null when nothing has come up there within [timeoutMs]. A plain
 * get() will not do for something a push has just told of: where the app keeps the conversation
 * in step, it answers from the phone's own copy, which may not have caught up, and says that
 * there is nothing. Throws when the database refuses.
 */
suspend fun DatabaseReference.awaitExisting(timeoutMs: Long): DataSnapshot? = awaitValue(timeoutMs) { it.exists() }

/** Whether the database can be reached within [timeoutMs]. */
suspend fun awaitDatabase(timeoutMs: Long): Boolean =
	FirebaseDatabase.getInstance().getReference(".info/connected").awaitValue(timeoutMs) { it.getValue(Boolean::class.java) == true } != null

private suspend fun DatabaseReference.awaitValue(timeoutMs: Long, wanted: (DataSnapshot) -> Boolean): DataSnapshot? {
	val found = CompletableDeferred<DataSnapshot>()
	val listener = object : ValueEventListener {
		override fun onDataChange(snapshot: DataSnapshot) { if (wanted(snapshot)) found.complete(snapshot) }
		override fun onCancelled(error: DatabaseError) { found.completeExceptionally(error.toException()) }
	}
	addValueEventListener(listener)
	try {
		return withTimeoutOrNull(timeoutMs) { found.await() }
	} finally {
		removeEventListener(listener)
	}
}
