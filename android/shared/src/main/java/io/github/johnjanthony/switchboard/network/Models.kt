package io.github.johnjanthony.switchboard.network

import com.google.firebase.database.IgnoreExtraProperties
import com.google.firebase.database.PropertyName

@IgnoreExtraProperties
data class ChannelMessage(
	@get:PropertyName("sender") @set:PropertyName("sender") var sender: String = "",
	@get:PropertyName("type") @set:PropertyName("type") var type: String = "",
	@get:PropertyName("text") @set:PropertyName("text") var text: String = "",
	@get:PropertyName("url") @set:PropertyName("url") var url: String? = null,
	@get:PropertyName("request_id") @set:PropertyName("request_id") var request_id: String? = null,
	@get:PropertyName("timestamp") @set:PropertyName("timestamp") var timestamp: String? = null,
	@get:PropertyName("format") @set:PropertyName("format") var format: String = "plain",
	@get:PropertyName("suggestions") @set:PropertyName("suggestions") var suggestions: List<String>? = null,
	@get:PropertyName("filename") @set:PropertyName("filename") var filename: String? = null,
	@get:PropertyName("cancelled") @set:PropertyName("cancelled") var cancelled: Boolean = false,
	@get:PropertyName("rejected") @set:PropertyName("rejected") var rejected: Boolean = false,
	@get:PropertyName("title") @set:PropertyName("title") var title: String? = null,
	@get:PropertyName("attached_to_msg_id") @set:PropertyName("attached_to_msg_id") var attached_to_msg_id: String? = null,
	@get:PropertyName("opened") @set:PropertyName("opened") var opened: Boolean = false,
	@get:PropertyName("command_id") @set:PropertyName("command_id") var command_id: String? = null,
)

data class Pending(
	val sender: String,
	val requestId: String,
	val questionText: String,
	val cancelled: Boolean = false,
	val msgId: String? = null,
	val suggestions: List<String>? = null,
	val cliSessionId: String? = null,
	/** Its agent does not wait on it, so a message to the agent leaves it open. */
	val background: Boolean = false,
)

const val AGENT_STATUS_RECENCY_MS = 30L * 60L * 1000L  // 30 minutes

data class AgentStatus(
	val sender: String,
	val state: String,        // "thinking" | "waiting" | "tool:<name>"
	val detail: String?,
	val updatedAt: Long       // epoch ms
) {
	fun isFresh(now: Long = System.currentTimeMillis()): Boolean =
		(now - updatedAt) < AGENT_STATUS_RECENCY_MS
}

data class BulkRespondSection(
	val label: String,
	val entries: List<BulkRespondEntry>,
)

data class BulkRespondEntry(
	val requestId: String,
	val sender: String,
	val questionText: String,
)

data class BulkRespondPayload(
	val sections: List<BulkRespondSection>,
	val defaultText: String,
)

data class PendingExitToggle(
	val payload: BulkRespondPayload,
)

// --- Conversation model (post T-027 / 2026-05-19 conversations redesign) ---
// ConversationSummary / ConversationRow are the phone's primary data model.
// Real conversations are read from /conversations/<id>/...

data class ConversationMember(
	val cliSessionId: String = "",
	val sender: String = "",
	val alive: Boolean = true,
)

data class ConversationSummary(
	val id: String,
	val title: String,
	val state: String,  // "active" | "ended"
	val members: List<ConversationMember>,
	val lastActivityAt: String,
	val hidden: Boolean = false,
	val unreadCount: Int = 0,
	val pendingResponses: Int = 0,
	val preview: String? = null,
	val continuedFrom: String? = null,  // conv_id this conversation was resumed from, if any
	val agentStatuses: Map<String, AgentStatus> = emptyMap(),  // keyed by sender
) {
	/** Comma-separated list of member sender names for display. */
	val memberRoster: String
		get() = members.joinToString(", ") { it.sender }
}

/**
 * View-model composite for the phone. Wraps a [ConversationSummary]
 * (Firebase-mirrored conversation state) with per-conversation runtime state:
 * messages, pending questions, and the answered-question set.
 */
data class ConversationRow(
	val summary: ConversationSummary,
	val messages: List<Pair<String, ChannelMessage>> = emptyList(),
	val pendingQuestions: Map<String, Pending> = emptyMap(),
	val answeredQuestionMsgIds: Set<String> = emptySet(),
) {
	val id: String get() = summary.id
	val title: String get() = summary.title
	val displayCount: Int get() = kotlin.math.max(summary.unreadCount, summary.pendingResponses)
	val hidden: Boolean get() = summary.hidden
	val preview: String? get() = summary.preview
	val continuedFrom: String? get() = summary.continuedFrom
	val lastActivityAt: String get() = summary.lastActivityAt
	/** Freshest live agent status across all members, or null if none qualify. */
	val agentStatus: AgentStatus?
		get() = summary.agentStatuses.values
			.filter { it.isFresh() }
			.maxByOrNull { it.updatedAt }
	val memberRoster: String get() = summary.memberRoster
	val state: String get() = summary.state
	val members: List<ConversationMember> get() = summary.members
}

// --- Watchtower widget hub (T-180): rings / quota / status read from widget/* ---
// Mirrors ChannelMessage's @PropertyName style so Firebase getValue(Class) maps the
// server's snake_case nodes. Every field is defaulted so the no-arg constructor
// getValue requires exists. @IgnoreExtraProperties drops fields we do not render
// yet (e.g. status.incidents) instead of throwing.

@IgnoreExtraProperties
data class WidgetRing(
	@get:PropertyName("pct") @set:PropertyName("pct") var pct: Double = 0.0,
	@get:PropertyName("model") @set:PropertyName("model") var model: String = "",
	@get:PropertyName("status") @set:PropertyName("status") var status: String = "",
	@get:PropertyName("context_tokens") @set:PropertyName("context_tokens") var contextTokens: Long = 0L,
	@get:PropertyName("window") @set:PropertyName("window") var window: Long = 0L,
	@get:PropertyName("is_error") @set:PropertyName("is_error") var isError: Boolean = false,
)

@IgnoreExtraProperties
data class WidgetQuotaWindow(
	@get:PropertyName("pct") @set:PropertyName("pct") var pct: Double = 0.0,
	@get:PropertyName("resets_at") @set:PropertyName("resets_at") var resetsAt: String = "",
)

@IgnoreExtraProperties
data class WidgetQuota(
	@get:PropertyName("session") @set:PropertyName("session") var session: WidgetQuotaWindow? = null,
	@get:PropertyName("weekly") @set:PropertyName("weekly") var weekly: WidgetQuotaWindow? = null,
	@get:PropertyName("polled_at") @set:PropertyName("polled_at") var polledAt: String = "",
)

// --- Account plan usage: mirrors the server-written quota/ node (server/quota_store.py).
// percent_used is 0-100 here; the widget DTOs the screens read carry 0-1 fractions.

@IgnoreExtraProperties
data class QuotaNodeWindow(
	@get:PropertyName("percent_used") @set:PropertyName("percent_used") var percentUsed: Double? = null,
	@get:PropertyName("resets_at") @set:PropertyName("resets_at") var resetsAt: String? = null,
)

@IgnoreExtraProperties
data class QuotaNode(
	@get:PropertyName("five_hour") @set:PropertyName("five_hour") var fiveHour: QuotaNodeWindow? = null,
	@get:PropertyName("seven_day") @set:PropertyName("seven_day") var sevenDay: QuotaNodeWindow? = null,
	@get:PropertyName("received_at") @set:PropertyName("received_at") var receivedAt: String? = null,
)

@IgnoreExtraProperties
data class WidgetStatus(
	@get:PropertyName("level") @set:PropertyName("level") var level: String = "unknown",
	@get:PropertyName("description") @set:PropertyName("description") var description: String = "",
	@get:PropertyName("watch_state") @set:PropertyName("watch_state") var watchState: String = "idle",
	@get:PropertyName("dot_visible") @set:PropertyName("dot_visible") var dotVisible: Boolean = false,
	@get:PropertyName("has_data") @set:PropertyName("has_data") var hasData: Boolean = false,
	@get:PropertyName("button") @set:PropertyName("button") var button: String = "check",
	@get:PropertyName("fetched_at") @set:PropertyName("fetched_at") var fetchedAt: String = "",
)

// --- Session registry board (convening chunk 4): mirrors server SessionRecord from sessions/*.
// pending_notices is deliberately omitted - the board never renders queued notices, and
// @IgnoreExtraProperties absorbs it along with any other field we do not yet render.

@IgnoreExtraProperties
data class RegistrySession(
	@get:PropertyName("cli_session_id") @set:PropertyName("cli_session_id") var cliSessionId: String = "",
	@get:PropertyName("cwd") @set:PropertyName("cwd") var cwd: String = "",
	@get:PropertyName("surface") @set:PropertyName("surface") var surface: String = "windows",
	// Never rendered yet - kept as a deliberate node mirror of the server's cli field
	// (old records may carry a retired CLI's name); a sessions-board CLI badge is the
	// expected consumer.
	@get:PropertyName("cli") @set:PropertyName("cli") var cli: String = "claude",
	@get:PropertyName("started_at") @set:PropertyName("started_at") var startedAt: String = "",
	@get:PropertyName("last_event_at") @set:PropertyName("last_event_at") var lastEventAt: String = "",
	@get:PropertyName("state") @set:PropertyName("state") var state: String = "idle",
	@get:PropertyName("state_detail") @set:PropertyName("state_detail") var stateDetail: String? = null,
	@get:PropertyName("conversation_id") @set:PropertyName("conversation_id") var conversationId: String? = null,
	@get:PropertyName("sender") @set:PropertyName("sender") var sender: String? = null,
	@get:PropertyName("model") @set:PropertyName("model") var model: String? = null,
	@get:PropertyName("context_pct") @set:PropertyName("context_pct") var contextPct: Double? = null,
	@get:PropertyName("context_tokens") @set:PropertyName("context_tokens") var contextTokens: Long? = null,
	@get:PropertyName("context_window") @set:PropertyName("context_window") var contextWindow: Long? = null,
	@get:PropertyName("end_reason") @set:PropertyName("end_reason") var endReason: String? = null,
	@get:PropertyName("name") @set:PropertyName("name") var name: String? = null,
	@get:PropertyName("name_source") @set:PropertyName("name_source") var nameSource: String? = null,
	@get:PropertyName("last_transition_source") @set:PropertyName("last_transition_source") var lastTransitionSource: String? = null,
	@get:PropertyName("in_tool") @set:PropertyName("in_tool") var inTool: Boolean = false,
	// A permission dialog is open in the session (server/approvals.py), since approval_since.
	@get:PropertyName("awaiting_approval") @set:PropertyName("awaiting_approval") var awaitingApproval: Boolean = false,
	@get:PropertyName("approval_since") @set:PropertyName("approval_since") var approvalSince: String? = null,
	// What the session waits for John at its terminal on, in the engine's word; null when it does not wait.
	@get:PropertyName("waiting_for") @set:PropertyName("waiting_for") var waitingFor: String? = null,
	// Resolved by the server (server/model_label.py): observed model + effort, else the spawn pick.
	@get:PropertyName("model_label") @set:PropertyName("model_label") var modelLabel: String? = null,
	@get:PropertyName("model_source") @set:PropertyName("model_source") var modelSource: String? = null,
	// The phone's model and effort pick (server/session_control.py): whether the session can take
	// one, the one in force, and one the session has not picked up yet.
	@get:PropertyName("control_supported") @set:PropertyName("control_supported") var controlSupported: Boolean = false,
	@get:PropertyName("control_model") @set:PropertyName("control_model") var controlModel: String? = null,
	@get:PropertyName("control_effort") @set:PropertyName("control_effort") var controlEffort: String? = null,
	@get:PropertyName("control_request") @set:PropertyName("control_request") var controlRequest: ControlRequest? = null,
	// Subagents running now; null when the session's mod is too old to report them or to stop anything.
	@get:PropertyName("background_agents") @set:PropertyName("background_agents") var backgroundAgents: Int? = null,
	// A stop the session has not taken yet.
	@get:PropertyName("stop_pending") @set:PropertyName("stop_pending") var stopPending: Boolean = false,
	// Whether the session can hand its conversation to a fresh one, and when a handoff under way was asked for.
	@get:PropertyName("can_hand_off") @set:PropertyName("can_hand_off") var canHandOff: Boolean = false,
	@get:PropertyName("handoff_requested_at") @set:PropertyName("handoff_requested_at") var handoffRequestedAt: String? = null,
	// The end of what the session last said, and when; all of it is in session_last/<id>.
	@get:PropertyName("last_line") @set:PropertyName("last_line") var lastLine: String? = null,
	@get:PropertyName("last_said_at") @set:PropertyName("last_said_at") var lastSaidAt: String? = null,
)

@IgnoreExtraProperties
data class ControlRequest(
	@get:PropertyName("model") @set:PropertyName("model") var model: String? = null,
	@get:PropertyName("effort") @set:PropertyName("effort") var effort: String? = null,
)

// --- Spawn model/effort catalog: mirrors the server-published spawn_options/ node.
// Absent or unparseable is a normal state (server down, node not yet published), not an
// error - callers degrade to a Default (CLI)-only picker rather than block spawn on it.

@IgnoreExtraProperties
data class SpawnModelOption(
	@get:PropertyName("id") @set:PropertyName("id") var id: String = "",
	@get:PropertyName("efforts") @set:PropertyName("efforts") var efforts: List<String>? = null,
)

@IgnoreExtraProperties
data class SpawnCliOptions(
	@get:PropertyName("models") @set:PropertyName("models") var models: List<SpawnModelOption>? = null,
)

@IgnoreExtraProperties
data class SpawnOptions(
	@get:PropertyName("published_at") @set:PropertyName("published_at") var publishedAt: String = "",
	@get:PropertyName("claude") @set:PropertyName("claude") var claude: SpawnCliOptions? = null,
)
