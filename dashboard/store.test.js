import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './store.js';
import * as paths from './schema.js';
import { pendingCountFor, offerReplyNote } from './derive.js';
import {
	answerCmd, resumeCmd, combineCmd, forceEndCmd, conveneCmd, ackSessionCmd, stopCmd, handOffCmd, sessionReplyCmd,
	spawnFreshCmd, awayOnCmd, awayOffCmd, setHiddenCmd, messageCmd, offerReplyCmd,
} from './commands.js';

function makeFakeStorage(initial = {}) {
	const map = new Map(Object.entries(initial));
	return {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => { map.set(k, String(v)); },
		_map: map,
	};
}

function makeFakeFb() {
	const calls = { onValue: [], onChildAdded: [], onChildChanged: [], onChildRemoved: [], pushed: [], set: [], unsubs: [] };
	function recorder(kind) {
		return (path, cb, errCb) => {
			const entry = { path, cb, errCb };
			calls[kind].push(entry);
			const unsub = () => { calls.unsubs.push({ kind, path }); };
			entry.unsub = unsub;
			return unsub;
		};
	}
	return {
		calls,
		onAuth: (cb) => { calls.onAuth = cb; return () => {}; },
		signIn: () => { calls.signInCount = (calls.signInCount || 0) + 1; return Promise.resolve(); },
		onValue: recorder('onValue'),
		onChildAdded: recorder('onChildAdded'),
		onChildChanged: recorder('onChildChanged'),
		onChildRemoved: recorder('onChildRemoved'),
		pushValue: (path, value) => { calls.pushed.push({ path, value }); return Promise.resolve(); },
		setValue: (path, value) => { calls.set.push({ path, value }); return Promise.resolve(); },
		nowIso: () => '2026-06-15T12:00:00.000Z',
	};
}

function makeStore(overrides = {}) {
	const fb = overrides.fb || makeFakeFb();
	const storage = overrides.storage || makeFakeStorage(overrides.storageInit || {});
	const nowMs = overrides.nowMs || (() => 1000);
	const requestStatus = overrides.requestStatus || (() => Promise.resolve({ ok: true, status: 200 }));
	const store = createStore({ fb, paths, storage, nowMs, requestStatus });
	return { store, fb, storage };
}

test('initialState shape is exactly the contract', () => {
	const { store } = makeStore();
	const s = store.getState();
	assert.deepEqual(s, {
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
		takenOffers: [],
		connected: true,
		widget: { rings: {}, quota: null, status: null, serverAt: null },
		selectedConversationId: null,
		pendingsFlat: [],
		health: { reachable: false, healthy: false, totalAnswered: null },
		ui: {
			leftCollapsed: false, leftWidth: 322, awayOffDialogOpen: false,
			sessionsCollapsed: false, selectedSessionIds: [], openSessionId: null,
			leftActiveTab: 'conversations', showEndedSessions: false,
		},
		paneErrors: {},
	});
});

test('the sessions listener derives state.widget.rings', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const entry = fb.calls.onValue.find((e) => e.path === paths.sessions());
	assert.ok(entry, 'sessions listener attached');
	entry.cb({ s1: { state: 'active', context_pct: 0.4 } });
	assert.equal(store.getState().widget.rings.s1.pct, 0.4);
	entry.cb(null);
	assert.deepEqual(store.getState().widget.rings, {});
});

test('the quota listener converts the quota node', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const entry = fb.calls.onValue.find((e) => e.path === paths.quota());
	assert.ok(entry, 'quota listener attached');
	entry.cb({ five_hour: { percent_used: 50, resets_at: null }, received_at: 't' });
	assert.deepEqual(store.getState().widget.quota, { session: { pct: 0.5, resets_at: null }, weekly: null, polled_at: 't' });
	entry.cb(null);
	assert.equal(store.getState().widget.quota, null);
});

test('the presence listener updates state.widget.serverAt', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const entry = fb.calls.onValue.find((e) => e.path === paths.serverPresence());
	assert.ok(entry, 'presence listener attached');
	entry.cb('2026-10-10T12:00:00+00:00');
	assert.equal(store.getState().widget.serverAt, '2026-10-10T12:00:00+00:00');
});

test('widget status listener updates state.widget.status', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const entry = fb.calls.onValue.find((e) => e.path === paths.widgetStatus());
	assert.ok(entry, 'widget/status listener attached');
	entry.cb({ watch_state: 'watching', level: 'major', button: 'stop' });
	assert.deepEqual(store.getState().widget.status, { watch_state: 'watching', level: 'major', button: 'stop' });
	entry.cb(null);
	assert.equal(store.getState().widget.status, null);
});

test('initialState reads and clamps leftWidth from storage', () => {
	assert.equal(makeStore({ storageInit: { 'sb.leftWidth': '420' } }).store.getState().ui.leftWidth, 420);
	// Out-of-range and non-numeric values clamp / fall back to defaults.
	assert.equal(makeStore({ storageInit: { 'sb.leftWidth': '50' } }).store.getState().ui.leftWidth, 322);
	assert.equal(makeStore({ storageInit: { 'sb.leftWidth': '9999' } }).store.getState().ui.leftWidth, 560);
	assert.equal(makeStore({ storageInit: { 'sb.leftWidth': 'nope' } }).store.getState().ui.leftWidth, 322);
});

test('setLeftWidth clamps to range, persists, and notifies', () => {
	const { store, storage } = makeStore();
	let notified = 0;
	store.subscribe(() => { notified += 1; });

	store.setLeftWidth(360);
	assert.equal(store.getState().ui.leftWidth, 360);
	assert.equal(storage.getItem('sb.leftWidth'), '360');
	assert.equal(notified, 1);

	store.setLeftWidth(40); // below min
	assert.equal(store.getState().ui.leftWidth, 322);
	store.setLeftWidth(5000); // above max
	assert.equal(store.getState().ui.leftWidth, 560);
	assert.equal(storage.getItem('sb.leftWidth'), '560');
});

test('setLeftCollapsed is idempotent, persists, and backs the toggle', () => {
	const { store, storage } = makeStore();
	store.setLeftCollapsed(true);
	assert.equal(store.getState().ui.leftCollapsed, true);
	assert.equal(storage.getItem('sb.leftCollapsed'), 'true');
	// Idempotent: setting true again keeps it true (drag emits many move events).
	store.setLeftCollapsed(true);
	assert.equal(store.getState().ui.leftCollapsed, true);
	// The toggle is defined in terms of it.
	store.toggleLeftCollapsed();
	assert.equal(store.getState().ui.leftCollapsed, false);
	assert.equal(storage.getItem('sb.leftCollapsed'), 'false');
});

test('initialState reads collapse flag from storage', () => {
	const { store } = makeStore({ storageInit: { 'sb.leftCollapsed': 'true' } });
	const s = store.getState();
	assert.equal(s.ui.leftCollapsed, true);
});

test('setAuthed sets authed and clears authError', () => {
	const { store } = makeStore();
	store.setAuthError('boom');
	store.setAuthed(true, { uid: 'u1' });
	assert.equal(store.getState().authed, true);
	assert.equal(store.getState().authError, null);
});

test('setAuthError sets the message', () => {
	const { store } = makeStore();
	store.setAuthError('denied');
	assert.equal(store.getState().authError, 'denied');
});

test('retrySignIn clears authError then calls fb.signIn', () => {
	const { store, fb } = makeStore();
	store.setAuthError('was broken');
	store.retrySignIn();
	assert.equal(store.getState().authError, null);
	assert.equal(fb.calls.signInCount, 1);
});

test('setGlobalAway, setWslAvailable update their slices', () => {
	const { store } = makeStore();
	store.setGlobalAway(true);
	store.setWslAvailable(true);
	const s = store.getState();
	assert.equal(s.globalAway, true);
	assert.equal(s.wslAvailable, true);
});

test('subscribe is notified on state change and unsub stops it', () => {
	const { store } = makeStore();
	let count = 0;
	const unsub = store.subscribe(() => { count += 1; });
	store.setGlobalAway(true);
	assert.equal(count, 1);
	unsub();
	store.setGlobalAway(false);
	assert.equal(count, 1);
});
test('toggleLeftCollapsed flips ui.leftCollapsed and persists to storage', () => {
	const { store, storage } = makeStore();
	store.toggleLeftCollapsed();
	assert.equal(store.getState().ui.leftCollapsed, true);
	assert.equal(storage.getItem('sb.leftCollapsed'), 'true');
	store.toggleLeftCollapsed();
	assert.equal(store.getState().ui.leftCollapsed, false);
	assert.equal(storage.getItem('sb.leftCollapsed'), 'false');
});

test('setAwayOffDialogOpen toggles ui.awayOffDialogOpen', () => {
	const { store } = makeStore();
	store.setAwayOffDialogOpen(true);
	assert.equal(store.getState().ui.awayOffDialogOpen, true);
	store.setAwayOffDialogOpen(false);
	assert.equal(store.getState().ui.awayOffDialogOpen, false);
});

test('setHealth replaces the health slice', () => {
	const { store } = makeStore();
	store.setHealth({ reachable: true, healthy: true, totalAnswered: 42 });
	assert.deepEqual(store.getState().health, { reachable: true, healthy: true, totalAnswered: 42 });
});

test('setPaneError sets and clears a pane error', () => {
	const { store } = makeStore();
	store.setPaneError('detail', 'cannot read');
	assert.equal(store.getState().paneErrors.detail, 'cannot read');
	store.setPaneError('detail', null);
	assert.equal('detail' in store.getState().paneErrors, false);
});

test('upsertConversationMeta and removeConversation manage the conversations map', () => {
	const { store } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active', title: 'X' });
	assert.deepEqual(store.getState().conversations.c1.meta, { state: 'active', title: 'X' });
	store.removeConversation('c1');
	assert.equal('c1' in store.getState().conversations, false);
});

test('upsertAdminNotification stores by key', () => {
	const { store } = makeStore();
	store.upsertAdminNotification('k1', { text: 'hi', type: 'notify' });
	assert.deepEqual(store.getState().adminNotifications.k1, { text: 'hi', type: 'notify' });
});

test('removeAdminNotification deletes the notification by key', () => {
	const { store } = makeStore();
	store.upsertAdminNotification('k1', { text: 'hi', type: 'notify' });
	store.removeAdminNotification('k1');
	assert.equal('k1' in store.getState().adminNotifications, false);
});

test('dismissAdminNotification writes null to Firebase', async () => {
	const { store, fb } = makeStore();
	const ok = await store.dismissAdminNotification('k1');
	assert.equal(ok, true);
	assert.deepEqual(fb.calls.set, [
		{ path: 'admin_notifications/k1', value: null },
	]);
});

test('startGlobalListeners attaches child removed listener for adminNotifications', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const added = fb.calls.onChildAdded.find((e) => e.path === 'admin_notifications');
	const changed = fb.calls.onChildChanged.find((e) => e.path === 'admin_notifications');
	const removed = fb.calls.onChildRemoved.find((e) => e.path === 'admin_notifications');
	assert.ok(added, 'added listener attached');
	assert.ok(changed, 'changed listener attached');
	assert.ok(removed, 'removed listener attached');

	store.upsertAdminNotification('k1', { text: 'hi' });
	removed.cb(null, 'k1');
	assert.equal('k1' in store.getState().adminNotifications, false);
});


test('selectConversation attaches three onValue listeners and detaches prior ones on switch', () => {
	const { store, fb } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.upsertConversationMeta('c2', { state: 'active' });
	store.selectConversation('c1');
	const afterFirst = fb.calls.onValue.length;
	const selectionPaths = fb.calls.onValue.slice(afterFirst - 3).map((e) => e.path);
	assert.deepEqual(selectionPaths, [
		'messages/c1',
		'conversations/c1/members_active',
		'conversations/c1/agent_status',
	]);
	const unsubsBefore = fb.calls.unsubs.length;
	store.selectConversation('c2');
	const detached = fb.calls.unsubs.slice(unsubsBefore).map((u) => u.path);
	assert.deepEqual(detached, [
		'messages/c1',
		'conversations/c1/members_active',
		'conversations/c1/agent_status',
	]);
	assert.equal(store.getState().selectedConversationId, 'c2');
});

test('startGlobalListeners wires conversation/global/admin listeners', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const addedPaths = fb.calls.onChildAdded.map((e) => e.path);
	assert.ok(addedPaths.includes('conversations'));
	assert.ok(addedPaths.includes('admin_notifications'));
	const valuePaths = fb.calls.onValue.map((e) => e.path);
	assert.ok(valuePaths.includes('global_settings/away_mode'));
	assert.ok(valuePaths.includes('global_settings/wsl_available'));
});

test('a denied global read routes back to the sign-in gate with an error (M4)', () => {
	// A wrong/unauthorized Google account yields an authed session where every
	// RTDB read is denied. Without an error callback the listeners silently
	// detach and the dashboard blanks. The global listeners must register an
	// error callback that drops back to the sign-in gate with a message.
	const { store, fb } = makeStore();
	store.setAuthed(true, { email: 'wrong@example.com' });
	store.startGlobalListeners();

	const entry = fb.calls.onChildAdded.find((e) => e.path === 'conversations');
	assert.ok(entry, 'conversations listener attached');
	assert.equal(typeof entry.errCb, 'function', 'global listener must register an error callback');

	entry.errCb(new Error('PERMISSION_DENIED'));
	const s = store.getState();
	assert.equal(s.authed, false, 'a denied global read returns to the sign-in gate');
	assert.ok(s.authError && s.authError.length > 0, 'an explanatory auth error is set');
});

test('a denied conversation read surfaces a detail pane error (M4)', () => {
	const { store, fb } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.selectConversation('c1');

	const entry = fb.calls.onValue.find((e) => e.path === 'messages/c1');
	assert.ok(entry, 'selection listener attached');
	assert.equal(typeof entry.errCb, 'function', 'selection listener must register an error callback');

	entry.errCb(new Error('PERMISSION_DENIED'));
	assert.ok(store.getState().paneErrors.detail, 'the detail pane error is set on a denied read');
});

test('an active conversation meta attaches a pending_questions listener', () => {
	const { store, fb } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	const pendingPaths = fb.calls.onValue.map((e) => e.path);
	assert.ok(pendingPaths.includes('conversations/c1/pending_questions'));
});

test('ending an active conversation detaches its pending listener', () => {
	const { store, fb } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	const unsubsBefore = fb.calls.unsubs.length;
	store.upsertConversationMeta('c1', { state: 'ended' });
	const detached = fb.calls.unsubs.slice(unsubsBefore).map((u) => u.path);
	assert.ok(detached.includes('conversations/c1/pending_questions'));
});

test('ending an active conversation clears its stale pending from local state and pendingsFlat', () => {
	const { store } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.mergeConversationPending('c1', {
		r1: { sender: 'John', questionText: 'still answerable?', msgId: 'm1', cancelled: false },
	});
	assert.equal(store.getState().pendingsFlat.length, 1);
	assert.equal(store.getState().pendingsFlat[0].convId, 'c1');

	// Transition to ended: syncPendingListeners runs via upsertConversationMeta and must
	// both detach the listener AND clear the already-merged pending so it does not freeze.
	store.upsertConversationMeta('c1', { state: 'ended' });
	const s = store.getState();
	assert.equal(s.pendingsFlat.length, 0);
	assert.deepEqual(s.conversations.c1.pending, {});
	assert.equal(pendingCountFor(s.conversations.c1.pending), 0);
});

test('mergeConversationPending builds pendingsFlat from camelCase keys, dropping cancelled', () => {
	const { store } = makeStore({ nowMs: () => 5000 });
	store.upsertConversationMeta('c1', { state: 'active' });
	store.mergeConversationPending('c1', {
		r1: { sender: 'John', questionText: 'q?', msgId: 'm1', cancelled: false, suggestions: ['a'], askedAt: '2026-06-15T00:00:00.000Z' },
		r2: { sender: 'John', questionText: 'gone', msgId: 'm2', cancelled: true, suggestions: null },
	});
	const flat = store.getState().pendingsFlat;
	assert.equal(flat.length, 1);
	assert.deepEqual(flat[0], {
		convId: 'c1',
		requestId: 'r1',
		sender: 'John',
		questionText: 'q?',
		suggestions: ['a'],
		msgId: 'm1',
		askedAt: '2026-06-15T00:00:00.000Z',
		background: false,
		firstObservedMs: 5000,
	});
});

test('pendingsFlat says which question was asked in the background', () => {
	const { store } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.mergeConversationPending('c1', {
		r1: { sender: 'A', questionText: 'later?', cancelled: false, background: true },
		r2: { sender: 'A', questionText: 'now?', cancelled: false },
	});
	assert.deepEqual(store.getState().pendingsFlat.map((p) => [p.requestId, p.background]), [['r1', true], ['r2', false]]);
});

test('pendingsFlat firstObservedMs is stable across re-emits of the same (convId,requestId)', () => {
	let clock = 5000;
	const { store } = makeStore({ nowMs: () => clock });
	store.upsertConversationMeta('c1', { state: 'active' });
	store.mergeConversationPending('c1', { r1: { sender: 'John', questionText: 'q?', msgId: 'm1', cancelled: false } });
	const firstStamp = store.getState().pendingsFlat[0].firstObservedMs;
	clock = 9000;
	store.mergeConversationPending('c1', {
		r1: { sender: 'John', questionText: 'q? edited', msgId: 'm1', cancelled: false },
		r2: { sender: 'John', questionText: 'new', msgId: 'm2', cancelled: false },
	});
	const flat = store.getState().pendingsFlat;
	const r1 = flat.find((p) => p.requestId === 'r1');
	const r2 = flat.find((p) => p.requestId === 'r2');
	assert.equal(r1.firstObservedMs, firstStamp);
	assert.equal(r2.firstObservedMs, 9000);
});

test('setSessions replaces the sessions map and notifies', () => {
	const { store } = makeStore();
	let notified = 0;
	store.subscribe(() => { notified += 1; });
	store.setSessions({ 'sess-a': { state: 'active' } });
	assert.deepEqual(store.getState().sessions, { 'sess-a': { state: 'active' } });
	assert.ok(notified >= 1);
});

test('startGlobalListeners subscribes the sessions path', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const valuePaths = fb.calls.onValue.map((e) => e.path);
	assert.ok(valuePaths.includes(paths.sessions()));
});

test('toggleSessionsCollapsed flips and persists', () => {
	const { store, storage } = makeStore();
	const before = store.getState().ui.sessionsCollapsed;
	store.toggleSessionsCollapsed();
	assert.equal(store.getState().ui.sessionsCollapsed, !before);
	assert.equal(storage.getItem('sb.sessionsCollapsed'), String(!before));
});

test('startGlobalListeners subscribes the sessionAcks path', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const valuePaths = fb.calls.onValue.map((e) => e.path);
	assert.ok(valuePaths.includes(paths.sessionAcks()));
});

test('the sessionAcks listener replaces state.sessionAcks', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const entry = fb.calls.onValue.find((e) => e.path === paths.sessionAcks());
	assert.ok(entry, 'sessionAcks listener attached');
	entry.cb({ 'sess-a': '2026-06-15T12:00:00.000Z' });
	assert.deepEqual(store.getState().sessionAcks, { 'sess-a': '2026-06-15T12:00:00.000Z' });
	entry.cb(null);
	assert.deepEqual(store.getState().sessionAcks, {});
});

test('toggleSessionSelected adds and removes an id; clearSessionSelection resets to empty', () => {
	const { store } = makeStore();
	assert.deepEqual(store.getState().ui.selectedSessionIds, []);
	store.toggleSessionSelected('sess-a');
	assert.deepEqual(store.getState().ui.selectedSessionIds, ['sess-a']);
	store.toggleSessionSelected('sess-b');
	assert.deepEqual(store.getState().ui.selectedSessionIds, ['sess-a', 'sess-b']);
	store.toggleSessionSelected('sess-a');
	assert.deepEqual(store.getState().ui.selectedSessionIds, ['sess-b']);
	store.clearSessionSelection();
	assert.deepEqual(store.getState().ui.selectedSessionIds, []);
});

test('ackSession writes ackSessionCmd via fb.setValue', () => {
	const { store, fb } = makeStore();
	store.ackSession('sess-a');
	const expected = ackSessionCmd('sess-a', fb.nowIso);
	assert.deepEqual(fb.calls.set, [expected]);
});

test('stopSession pushes stopCmd', async () => {
	const { store, fb } = makeStore();
	assert.equal(await store.stopSession('sess-a'), true);
	assert.deepEqual(fb.calls.pushed, [stopCmd('sess-a', fb.nowIso)]);
});

test('handOffSession pushes handOffCmd', async () => {
	const { store, fb } = makeStore();
	assert.equal(await store.handOffSession('sess-a'), true);
	assert.deepEqual(fb.calls.pushed, [handOffCmd('sess-a', fb.nowIso)]);
});

test('conveneSelected pushes conveneCmd and clears selection on success', async () => {
	const { store, fb } = makeStore();
	store.toggleSessionSelected('sess-a');
	store.toggleSessionSelected('sess-b');
	const ok = await store.conveneSelected({ target: 'new', title: 'Pairing' });
	assert.equal(ok, true);
	assert.deepEqual(fb.calls.pushed, [conveneCmd({ sessionIds: ['sess-a', 'sess-b'], target: 'new', title: 'Pairing' }, fb.nowIso)]);
	assert.deepEqual(store.getState().ui.selectedSessionIds, []);
});

test('conveneSelected keeps the selection and surfaces to global on failure', async () => {
	const fb = makeFakeFb();
	fb.pushValue = () => Promise.reject(new Error('DENIED'));
	const { store } = makeStore({ fb });
	store.toggleSessionSelected('sess-a');
	assert.equal(await store.conveneSelected({ target: 'new' }), false);
	assert.deepEqual(store.getState().ui.selectedSessionIds, ['sess-a']);
	assert.ok(store.getState().paneErrors.global);
});

test('spawnFresh / awayOn / awayOff / setHidden push and return true', async () => {
	const { store, fb } = makeStore();
	assert.equal(await store.spawnFresh({ surface: 'windows', project: 'X' }), true);
	assert.equal(await store.awayOn(), true);
	assert.equal(await store.awayOff({ decision: 'skip' }), true);
	assert.equal(await store.setHidden('c1', true), true);
	assert.deepEqual(fb.calls.pushed, [
		spawnFreshCmd({ surface: 'windows', project: 'X' }, fb.nowIso),
		awayOnCmd(fb.nowIso),
		awayOffCmd({ decision: 'skip' }, fb.nowIso),
	]);
	assert.deepEqual(fb.calls.set, [setHiddenCmd('c1', true)]);
});

test('a rejected global write surfaces to the global pane', async () => {
	const fb = makeFakeFb();
	fb.pushValue = () => Promise.reject(new Error('DENIED'));
	const { store } = makeStore({ fb });
	assert.equal(await store.awayOn(), false);
	assert.ok(store.getState().paneErrors.global);
});

test('requestClaudeStatus calls requestStatus and returns true on ok', async () => {
	let called = null;
	const { store } = makeStore({ requestStatus: (a, target) => { called = { a, target }; return Promise.resolve({ ok: true, status: 200 }); } });
	assert.equal(await store.requestClaudeStatus('check'), true);
	assert.deepEqual(called, { a: 'check', target: 'claude' });
});

test('requestClaudeStatus surfaces a non-ok response to the global pane', async () => {
	const { store } = makeStore({ requestStatus: () => Promise.resolve({ ok: false, status: 503 }) });
	assert.equal(await store.requestClaudeStatus('check'), false);
	assert.ok(store.getState().paneErrors.global);
});

test('retrySignIn surfaces a rejected popup as an auth error', async () => {
	const fb = makeFakeFb();
	fb.signIn = () => Promise.reject(new Error('popup-blocked'));
	const { store } = makeStore({ fb });
	await store.retrySignIn();
	assert.ok(store.getState().authError);
});

test('a denied pending-questions read surfaces to the global pane, not the sign-in gate', () => {
	const { store, fb } = makeStore();
	store.setAuthed(true, { email: 'ok@example.com' });
	store.upsertConversationMeta('c1', { state: 'active' });
	const entry = fb.calls.onValue.find((e) => e.path === 'conversations/c1/pending_questions');
	assert.ok(entry, 'pending listener attached');
	entry.errCb(new Error('PERMISSION_DENIED'));
	assert.equal(store.getState().authed, true, 'still authed - one conv error must not blank the app');
	assert.ok(store.getState().paneErrors.global);
});

test('mergeConversationMembers replaces the members map so server-side deletions propagate', () => {
	const { store } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.mergeConversationMembers('c1', { a: { alive: true }, b: { alive: true } });
	assert.deepEqual(Object.keys(store.getState().conversations.c1.members), ['a', 'b']);
	store.mergeConversationMembers('c1', { a: { alive: true } });
	assert.deepEqual(Object.keys(store.getState().conversations.c1.members), ['a']);
});

test('mergeConversationAgentStatus replaces the map so a cleared status disappears', () => {
	const { store } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.mergeConversationAgentStatus('c1', { a: { state: 'working' } });
	assert.deepEqual(store.getState().conversations.c1.agentStatus, { a: { state: 'working' } });
	store.mergeConversationAgentStatus('c1', {});
	assert.deepEqual(store.getState().conversations.c1.agentStatus, {});
});

test('startGlobalListeners is idempotent: a second call detaches the first set', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const unsubsBefore = fb.calls.unsubs.length;
	store.startGlobalListeners();
	const detached = fb.calls.unsubs.slice(unsubsBefore).map((u) => u.path);
	assert.ok(detached.includes('conversations'), 'prior conversations listener detached before re-attach');
	assert.ok(detached.includes('global_settings/away_mode'), 'prior away-mode listener detached');
	assert.equal(detached.length, 16, 'all 16 global listeners detached before re-attach - update this count when adding a listener');
});

test('sendAnswer writes answerCmd and returns true on success', async () => {
	const { store, fb } = makeStore();
	const ok = await store.sendAnswer('c1', 'r1', 'hi', 'John');
	assert.equal(ok, true);
	assert.deepEqual(fb.calls.set, [answerCmd('c1', 'r1', 'hi', 'John', fb.nowIso)]);
});

test('sendAnswer surfaces a rejected write to the detail pane and returns false', async () => {
	const fb = makeFakeFb();
	fb.setValue = () => Promise.reject(new Error('PERMISSION_DENIED'));
	const { store } = makeStore({ fb });
	const ok = await store.sendAnswer('c1', 'r1', 'hi', 'John');
	assert.equal(ok, false);
	assert.ok(store.getState().paneErrors.detail);
});

test('restoreLine / patchLine / dropLine push their commands and return true', async () => {
	const { store, fb } = makeStore();
	assert.equal(await store.restoreLine('c1', 'go'), true);
	assert.equal(await store.patchLine('c1', 'c2'), true);
	assert.equal(await store.dropLine('c1'), true);
	assert.deepEqual(fb.calls.pushed, [
		resumeCmd({ sourceConversationId: 'c1', prompt: 'go' }, fb.nowIso),
		combineCmd({ sourceConversationId: 'c1', targetConversationId: 'c2' }, fb.nowIso),
		forceEndCmd({ conversationId: 'c1' }, fb.nowIso),
	]);
});

test('a rejected detail write surfaces to the detail pane', async () => {
	const fb = makeFakeFb();
	fb.pushValue = () => Promise.reject(new Error('DENIED'));
	const { store } = makeStore({ fb });
	assert.equal(await store.dropLine('c1'), false);
	assert.ok(store.getState().paneErrors.detail);
});

test('sendMessage pushes messageCmd and returns true on success', async () => {
	const { store, fb } = makeStore();
	const ok = await store.sendMessage('c1', 'hello');
	assert.equal(ok, true);
	assert.deepEqual(fb.calls.pushed, [messageCmd('c1', 'hello', fb.nowIso)]);
});

test('sendMessage surfaces a rejected push to the detail pane and returns false', async () => {
	const fb = makeFakeFb();
	fb.pushValue = () => Promise.reject(new Error('DENIED'));
	const { store } = makeStore({ fb });
	const ok = await store.sendMessage('c1', 'hello');
	assert.equal(ok, false);
	assert.ok(store.getState().paneErrors.detail);
});

test('spawn_options listener updates state.spawnOptions', () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const entry = fb.calls.onValue.find((e) => e.path === paths.spawnOptions());
	assert.ok(entry, 'spawn_options listener attached');
	const SPAWN_OPTIONS = {
		published_at: 'T',
		claude: { models: [{ id: 'sonnet', efforts: ['low', 'medium'] }] },
	};
	entry.cb(SPAWN_OPTIONS);
	assert.deepEqual(store.getState().spawnOptions, SPAWN_OPTIONS);
	entry.cb(null);
	assert.equal(store.getState().spawnOptions, null);
});

test('startGlobalListeners feeds message_commands and .info/connected into the store', () => {
	let now = 5000;
	const { store, fb } = makeStore({ nowMs: () => now });
	store.startGlobalListeners();
	const queueEntry = fb.calls.onValue.find((e) => e.path === 'message_commands');
	const connEntry = fb.calls.onValue.find((e) => e.path === '.info/connected');
	assert.ok(queueEntry && connEntry);
	store.upsertConversationMeta('c1', { state: 'active' });
	store.selectConversation('c1');
	queueEntry.cb({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	assert.deepEqual(Object.keys(store.getState().messageCommands), ['k1']);
	assert.equal(store.getState().seenSends.k1.goneAtMs, null);
	now = 6000;
	queueEntry.cb(null);
	assert.deepEqual(store.getState().messageCommands, {});
	assert.equal(store.getState().seenSends.k1.goneAtMs, 6000);
	connEntry.cb(false);
	assert.equal(store.getState().connected, false);
});

test('mergeConversationMessages prunes a gone send once its row lands', () => {
	const { store } = makeStore({ nowMs: () => 7000 });
	store.upsertConversationMeta('c1', { state: 'active' });
	store.selectConversation('c1');
	store.setMessageCommands({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	store.setMessageCommands({});
	assert.ok(store.getState().seenSends.k1);
	store.mergeConversationMessages('c1', { m1: { type: 'human', text: 'hi', command_id: 'k1' } });
	assert.equal(store.getState().seenSends.k1, undefined);
});

test('selecting another conversation drops gone sends of the one left behind', () => {
	const { store } = makeStore({ nowMs: () => 7000 });
	store.upsertConversationMeta('c1', { state: 'active' });
	store.upsertConversationMeta('c2', { state: 'active' });
	store.selectConversation('c1');
	store.setMessageCommands({
		k1: { conversation_id: 'c1', text: 'a', issued_at: '2026-09-28T12:00:00.000Z' },
		k2: { conversation_id: 'c1', text: 'b', issued_at: '2026-09-28T12:00:00.000Z' },
	});
	store.setMessageCommands({ k2: { conversation_id: 'c1', text: 'b', issued_at: '2026-09-28T12:00:00.000Z' } });
	assert.ok(store.getState().seenSends.k1.goneAtMs);
	store.selectConversation('c2');
	assert.equal(store.getState().seenSends.k1, undefined);
	assert.ok(store.getState().seenSends.k2);
});

test('withdrawQueuedMessage forgets the send and writes null to its command', async () => {
	const { store, fb } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.selectConversation('c1');
	store.setMessageCommands({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	const ok = await store.withdrawQueuedMessage('k1');
	assert.equal(ok, true);
	assert.equal(store.getState().seenSends.k1, undefined);
	assert.deepEqual(fb.calls.set, [{ path: 'message_commands/k1', value: null }]);
});

test('retryMessage deletes a still-queued command, then pushes a fresh one', async () => {
	const { store, fb } = makeStore();
	store.setMessageCommands({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	const ok = await store.retryMessage('k1', 'c1', 'hi');
	assert.equal(ok, true);
	assert.deepEqual(fb.calls.set, [{ path: 'message_commands/k1', value: null }]);
	assert.deepEqual(fb.calls.pushed, [messageCmd('c1', 'hi', fb.nowIso)]);
});

test('retryMessage for a send already gone only pushes', async () => {
	const { store, fb } = makeStore();
	const ok = await store.retryMessage('k1', 'c1', 'hi');
	assert.equal(ok, true);
	assert.deepEqual(fb.calls.set, []);
	assert.deepEqual(fb.calls.pushed, [messageCmd('c1', 'hi', fb.nowIso)]);
});

test('dismissUndelivered forgets the send without writing', () => {
	const { store, fb } = makeStore();
	store.upsertConversationMeta('c1', { state: 'active' });
	store.selectConversation('c1');
	store.setMessageCommands({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	store.setMessageCommands({});
	store.dismissUndelivered('k1');
	assert.equal(store.getState().seenSends.k1, undefined);
	assert.deepEqual(fb.calls.set, []);
});

test('withdrawQueuedMessage forgets the send before the write, so the local apply is not read as a failed delivery', async () => {
	const { store, fb } = makeStore();
	store.startGlobalListeners();
	const queueEntry = fb.calls.onValue.find((e) => e.path === 'message_commands');
	store.upsertConversationMeta('c1', { state: 'active' });
	store.selectConversation('c1');
	queueEntry.cb({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	let seenDuringWrite = 'unset';
	fb.setValue = (path, value) => {
		queueEntry.cb(value === null ? {} : null);
		seenDuringWrite = store.getState().seenSends.k1;
		return Promise.resolve();
	};
	await store.withdrawQueuedMessage('k1');
	assert.equal(seenDuringWrite, undefined);
	assert.equal(store.getState().seenSends.k1, undefined);
});

test('retryMessage pushes the fresh command without waiting for the delete to be acknowledged', async () => {
	const { store, fb } = makeStore();
	store.setMessageCommands({ k1: { conversation_id: 'c1', text: 'hi', issued_at: '2026-09-28T12:00:00.000Z' } });
	fb.setValue = (path, value) => { fb.calls.set.push({ path, value }); return new Promise(() => {}); };
	store.retryMessage('k1', 'c1', 'hi');
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(fb.calls.set, [{ path: 'message_commands/k1', value: null }]);
	assert.deepEqual(fb.calls.pushed, [messageCmd('c1', 'hi', fb.nowIso)]);
});

// -- what a session last said ----------------------------------------------------

function listenFb() {
	const fb = makeFakeFb();
	const live = new Map();
	fb.onValue = (path, cb) => { live.set(path, cb); return () => live.delete(path); };
	fb.pushValue = (path, value) => { fb.calls.pushed.push({ path, value }); return Object.assign(Promise.resolve(), { key: '-R1' }); };
	return { fb, live };
}

test('the text of one session at a time is loaded, while it is open', () => {
	const { fb, live } = listenFb();
	const { store } = makeStore({ fb });
	store.openSessionWords('s1');
	live.get('session_last/s1')({ text: 'Shall I push?', failed: false });
	assert.equal(store.getState().ui.openSessionId, 's1');
	assert.equal(store.getState().lastWords.text, 'Shall I push?');
	store.openSessionWords('s2');
	assert.equal(live.has('session_last/s1'), false);
	assert.equal(store.getState().lastWords, null);
	store.openSessionWords('s2');
	assert.equal(store.getState().ui.openSessionId, null);
	assert.equal(live.size, 0);
});

test('a reply goes to the session, and its receipt says what became of it', () => {
	const { fb, live } = listenFb();
	const { store } = makeStore({ fb });
	store.setSessions({ s1: { sender: 'A', conversation_id: 'c1' } });
	store.openSessionWords('s1');
	live.get('session_last/s1')({ text: 'Shall I push?', said_at: 'T1' });
	store.replyToSession('s1', 'Yes');
	assert.deepEqual(fb.calls.pushed, [sessionReplyCmd('s1', { sender: 'A', conversation_id: 'c1' }, 'Yes', fb.nowIso)]);
	assert.deepEqual(store.getState().sessionReply, { text: 'Yes', state: 'sent' });
	live.get('reply_results/-R1')(null);
	assert.equal(store.getState().sessionReply.state, 'sent');
	live.get('reply_results/-R1')({ state: 'held' });
	assert.equal(store.getState().sessionReply.state, 'held');
	assert.equal(live.has('reply_results/-R1'), false);
	// The next words are an answer to it, so its trace goes with the old ones.
	live.get('session_last/s1')({ text: 'Pushed.', said_at: 'T2' });
	assert.equal(store.getState().sessionReply, null);
});

test('new words do not hide what becomes of a reply still on its way', () => {
	const { fb, live } = listenFb();
	const { store } = makeStore({ fb });
	store.setSessions({ s1: {} });
	store.openSessionWords('s1');
	live.get('session_last/s1')({ text: 'Working.', said_at: 'T1' });
	store.replyToSession('s1', 'Yes');
	live.get('session_last/s1')({ text: 'Done with the turn.', said_at: 'T2' });
	assert.equal(store.getState().sessionReply.state, 'sent');
	live.get('reply_results/-R1')({ state: 'failed' });
	assert.equal(store.getState().sessionReply.state, 'failed');
	live.get('session_last/s1')({ text: 'More.', said_at: 'T3' });
	assert.equal(store.getState().sessionReply, null);
});

test('a receipt that comes at once is taken, and its listener let go', () => {
	const { fb, live } = listenFb();
	const real = fb.onValue;
	const gone = [];
	fb.onValue = (path, cb) => {
		const off = real(path, cb);
		if (path.startsWith('reply_results/')) cb({ state: 'delivered' });
		return () => { gone.push(path); off(); };
	};
	const { store } = makeStore({ fb });
	store.setSessions({ s1: {} });
	store.openSessionWords('s1');
	store.replyToSession('s1', 'Yes');
	assert.equal(store.getState().sessionReply.state, 'delivered');
	assert.deepEqual(gone, ['reply_results/-R1']);
	assert.equal(live.has('reply_results/-R1'), false);
});

test('a reply the database refuses is an error in the pane', async () => {
	const { fb, live } = listenFb();
	fb.pushValue = () => Object.assign(Promise.reject(new Error('denied')), { key: '-R1' });
	const { store } = makeStore({ fb });
	store.setSessions({ s1: {} });
	store.openSessionWords('s1');
	store.replyToSession('s1', 'Yes');
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(store.getState().sessionReply, null);
	assert.equal(live.has('reply_results/-R1'), false);
	assert.match(JSON.stringify(store.getState()), /denied/);
});

// -- a reply that a message offered -----------------------------------------------

function offerStore(fb) {
	const { store } = makeStore({ fb });
	store.mergeConversationMembers('c1', { A: { sender: 'A', cli_session_id: 's1' } });
	return store;
}

test('a taken offer goes to the agent that made it, and is gone before any receipt', () => {
	const { fb, live } = listenFb();
	const store = offerStore(fb);
	store.takeOffer('c1', '-m1', 'A', 'Merge it');
	assert.deepEqual(fb.calls.pushed, [offerReplyCmd('c1', '-m1', 'A', 's1', 'Merge it', fb.nowIso)]);
	assert.deepEqual(store.getState().takenOffers, ['-m1']);
	live.get('reply_results/-R1')(null);
	live.get('reply_results/-R1')({ state: 'delivered' });
	assert.equal(live.has('reply_results/-R1'), false);
	assert.deepEqual(store.getState().takenOffers, ['-m1']);
	assert.deepEqual(store.getState().paneErrors, {});
});

test('an offer of an agent that is no member is taken without a session', () => {
	const { fb } = listenFb();
	const { store } = makeStore({ fb });
	store.takeOffer('c1', '-m1', 'A', 'Merge it');
	assert.deepEqual(fb.calls.pushed, [offerReplyCmd('c1', '-m1', 'A', null, 'Merge it', fb.nowIso)]);
});

test('a second click on an offer sends nothing', () => {
	const { fb } = listenFb();
	const store = offerStore(fb);
	store.takeOffer('c1', '-m1', 'A', 'Merge it');
	store.takeOffer('c1', '-m1', 'A', 'Leave it');
	assert.equal(fb.calls.pushed.length, 1);
});

test('a receipt that is no delivery is a notice above the panes, and the offer stays taken', () => {
	for (const outcome of ['overtaken', 'held', 'failed']) {
		const { fb, live } = listenFb();
		const store = offerStore(fb);
		store.takeOffer('c1', '-m1', 'A', 'Merge it');
		live.get('reply_results/-R1')({ state: outcome });
		assert.deepEqual(store.getState().paneErrors, { global: offerReplyNote(outcome, 'A', 'Merge it') });
		assert.deepEqual(store.getState().takenOffers, ['-m1']);
		assert.equal(live.has('reply_results/-R1'), false);
	}
});

test('each reply waits for its own receipt, whatever is opened or sent meanwhile', () => {
	const { fb, live } = listenFb();
	let n = 0;
	fb.pushValue = (path, value) => { fb.calls.pushed.push({ path, value }); return Object.assign(Promise.resolve(), { key: `-R${++n}` }); };
	const store = offerStore(fb);
	store.setSessions({ s1: { sender: 'A', conversation_id: 'c1' } });
	store.takeOffer('c1', '-m1', 'A', 'Merge it');
	store.takeOffer('c1', '-m2', 'B', 'Run them');
	store.openSessionWords('s1');
	store.replyToSession('s1', 'Yes');
	live.get('reply_results/-R2')({ state: 'delivered' });
	live.get('reply_results/-R1')({ state: 'failed' });
	assert.deepEqual(store.getState().paneErrors, { global: offerReplyNote('failed', 'A', 'Merge it') });
	assert.equal(store.getState().sessionReply.state, 'sent');
	live.get('reply_results/-R3')({ state: 'delivered' });
	assert.equal(store.getState().sessionReply.state, 'delivered');
});

test('a taken offer that the database refuses comes back, with the error', async () => {
	const { fb, live } = listenFb();
	fb.pushValue = () => Object.assign(Promise.reject(new Error('denied')), { key: '-R1' });
	const store = offerStore(fb);
	store.takeOffer('c1', '-m1', 'A', 'Merge it');
	assert.deepEqual(store.getState().takenOffers, ['-m1']);
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(store.getState().takenOffers, []);
	assert.deepEqual(store.getState().paneErrors, { global: 'denied' });
	assert.equal(live.has('reply_results/-R1'), false);
});
