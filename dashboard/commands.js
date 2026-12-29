import { sessionLabel } from './derive.js';

// Pure command builders. Each returns { path, value } describing one RTDB write.
// No I/O: the caller (the store) feeds the result to fb.pushValue / fb.setValue.
// Field names and command shapes are pinned to the verified Appendix contract.

export function answerCmd(convId, requestId, text, sender, nowIsoFn) {
	return {
		path: `answers/${convId}/${requestId}`,
		value: { text, sender, request_id: requestId, written_at: nowIsoFn() },
	};
}

export function awayOnCmd(nowIsoFn) {
	return {
		path: 'away_mode_commands',
		value: { type: 'enter_global', issued_at: nowIsoFn() },
	};
}

export function awayOffCmd({ decision, defaultText } = {}, nowIsoFn) {
	const value = { type: 'exit_global', issued_at: nowIsoFn() };
	if (decision !== undefined && decision !== null) {
		value.decision = decision;
	}
	if (defaultText !== undefined && defaultText !== null) {
		value.default_text = defaultText;
	}
	return { path: 'away_mode_commands', value };
}

export function spawnFreshCmd({ surface, project, prompt, targetConversationId, model, effort } = {}, nowIsoFn) {
	const value = { type: 'fresh', agent: 'claude', surface, project, issued_at: nowIsoFn() };
	if (prompt !== undefined && prompt !== null) {
		value.prompt = prompt;
	}
	if (targetConversationId !== undefined && targetConversationId !== null) {
		value.target_conversation_id = targetConversationId;
	}
	if (model !== undefined && model !== null) {
		value.model = model;
	}
	if (effort !== undefined && effort !== null) {
		value.effort = effort;
	}
	return { path: 'spawn_commands', value };
}

export function resumeCmd({ sourceConversationId, prompt } = {}, nowIsoFn) {
	const value = { type: 'resume', source_conversation_id: sourceConversationId, issued_at: nowIsoFn() };
	if (prompt !== undefined && prompt !== null) {
		value.prompt = prompt;
	}
	return { path: 'spawn_commands', value };
}

export function combineCmd({ sourceConversationId, targetConversationId } = {}, nowIsoFn) {
	return {
		path: 'combine_commands',
		value: { source_conversation_id: sourceConversationId, target_conversation_id: targetConversationId, issued_at: nowIsoFn() },
	};
}

export function forceEndCmd({ conversationId } = {}, nowIsoFn) {
	return {
		path: 'force_end_commands',
		value: { conversation_id: conversationId, issued_at: nowIsoFn() },
	};
}

export function setHiddenCmd(convId, hidden) {
	return { path: `conversations/${convId}/meta/hidden`, value: hidden };
}

export function conveneCmd({ sessionIds, target, title } = {}, nowIsoFn) {
	const value = { session_ids: sessionIds, target: target || 'new', issued_at: nowIsoFn() };
	if (title !== undefined && title !== null) {
		value.title = title;
	}
	return { path: 'convene_commands', value };
}

export function ackSessionCmd(sessionId, nowIsoFn) {
	return { path: `session_acks/${sessionId}`, value: nowIsoFn() };
}

export function stopCmd(sessionId, nowIsoFn) {
	return { path: 'stop_commands', value: { session_id: sessionId, issued_at: nowIsoFn() } };
}

export function handOffCmd(sessionId, nowIsoFn) {
	return { path: 'handoff_commands', value: { session_id: sessionId, issued_at: nowIsoFn() } };
}

export function messageCmd(convId, text, nowIsoFn) {
	return {
		path: 'message_commands',
		value: { conversation_id: convId, text, issued_at: nowIsoFn() },
	};
}

// A reply to what one session last said. It goes to that session alone, by the way of the
// phone's replies to notifications (server/notification_replies.py), and leaves a receipt.
export function sessionReplyCmd(sessionId, record, text, nowIsoFn) {
	return {
		path: 'message_commands',
		value: {
			conversation_id: record.conversation_id || '', text, issued_at: nowIsoFn(), via: 'notification',
			reply_to: { message_id: `last-${sessionId}`, type: 'last', session_id: sessionId, sender: record.sender || sessionLabel(record) },
		},
	};
}

// A reply that the message [msgId] offered, to the agent that offered it. Without a session
// the server looks for the agent by its name.
export function offerReplyCmd(convId, msgId, sender, sessionId, text, nowIsoFn) {
	const to = { message_id: msgId, type: 'notify', sender };
	if (sessionId) {
		to.session_id = sessionId;
	}
	return {
		path: 'message_commands',
		value: { conversation_id: convId, text, issued_at: nowIsoFn(), via: 'notification', reply_to: to },
	};
}

export function deleteMessageCmd(key) {
	return { path: `message_commands/${key}`, value: null };
}

export function dismissAdminNotificationCmd(key) {
	return {
		path: `admin_notifications/${key}`,
		value: null,
	};
}

