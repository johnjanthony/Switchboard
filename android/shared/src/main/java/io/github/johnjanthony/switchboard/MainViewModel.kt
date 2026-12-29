package io.github.johnjanthony.switchboard

import android.app.Application
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.core.content.FileProvider
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.ChildEventListener
import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.DatabaseReference
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.ValueEventListener
import io.github.johnjanthony.switchboard.fcm.MessageNotifier
import io.github.johnjanthony.switchboard.reply.ReplyTo
import io.github.johnjanthony.switchboard.reply.enqueueReply
import io.github.johnjanthony.switchboard.reply.replyNotice
import io.github.johnjanthony.switchboard.network.BulkRespondEntry
import io.github.johnjanthony.switchboard.network.BulkRespondPayload
import io.github.johnjanthony.switchboard.network.BulkRespondSection
import io.github.johnjanthony.switchboard.network.ChannelMessage
import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.ConversationRow
import io.github.johnjanthony.switchboard.network.ConversationSummary
import io.github.johnjanthony.switchboard.network.Pending
import io.github.johnjanthony.switchboard.network.PendingExitToggle
import io.github.johnjanthony.switchboard.network.QuotaNode
import io.github.johnjanthony.switchboard.network.AgentStatus
import io.github.johnjanthony.switchboard.network.RegistrySession
import io.github.johnjanthony.switchboard.network.SpawnOptions
import io.github.johnjanthony.switchboard.network.WidgetQuota
import io.github.johnjanthony.switchboard.network.WidgetRing
import io.github.johnjanthony.switchboard.network.WidgetStatus
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

class MainViewModel(application: Application) : AndroidViewModel(application) {

	companion object {
		// Default response text seeded into the bulk-respond modal when the user
		// toggles away-mode off and there are pending ask_human questions in
		// scope. The user can edit this in the modal before tapping "send to all";
		// the edited value rides on the away_mode_commands exit command as
		// `default_text`, and the server applies it on `decision == "send_default"`.
		private const val BULK_RESPOND_DEFAULT_TEXT = "I'll respond when I'm back at my desk."
	}

	// Primary phone-side state: conversations keyed by conv_id with per-conversation
	// runtime state (messages, pendings, answered set) folded in.
	private val _conversationRows = MutableStateFlow<Map<String, ConversationRow>>(emptyMap())
	val conversationRows: StateFlow<Map<String, ConversationRow>> = _conversationRows.asStateFlow()

	private val _projectMru = MutableStateFlow<List<String>>(emptyList())
	val projectMru: StateFlow<List<String>> = _projectMru.asStateFlow()

	private val _globalAway = MutableStateFlow(false)
	val globalAway: StateFlow<Boolean> = _globalAway.asStateFlow()

	private val _pendingExitToggle = MutableStateFlow<PendingExitToggle?>(null)
	val pendingExitToggle: StateFlow<PendingExitToggle?> = _pendingExitToggle.asStateFlow()

	private val _markdownViewerContent = MutableStateFlow<Pair<String, String>?>(null) // fileName to content
	val markdownViewerContent: StateFlow<Pair<String, String>?> = _markdownViewerContent.asStateFlow()

	private val _selectedConversationId = MutableStateFlow<String?>(null)
	val selectedConversationId: StateFlow<String?> = _selectedConversationId.asStateFlow()

	// Test seam: unit tests swap this; production reads the process-wide flag.
	internal var foregroundProvider: () -> Boolean = { AppForeground.isForeground }

	/** Conversations dropped from the list because their node failed to parse (convId to error). */
	private val _conversationParseFailures = MutableStateFlow<Map<String, String>>(emptyMap())
	val conversationParseFailures: StateFlow<Map<String, String>> = _conversationParseFailures.asStateFlow()
	private var lastParseFailureNotice: String? = null

	private fun maybeToastParseFailures(failures: Map<String, String>) {
		val notice = conversationParseFailureNotice(failures)
		if (notice != null && notice != lastParseFailureNotice) {
			Handler(Looper.getMainLooper()).post {
				Toast.makeText(getApplication(), notice, Toast.LENGTH_LONG).show()
			}
		}
		lastParseFailureNotice = notice
	}

	private val _activeConversations = MutableStateFlow<List<ConversationSummary>>(emptyList())
	val activeConversations: StateFlow<List<ConversationSummary>> = _activeConversations.asStateFlow()

	private val _wslAvailable = MutableStateFlow(true)
	val wslAvailable: StateFlow<Boolean> = _wslAvailable.asStateFlow()

	private val _spawnOptions = MutableStateFlow<SpawnOptions?>(null)
	val spawnOptions: StateFlow<SpawnOptions?> = _spawnOptions.asStateFlow()

	// The commands offered in the open conversation's reply box, and the session they belong to.
	private val _sessionCommands = MutableStateFlow<List<SlashCommand>>(emptyList())
	val sessionCommands: StateFlow<List<SlashCommand>> = _sessionCommands.asStateFlow()
	private var commandOwner: Any? = null
	private var commandSession: String? = null
	private var commandListener: ValueEventListener? = null

	private val _widgetRings = MutableStateFlow<Map<String, WidgetRing>>(emptyMap())
	val widgetRings: StateFlow<Map<String, WidgetRing>> = _widgetRings.asStateFlow()

	private val _widgetQuota = MutableStateFlow<WidgetQuota?>(null)
	val widgetQuota: StateFlow<WidgetQuota?> = _widgetQuota.asStateFlow()

	private val _widgetStatus = MutableStateFlow<WidgetStatus?>(null)
	val widgetStatus: StateFlow<WidgetStatus?> = _widgetStatus.asStateFlow()

	// When the server last wrote presence/server_at (every 60 s): the stale pill's signal.
	private val _serverSeenAt = MutableStateFlow<String?>(null)
	val serverSeenAt: StateFlow<String?> = _serverSeenAt.asStateFlow()

	private val _prInbox = MutableStateFlow(PrInboxState())
	/** The findings pane's lists, mirrored from pr_inbox. */
	val prInbox: StateFlow<PrInboxState> = _prInbox.asStateFlow()

	private val _prRound = MutableStateFlow(PrRoundState())
	/** The respond round whose screen is open, mirrored from pr_rounds/<key>. */
	val prRound: StateFlow<PrRoundState> = _prRound.asStateFlow()
	private val _prSummaryHidden = MutableStateFlow(false)
	/** Whether a round's summary is drawn as its title alone; kept from round to round, as the pane keeps it. */
	val prSummaryHidden: StateFlow<Boolean> = _prSummaryHidden.asStateFlow()
	private var prRoundListener: ValueEventListener? = null
	private val prRoundWatch = PrRoundWatch()
	private val prResultListeners = mutableMapOf<String, () -> Unit>()

	private val _autoPage = MutableStateFlow<AutoPage?>(null)
	/** The usage page's auto mode and team, mirrored from pr_auto while that page is open. */
	val autoPage: StateFlow<AutoPage?> = _autoPage.asStateFlow()
	private var autoListener: ValueEventListener? = null
	private val autoWatch = PrRoundWatch()

	/** The usage limits John is moving; a change goes out though he leaves the page at once. */
	val cushionDrafts = CushionDrafts(viewModelScope, 1_000L) { place, set, window, cushion ->
		sendPrCommand(place, "auto_limit", org.json.JSONObject().put("set", set).put("window", window).put("cushion", cushion), null)
	}

	private val _prSent = MutableStateFlow<Map<String, PrSent>>(emptyMap())
	/** The last thing asked in each place of the triage screens, by the name the place gives itself. */
	val prSent: StateFlow<Map<String, PrSent>> = _prSent.asStateFlow()

	// Session registry board (convening chunk 4): mirrors server sessions/* and session_acks/*.
	private val _registrySessions = MutableStateFlow<Map<String, RegistrySession>>(emptyMap())
	val registrySessions: StateFlow<Map<String, RegistrySession>> = _registrySessions.asStateFlow()

	private val _sessionAcks = MutableStateFlow<Map<String, String>>(emptyMap())
	val sessionAcks: StateFlow<Map<String, String>> = _sessionAcks.asStateFlow()

	private val _messageCommands = MutableStateFlow<Map<String, QueuedCommand>>(emptyMap())
	val messageCommands: StateFlow<Map<String, QueuedCommand>> = _messageCommands.asStateFlow()

	// The conversations that a reply to one agent has yet to reach, from whichever device.
	private val _queuedReplies = MutableStateFlow<Set<String>>(emptySet())
	val queuedReplies: StateFlow<Set<String>> = _queuedReplies.asStateFlow()

	// The messages whose offered reply he tapped here, before the server has said anything.
	private val _takenOffers = MutableStateFlow<Set<String>>(emptySet())
	val takenOffers: StateFlow<Set<String>> = _takenOffers.asStateFlow()

	// Sends this device saw queued, kept so a command that vanishes without its
	// row can be shown as not delivered. In-memory only.
	private val _seenSends = MutableStateFlow<Map<String, SeenSend>>(emptyMap())
	val seenSends: StateFlow<Map<String, SeenSend>> = _seenSends.asStateFlow()

	private val _firebaseConnected = MutableStateFlow(true)
	val firebaseConnected: StateFlow<Boolean> = _firebaseConnected.asStateFlow()

	private val database = FirebaseDatabase.getInstance()
	private val awayCommandsRef = database.getReference("away_mode_commands")
	private val globalAwayRef = database.getReference("global_settings/away_mode")
	private val conversationsRef = database.getReference("conversations")
	private val adminNotificationsRef = database.getReference("admin_notifications")

	private val conversationMessageListeners = mutableMapOf<String, ChildEventListener>()
	private val conversationPendingListeners = mutableMapOf<String, ValueEventListener>()
	// Latest authoritative pending per conversation, applied when the row appears (the
	// pending listener can fire before the summary builds the row).
	private val latestPendingByConv = mutableMapOf<String, Map<String, Pending>>()
	// request_ids answered locally and optimistically removed; suppressed from the
	// authoritative set until the server deletes the node record, to avoid a flicker-back.
	private val localAnswers = LocalAnswerSuppression()
	private val subscriptions = Subscriptions().apply {
		add { stopPrRound(prRoundWatch.key) }
		add { prResultListeners.values.forEach { it() } }
	}
	private val messageBuffer = PendingMessageBuffer()
	private val rejectedToastTracker = RejectedToastTracker()
	private val messageListenerAttachedAt = mutableMapOf<String, String>()

	init {
		loadProjectMru()
		attachFirebaseListenersWhenAuthed()
	}

	private var firebaseListenersAttached = false

	/**
	 * Attach the Firebase DB listeners only once an authenticated user exists.
	 * Attaching them in init (before the async Google sign-in completes) makes the
	 * unauthenticated listens fail Permission denied under auth-required rules, and
	 * Firebase cancels them with no auto-retry, leaving the UI empty. Uses an
	 * IdTokenListener, NOT an AuthStateListener: on a saved-login restore FirebaseAuth
	 * notifies only its id-token listeners, so an AuthStateListener can stay silent and
	 * the DB listeners would never attach. IdTokenListener fires on sign-in, restore,
	 * and token refresh, always with currentUser available; shouldAttachFirebaseListeners
	 * keeps attachment idempotent across the repeated fires.
	 */
	private fun attachFirebaseListenersWhenAuthed() {
		val auth = FirebaseAuth.getInstance()
		val idListener = FirebaseAuth.IdTokenListener { a ->
			if (shouldAttachFirebaseListeners(a.currentUser != null, firebaseListenersAttached)) {
				firebaseListenersAttached = true
				setupAwayModeListener()
				startWslAvailableListener()
				startSpawnOptionsListener()
				startConversationListener()
				startConversationMessageSubscriptions()
				setupAdminNotificationsListener()
				startWidgetListeners()
				startSessionRegistryListeners()
				startMessageCommandListeners()
			}
		}
		auth.addIdTokenListener(idListener)
		subscriptions.add { auth.removeIdTokenListener(idListener) }
	}

	override fun onCleared() {
		super.onCleared()
		subscriptions.dispose()
		commandOwner?.let { releaseSessionCommands(it) }
		// Detach the dynamic per-conversation message listeners.
		for ((convId, listener) in conversationMessageListeners) {
			database.getReference("messages/$convId").removeEventListener(listener)
		}
		conversationMessageListeners.clear()
		for ((convId, listener) in conversationPendingListeners) {
			conversationsRef.child(convId).child("pending_questions").removeEventListener(listener)
		}
		conversationPendingListeners.clear()
	}

	private fun loadProjectMru() {
		val prefs = getApplication<Application>().getSharedPreferences("switchboard_prefs", Context.MODE_PRIVATE)
		val mruString = prefs.getString("project_mru", "") ?: ""
		if (mruString.isNotEmpty()) {
			_projectMru.value = mruString.split("|").filter { it.isNotBlank() }
		}
	}

	private fun saveProjectMru(mru: List<String>) {
		val prefs = getApplication<Application>().getSharedPreferences("switchboard_prefs", Context.MODE_PRIVATE)
		prefs.edit().putString("project_mru", mru.joinToString("|")).apply()
	}

	private fun updateProjectMru(project: String) {
		if (project.isBlank()) return
		val current = _projectMru.value.toMutableList()
		current.remove(project)
		current.add(0, project)
		val limited = current.take(10)
		_projectMru.value = limited
		saveProjectMru(limited)
	}

	fun removeFromProjectMru(project: String) {
		val current = _projectMru.value.toMutableList()
		if (current.remove(project)) {
			_projectMru.value = current
			saveProjectMru(current)
		}
	}

	// --- Firebase listeners ---

	private fun setupAdminNotificationsListener() {
		val listener = object : ChildEventListener {
			override fun onChildAdded(snapshot: DataSnapshot, prev: String?) {
				val msgId = snapshot.key ?: return
				val sender = snapshot.child("sender").getValue(String::class.java) ?: "system"
				val text = snapshot.child("text").getValue(String::class.java) ?: ""
				val format = snapshot.child("format").getValue(String::class.java) ?: "plain"
				val timestamp = snapshot.child("timestamp").getValue(String::class.java) ?: ""
				val msg = ChannelMessage(
					sender = sender, type = "notify",
					text = text, format = format, timestamp = timestamp,
				)
				// Surface via ConversationRow: synthesize a synthetic "_admin" row (R3).
				updateAdminMessages { current -> current.filter { it.first != msgId } + (msgId to msg) }
			}
			override fun onChildChanged(snapshot: DataSnapshot, prev: String?) {}
			override fun onChildRemoved(snapshot: DataSnapshot) {
				// Operator dismissal (T-264) and the server's retention prune both delete here.
				val msgId = snapshot.key ?: return
				updateAdminMessages { current -> current.filter { it.first != msgId } }
			}
			override fun onChildMoved(snapshot: DataSnapshot, prev: String?) {}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "admin_notifications listener cancelled: $error")
			}
		}
		adminNotificationsRef.addChildEventListener(listener)
		subscriptions.add { adminNotificationsRef.removeEventListener(listener) }
	}

	/**
	 * Rebuild the synthetic _admin ConversationRow (R3) from its notice set after
	 * [transform]; the row leaves the list when the last notice does.
	 */
	private fun updateAdminMessages(
		transform: (List<Pair<String, ChannelMessage>>) -> List<Pair<String, ChannelMessage>>,
	) {
		val current = _conversationRows.value[ADMIN_CONVERSATION_ID]?.messages.orEmpty()
		val next = adminConversationRow(transform(current))
		val newMap = _conversationRows.value.toMutableMap()
		if (next == null) newMap.remove(ADMIN_CONVERSATION_ID) else newMap[ADMIN_CONVERSATION_ID] = next
		_conversationRows.value = newMap
	}

	/**
	 * Merge a freshly-arrived message into the per-conversation row's runtime state,
	 * deriving displayMessages and answeredSet. Replaces the legacy addMessage(cwdKey, ...)
	 * routing. pendingQuestions is owned by the authoritative pending_questions listener
	 * (REV-203), not derived here.
	 */
	private fun addMessageToConversation(convId: String, msgId: String, msg: ChannelMessage) {
		msg.command_id?.let { id ->
			_seenSends.value = PendingSendPolicy.pruneDelivered(_seenSends.value, setOf(id))
		}
		val row = _conversationRows.value[convId]
		if (row == null) {
			// Row not present yet (summary not loaded, or a transient parse failure).
			// Buffer so the message is applied when the row appears (REV-201).
			if (!isSyntheticConversation(convId)) messageBuffer.buffer(convId, msgId, msg)
			return
		}

		// Maintain raw arrival-order list. Firebase push keys are time-ordered, so
		// sortedBy { it.first } gives deterministic arrival order regardless of in-list
		// splice state from prior calls.
		val rawMessages = row.messages.toMutableList()
		val idx = rawMessages.indexOfFirst { it.first == msgId }
		if (idx >= 0) rawMessages[idx] = msgId to msg else rawMessages.add(msgId to msg)
		val sortedRaw = rawMessages.sortedBy { it.first }

		// Apply splice to produce display order.
		val displayMessages = applySpliceOrder(sortedRaw)

		val updated = row.copy(
			messages = displayMessages,
			answeredQuestionMsgIds = answeredQuestionMsgIds(sortedRaw),
		)
		val newMap = _conversationRows.value.toMutableMap()
		newMap[convId] = updated
		_conversationRows.value = newMap

		// Clear unread badge on the server-side counter when this is the open row
		// and the app is in the foreground - a conversation left open on a
		// pocketed phone must not mark arriving messages read.
		if (shouldZeroUnreadOnArrival(_selectedConversationId.value, convId, foregroundProvider())) {
			writeReporting(conversationsRef.child(convId).child("unread_count"), 0, "clear unread")
		}

		val attachedAt = messageListenerAttachedAt[convId] ?: nowIso()
		if (rejectedToastTracker.shouldToast(msgId, msg.rejected, msg.timestamp, attachedAt)) {
			Handler(Looper.getMainLooper()).post {
				Toast.makeText(getApplication(), msg.text, Toast.LENGTH_LONG).show()
			}
		}
	}

	private fun setupAwayModeListener() {
		// Away mode is global-only. Listen to the global flag.
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_globalAway.value = snapshot.getValue(Boolean::class.java) == true
			}
			override fun onCancelled(error: DatabaseError) {}
		}
		globalAwayRef.addValueEventListener(listener)
		subscriptions.add { globalAwayRef.removeEventListener(listener) }
	}

	private fun startWslAvailableListener() {
		val ref = database.getReference("global_settings/wsl_available")
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_wslAvailable.value = snapshot.getValue(Boolean::class.java) ?: true
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "wsl_available listener cancelled: $error")
			}
		}
		ref.addValueEventListener(listener)
		subscriptions.add { ref.removeEventListener(listener) }
	}

	private fun startSpawnOptionsListener() {
		val ref = database.getReference("spawn_options")
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_spawnOptions.value = try {
					snapshot.getValue(SpawnOptions::class.java)
				} catch (e: Exception) {
					android.util.Log.w("MainViewModel", "spawn_options parse failed: $e")
					null
				}
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "spawn_options listener cancelled: $error")
			}
		}
		ref.addValueEventListener(listener)
		subscriptions.add { ref.removeEventListener(listener) }
	}

	/**
	 * Listen to session_commands/<sessionId> for the open conversation screen [owner], one
	 * session at a time: the lists are too large to load for every session. A null
	 * session offers nothing.
	 */
	fun watchSessionCommands(owner: Any, sessionId: String?) {
		commandOwner = owner
		if (sessionId == commandSession) return
		commandListener?.let { database.getReference("session_commands/$commandSession").removeEventListener(it) }
		commandListener = null
		commandSession = sessionId
		_sessionCommands.value = emptyList()
		if (sessionId == null) return
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_sessionCommands.value = snapshot.child("commands").children.mapNotNull { node ->
					val entry = node.value as? Map<*, *> ?: return@mapNotNull null
					val name = entry["name"] as? String ?: return@mapNotNull null
					SlashCommand(name, entry["description"] as? String ?: "", entry["argument_hint"] as? String)
				}
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "session_commands listener cancelled ($sessionId): $error")
			}
		}
		commandListener = listener
		database.getReference("session_commands/$sessionId").addValueEventListener(listener)
	}

	/**
	 * Stop listening when the screen [owner] goes away. Going from one
	 * conversation to another, the old screen can leave after the new one has
	 * started, so a release by anyone but the current owner does nothing.
	 */
	fun releaseSessionCommands(owner: Any) {
		if (owner === commandOwner) watchSessionCommands(owner, null)
	}

	private val _lastWords = MutableStateFlow<LastWords?>(null)
	/** What the session whose details are open last said. */
	val lastWords: StateFlow<LastWords?> = _lastWords.asStateFlow()
	private var lastWordsSession: String? = null
	private var lastWordsListener: ValueEventListener? = null

	/** Listen to session_last/<sessionId> while its details are open; null stops. */
	fun watchLastWords(sessionId: String?) {
		if (sessionId == lastWordsSession) return
		lastWordsListener?.let { database.getReference("session_last/$lastWordsSession").removeEventListener(it) }
		lastWordsListener = null
		lastWordsSession = sessionId
		_lastWords.value = null
		if (sessionId == null) return
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) { _lastWords.value = lastWordsOf(snapshot.value as? Map<*, *>) }
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "session_last listener cancelled ($sessionId): $error")
			}
		}
		lastWordsListener = listener
		database.getReference("session_last/$sessionId").addValueEventListener(listener)
	}

	/** Send John's words to one session, by the way his replies to notifications go. */
	fun replyToSession(rec: RegistrySession, text: String) = sendReply(sessionReplyTo(rec), text)

	/** Send a reply that the message [messageId] offered to the agent that offered it. */
	fun takeOffer(convId: String, messageId: String, sender: String, text: String) {
		if (messageId in _takenOffers.value) return
		_takenOffers.update { it + messageId }
		val members = _conversationRows.value[convId]?.members.orEmpty()
		sendReply(offerReplyTo(convId, messageId, sender, members), text) { _takenOffers.update { it - messageId } }
		clearNotificationsOf(convId)
	}

	private fun sendReply(to: ReplyTo, text: String, onFailure: () -> Unit = {}) {
		viewModelScope.launch(Dispatchers.IO) {
			try {
				enqueueReply(getApplication(), to, text, note = null, spokenAtMs = System.currentTimeMillis(), shownId = "")
			} catch (e: java.io.IOException) {
				android.util.Log.e("MainViewModel", "A reply could not be stored", e)
				onFailure()
				MessageNotifier.postNotice(getApplication(), to.messageId, to, checkNotNull(replyNotice("failed", to.sender, text)))
			}
		}
	}

	private fun startMessageCommandListeners() {
		val ref = database.getReference("message_commands")
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				val parsed = mutableMapOf<String, QueuedCommand>()
				for (child in snapshot.children) {
					val key = child.key ?: continue
					PendingSendPolicy.parseQueued(child.value)?.let { parsed[key] = it }
				}
				_messageCommands.value = parsed
				_queuedReplies.value = snapshot.children.mapNotNullTo(mutableSetOf()) { queuedReplyConversation(it.value) }
				_seenSends.value = PendingSendPolicy.updateSeen(
					_seenSends.value, parsed, System.currentTimeMillis(), allCommandIds(),
				)
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "message_commands listener cancelled: $error")
			}
		}
		ref.addValueEventListener(listener)
		subscriptions.add { ref.removeEventListener(listener) }

		val connectedRef = database.getReference(".info/connected")
		val connectedListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_firebaseConnected.value = snapshot.getValue(Boolean::class.java) ?: false
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", ".info/connected listener cancelled: $error")
			}
		}
		connectedRef.addValueEventListener(connectedListener)
		subscriptions.add { connectedRef.removeEventListener(connectedListener) }
	}

	private fun allCommandIds(): Set<String> =
		_conversationRows.value.values.flatMapTo(mutableSetOf()) { row -> PendingSendPolicy.commandIdsIn(row.messages) }

	/**
	 * Listen to the widget data the server publishes: plan quota (quota/), the Anthropic
	 * service status (widget/status) and the server heartbeat (presence/server_at). Context
	 * rings are built from the sessions/ records in startSessionRegistryListeners.
	 */
	private fun startWidgetListeners() {
		val quotaRef = database.getReference("quota")
		val quotaListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_widgetQuota.value = try {
					quotaFromNode(snapshot.getValue(QuotaNode::class.java))
				} catch (e: Exception) {
					android.util.Log.w("MainViewModel", "quota parse failed", e)
					null
				}
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "quota listener cancelled: $error")
			}
		}
		quotaRef.addValueEventListener(quotaListener)
		subscriptions.add { quotaRef.removeEventListener(quotaListener) }

		val statusRef = database.getReference("widget/status")
		val statusListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_widgetStatus.value = try {
					snapshot.getValue(WidgetStatus::class.java)
				} catch (e: Exception) {
					android.util.Log.w("MainViewModel", "widget/status parse failed", e)
					null
				}
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "widget/status listener cancelled: $error")
			}
		}
		statusRef.addValueEventListener(statusListener)
		subscriptions.add { statusRef.removeEventListener(statusListener) }

		val prRef = database.getReference("pr_inbox")
		val prListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_prInbox.value = PrInboxState(
					inbox = parsePrInbox(snapshot.child("body").value as? String),
					bridgeAlive = snapshot.child("bridge_alive").value as? Boolean ?: true,
					waiting = (snapshot.child("waiting").value as? Number)?.toInt() ?: 0,
				)
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "pr_inbox listener cancelled: $error")
			}
		}
		prRef.addValueEventListener(prListener)
		subscriptions.add { prRef.removeEventListener(prListener) }

		val presenceRef = database.getReference("presence/server_at")
		val presenceListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_serverSeenAt.value = snapshot.getValue(String::class.java)
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "presence/server_at listener cancelled: $error")
			}
		}
		presenceRef.addValueEventListener(presenceListener)
		subscriptions.add { presenceRef.removeEventListener(presenceListener) }
	}

	/**
	 * Listen to the session registry the server mirrors from its in-memory SessionRegistry:
	 * every Claude Code session birth-to-death, keyed by cli_session_id, plus the human-ack
	 * timestamps keyed the same way. A per-child parse failure is logged and skipped rather
	 * than dropping the whole map.
	 */
	private fun startSessionRegistryListeners() {
		val sessionsRef = database.getReference("sessions")
		val sessionsListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				val map = mutableMapOf<String, RegistrySession>()
				for (child in snapshot.children) {
					val sessionId = child.key ?: continue
					try {
						child.getValue(RegistrySession::class.java)?.let { map[sessionId] = it }
					} catch (e: Exception) {
						android.util.Log.w("MainViewModel", "registry session parse failed: $sessionId", e)
					}
				}
				_registrySessions.value = map
				_widgetRings.value = ringsFromSessions(map)
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "sessions listener cancelled: $error")
			}
		}
		sessionsRef.addValueEventListener(sessionsListener)
		subscriptions.add { sessionsRef.removeEventListener(sessionsListener) }

		val sessionAcksRef = database.getReference("session_acks")
		val sessionAcksListener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				val map = mutableMapOf<String, String>()
				for (child in snapshot.children) {
					val sessionId = child.key ?: continue
					try {
						child.getValue(String::class.java)?.let { map[sessionId] = it }
					} catch (e: Exception) {
						android.util.Log.w("MainViewModel", "session ack parse failed: $sessionId", e)
					}
				}
				_sessionAcks.value = map
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "session_acks listener cancelled: $error")
			}
		}
		sessionAcksRef.addValueEventListener(sessionAcksListener)
		subscriptions.add { sessionAcksRef.removeEventListener(sessionAcksListener) }
	}

	private fun startConversationListener() {
		val ref = database.getReference("conversations")
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				val failures = mutableMapOf<String, String>()
				val summaries = snapshot.children.mapNotNull { convNode ->
					try {
						val convId = convNode.key ?: return@mapNotNull null
						val meta = convNode.child("meta")
						val title = meta.child("title").getValue(String::class.java) ?: convId
						val state = meta.child("state").getValue(String::class.java) ?: "active"
						val lastActivityAt = meta.child("last_activity_at").getValue(Double::class.java)
							?.let { java.time.Instant.ofEpochMilli((it * 1000.0).toLong()).toString() } ?: ""

						// Ended conversations stay visible in the list so users can review the
						// history and hide them manually when no longer wanted. ConversationRowComposable
						// gates state-mutating actions (Combine, End) on isActive=state=="active".

						val membersNode = convNode.child("members_active")
						val members = membersNode.children.mapNotNull { memberNode ->
							try {
								ConversationMember(
									cliSessionId = memberNode.child("cli_session_id").getValue(String::class.java) ?: return@mapNotNull null,
									sender = memberNode.child("sender").getValue(String::class.java) ?: return@mapNotNull null,
									alive = memberNode.child("alive").getValue(Boolean::class.java) ?: true,
								)
							} catch (e: Exception) {
								android.util.Log.w("MainViewModel", "member parse failed in ${convNode.key}: ${memberNode.key}", e)
								null
							}
						}

						val agentStatusNode = convNode.child("agent_status")
						val agentStatuses = mutableMapOf<String, AgentStatus>()
						for (asSnap in agentStatusNode.children) {
							val asKey = asSnap.key ?: continue
							val asState = asSnap.child("state").getValue(String::class.java) ?: continue
							val asDetail = asSnap.child("detail").getValue(String::class.java)
							val asUpdated = asSnap.child("updated_at").getValue(Long::class.java) ?: 0L
							if (asUpdated > 0L) {
								agentStatuses[asKey] = AgentStatus(asKey, asState, asDetail, asUpdated)
							}
						}

						val pendingResponses = convNode.child("pending_responses").getValue(Int::class.java) ?: 0
						val preview = convNode.child("meta").child("preview").getValue(String::class.java)
						val hidden = convNode.child("meta").child("hidden").getValue(Boolean::class.java) ?: false
						val continuedFrom = convNode.child("meta").child("continued_from").getValue(String::class.java)
						val unreadCount = convNode.child("unread_count").getValue(Int::class.java) ?: 0

						ConversationSummary(
							id = convId,
							title = title,
							state = state,
							members = members,
							lastActivityAt = lastActivityAt,
							hidden = hidden,
							unreadCount = unreadCount,
							pendingResponses = pendingResponses,
							preview = preview,
							continuedFrom = continuedFrom,
							agentStatuses = agentStatuses,
						)
					} catch (e: Exception) {
						val id = convNode.key ?: "?"
						android.util.Log.e("MainViewModel", "conversation parse failed: $id", e)
						failures[id] = e.javaClass.simpleName + ": " + (e.message ?: "")
						null
					}
				}
				_conversationParseFailures.value = failures
				maybeToastParseFailures(failures)
				_activeConversations.value = summaries
				mergeSummariesIntoRows(summaries)
			}

			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "conversations listener cancelled: $error")
			}
		}
		ref.addValueEventListener(listener)
		subscriptions.add { ref.removeEventListener(listener) }
	}

	/**
	 * Fold the latest list of active ConversationSummary objects into _conversationRows,
	 * preserving any existing per-conv runtime state. Conversations missing from the new
	 * summary list are dropped from _conversationRows.
	 */
	private fun mergeSummariesIntoRows(summaries: List<ConversationSummary>) {
		val current = _conversationRows.value
		val next = mutableMapOf<String, ConversationRow>()
		val incomingIds = summaries.map { it.id }.toSet()
		for (s in summaries) {
			val existing = current[s.id]
			if (existing == null) {
				next[s.id] = ConversationRow(summary = s)
			} else {
				next[s.id] = existing.copy(summary = s)
			}
		}
		// Carry the synthetic _admin row forward: it has no backing ConversationSummary
		// in /conversations, so the incomingIds filter above would otherwise drop it (R3).
		current[ADMIN_CONVERSATION_ID]?.let { next[ADMIN_CONVERSATION_ID] = it }
		// Drop rows for conversations no longer in the active set.
		// (Anything in `current` whose key is NOT in incomingIds is implicitly excluded.)
		_conversationRows.value = next

		// Flush any messages buffered while these conversations had no row yet (REV-201).
		val appeared = next.keys - current.keys
		for (convId in appeared) {
			if (isSyntheticConversation(convId)) continue
			val buffered = messageBuffer.drain(convId)
			for ((msgId, msg) in buffered) addMessageToConversation(convId, msgId, msg)
			latestPendingByConv[convId]?.let { applyAuthoritativePending(convId, it) }
		}

		// Vanished selection falls back to null, not an arbitrary row: the Page B route's
		// DisposableEffect owns real selection, so an arbitrary pick would zero that row's
		// unread on every arriving message (REV-208).
		val sel = _selectedConversationId.value
		if (sel != null && sel !in incomingIds) {
			_selectedConversationId.value = null
		}
	}

	/**
	 * Watch the conversations root; attach a per-conversation messages/<id> listener as each appears/disappears.
	 * Messages route directly into the per-conversation row via addMessageToConversation.
	 */
	private fun startConversationMessageSubscriptions() {
		val listener = object : ChildEventListener {
			override fun onChildAdded(snapshot: DataSnapshot, previousChildName: String?) {
				val convId = snapshot.key ?: return
				attachConversationMessageListener(convId)
				attachConversationPendingListener(convId)
			}
			override fun onChildChanged(snapshot: DataSnapshot, previousChildName: String?) {}
			override fun onChildRemoved(snapshot: DataSnapshot) {
				val convId = snapshot.key ?: return
				detachConversationMessageListener(convId)
				detachConversationPendingListener(convId)
			}
			override fun onChildMoved(snapshot: DataSnapshot, previousChildName: String?) {}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "conversations child listener cancelled: $error")
			}
		}
		conversationsRef.addChildEventListener(listener)
		subscriptions.add { conversationsRef.removeEventListener(listener) }
	}

	private fun attachConversationMessageListener(convId: String) {
		if (conversationMessageListeners.containsKey(convId)) return
		messageListenerAttachedAt[convId] = nowIso()
		val messagesRef = database.getReference("messages/$convId")
		val listener = object : ChildEventListener {
			override fun onChildAdded(snap: DataSnapshot, prev: String?) {
				val msgId = snap.key ?: return
				routeConversationMessage(convId, msgId, snap)
			}
			override fun onChildChanged(snap: DataSnapshot, prev: String?) {
				val msgId = snap.key ?: return
				routeConversationMessage(convId, msgId, snap)
			}
			override fun onChildRemoved(snap: DataSnapshot) {}
			override fun onChildMoved(snap: DataSnapshot, prev: String?) {}
			override fun onCancelled(error: DatabaseError) {}
		}
		conversationMessageListeners[convId] = listener
		messagesRef.addChildEventListener(listener)
	}

	private fun detachConversationMessageListener(convId: String) {
		val listener = conversationMessageListeners.remove(convId) ?: return
		database.getReference("messages/$convId").removeEventListener(listener)
	}

	private fun attachConversationPendingListener(convId: String) {
		if (conversationPendingListeners.containsKey(convId)) return
		val ref = conversationsRef.child(convId).child("pending_questions")
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				val parsed = mutableMapOf<String, Pending>()
				for (child in snapshot.children) {
					val requestId = child.key ?: continue
					val p = pendingFromNode(
						requestId = requestId,
						sender = child.child("sender").getValue(String::class.java),
						questionText = child.child("questionText").getValue(String::class.java),
						cancelled = child.child("cancelled").getValue(Boolean::class.java) ?: false,
						msgId = child.child("msgId").getValue(String::class.java),
						suggestions = child.child("suggestions").getValue(object :
							com.google.firebase.database.GenericTypeIndicator<List<String>>() {}),
						cliSessionId = child.child("cliSessionId").getValue(String::class.java),
						background = child.child("background").getValue(Boolean::class.java) ?: false,
					)
					if (p != null) parsed[requestId] = p
				}
				applyAuthoritativePending(convId, parsed)
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "pending_questions listener cancelled ($convId): $error")
			}
		}
		conversationPendingListeners[convId] = listener
		ref.addValueEventListener(listener)
	}

	private fun detachConversationPendingListener(convId: String) {
		val listener = conversationPendingListeners.remove(convId) ?: return
		conversationsRef.child(convId).child("pending_questions").removeEventListener(listener)
		latestPendingByConv.remove(convId)
		localAnswers.clear(convId)
	}

	private fun applyAuthoritativePending(convId: String, parsed: Map<String, Pending>) {
		// The node is truth: an answered/cancelled question is DELETED server-side, so
		// presence == pending. Locally-answered entries the node still lists are
		// suppressed until it catches up (see LocalAnswerSuppression).
		val previous = latestPendingByConv[convId].orEmpty()
		val effective = localAnswers.reconcile(convId, parsed, previous)
		latestPendingByConv[convId] = parsed
		val row = _conversationRows.value[convId] ?: return
		val newMap = _conversationRows.value.toMutableMap()
		newMap[convId] = row.copy(pendingQuestions = effective)
		_conversationRows.value = newMap
	}

	private fun routeConversationMessage(convId: String, msgId: String, snap: DataSnapshot) {
		try {
			val msg = snap.getValue(ChannelMessage::class.java) ?: return
			addMessageToConversation(convId, msgId, msg)
		} catch (e: Exception) {
			android.util.Log.e("MainViewModel", "MALFORMED MESSAGE at messages/$convId/$msgId: ${e.message}")
		}
	}

	// --- Public actions ---

	/** Phone-side: select a conversation by convId. */
	fun selectConversation(convId: String) {
		_selectedConversationId.value = convId
		// The synthetic _admin row has no Firebase node; never write under conversations/_admin (R3).
		if (isSyntheticConversation(convId)) return
		// Clear the server-maintained unread badge so the indicator drops on every device.
		writeReporting(conversationsRef.child(convId).child("unread_count"), 0, "clear unread")
		clearNotificationsOf(convId)
	}

	/** The app is in front again, and shows the conversation it was left on. */
	fun lookAgain() {
		_selectedConversationId.value?.let(::selectConversation)
	}

	/** [convId] is no longer on the screen. Another may have taken its place already. */
	fun leaveConversation(convId: String) {
		// What came in while he was looking at it has been seen as well.
		if (!isSyntheticConversation(convId)) clearNotificationsOf(convId)
		if (_selectedConversationId.value == convId) _selectedConversationId.value = null
	}

	private fun clearNotificationsOf(convId: String) {
		viewModelScope.launch(Dispatchers.IO) { MessageNotifier.clearConversation(getApplication(), convId) }
	}

	fun closeMarkdownViewer() {
		_markdownViewerContent.value = null
	}

	/**
	 * setValue with failure reporting. RTDB writes are otherwise fire-and-forget:
	 * a permission-denied rejection (rules change, auth loss) vanishes silently
	 * and the UI acts as if the write landed - a first-launch credential failure
	 * made spawn commands disappear with no error anywhere. Fail loudly instead.
	 */
	private fun writeReporting(ref: DatabaseReference, value: Any?, label: String) {
		ref.setValue(value).addOnFailureListener { e ->
			android.util.Log.e("MainViewModel", "write failed: $label", e)
			Handler(Looper.getMainLooper()).post {
				Toast.makeText(getApplication(), writeFailureToastText(label, e.message), Toast.LENGTH_LONG).show()
			}
		}
	}

	/** Phone-side: mark a message opened given the convId (no bridge lookup needed). */
	fun markMessageOpened(convId: String, msgId: String) {
		if (isSyntheticConversation(convId)) return  // no Firebase node for _admin (R3)
		writeReporting(database.getReference("messages/$convId/$msgId/opened"), true, "mark opened")
	}

	/**
	 * Phone-side: submit a reply for a specific conversation. `requestId` is non-null by
	 * construction: the ReplyInputBar only opens when an active pending question is
	 * selected, and every pending question carries a request_id. The reply lands at
	 * /answers/<convId>/<requestId>, the conversation-scoped path the server watches.
	 */
	fun submitReplyForConversation(convId: String, sender: String, text: String, requestId: String) {
		writeReporting(database.getReference("answers/$convId/$requestId"), mapOf(
			"text" to text,
			"sender" to sender,
			"request_id" to requestId,
			"written_at" to nowIso(),
		), "send reply")
		// Optimistically remove from pending so the row indicator clears immediately.
		localAnswers.add(convId, requestId)
		val row = _conversationRows.value[convId] ?: return
		val newPending = row.pendingQuestions.filterKeys { it != requestId }
		val newMap = _conversationRows.value.toMutableMap()
		newMap[convId] = row.copy(pendingQuestions = newPending)
		_conversationRows.value = newMap
	}

	fun requestAwayModeToggle(cwdKey: String?, desired: Boolean) {
		// Per-cwd away mode was retired. Both global and per-channel toggles operate
		// on the global flag only. cwdKey parameter is retained for call-site compatibility
		// but is not used for routing.
		if (desired) {
			enterGlobalAway()
			return
		}
		val sections = buildBulkRespondSectionsForGlobal()
		if (sections.isEmpty()) {
			exitGlobalAway()
		} else {
			_pendingExitToggle.value = PendingExitToggle(
				payload = BulkRespondPayload(
					sections = sections,
					defaultText = BULK_RESPOND_DEFAULT_TEXT,
				),
			)
		}
	}

	private fun buildBulkRespondSectionForRow(row: ConversationRow): BulkRespondSection? {
		// Group by conversation; label by the conversation title, falling back to the
		// member roster when the title is blank (R4). Client-only; the server returns a
		// flat pending list and does not build sections.
		val entries = row.pendingQuestions.values
			.filter { !it.cancelled }
			.map { BulkRespondEntry(it.requestId, it.sender, it.questionText) }
		if (entries.isEmpty()) return null
		return BulkRespondSection(label = bulkRespondSectionLabel(row.title, row.memberRoster), entries = entries)
	}

	private fun buildBulkRespondSectionsForGlobal(): List<BulkRespondSection> {
		// Aggregate sections across every conversation row that holds pending questions.
		// We do NOT filter by awayMode here: the server clears all per-channel overrides
		// on a successful global flip, so every pending IS in scope of the transition.
		return _conversationRows.value.values
			.mapNotNull { buildBulkRespondSectionForRow(it) }
	}

	/** Phone-side hide by convId. */
	fun hideConversation(convId: String) {
		if (isSyntheticConversation(convId)) return  // _admin is not hideable; no Firebase node (R3)
		writeReporting(conversationsRef.child(convId).child("meta").child("hidden"), true, "hide conversation")
	}

	/** Phone-side unhide by convId. */
	fun unhideConversation(convId: String) {
		writeReporting(conversationsRef.child(convId).child("meta").child("hidden"), false, "unhide conversation")
		_selectedConversationId.value = convId
	}

	fun submitExitToggleDecision(decision: String, defaultText: String?) {
		val pending = _pendingExitToggle.value ?: return
		_pendingExitToggle.value = null
		exitGlobalAway(decision = decision, defaultText = defaultText)
	}

	fun cancelExitToggle() {
		_pendingExitToggle.value = null
	}

	/**
	 * T-027 conversation-aware spawn. Writes a structured spawn_commands record.
	 * Also auto-enables away mode if not already on (Task 38).
	 * Returns true if away mode was auto-enabled (caller can show a toast).
	 */
	fun spawnSession(
		surface: String,
		project: String,
		prompt: String,
		targetConversationId: String?,
		model: String?,
		effort: String?,
	): Boolean {
		updateProjectMru(project)
		val wasAwayOff = !_globalAway.value
		if (wasAwayOff) {
			enterGlobalAway()
		}
		val record = mutableMapOf<String, Any>(
			"type" to "fresh",
			"agent" to "claude",
			"surface" to surface,
			"project" to project,
			"issued_at" to nowIso(),
		)
		if (prompt.isNotBlank()) record["prompt"] = prompt
		if (targetConversationId != null) record["target_conversation_id"] = targetConversationId
		if (!model.isNullOrBlank()) record["model"] = model
		if (!effort.isNullOrBlank()) record["effort"] = effort
		writeReporting(database.getReference("spawn_commands").push(), record, "spawn")
		return wasAwayOff
	}

	// --- Session registry board command writers (convening chunk 4) ---

	/** Change a running session's model and effort; null means the session's own. */
	fun controlSession(sessionId: String, model: String?, effort: String?) {
		val record = mutableMapOf<String, Any>("session_id" to sessionId, "issued_at" to nowIso())
		if (model != null) record["model"] = model
		if (effort != null) record["effort"] = effort
		writeReporting(database.getReference("session_control_commands").push(), record, "change model")
	}

	/** Stop a session's turn, the command it is running and its background subagents. */
	fun stopSession(sessionId: String) {
		val record = mapOf("session_id" to sessionId, "issued_at" to nowIso())
		writeReporting(database.getReference("stop_commands").push(), record, "stop session")
	}

	/** Listen to one respond round for the screen [owner]. A whole round is loaded only while it is open. */
	fun watchPrRound(owner: Any, key: String) {
		val before = prRoundWatch.key
		if (!prRoundWatch.claim(owner, key)) return
		stopPrRound(before)
		_prRound.value = PrRoundState(key)
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				if (prRoundWatch.key != key) return
				val round = parsePrRound(snapshot.child("body").value as? String)
				_prRound.value = PrRoundState(key, round?.let { prKeepReadable(_prRound.value.round, it) }, gone = !snapshot.exists())
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "pr_rounds listener cancelled ($key): $error")
			}
		}
		prRoundListener = listener
		database.getReference("pr_rounds/${prRoundNode(key)}").addValueEventListener(listener)
	}

	fun togglePrSummary() {
		_prSummaryHidden.value = !_prSummaryHidden.value
	}

	/** Stop listening when the screen [owner] goes away; a screen that opened since keeps the round. */
	fun releasePrRound(owner: Any) {
		val key = prRoundWatch.key
		if (!prRoundWatch.release(owner)) return
		stopPrRound(key)
		_prRound.value = PrRoundState()
	}

	private fun stopPrRound(key: String?) {
		prRoundListener?.let { database.getReference("pr_rounds/${prRoundNode(key.orEmpty())}").removeEventListener(it) }
		prRoundListener = null
	}

	/**
	 * Ask something of a round through the PR bridge; whether it was sent. [place] (prPlace) names where it was asked, so its
	 * outcome shows there; [phase], where the round stood. Nothing is written while offline: the write would go out by itself
	 * later, when John no longer expects it.
	 */
	fun sendPrCommand(place: String, action: String, args: org.json.JSONObject, phase: String?): Boolean {
		if (!_firebaseConnected.value) {
			Toast.makeText(getApplication(), "You are offline, so nothing was sent.", Toast.LENGTH_LONG).show()
			return false
		}
		val ref = database.getReference("pr_commands").push()
		val id = ref.key ?: return false
		val sent = PrSent(action, System.currentTimeMillis(), phase, null)
		_prSent.value = prSentAfter(_prSent.value, place, sent)
		val result = database.getReference("pr_results/$id")
		// One listener to a place: an answer that never comes leaves its own until something else is asked there.
		prResultListeners.remove(place)?.invoke()
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				val state = snapshot.child("state").value as? String ?: return
				result.removeEventListener(this)
				cushionDrafts.settled(place)
				// A later press in the same place shows its own outcome.
				if (_prSent.value[place]?.sentAtMs == sent.sentAtMs) {
					_prSent.value += place to sent.copy(result = PrResult(state, snapshot.child("text").value as? String ?: ""))
				}
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "pr_results listener cancelled ($id): $error")
			}
		}
		prResultListeners[place] = { result.removeEventListener(listener) }
		result.addValueEventListener(listener)
		writeReporting(ref, mapOf("action" to action, "args" to args.toString(), "issued_at" to nowIso()), "$action ${args.optString("key")}")
		return true
	}

	/** Forget what was last asked in a place, once its outcome has been read. */
	fun clearPrSent(place: String) {
		_prSent.value -= place
	}

	/** One tap on a usage limit's + or -. What became of the change before it goes: the number now shows this one. */
	fun stepAutoLimit(set: String, window: String, held: Int, up: Boolean) {
		clearPrSent(autoLimitPlace(set, window))
		cushionDrafts.tap(set, window, held, up)
	}

	/** Listen to the usage page for the screen [owner], and ask the PR bridge to read it now. */
	fun watchAuto(owner: Any) {
		if (!autoWatch.claim(owner, "usage")) return
		val listener = object : ValueEventListener {
			override fun onDataChange(snapshot: DataSnapshot) {
				_autoPage.value = parseAutoPage(snapshot.child("body").value as? String)
			}
			override fun onCancelled(error: DatabaseError) {
				android.util.Log.w("MainViewModel", "pr_auto listener cancelled: $error")
			}
		}
		autoListener = listener
		database.getReference("pr_auto").addValueEventListener(listener)
		requestAutoRefresh()
	}

	/** Stop listening when the screen [owner] goes away; one that opened since keeps the page. */
	fun releaseAuto(owner: Any) {
		if (!autoWatch.release(owner)) return
		autoListener?.let { database.getReference("pr_auto").removeEventListener(it) }
		autoListener = null
	}

	/** Ask the PR bridge to read the usage page's data now; nothing while offline, since the page is read every few minutes anyway. */
	fun requestAutoRefresh() {
		if (!_firebaseConnected.value) return
		writeReporting(database.getReference("pr_commands").push(), mapOf("action" to "auto_refresh", "issued_at" to nowIso()), "refresh usage")
	}

	/** Ask the PR bridge to read the pull request lists now. */
	fun requestPrRefresh() {
		val record = mapOf("action" to "refresh", "issued_at" to nowIso())
		writeReporting(database.getReference("pr_commands").push(), record, "refresh pull requests")
	}

	/** Ask a session to save its notes and let a fresh one take over its terminal and conversation. */
	fun handOffSession(sessionId: String) {
		val record = mapOf("session_id" to sessionId, "issued_at" to nowIso())
		writeReporting(database.getReference("handoff_commands").push(), record, "hand off session")
	}

	/** Acknowledge a session's current state (e.g. dismiss a stale/ended badge on the board). */
	fun ackSession(sessionId: String) {
		writeReporting(database.getReference("session_acks/$sessionId"), nowIso(), "ack session")
	}

	/**
	 * Convene one or more sessions into a conversation - either a brand-new one ("new") or
	 * an existing conversation id. Deliberately does NOT touch away mode: convening is a
	 * routing operation, not a spawn, and must not have the side effect of forcing away mode on.
	 */
	fun conveneSessions(sessionIds: List<String>, target: String, title: String?) {
		val record = mutableMapOf<String, Any>(
			"session_ids" to sessionIds,
			"target" to target,
			"issued_at" to nowIso(),
		)
		if (!title.isNullOrBlank()) record["title"] = title
		writeReporting(database.getReference("convene_commands").push(), record, "convene")
	}

	/**
	 * Push free-form phone-typed text into a conversation's message queue. Like
	 * conveneSessions, this is a routing operation, not a spawn, and deliberately does
	 * NOT touch away mode.
	 */
	fun sendMessageToConversation(convId: String, text: String) {
		writeReporting(
			database.getReference("message_commands").push(),
			mapOf(
				"conversation_id" to convId,
				"text" to text,
				"issued_at" to nowIso(),
			),
			"send message",
		)
		// What came in while he was looking at it, he has now answered.
		clearNotificationsOf(convId)
	}

	// Forget a send locally BEFORE its command disappears, so this device does not
	// then read the deletion as a failed delivery.
	private fun forgetSend(key: String) {
		_seenSends.value = _seenSends.value - key
	}

	fun withdrawQueuedMessage(key: String) {
		forgetSend(key)
		writeReporting(database.getReference("message_commands/$key"), null, "cancel message")
	}

	fun retryMessage(convId: String, key: String, text: String) {
		forgetSend(key)
		if (key in _messageCommands.value) {
			writeReporting(database.getReference("message_commands/$key"), null, "discard message")
		}
		sendMessageToConversation(convId, text)
	}

	fun dismissUndelivered(key: String) = forgetSend(key)

	/**
	 * Resume a dormant session from the board. Mirrors spawnSession's away-mode auto-enable:
	 * returns true if away mode was off and this call turned it on, so the caller can toast.
	 */
	fun resumeSession(sessionId: String, targetConversationId: String?, prompt: String?): Boolean {
		val wasAwayOff = !_globalAway.value
		if (wasAwayOff) {
			enterGlobalAway()
		}
		val record = mutableMapOf<String, Any>(
			"type" to "resume_session",
			"session_id" to sessionId,
			"issued_at" to nowIso(),
		)
		if (targetConversationId != null) record["target_conversation_id"] = targetConversationId
		if (!prompt.isNullOrBlank()) record["prompt"] = prompt
		writeReporting(database.getReference("spawn_commands").push(), record, "resume session")
		return wasAwayOff
	}

	// --- Conversation command writers ---

	fun endConversation(conversationId: String) {
		writeReporting(database.getReference("force_end_commands").push(), mapOf(
			"conversation_id" to conversationId,
			"issued_at" to nowIso(),
		), "end conversation")
	}

	fun resumeConversation(sourceConversationId: String, newPrompt: String?) {
		val record = mutableMapOf<String, Any>(
			"type" to "resume",
			"source_conversation_id" to sourceConversationId,
			"issued_at" to nowIso(),
		)
		if (newPrompt != null) record["prompt"] = newPrompt
		writeReporting(database.getReference("spawn_commands").push(), record, "resume conversation")
	}

	fun combineConversations(sourceConversationId: String, targetConversationId: String) {
		writeReporting(database.getReference("combine_commands").push(), mapOf(
			"source_conversation_id" to sourceConversationId,
			"target_conversation_id" to targetConversationId,
			"issued_at" to nowIso(),
		), "combine")
	}

	// --- Status request (phone -> server command queue) ---

	/**
	 * Trigger a fresh Claude status check. Pushes a command the server's status_request
	 * dispatcher routes to the status service, which publishes to widget/status, which this
	 * view-model reads back.
	 * Mirrors the away_mode_commands push pattern. This is the phone's trigger path - NOT an HTTP call.
	 */
	fun requestStatusCheckAll() {
		writeReporting(
			database.getReference("widget/status_request").push(),
			mapOf("type" to "check_all", "issued_at" to nowIso()),
			"status check all",
		)
	}

	/** Stop the server's status watch loops for all services, via the same command queue. */
	fun stopAllStatusWatches() {
		writeReporting(
			database.getReference("widget/status_request").push(),
			mapOf("type" to "stop_all", "issued_at" to nowIso()),
			"status watch stop all",
		)
	}

	// --- Away mode command emitters ---

	private fun enterGlobalAway() {
		writeReporting(awayCommandsRef.push(), mapOf("type" to "enter_global", "issued_at" to nowIso()), "enter away mode")
	}

	private fun exitGlobalAway(decision: String? = null, defaultText: String? = null) {
		val payload = mutableMapOf<String, Any>(
			"type" to "exit_global",
			"issued_at" to nowIso(),
		)
		if (decision != null) payload["decision"] = decision
		if (defaultText != null) payload["default_text"] = defaultText
		writeReporting(awayCommandsRef.push(), payload, "exit away mode")
	}

	// --- Utilities ---

	fun saveFileToDownloads(context: Context, url: String, fileName: String) {
		if (!url.startsWith("http://") && !url.startsWith("https://")) {
			Toast.makeText(context, "Invalid URL", Toast.LENGTH_SHORT).show()
			return
		}
		try {
			val request = DownloadManager.Request(Uri.parse(url))
				.setTitle(fileName)
				.setDescription("Downloading file from Switchboard")
				.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
				.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
				.setAllowedOverMetered(true)
				.setAllowedOverRoaming(true)

			val downloadManager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
			downloadManager.enqueue(request)
			Toast.makeText(context, "Download started...", Toast.LENGTH_SHORT).show()
		} catch (e: Exception) {
			Toast.makeText(context, "Failed to start download: ${e.message}", Toast.LENGTH_LONG).show()
		}
	}

	fun downloadAndOpenFile(context: Context, url: String, fileName: String) {
		if (!url.startsWith("http://") && !url.startsWith("https://")) {
			Toast.makeText(context, "Invalid URL", Toast.LENGTH_SHORT).show()
			return
		}
		val client = OkHttpClient()
		val request = Request.Builder().url(url).build()
		client.newCall(request).enqueue(object : okhttp3.Callback {
			override fun onFailure(call: okhttp3.Call, e: IOException) {
				Handler(Looper.getMainLooper()).post {
					Toast.makeText(context, "Download failed: ${e.message}", Toast.LENGTH_LONG).show()
				}
			}
			override fun onResponse(call: okhttp3.Call, response: okhttp3.Response) {
				val body = response.body
				if (!response.isSuccessful || body == null) {
					val errorMsg = try { body?.string()?.take(100) ?: "" } catch (e: Exception) { "" }
					Handler(Looper.getMainLooper()).post {
						Toast.makeText(context, "Server error: ${response.code} $errorMsg", Toast.LENGTH_LONG).show()
					}
					return
				}
				val ext = fileName.substringAfterLast('.', "")
				val nameWithoutExt = fileName.substringBeforeLast('.')
				val safeBase = nameWithoutExt.replace(Regex("[^a-zA-Z0-9.\\-_]"), "_").take(50)
				val safeFileName = if (ext.isNotEmpty() && ext != fileName) "$safeBase.$ext" else safeBase
				val file = File(context.cacheDir, safeFileName)
				try {
					FileOutputStream(file).use { output -> body.byteStream().copyTo(output) }
					Handler(Looper.getMainLooper()).post { openFile(context, file) }
				} catch (e: IOException) {
					Handler(Looper.getMainLooper()).post {
						Toast.makeText(context, "Save failed: ${e.message}", Toast.LENGTH_LONG).show()
					}
				}
			}
		})
	}

	private fun openFile(context: Context, file: File) {
		val fileName = file.name
		if (fileName.endsWith(".md", ignoreCase = true) || fileName.endsWith(".txt", ignoreCase = true)) {
			try {
				val content = file.readText()
				_markdownViewerContent.value = fileName to content
				return
			} catch (e: Exception) {
				android.util.Log.e("MainViewModel", "Failed to read file for viewer: ${e.message}")
			}
		}

		try {
			val uri: Uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
			val mimeType = context.contentResolver.getType(uri) ?: "application/octet-stream"
			val intent = Intent(Intent.ACTION_VIEW).apply {
				setDataAndType(uri, mimeType)
				addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
			val chooser = Intent.createChooser(intent, "Open ${file.name}")
			chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			context.startActivity(chooser)
		} catch (e: Exception) {
			Handler(Looper.getMainLooper()).post {
				Toast.makeText(context, "Cannot open file: ${e.message}", Toast.LENGTH_LONG).show()
			}
		}
	}

	private fun nowIso(): String = DateTimeFormatter.ISO_INSTANT.format(Instant.now())
}
