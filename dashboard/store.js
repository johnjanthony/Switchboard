// The dashboard's single view-model store. Owns all projected state and is the
// only writer of it; components drive everything through the actions below and
// never assign onto the store or guard its methods with "?".
//
// deps: { fb, paths, storage, nowMs }
//   fb      - the firebase.js wrapper (onAuth/signIn/on*/pushValue/setValue/nowIso)
//   paths   - the schema.js path builders
//   storage - localStorage-like { getItem, setItem }
//   nowMs   - () => epoch ms, used to stamp pendingsFlat firstObservedMs

import {
	answerCmd, resumeCmd, combineCmd, forceEndCmd,
	spawnFreshCmd, awayOnCmd, awayOffCmd, setHiddenCmd,
	conveneCmd, ackSessionCmd, stopCmd, handOffCmd, messageCmd, deleteMessageCmd, dismissAdminNotificationCmd,
	sessionReplyCmd, offerReplyCmd,
} from './commands.js';
import {
	updateSeenSends, pruneDeliveredSends, commandIdsIn, ringsFromSessions, quotaFromNode,
	sessionOfSender, offerReplyNote,
} from './derive.js';

export function createStore(deps) {
	const { fb, paths, storage, nowMs, requestStatus } = deps;

	const state = initialState(storage);
	const subscribers = new Set();

	// Per-(convId,requestId) first-sighting timestamps, kept private so
	// pendingsFlat.firstObservedMs is stable across re-emits.
	const firstObservedByKey = new Map();
	// Lazy per-selection listener unsubscribes, detached on the next selection.
	let selectionUnsubs = [];
	// Global (non-selection) listener unsubscribes, detached before re-attach so
	// an auth re-fire or account switch never leaves a duplicate listener set.
	let globalUnsubs = [];
	// Per-active-conversation pending listener unsubscribes, keyed by convId.
	const pendingUnsubsByConv = new Map();
	// Per-active-conversation agentStatus listener unsubscribes, keyed by convId.
	const agentStatusUnsubsByConv = new Map();

	function getState() {
		return state;
	}

	function subscribe(fn) {
		subscribers.add(fn);
		return () => { subscribers.delete(fn); };
	}

	function notify() {
		for (const fn of subscribers) {
			fn(state);
		}
	}

	function setAuthed(authed, user) {
		state.authed = authed;
		state.user = user || null;
		state.authError = null;
		notify();
	}

	function setAuthError(msgOrNull) {
		state.authError = msgOrNull;
		notify();
	}

	function setGlobalReadError(err) {
		// A denied global RTDB read (e.g. signed in with an unauthorized Google
		// account, or a rules change revoking access mid-session) would
		// otherwise silently blank the dashboard: the SDK detaches the listener
		// and no data ever arrives. Drop back to the sign-in gate with an
		// explanatory error so the operator can switch to the authorized account
		// instead of staring at an empty screen (M4).
		const detail = err && err.message ? `: ${err.message}` : '';
		state.authed = false;
		state.user = null;
		state.authError = `Database access denied${detail}. Sign in with the authorized Google account.`;
		notify();
	}

	function retrySignIn() {
		state.authError = null;
		notify();
		return fb.signIn().catch((err) => {
			setAuthError(`Sign-in failed${err && err.message ? ': ' + err.message : ''}. Try again.`);
		});
	}

	function setGlobalAway(value) {
		state.globalAway = value;
		notify();
	}

	function setWslAvailable(value) {
		state.wslAvailable = value;
		notify();
	}

	function setSpawnOptions(value) {
		state.spawnOptions = value;
		notify();
	}

	function setWidgetQuota(quota) {
		state.widget = { ...state.widget, quota: quota || null };
		notify();
	}

	function setWidgetStatus(status) {
		state.widget = { ...state.widget, status: status || null };
		notify();
	}

	function setServerAt(ts) {
		state.widget = { ...state.widget, serverAt: ts || null };
		notify();
	}

	function setSessions(map) {
		state.sessions = map || {};
		state.widget = { ...state.widget, rings: ringsFromSessions(state.sessions) };
		notify();
	}

	function setSessionAcks(map) {
		state.sessionAcks = map || {};
		notify();
	}

	function setMessageCommands(map) {
		const queued = map || {};
		const liveId = state.selectedConversationId || null;
		const liveConv = liveId ? state.conversations[liveId] : null;
		const delivered = commandIdsIn(liveConv && liveConv.messages);
		state.seenSends = updateSeenSends(state.seenSends, queued, nowMs(), liveId, delivered);
		state.messageCommands = queued;
		notify();
	}

	function setConnected(value) {
		state.connected = !!value;
		notify();
	}

	function upsertConversationMeta(id, meta) {
		const conv = state.conversations[id] || {};
		state.conversations[id] = { ...conv, meta };
		notify();
		syncPendingListeners();
	}

	function removeConversation(id) {
		delete state.conversations[id];
		detachPendingListener(id);
		rebuildPendingsFlat();
		notify();
	}

	function upsertAdminNotification(key, n) {
		state.adminNotifications[key] = n;
		notify();
	}

	function removeAdminNotification(key) {
		delete state.adminNotifications[key];
		notify();
	}

	function setHealth(health) {
		state.health = {
			reachable: health.reachable,
			healthy: health.healthy,
			totalAnswered: health.totalAnswered,
		};
		notify();
	}

	function setPaneError(paneKey, msgOrNull) {
		if (msgOrNull === null || msgOrNull === undefined) {
			delete state.paneErrors[paneKey];
		} else {
			state.paneErrors[paneKey] = msgOrNull;
		}
		notify();
	}

	function setAwayOffDialogOpen(open) {
		state.ui.awayOffDialogOpen = open;
		notify();
	}

	function setLeftCollapsed(value) {
		state.ui.leftCollapsed = !!value;
		storage.setItem('sb.leftCollapsed', String(state.ui.leftCollapsed));
		notify();
	}

	function toggleLeftCollapsed() {
		setLeftCollapsed(!state.ui.leftCollapsed);
	}

	function toggleSessionsCollapsed() {
		state.ui.sessionsCollapsed = !state.ui.sessionsCollapsed;
		storage.setItem('sb.sessionsCollapsed', String(state.ui.sessionsCollapsed));
		notify();
	}

	function setLeftActiveTab(tab) {
		state.ui.leftActiveTab = tab;
		storage.setItem('sb.leftActiveTab', tab);
		notify();
	}

	function setShowEndedSessions(show) {
		state.ui.showEndedSessions = !!show;
		storage.setItem('sb.showEndedSessions', String(state.ui.showEndedSessions));
		notify();
	}

	function toggleSessionSelected(id) {
		const selected = state.ui.selectedSessionIds;
		state.ui.selectedSessionIds = selected.includes(id)
			? selected.filter((existing) => existing !== id)
			: [...selected, id];
		notify();
	}

	function clearSessionSelection() {
		state.ui.selectedSessionIds = [];
		notify();
	}

	function ackSession(sessionId) {
		const c = ackSessionCmd(sessionId, fb.nowIso);
		return guardedWrite('global', () => fb.setValue(c.path, c.value));
	}

	function stopSession(sessionId) {
		const c = stopCmd(sessionId, fb.nowIso);
		return guardedWrite('global', () => fb.pushValue(c.path, c.value));
	}

	// What the open session last said, and what became of John's reply to it.
	let lastWordsUnsub = null;
	let receiptUnsub = null;

	function letGoOfReceipt() {
		const unsub = receiptUnsub;
		receiptUnsub = null;
		if (unsub) unsub();
	}

	// Opens a session's words, or closes them when they are open.
	function openSessionWords(sessionId) {
		if (lastWordsUnsub) lastWordsUnsub();
		lastWordsUnsub = null;
		letGoOfReceipt();
		state.lastWords = null;
		state.sessionReply = null;
		state.ui.openSessionId = state.ui.openSessionId === sessionId ? null : sessionId;
		if (state.ui.openSessionId !== null) {
			lastWordsUnsub = fb.onValue(paths.sessionLast(sessionId), (val) => {
				// New words answer the reply, or follow it. One still on its way may yet fail.
				const isSettled = state.sessionReply !== null && state.sessionReply.state !== 'sent';
				if (isSettled && state.lastWords && val && val.said_at !== state.lastWords.said_at) state.sessionReply = null;
				state.lastWords = val;
				notify();
			}, (err) => setPaneError('global', String(err && err.message ? err.message : err)));
		}
		notify();
	}

	// Calls back once, with what became of a reply. Returns how to stop waiting for that.
	function awaitReceipt(key, onOutcome) {
		let unsub = null;
		let isOver = false;
		const stop = () => {
			isOver = true;
			if (unsub) unsub();
			unsub = null;
		};
		const listening = fb.onValue(paths.replyResult(key), (val) => {
			if (!val || !val.state || isOver) return;
			stop();
			onOutcome(val.state);
		});
		// The receipt may have been there already, before there was anything to let go of.
		if (isOver) listening();
		else unsub = listening;
		return stop;
	}

	// Not awaited: with no connection the write settles only when there is one again.
	function replyToSession(sessionId, text) {
		const c = sessionReplyCmd(sessionId, state.sessions[sessionId] || {}, text, fb.nowIso);
		letGoOfReceipt();
		const reply = { text, state: 'sent' };
		state.sessionReply = reply;
		const isCurrent = () => state.sessionReply !== null && state.sessionReply.text === text && state.sessionReply.state === 'sent';
		const pushed = fb.pushValue(c.path, c.value);
		Promise.resolve(pushed).catch((err) => {
			if (isCurrent()) state.sessionReply = null;
			letGoOfReceipt();
			setPaneError('global', String(err && err.message ? err.message : err));
		});
		receiptUnsub = awaitReceipt(pushed.key, (outcome) => {
			if (isCurrent()) state.sessionReply = { text, state: outcome };
			notify();
		});
		notify();
	}

	// Sends a reply that a message offered to the agent that offered it. Its buttons go at
	// once and stay gone, unless the reply could not even be stored.
	function takeOffer(convId, msgId, sender, text) {
		if (state.takenOffers.includes(msgId)) return;
		state.takenOffers = [...state.takenOffers, msgId];
		const { members } = state.conversations[convId] || {};
		const c = offerReplyCmd(convId, msgId, sender, sessionOfSender(members, sender), text, fb.nowIso);
		const pushed = fb.pushValue(c.path, c.value);
		const letGo = awaitReceipt(pushed.key, (outcome) => {
			const note = offerReplyNote(outcome, sender, text);
			if (note !== null) setPaneError('global', note);
		});
		Promise.resolve(pushed).catch((err) => {
			letGo();
			state.takenOffers = state.takenOffers.filter((id) => id !== msgId);
			setPaneError('global', String(err && err.message ? err.message : err));
		});
		notify();
	}

	function handOffSession(sessionId) {
		const c = handOffCmd(sessionId, fb.nowIso);
		return guardedWrite('global', () => fb.pushValue(c.path, c.value));
	}

	async function conveneSelected({ target, title } = {}) {
		const c = conveneCmd({ sessionIds: state.ui.selectedSessionIds, target, title }, fb.nowIso);
		const ok = await guardedWrite('global', () => fb.pushValue(c.path, c.value));
		if (ok) {
			clearSessionSelection();
		}
		return ok;
	}

	function spawnFresh(opts) {
		const c = spawnFreshCmd(opts, fb.nowIso);
		return guardedWrite('global', () => fb.pushValue(c.path, c.value));
	}

	function awayOn() {
		const c = awayOnCmd(fb.nowIso);
		return guardedWrite('global', () => fb.pushValue(c.path, c.value));
	}

	function awayOff(opts) {
		const c = awayOffCmd(opts || {}, fb.nowIso);
		return guardedWrite('global', () => fb.pushValue(c.path, c.value));
	}

	function setHidden(convId, hidden) {
		const c = setHiddenCmd(convId, hidden);
		return guardedWrite('global', () => fb.setValue(c.path, c.value));
	}

	function requestClaudeStatus(action) {
		return guardedWrite('global', async () => {
			const resp = await requestStatus(action, 'claude');
			if (!resp || !resp.ok) {
				throw new Error(resp ? `HTTP ${resp.status}` : 'no response');
			}
		});
	}

	// Drag-to-resize the left conversation list. Width is clamped to a sane range
	// and persisted, like the collapse flags. Only meaningful when not collapsed.
	function setLeftWidth(px) {
		state.ui.leftWidth = clampLeftWidth(px);
		storage.setItem('sb.leftWidth', String(state.ui.leftWidth));
		notify();
	}

	function mergeConversationMessages(id, map) {
		const conv = state.conversations[id] || {};
		const messages = { ...(conv.messages || {}), ...(map || {}) };
		state.conversations[id] = { ...conv, messages };
		state.seenSends = pruneDeliveredSends(state.seenSends, commandIdsIn(messages));
		notify();
	}

	function mergeConversationMembers(id, map) {
		const conv = state.conversations[id] || {};
		state.conversations[id] = { ...conv, members: map || {} };
		notify();
	}

	function mergeConversationAgentStatus(id, map) {
		const conv = state.conversations[id] || {};
		state.conversations[id] = { ...conv, agentStatus: map || {} };
		notify();
	}

	function mergeConversationPending(id, map) {
		const conv = state.conversations[id] || {};
		state.conversations[id] = { ...conv, pending: map || {} };
		rebuildPendingsFlat();
		notify();
	}

	function selectConversation(id) {
		detachSelectionListeners();
		state.selectedConversationId = id;
		// Only the selected conversation's rows are loaded, so a gone send of any
		// other conversation can no longer be checked; forget it rather than risk
		// a stale "Not delivered" on return.
		const keptSends = {};
		for (const [key, entry] of Object.entries(state.seenSends)) {
			if (entry.goneAtMs == null || entry.conversationId === id) keptSends[key] = entry;
		}
		state.seenSends = keptSends;
		notify();
		if (id === null || id === undefined) {
			return;
		}
		// The synchronous try/catch only guards the attach; a permission-denied
		// arrives asynchronously on the error callback, so route that to the
		// detail pane too (M4) — otherwise a denied read leaves the pane blank.
		const onDetailError = (err) => setPaneError('detail', String(err && err.message ? err.message : err));
		try {
			selectionUnsubs.push(fb.onValue(paths.messages(id), (val) => mergeConversationMessages(id, val || {}), onDetailError));
			selectionUnsubs.push(fb.onValue(paths.membersActive(id), (val) => mergeConversationMembers(id, val || {}), onDetailError));
			selectionUnsubs.push(fb.onValue(paths.agentStatus(id), (val) => mergeConversationAgentStatus(id, val || {}), onDetailError));
		} catch (err) {
			setPaneError('detail', String(err && err.message ? err.message : err));
		}
	}

	function retrySelectedConversation() {
		setPaneError('detail', null);
		selectConversation(state.selectedConversationId);
	}

	function startGlobalListeners() {
		// A denied read on any global listener means this account cannot read the
		// database at all; surface it (back to the sign-in gate) rather than
		// silently blanking the dashboard (M4).
		for (const unsub of globalUnsubs) {
			unsub();
		}
		globalUnsubs = [];
		const onReadError = (err) => setGlobalReadError(err);
		globalUnsubs.push(fb.onChildAdded(paths.conversations(), (val, key) => {
			if (val && val.meta) {
				upsertConversationMeta(key, val.meta);
			}
		}, onReadError));
		globalUnsubs.push(fb.onChildChanged(paths.conversations(), (val, key) => {
			if (val && val.meta) {
				upsertConversationMeta(key, val.meta);
			}
		}, onReadError));
		globalUnsubs.push(fb.onChildRemoved(paths.conversations(), (_val, key) => {
			removeConversation(key);
		}, onReadError));
		globalUnsubs.push(fb.onValue(paths.globalAway(), (val) => setGlobalAway(!!val), onReadError));
		globalUnsubs.push(fb.onValue(paths.wslAvailable(), (val) => setWslAvailable(!!val), onReadError));
		globalUnsubs.push(fb.onValue(paths.spawnOptions(), (val) => setSpawnOptions(val || null), onReadError));
		globalUnsubs.push(fb.onValue(paths.quota(), (val) => setWidgetQuota(quotaFromNode(val)), onReadError));
		globalUnsubs.push(fb.onValue(paths.widgetStatus(), (val) => setWidgetStatus(val || null), onReadError));
		globalUnsubs.push(fb.onValue(paths.serverPresence(), (val) => setServerAt(val || null), onReadError));
		globalUnsubs.push(fb.onValue(paths.sessions(), (val) => setSessions(val || {}), onReadError));
		globalUnsubs.push(fb.onValue(paths.sessionAcks(), (val) => setSessionAcks(val || {}), onReadError));
		globalUnsubs.push(fb.onValue(paths.messageCommands(), (val) => setMessageCommands(val || {}), onReadError));
		globalUnsubs.push(fb.onValue(paths.infoConnected(), (val) => setConnected(val !== false), onReadError));
		globalUnsubs.push(fb.onChildAdded(paths.adminNotifications(), (val, key) => upsertAdminNotification(key, val), onReadError));
		globalUnsubs.push(fb.onChildChanged(paths.adminNotifications(), (val, key) => upsertAdminNotification(key, val), onReadError));
		globalUnsubs.push(fb.onChildRemoved(paths.adminNotifications(), (_val, key) => removeAdminNotification(key), onReadError));
	}

	// --- private helpers -------------------------------------------------

	function syncPendingListeners() {
		for (const id of Object.keys(state.conversations)) {
			let conv = state.conversations[id];
			const active = !!conv && !!conv.meta && conv.meta.state === 'active';
			if (active && !pendingUnsubsByConv.has(id)) {
				const unsub = fb.onValue(
					paths.pendingQuestions(id),
					(val) => mergeConversationPending(id, val || {}),
					(err) => setPaneError('global', String(err && err.message ? err.message : err)),
				);
				pendingUnsubsByConv.set(id, unsub);
			} else if (!active && pendingUnsubsByConv.has(id)) {
				detachPendingListener(id);
				// The listener is gone, so the server's removal update (e.g. from
				// mark_question_cancelled) will never arrive. Clear the already-merged
				// pending so a stale, answerable question does not freeze in local state.
				if (conv) {
					conv = { ...conv, pending: {} };
					state.conversations[id] = conv;
				}
				rebuildPendingsFlat();
				notify();
			}

			if (active && !agentStatusUnsubsByConv.has(id)) {
				const unsub = fb.onValue(
					paths.agentStatus(id),
					(val) => mergeConversationAgentStatus(id, val || {}),
					(err) => setPaneError('global', String(err && err.message ? err.message : err)),
				);
				agentStatusUnsubsByConv.set(id, unsub);
			} else if (!active && agentStatusUnsubsByConv.has(id)) {
				detachAgentStatusListener(id);
				if (conv) {
					conv = { ...conv, agentStatus: {} };
					state.conversations[id] = conv;
				}
				notify();
			}
		}
	}

	function detachPendingListener(id) {
		const unsub = pendingUnsubsByConv.get(id);
		if (unsub) {
			unsub();
			pendingUnsubsByConv.delete(id);
		}
	}

	function detachAgentStatusListener(id) {
		const unsub = agentStatusUnsubsByConv.get(id);
		if (unsub) {
			unsub();
			agentStatusUnsubsByConv.delete(id);
		}
	}

	function detachSelectionListeners() {
		for (const unsub of selectionUnsubs) {
			unsub();
		}
		selectionUnsubs = [];
	}

	function rebuildPendingsFlat() {
		const flat = [];
		const seenKeys = new Set();
		for (const convId of Object.keys(state.conversations)) {
			const conv = state.conversations[convId];
			if (!conv || !conv.meta || conv.meta.state !== 'active') {
				continue;
			}
			const pending = conv.pending || {};
			for (const requestId of Object.keys(pending)) {
				const record = pending[requestId];
				if (!record || record.cancelled === true) {
					continue;
				}
				const key = `${convId}\u0000${requestId}`;
				seenKeys.add(key);
				let firstObservedMs = firstObservedByKey.get(key);
				if (firstObservedMs === undefined) {
					firstObservedMs = nowMs();
					firstObservedByKey.set(key, firstObservedMs);
				}
				flat.push({
					convId,
					requestId,
					sender: record.sender,
					questionText: record.questionText,
					suggestions: record.suggestions,
					msgId: record.msgId,
					askedAt: record.askedAt,
					background: record.background === true,
					firstObservedMs,
				});
			}
		}
		// Drop first-sighting stamps for pendings that are gone, so a recurring
		// (convId,requestId) is re-stamped fresh rather than reusing a stale time.
		for (const key of [...firstObservedByKey.keys()]) {
			if (!seenKeys.has(key)) {
				firstObservedByKey.delete(key);
			}
		}
		state.pendingsFlat = flat;
	}

	// Run a write, surfacing any failure to the given pane. Resolves true iff the
	// write committed, so a caller (e.g. AnswerBox) can clear its input on success only.
	async function guardedWrite(pane, thunk) {
		try {
			await thunk();
			return true;
		} catch (err) {
			setPaneError(pane, String(err && err.message ? err.message : err));
			return false;
		}
	}

	function sendAnswer(convId, requestId, text, sender) {
		const c = answerCmd(convId, requestId, text, sender, fb.nowIso);
		return guardedWrite('detail', () => fb.setValue(c.path, c.value));
	}

	function restoreLine(convId, prompt) {
		const c = resumeCmd({ sourceConversationId: convId, prompt: prompt || undefined }, fb.nowIso);
		return guardedWrite('detail', () => fb.pushValue(c.path, c.value));
	}

	function patchLine(sourceId, targetId) {
		const c = combineCmd({ sourceConversationId: sourceId, targetConversationId: targetId }, fb.nowIso);
		return guardedWrite('detail', () => fb.pushValue(c.path, c.value));
	}

	function dropLine(convId) {
		const c = forceEndCmd({ conversationId: convId }, fb.nowIso);
		return guardedWrite('detail', () => fb.pushValue(c.path, c.value));
	}

	function sendMessage(convId, text) {
		const c = messageCmd(convId, text, fb.nowIso);
		return guardedWrite('detail', () => fb.pushValue(c.path, c.value));
	}

	// Forget a send locally BEFORE its command disappears, so this surface does
	// not then read the deletion as a failed delivery.
	function forgetSend(key) {
		if (!(key in state.seenSends)) return;
		const next = { ...state.seenSends };
		delete next[key];
		state.seenSends = next;
	}

	function withdrawQueuedMessage(key) {
		forgetSend(key);
		notify();
		const c = deleteMessageCmd(key);
		return guardedWrite('detail', () => fb.setValue(c.path, c.value));
	}

	async function retryMessage(key, convId, text) {
		forgetSend(key);
		notify();
		// Firebase write promises settle only on server acknowledgement, which is
		// after reconnect when offline: start both writes now. One client's writes
		// reach the server in order, so the old key is deleted before the new lands.
		const writes = [];
		if (key in state.messageCommands) {
			const d = deleteMessageCmd(key);
			writes.push(guardedWrite('detail', () => fb.setValue(d.path, d.value)));
		}
		writes.push(sendMessage(convId, text));
		return (await Promise.all(writes)).every(Boolean);
	}

	function dismissUndelivered(key) {
		forgetSend(key);
		notify();
	}

	function dismissAdminNotification(key) {
		const c = dismissAdminNotificationCmd(key);
		return guardedWrite('global', () => fb.setValue(c.path, c.value));
	}

	return {
		getState,
		subscribe,
		startGlobalListeners,
		setAuthed,
		setAuthError,
		setGlobalReadError,
		retrySignIn,
		setGlobalAway,
		setWslAvailable,
		setSpawnOptions,
		setWidgetQuota,
		setWidgetStatus,
		setServerAt,
		setSessions,
		setSessionAcks,
		setMessageCommands,
		setConnected,
		toggleSessionSelected,
		clearSessionSelection,
		ackSession,
		stopSession,
		openSessionWords,
		replyToSession,
		takeOffer,
		handOffSession,
		conveneSelected,
		spawnFresh,
		awayOn,
		awayOff,
		setHidden,
		requestClaudeStatus,
		upsertConversationMeta,
		removeConversation,
		upsertAdminNotification,
		removeAdminNotification,

		setHealth,
		setPaneError,
		setAwayOffDialogOpen,
		selectConversation,
		retrySelectedConversation,
		toggleLeftCollapsed,
		setLeftCollapsed,
		toggleSessionsCollapsed,
		setLeftActiveTab,
		setShowEndedSessions,
		setLeftWidth,
		mergeConversationMessages,
		mergeConversationMembers,
		mergeConversationAgentStatus,
		mergeConversationPending,
		sendAnswer,
		restoreLine,
		patchLine,
		dropLine,
		sendMessage,
		withdrawQueuedMessage,
		retryMessage,
		dismissUndelivered,
		dismissAdminNotification,
	};
}

const LEFT_WIDTH_DEFAULT = 322;
const LEFT_WIDTH_MIN = 322;
const LEFT_WIDTH_MAX = 560;

function clampLeftWidth(px) {
	const n = Number(px);
	if (!Number.isFinite(n)) {
		return LEFT_WIDTH_DEFAULT;
	}
	return Math.max(LEFT_WIDTH_MIN, Math.min(LEFT_WIDTH_MAX, Math.round(n)));
}

function readStoredLeftWidth(storage) {
	const raw = storage.getItem('sb.leftWidth');
	if (raw == null || raw === '') {
		return LEFT_WIDTH_DEFAULT;
	}
	return clampLeftWidth(raw);
}

function initialState(storage) {
	return {
		authed: false,
		authError: null,
		globalAway: false,
		wslAvailable: false,
		spawnOptions: null,
		conversations: {},
		sessions: {},
		sessionAcks: {},
		lastWords: null,
		sessionReply: null,
		adminNotifications: {},
		messageCommands: {},
		seenSends: {},
		// The messages whose offered reply he took here, before the server has said anything.
		takenOffers: [],
		connected: true,
		widget: { rings: {}, quota: null, status: null, serverAt: null },
		selectedConversationId: null,
		pendingsFlat: [],
		health: { reachable: false, healthy: false, totalAnswered: null },
		ui: {
			leftCollapsed: storage.getItem('sb.leftCollapsed') === 'true',
			leftWidth: readStoredLeftWidth(storage),
			awayOffDialogOpen: false,
			sessionsCollapsed: storage.getItem('sb.sessionsCollapsed') === 'true',
			selectedSessionIds: [],
			openSessionId: null,
			leftActiveTab: storage.getItem('sb.leftActiveTab') || 'conversations',
			showEndedSessions: storage.getItem('sb.showEndedSessions') === 'true',
		},
		paneErrors: {},
	};
}
