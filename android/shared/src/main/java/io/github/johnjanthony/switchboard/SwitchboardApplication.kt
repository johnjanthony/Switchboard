package io.github.johnjanthony.switchboard

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.messaging.FirebaseMessaging
import io.github.johnjanthony.switchboard.fcm.BaseSwitchboardMessagingService
import io.github.johnjanthony.switchboard.fcm.registerForPushes
import io.github.johnjanthony.switchboard.listen.resumeFetches
import io.github.johnjanthony.switchboard.reply.resumeReplies
import io.github.johnjanthony.switchboard.reply.watchDrives
import kotlin.concurrent.thread

class SwitchboardApplication : Application() {
	override fun onCreate() {
		super.onCreate()
		// Enable local persistence for an "offline-first" experience and faster UI updates
		FirebaseDatabase.getInstance().setPersistenceEnabled(true)
		// Register notification channels at app start so users can adjust them in OS
		// Settings before any push arrives.
		BaseSwitchboardMessagingService.ensureChannels(this)
		// The server sends to the token this app registers (PushRegistration.kt). It falls
		// back on these topics only while no phone is registered, which it can be for a
		// moment when a token has just died.
		FirebaseMessaging.getInstance().subscribeToTopic("questions")
		FirebaseMessaging.getInstance().subscribeToTopic("notifications")
		watchDrives(this)
		thread(name = "resume-replies") {
			resumeReplies(this)
			resumeFetches(this)
		}

		// Track whole-app foreground state so the shared view model can gate
		// server-visible side effects (unread zeroing) on the user actually
		// looking at the app. ON_START/ON_STOP fire for the whole process, so
		// configuration changes do not flap the flag.
		ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
			override fun onStart(owner: LifecycleOwner) {
				AppForeground.isForeground = true
				registerForPushes(this@SwitchboardApplication)
			}
			override fun onStop(owner: LifecycleOwner) { AppForeground.isForeground = false }
		})
	}
}
