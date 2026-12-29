// RTDB read-path builders: the single source of truth for the paths the store
// subscribes to (direct-RTDB reads). Field names are pinned to the verified
// Appendix contract. Write-command paths (away/spawn/combine/force-end/answer/
// meta-hidden) live with their builders in commands.js.
// NOTE: unread_count and pending_responses are intentionally NOT exposed here
// for v1 (per spec): the dashboard derives pending counts by enumerating
// pending_questions children, not the pending_responses mirror counter, and
// the optional unread dot is out of v1 scope.

export function conversations() {
	return 'conversations';
}

export function membersActive(id) {
	return `conversations/${id}/members_active`;
}

export function pendingQuestions(id) {
	return `conversations/${id}/pending_questions`;
}

export function agentStatus(id) {
	return `conversations/${id}/agent_status`;
}

export function messages(id) {
	return `messages/${id}`;
}

export function globalAway() {
	return 'global_settings/away_mode';
}

export function wslAvailable() {
	return 'global_settings/wsl_available';
}

export function adminNotifications() {
	return 'admin_notifications';
}

export function quota() {
	return 'quota';
}

export function serverPresence() {
	return 'presence/server_at';
}

export function widgetStatus() {
	return 'widget/status';
}

export function sessions() {
	return 'sessions';
}

// What one session last said. Its own node, loaded only while it is open.
export function sessionLast(id) {
	return `session_last/${id}`;
}

// What became of a reply of John's, under its command's key.
export function replyResult(key) {
	return `reply_results/${key}`;
}

export function sessionAcks() {
	return 'session_acks';
}

export function spawnOptions() {
	return 'spawn_options';
}

export function messageCommands() {
	return 'message_commands';
}

export function infoConnected() {
	return '.info/connected';
}
