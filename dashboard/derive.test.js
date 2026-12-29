import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memberState, isActive, isThinking, agentStatusLabel, pendingQuestionText, pendingCountFor, globalPendingCount, oldestPendingAgeSeconds, predecessorTitle, ringForMember, ringSeverity, modelOptionsFor, effortOptionsFor,
	sessionReplyNote,
} from './derive.js';
import * as derive from './derive.js';

test('memberState: alive member is alive', () => {
	assert.equal(memberState({ alive: true, session_lost_permanently: false }), 'alive');
});

test('memberState: not alive and not lost is dormant', () => {
	assert.equal(memberState({ alive: false, session_lost_permanently: false }), 'dormant');
});

test('memberState: lost wins even when alive is false', () => {
	assert.equal(memberState({ alive: false, session_lost_permanently: true }), 'lost');
});

test('memberState: lost wins even when alive is true', () => {
	assert.equal(memberState({ alive: true, session_lost_permanently: true }), 'lost');
});

test('isActive: state active is true', () => {
	assert.equal(isActive({ state: 'active' }), true);
});

test('isActive: state ended is false', () => {
	assert.equal(isActive({ state: 'ended' }), false);
});

test('isActive: missing meta is false', () => {
	assert.equal(isActive(null), false);
	assert.equal(isActive(undefined), false);
});

test('isThinking: fresh thinking or tool state is true', () => {
	const now = 100000;
	assert.equal(isThinking({ agent1: { state: 'thinking', updatedAt: now - 5000 } }, now), true);
	assert.equal(isThinking({ agent1: { state: 'tool:Bash', updated_at: now - 5000 } }, now), true);
	assert.equal(isThinking({ agent1: { state: 'thinking', updated_at: new Date(now - 5000).toISOString() } }, now), true);
});

test('isThinking: idle or clear or stale state is false', () => {
	const now = 100000;
	assert.equal(isThinking({ agent1: { state: 'idle', updatedAt: now - 5000 } }, now), false);
	assert.equal(isThinking({ agent1: { state: 'clear', updatedAt: now - 5000 } }, now), false);
	assert.equal(isThinking({ agent1: { state: 'thinking', updatedAt: now - (31 * 60 * 1000) } }, now), false);
	assert.equal(isThinking(null, now), false);
});

test('agentStatusLabel: returns state or state:detail when fresh', () => {
	const now = 100000;
	assert.equal(agentStatusLabel({ agent1: { state: 'thinking', updated_at: now - 5000 } }, now), 'thinking');
	assert.equal(agentStatusLabel({ agent1: { state: 'running', detail: 'view_file', updated_at: now - 5000 } }, now), 'running: view_file');
	assert.equal(agentStatusLabel({ agent1: { state: 'idle', updated_at: now - 5000 } }, now), null);
});

test('pendingQuestionText: returns active question text, ignoring cancelled', () => {
	const map = {
		req1: { cancelled: true, question: 'Old cancelled question?' },
		req2: { cancelled: false, question: 'Active question text?' },
	};
	assert.equal(pendingQuestionText(map), 'Active question text?');
	assert.equal(pendingQuestionText(null), null);
});

test('pendingCountFor: counts non-cancelled children', () => {
	const map = {
		r1: { cancelled: false },
		r2: { cancelled: true },
		r3: { cancelled: false },
	};
	assert.equal(pendingCountFor(map), 2);
});

test('pendingCountFor: empty or null map is 0', () => {
	assert.equal(pendingCountFor({}), 0);
	assert.equal(pendingCountFor(null), 0);
});

test('globalPendingCount: sums non-cancelled pendings across active convs only', () => {
	const convs = {
		a: { meta: { state: 'active' }, pending: { r1: { cancelled: false }, r2: { cancelled: false } } },
		b: { meta: { state: 'ended' }, pending: { r3: { cancelled: false } } },
		c: { meta: { state: 'active' }, pending: { r4: { cancelled: true }, r5: { cancelled: false } } },
	};
	assert.equal(globalPendingCount(convs), 3);
});

test('globalPendingCount: empty convs is 0', () => {
	assert.equal(globalPendingCount({}), 0);
});

test('oldestPendingAgeSeconds: age from askedAt', () => {
	const nowMs = Date.parse('2026-06-15T00:00:30.000Z');
	const pendings = [{ convId: 'a', requestId: 'r1', askedAt: '2026-06-15T00:00:00.000Z', firstObservedMs: nowMs }];
	assert.equal(oldestPendingAgeSeconds(pendings, nowMs), 30);
});

test('oldestPendingAgeSeconds: missing askedAt falls back to firstObservedMs', () => {
	const nowMs = Date.parse('2026-06-15T00:00:30.000Z');
	const firstObservedMs = Date.parse('2026-06-15T00:00:20.000Z');
	const pendings = [{ convId: 'a', requestId: 'r1', askedAt: undefined, firstObservedMs }];
	assert.equal(oldestPendingAgeSeconds(pendings, nowMs), 10);
});

test('oldestPendingAgeSeconds: returns the largest age across pendings', () => {
	const nowMs = Date.parse('2026-06-15T00:01:00.000Z');
	const pendings = [
		{ convId: 'a', requestId: 'r1', askedAt: '2026-06-15T00:00:50.000Z', firstObservedMs: nowMs },
		{ convId: 'a', requestId: 'r2', askedAt: '2026-06-15T00:00:10.000Z', firstObservedMs: nowMs },
	];
	assert.equal(oldestPendingAgeSeconds(pendings, nowMs), 50);
});

test('oldestPendingAgeSeconds: null when no pendings', () => {
	assert.equal(oldestPendingAgeSeconds([], Date.now()), null);
});

test('predecessorTitle: no continued_from pointer yields null', () => {
	const current = { meta: { state: 'active' } };
	assert.equal(predecessorTitle(current, { 'conv-2': current }), null);
});

test('predecessorTitle: predecessor present yields its title', () => {
	const predecessor = { meta: { title: 'Original work', state: 'ended' } };
	const current = { meta: { state: 'active', continued_from: 'conv-1' } };
	const convs = { 'conv-1': predecessor, 'conv-2': current };
	assert.equal(predecessorTitle(current, convs), 'Original work');
});

test('predecessorTitle: predecessor absent from map yields null so banner hides', () => {
	const current = { meta: { state: 'active', continued_from: 'conv-gone' } };
	assert.equal(predecessorTitle(current, { 'conv-2': current }), null);
});

test('ringForMember: matches by cli_session_id', () => {
	const rings = { 's1': { pct: 0.4 }, 's2': { pct: 0.9 } };
	assert.deepEqual(ringForMember({ cli_session_id: 's2' }, rings), { pct: 0.9 });
});

test('ringForMember: no match returns null', () => {
	assert.equal(ringForMember({ cli_session_id: 'nope' }, { s1: { pct: 0.4 } }), null);
});

test('ringForMember: missing member or rings returns null', () => {
	assert.equal(ringForMember(null, { s1: {} }), null);
	assert.equal(ringForMember({ cli_session_id: 's1' }, null), null);
	assert.equal(ringForMember({}, { s1: {} }), null);
});

test('ringSeverity: matches Watchtower thresholds', () => {
	assert.equal(ringSeverity(0.85), 'red');   // > 0.80
	assert.equal(ringSeverity(0.80), 'amber');  // >= 0.50, not > 0.80
	assert.equal(ringSeverity(0.50), 'amber');
	assert.equal(ringSeverity(0.49), 'green');
	assert.equal(ringSeverity(null), 'cold');
});

test('sessionChip maps states to labels and classes', () => {
	assert.deepEqual(derive.sessionChip({ state: 'active' }), { label: 'active', cls: 'chip-active' });
	assert.deepEqual(derive.sessionChip({ state: 'awaiting_human' }), { label: 'needs you', cls: 'chip-awaiting-human' });
	assert.deepEqual(derive.sessionChip({ state: 'awaiting_agent' }), { label: 'waiting on agent', cls: 'chip-awaiting-agent' });
	assert.deepEqual(derive.sessionChip({ state: 'idle' }), { label: 'idle', cls: 'chip-idle' });
	assert.deepEqual(derive.sessionChip({ state: 'ended' }), { label: 'ended', cls: 'chip-ended' });
	assert.deepEqual(derive.sessionChip({ state: 'lost' }), { label: 'lost', cls: 'chip-lost' });
	assert.deepEqual(derive.sessionChip({ state: 'weird' }), { label: 'weird', cls: 'chip-idle' });
});

test('projectTail takes the last segment of either slash style', () => {
	assert.equal(derive.projectTail('C:\\Work\\Switchboard'), 'Switchboard');
	assert.equal(derive.projectTail('/home/john/work/x'), 'x');
	assert.equal(derive.projectTail(''), '');
});

test('sessionAgeSeconds and formatAge', () => {
	const nowMs = Date.parse('2026-07-06T12:10:00Z');
	assert.equal(derive.sessionAgeSeconds({ last_event_at: '2026-07-06T12:00:00+00:00' }, nowMs), 600);
	assert.equal(derive.sessionAgeSeconds({ last_event_at: 'garbage' }, nowMs), null);
	assert.equal(derive.formatAge(45), '45s');
	assert.equal(derive.formatAge(600), '10m');
	assert.equal(derive.formatAge(7200), '2h');
	assert.equal(derive.formatAge(259200), '3d');
});

test('formatAge floors (does not round up) and covers all tiers', () => {
	assert.equal(derive.formatAge(0), '0s');
	assert.equal(derive.formatAge(59), '59s');
	assert.equal(derive.formatAge(90), '1m');      // floor: round would give 2m
	assert.equal(derive.formatAge(119), '1m');
	assert.equal(derive.formatAge(3599), '59m');   // floor: round would give 60m
	assert.equal(derive.formatAge(7199), '1h');
	assert.equal(derive.formatAge(86399), '23h');
	assert.equal(derive.formatAge(86400), '1d');
	assert.equal(derive.formatAge(null), '');
	assert.equal(derive.formatAge(undefined), '');
});

test('sortSessionEntries orders newest-first by last_event_at', () => {
	const entries = derive.sortSessionEntries({
		a: { last_event_at: '2026-07-06T10:00:00+00:00' },
		b: { last_event_at: '2026-07-06T12:00:00+00:00' },
	});
	assert.deepEqual(entries.map((e) => e.id), ['b', 'a']);
});

test('sessionLabel: name wins regardless of name_source', () => {
	assert.equal(derive.sessionLabel({ name: 'Claude Win', name_source: 'ai', sender: 'Claude', cwd: '/x/y' }), 'Claude Win');
	assert.equal(derive.sessionLabel({ name: 'Custom Name', name_source: 'custom', sender: 'Claude', cwd: '/x/y' }), 'Custom Name');
});

test('sessionLabel: falls back to sender when name is empty', () => {
	assert.equal(derive.sessionLabel({ name: '', sender: 'Claude Win', cwd: '/x/y' }), 'Claude Win');
	assert.equal(derive.sessionLabel({ sender: 'Claude Win', cwd: '/x/y' }), 'Claude Win');
});

test('sessionLabel: falls back to projectTail(cwd) when name and sender are empty', () => {
	assert.equal(derive.sessionLabel({ cwd: 'C:\\Work\\Switchboard' }), 'Switchboard');
});

test('sessionLabel: falls back to (unknown) when nothing is available', () => {
	assert.equal(derive.sessionLabel({}), '(unknown)');
	assert.equal(derive.sessionLabel({ name: '', sender: '', cwd: '' }), '(unknown)');
});

test('needsAttention: idle with no ack is true', () => {
	assert.equal(derive.needsAttention({ state: 'idle', last_event_at: '2026-07-06T12:00:00Z' }, null), true);
});

test('needsAttention: idle with event after ack is true', () => {
	assert.equal(
		derive.needsAttention({ state: 'idle', last_event_at: '2026-07-06T12:00:00Z' }, '2026-07-06T11:00:00Z'),
		true,
	);
});

test('needsAttention: idle with ack after event is false', () => {
	assert.equal(
		derive.needsAttention({ state: 'idle', last_event_at: '2026-07-06T11:00:00Z' }, '2026-07-06T12:00:00Z'),
		false,
	);
});

test('needsAttention: equal-second timestamps with differing suffixes are not newer', () => {
	assert.equal(
		derive.needsAttention({ state: 'idle', last_event_at: '2026-07-06T12:00:00Z' }, '2026-07-06T12:00:00+00:00'),
		false,
	);
});

test('needsAttention: non-idle state is false', () => {
	assert.equal(derive.needsAttention({ state: 'active', last_event_at: '2026-07-06T12:00:00Z' }, null), false);
});

test('needsAttention: unparseable last_event_at is false', () => {
	assert.equal(derive.needsAttention({ state: 'idle', last_event_at: 'garbage' }, null), false);
});

test('wakePathHint maps each state to its hint text', () => {
	assert.equal(derive.wakePathHint({ state: 'awaiting_agent' }), 'wakes instantly');
	assert.equal(derive.wakePathHint({ state: 'awaiting_human' }), 'on next phone answer');
	assert.equal(derive.wakePathHint({ state: 'active' }), 'at end of current turn');
	assert.equal(derive.wakePathHint({ state: 'idle' }), "on John's next prompt");
	assert.equal(derive.wakePathHint({ state: 'ended' }), 'Resume into conversation');
	assert.equal(derive.wakePathHint({ state: 'lost' }), 'Resume into conversation');
});

test('isConvenable: true for active, idle, awaiting_human, awaiting_agent', () => {
	assert.equal(derive.isConvenable({ state: 'active' }), true);
	assert.equal(derive.isConvenable({ state: 'idle' }), true);
	assert.equal(derive.isConvenable({ state: 'awaiting_human' }), true);
	assert.equal(derive.isConvenable({ state: 'awaiting_agent' }), true);
});

test('isConvenable: false for ended and lost without a cwd, true with one', () => {
	assert.equal(derive.isConvenable({ state: 'ended' }), false);
	assert.equal(derive.isConvenable({ state: 'lost' }), false);
	assert.equal(derive.isConvenable({ state: 'ended', cwd: 'C:/Work/X' }), true);
	assert.equal(derive.isConvenable({ state: 'lost', cwd: 'C:/Work/X' }), true);
});

const SPAWN_OPTIONS = {
	published_at: 'T',
	claude: { models: [
		{ id: 'fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
		{ id: 'sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
		{ id: 'haiku', efforts: [] },
	] },
};

test('modelOptionsFor lists the claude catalog and tolerates absence', () => {
	assert.deepEqual(modelOptionsFor(SPAWN_OPTIONS), ['fable', 'sonnet', 'haiku']);
	assert.deepEqual(modelOptionsFor(null), []);
});

test('effortOptionsFor rules', () => {
	assert.deepEqual(effortOptionsFor(SPAWN_OPTIONS, 'haiku'), []);
	assert.deepEqual(effortOptionsFor(SPAWN_OPTIONS, 'sonnet'), ['low', 'medium', 'high', 'xhigh', 'max']);
	assert.deepEqual(effortOptionsFor(SPAWN_OPTIONS, null), ['low', 'medium', 'high', 'xhigh', 'max']);
	assert.deepEqual(effortOptionsFor(null, 'sonnet'), []);
});

const ROSTER = {
	's-1': { conversation_id: 'conv-1', state: 'idle' },
	's-2': { conversation_id: 'conv-2', state: 'active' },
	's-3': { conversation_id: 'conv-2', state: 'ended' },
	's-4': { conversation_id: 'conv-3', state: 'active' },
	's-5': { conversation_id: 'conv-3', state: 'awaiting_human' },
	's-6': { state: 'active' },
};

test('soleSessionFor: one live binding returns that record', () => {
	assert.equal(derive.soleSessionFor('conv-1', ROSTER), ROSTER['s-1']);
});

test('soleSessionFor: terminal sessions do not count toward the total', () => {
	// conv-2 has one active and one ended session: the ended one is gone, so the
	// survivor still speaks for the row.
	assert.equal(derive.soleSessionFor('conv-2', ROSTER), ROSTER['s-2']);
});

test('soleSessionFor: two live agents means no single answer', () => {
	assert.equal(derive.soleSessionFor('conv-3', ROSTER), null);
});

test('soleSessionFor: unknown conversation, unbound session, and empty roster are null', () => {
	assert.equal(derive.soleSessionFor('conv-none', ROSTER), null);
	assert.equal(derive.soleSessionFor('conv-1', {}), null);
	assert.equal(derive.soleSessionFor(null, ROSTER), null);
	assert.equal(derive.soleSessionFor('conv-1', null), null);
});

import {
	derivePendingSends, updateSeenSends, pruneDeliveredSends, pendingSendsNeedTick,
	restoreDraft, commandIdsIn, PENDING_SEND_STATUS,
} from './derive.js';

const T0 = Date.parse('2026-09-28T12:00:00.000Z');
const isoAt = (ms) => new Date(ms).toISOString();
const cmdAt = (convId, text, ms) => ({ conversation_id: convId, text, issued_at: isoAt(ms) });

function pending(over) {
	return derivePendingSends({
		convId: 'c1', queued: {}, messages: {}, seen: {}, nowMs: T0, connected: true, ...over,
	});
}

test('derivePendingSends: a fresh command for this conversation is sending; others and malformed ones are ignored', () => {
	const rows = pending({
		queued: {
			k1: cmdAt('c1', 'hello', T0 - 1000),
			k2: cmdAt('c2', 'other line', T0 - 1000),
			k3: { conversation_id: 'c1', issued_at: isoAt(T0) },
			k4: { conversation_id: 'c1', text: 42, issued_at: isoAt(T0) },
		},
	});
	assert.deepEqual(rows, [{ key: 'k1', text: 'hello', issuedAt: isoAt(T0 - 1000), state: 'sending' }]);
});

test('derivePendingSends: sending under 20s, notPickedUp from 20s, expired from 600s', () => {
	const at = (age) => pending({ queued: { k: cmdAt('c1', 'x', T0 - age) } })[0].state;
	assert.equal(at(19999), 'sending');
	assert.equal(at(20000), 'notPickedUp');
	assert.equal(at(599999), 'notPickedUp');
	assert.equal(at(600000), 'expired');
});

test('derivePendingSends: offline outranks notPickedUp and sending, but not expired', () => {
	const at = (age) => pending({ queued: { k: cmdAt('c1', 'x', T0 - age) }, connected: false })[0].state;
	assert.equal(at(1000), 'offline');
	assert.equal(at(30000), 'offline');
	assert.equal(at(600000), 'expired');
});

test('derivePendingSends: an unparseable issued_at is notPickedUp and never expires; a future one is sending', () => {
	const bad = pending({ queued: { k: { conversation_id: 'c1', text: 'x', issued_at: 'not-a-time' } }, nowMs: T0 + 3600000 });
	assert.equal(bad[0].state, 'notPickedUp');
	const future = pending({ queued: { k: cmdAt('c1', 'x', T0 + 120000) } });
	assert.equal(future[0].state, 'sending');
});

test('a reply from a notification is not a composer send', () => {
	const queued = { k: { ...cmdAt('c1', 'x', T0), via: 'notification' } };
	assert.deepEqual(pending({ queued }), []);
	assert.deepEqual(updateSeenSends({}, queued, T0, 'c1', new Set()), {});
	assert.equal(pendingSendsNeedTick('c1', queued, {}), false);
});

test('derivePendingSends: a command whose row already landed shows nothing while still queued', () => {
	const rows = pending({
		queued: { k1: cmdAt('c1', 'hello', T0 - 1000) },
		messages: { m1: { type: 'human', text: 'hello', command_id: 'k1' } },
	});
	assert.deepEqual(rows, []);
});

test('derivePendingSends: identical texts resolve independently by key, never by text', () => {
	const rows = pending({
		queued: { k1: cmdAt('c1', 'same', T0 - 2000), k2: cmdAt('c1', 'same', T0 - 1000) },
		messages: { m1: { type: 'human', text: 'same', command_id: 'k1' } },
	});
	assert.deepEqual(rows.map((r) => r.key), ['k2']);
});

test('derivePendingSends: a gone send is notDelivered only after the 5s grace and only without its row', () => {
	const seen = { k1: { conversationId: 'c1', text: 'lost', issuedAt: isoAt(T0 - 30000), goneAtMs: T0 - 4999 } };
	assert.deepEqual(pending({ seen }), []);
	const later = pending({ seen, nowMs: T0 + 1 });
	assert.deepEqual(later, [{ key: 'k1', text: 'lost', issuedAt: isoAt(T0 - 30000), state: 'notDelivered' }]);
	const landed = pending({ seen, nowMs: T0 + 1, messages: { m: { command_id: 'k1' } } });
	assert.deepEqual(landed, []);
	const otherConv = pending({ seen: { k1: { ...seen.k1, conversationId: 'c2' } }, nowMs: T0 + 1 });
	assert.deepEqual(otherConv, []);
});

test('derivePendingSends: rows sort by issued time, unparseable last', () => {
	const rows = pending({
		queued: {
			kb: cmdAt('c1', 'b', T0 - 1000),
			kx: { conversation_id: 'c1', text: 'x', issued_at: 'bad' },
			ka: cmdAt('c1', 'a', T0 - 5000),
		},
	});
	assert.deepEqual(rows.map((r) => r.key), ['ka', 'kb', 'kx']);
});

test('updateSeenSends: records queued sends, stamps a live one gone, drops other-conversation and delivered ones', () => {
	const none = new Set();
	const s1 = updateSeenSends({}, { k1: cmdAt('c1', 'a', T0), k2: cmdAt('c2', 'b', T0), bad: { text: 'x' } }, T0, 'c1', none);
	assert.deepEqual(Object.keys(s1).sort(), ['k1', 'k2']);
	assert.equal(s1.k1.goneAtMs, null);
	const s2 = updateSeenSends(s1, {}, T0 + 10, 'c1', none);
	assert.deepEqual(Object.keys(s2), ['k1']);
	assert.equal(s2.k1.goneAtMs, T0 + 10);
	const s3 = updateSeenSends(s2, {}, T0 + 99, 'c1', none);
	assert.equal(s3.k1.goneAtMs, T0 + 10);
	const s4 = updateSeenSends(s1, {}, T0 + 10, 'c1', new Set(['k1']));
	assert.deepEqual(Object.keys(s4), []);
});

test('pruneDeliveredSends drops gone sends whose row landed and keeps queued ones', () => {
	const seen = {
		gone: { conversationId: 'c1', text: 'a', issuedAt: null, goneAtMs: T0 },
		queuedStill: { conversationId: 'c1', text: 'b', issuedAt: null, goneAtMs: null },
	};
	const next = pruneDeliveredSends(seen, new Set(['gone', 'queuedStill']));
	assert.deepEqual(Object.keys(next), ['queuedStill']);
});

test('pendingSendsNeedTick: true for a queued send or a gone one in grace, false otherwise', () => {
	assert.equal(pendingSendsNeedTick('c1', { k: cmdAt('c1', 'x', T0) }, {}), true);
	assert.equal(pendingSendsNeedTick('c1', {}, { k: { conversationId: 'c1', text: 'x', issuedAt: null, goneAtMs: T0 } }), true);
	assert.equal(pendingSendsNeedTick('c1', { k: cmdAt('c2', 'x', T0) }, { k2: { conversationId: 'c1', text: 'x', issuedAt: null, goneAtMs: null } }), false);
});

test('restoreDraft replaces a blank draft and appends to a non-blank one', () => {
	assert.equal(restoreDraft('', 'back'), 'back');
	assert.equal(restoreDraft('  ', 'back'), 'back');
	assert.equal(restoreDraft('typing', 'back'), 'typing\nback');
});

test('commandIdsIn collects command_id strings only; PENDING_SEND_STATUS carries the agreed copy', () => {
	assert.deepEqual([...commandIdsIn({ a: { command_id: 'k1' }, b: {}, c: { command_id: 7 } })], ['k1']);
	assert.equal(PENDING_SEND_STATUS.notPickedUp, "Server hasn't taken this. It delivers if the server returns within 10 min.");
	assert.equal(PENDING_SEND_STATUS.offline, 'Offline: sends when you reconnect.');
});

test('sessionModelChip renders an observed label at normal weight', () => {
	assert.deepEqual(
		derive.sessionModelChip({ model_label: 'Opus 5.5 · xhigh', model_source: 'observed' }),
		{ text: 'Opus 5.5 · xhigh', cls: 'session-model', title: null },
	);
});

test('sessionModelChip mutes an unconfirmed spawn pick', () => {
	assert.deepEqual(
		derive.sessionModelChip({ model_label: 'Sonnet · medium', model_source: 'spawn' }),
		{ text: 'Sonnet · medium', cls: 'session-model spawn', title: 'spawn pick, not yet observed' },
	);
});

test('sessionModelChip is null without a label', () => {
	assert.equal(derive.sessionModelChip({ model: 'claude-opus-5-5' }), null);
	assert.equal(derive.sessionModelChip({ model_label: null, model_source: null }), null);
	assert.equal(derive.sessionModelChip(null), null);
});

test('a stale blocked flag no longer needs attention or changes the chip', () => {
	const record = { state: 'active', blocked_on_approval: true, last_event_at: '2026-07-06T12:00:00Z' };
	assert.deepEqual(derive.sessionChip(record), { label: 'active', cls: 'chip-active' });
	assert.equal(derive.needsAttention(record, null), false);
});

test('an open permission dialog needs attention and shows the needs-approval chip', () => {
	const record = { state: 'active', awaiting_approval: true, last_event_at: '2026-07-06T12:00:00Z' };
	assert.deepEqual(derive.sessionChip(record), { label: 'needs approval', cls: 'chip-needs-approval' });
	assert.equal(derive.needsAttention(record, null), true);
	assert.equal(derive.needsAttention(record, '2026-07-06T12:00:01Z'), true);
});

const WAITING_TEXTS = [
	['plan approval', 'plan to approve'],
	['permission prompt', 'needs permission'],
	['input needed', 'question at the terminal'],
	['dialog open', 'dialog open'],
	['goal proposal', 'goal to confirm'],
	['worker request', 'waiting at the terminal'],
	['constructor', 'waiting at the terminal'],
];

test('a waiting session says on what and needs attention whatever the ack', () => {
	for (const [word, label] of WAITING_TEXTS) {
		const record = { state: 'active', waiting_for: word, last_event_at: '2026-07-06T12:00:00Z' };
		assert.deepEqual(derive.sessionChip(record), { label, cls: 'chip-needs-approval' });
		assert.equal(derive.needsAttention(record, '2026-07-06T12:00:01Z'), true);
	}
});

test('a session that does not wait keeps its state chip', () => {
	const record = { state: 'active', waiting_for: null, last_event_at: '2026-07-06T12:00:00Z' };
	assert.deepEqual(derive.sessionChip(record), { label: 'active', cls: 'chip-active' });
	assert.equal(derive.needsAttention(record, null), false);
});

test('the approval mark is shown and not the wait', () => {
	const record = { state: 'active', awaiting_approval: true, waiting_for: 'permission prompt' };
	assert.deepEqual(derive.sessionChip(record), { label: 'needs approval', cls: 'chip-needs-approval' });
});

test('an ended or lost session has no waiting mark', () => {
	for (const state of ['ended', 'lost']) {
		const record = { state, waiting_for: 'dialog open', last_event_at: '2026-07-06T12:00:00Z' };
		assert.deepEqual(derive.sessionChip(record), { label: state, cls: `chip-${state}` });
		assert.equal(derive.needsAttention(record, null), false);
	}
});

test('ringsFromSessions: one ring per live session that has reported its context', () => {
	const rings = derive.ringsFromSessions({
		a: { state: 'active', context_pct: 0.41, context_tokens: 410000, context_window: 1000000, model: 'claude-opus-5-5' },
		b: { state: 'idle', context_pct: 0.1 },
		c: { state: 'ended', context_pct: 0.9 },
		d: { state: 'active' },
	});
	assert.deepEqual(rings, {
		a: { pct: 0.41, model: 'claude-opus-5-5', status: 'live', context_tokens: 410000, window: 1000000, is_error: false },
		b: { pct: 0.1, model: '', status: 'idle', context_tokens: 0, window: 0, is_error: false },
	});
});

test('ringsFromSessions: waiting states count as live; nothing in, nothing out', () => {
	const rings = derive.ringsFromSessions({ h: { state: 'awaiting_human', context_pct: 0.2 }, w: { state: 'awaiting_agent', context_pct: 0.2 } });
	assert.deepEqual([rings.h.status, rings.w.status], ['live', 'live']);
	assert.deepEqual(derive.ringsFromSessions(null), {});
});

test('quotaFromNode: percent_used becomes the 0-1 pct, received_at the polled_at', () => {
	assert.deepEqual(
		derive.quotaFromNode({
			five_hour: { percent_used: 23.5, resets_at: '2026-10-10T18:00:00Z' },
			seven_day: { percent_used: 0 },
			received_at: '2026-10-10T17:02:11+00:00',
		}),
		{
			session: { pct: 0.235, resets_at: '2026-10-10T18:00:00Z' },
			weekly: { pct: 0, resets_at: null },
			polled_at: '2026-10-10T17:02:11+00:00',
		},
	);
});

test('quotaFromNode: no node or no windows is no quota', () => {
	assert.equal(derive.quotaFromNode(null), null);
	assert.equal(derive.quotaFromNode({ received_at: 't' }), null);
});

test('serverOffline is true when presence is absent or older than 120 s', () => {
	const nowMs = Date.parse('2026-07-06T12:10:00Z');
	assert.equal(derive.serverOffline(null, nowMs), true);
	assert.equal(derive.serverOffline('2026-07-06T12:09:00Z', nowMs), false);
	assert.equal(derive.serverOffline('2026-07-06T12:07:59Z', nowMs), true);
});

test('canStop is true only while a live session runs something', () => {
	const rec = (state, agents) => ({ state, background_agents: agents });
	assert.equal(derive.canStop(rec('active', 0)), true);
	assert.equal(derive.canStop(rec('awaiting_agent', 0)), true);
	assert.equal(derive.canStop(rec('idle', 1)), true);
	assert.equal(derive.canStop(rec('awaiting_human', 1)), true);
	assert.equal(derive.canStop(rec('idle', 0)), false);
	assert.equal(derive.canStop(rec('awaiting_human', 0)), false);
});

test('canStop is false for a gone session and for an older mod, which reports no agents', () => {
	assert.equal(derive.canStop({ state: 'active' }), false);
	assert.equal(derive.canStop({ state: 'active', background_agents: null }), false);
	assert.equal(derive.canStop({ state: 'ended', background_agents: 2 }), false);
	assert.equal(derive.canStop({ state: 'lost', background_agents: 2 }), false);
	assert.equal(derive.canStop(null), false);
});

test('canHandOff offers a live session that can, once', () => {
	for (const state of ['idle', 'active', 'awaiting_human', 'awaiting_agent']) {
		assert.equal(derive.canHandOff({ state, can_hand_off: true }), true);
	}
	assert.equal(derive.canHandOff({ state: 'idle' }), false);
	assert.equal(derive.canHandOff({ state: 'ended', can_hand_off: true }), false);
	assert.equal(derive.canHandOff({ state: 'lost', can_hand_off: true }), false);
	assert.equal(derive.canHandOff(null), false);
	const underWay = { state: 'active', can_hand_off: true, handoff_requested_at: 'T' };
	assert.equal(derive.canHandOff(underWay), false);
	assert.equal(derive.isHandingOff(underWay), true);
	assert.equal(derive.isHandingOff({ ...underWay, state: 'ended' }), false);
	assert.equal(derive.isHandingOff({ state: 'active' }), false);
});

test('sessionModChip flags a session running an older mod', () => {
	assert.deepEqual(derive.sessionModChip({ mod_stale: true }), {
		text: 'old mod',
		cls: 'session-old-mod',
		title: 'Restart this session to load the current Switchboard mod',
	});
});

test('sessionModChip stays on a lost session, which may be alive', () => {
	assert.equal(derive.sessionModChip({ mod_stale: true, state: 'lost' })?.text, 'old mod');
});

test('sessionModChip is null for a current or unknown mod, and for an ended session', () => {
	assert.equal(derive.sessionModChip({ mod_stale: true, state: 'ended' }), null);
	assert.equal(derive.sessionModChip({ mod_stale: false }), null);
	assert.equal(derive.sessionModChip({ mod_stale: null }), null);
	assert.equal(derive.sessionModChip({}), null);
	assert.equal(derive.sessionModChip(null), null);
});

test('sessionReplyNote says what became of a reply', () => {
	assert.equal(sessionReplyNote(null), '');
	const note = (state) => sessionReplyNote({ state, text: 'Yes' });
	assert.equal(note('sent'), 'Sending. You said: Yes');
	assert.equal(note('delivered'), 'Delivered. You said: Yes');
	assert.match(note('held'), /^It is not running, and gets this when it is resumed\./);
	assert.match(note('failed'), /^This was not delivered\./);
});

// -- the replies a message offers: the cases of the phone's OfferPolicyTest -------

const offering = (sender, suggestions, type = 'notify') => ({ sender, type, text: 't', ...(suggestions ? { suggestions } : {}) });
const OFFER = { '-b': offering('A', ['Merge it', 'Leave it']) };
const live = (messages, over) => derive.liveOffers({ messages, askingSenders: [], taken: [], isSending: false, isActive: true, ...over });

test("liveOffers: an agent's newest message offers its replies, an older one does not", () => {
	assert.deepEqual(live({ '-a': offering('A', ['Old']), ...OFFER }), { '-b': ['Merge it', 'Leave it'] });
	assert.deepEqual(live({}), {});
	assert.deepEqual(live(undefined), {});
});

test('liveOffers: anything newer from that agent ends the offer', () => {
	for (const type of ['notify', 'question', 'agent_msg', 'document']) {
		assert.deepEqual(live({ ...OFFER, '-c': offering('A', null, type) }), {}, type);
	}
});

test('liveOffers: anything of his after it ends the offer, in whatever order the rows come', () => {
	assert.deepEqual(live({ '-c': offering('John', null, 'human'), ...OFFER }), {});
	assert.deepEqual(live({ ...OFFER, '-a': offering('John', null, 'human') }), { '-b': ['Merge it', 'Leave it'] });
});

test('liveOffers: newer is what its id says, an upper-case letter before a lower-case one', () => {
	assert.deepEqual(live({ '-Oa': offering('A', ['New']), '-OZ': offering('A', ['Old']) }), { '-Oa': ['New'] });
});

test("liveOffers: another agent's message leaves it, and two agents may each offer", () => {
	assert.deepEqual(Object.keys(live({ ...OFFER, '-c': offering('B', ['Run them']) })).sort(), ['-b', '-c']);
	assert.deepEqual(Object.keys(live({ ...OFFER, '-c': offering('B') })), ['-b']);
});

test('liveOffers: none while that agent asks, once taken, while his words are on their way, or in an ended conversation', () => {
	assert.deepEqual(live(OFFER, { askingSenders: ['A'] }), {});
	assert.deepEqual(Object.keys(live(OFFER, { askingSenders: ['B'] })), ['-b']);
	assert.deepEqual(live(OFFER, { taken: ['-b'] }), {});
	assert.deepEqual(live(OFFER, { isSending: true }), {});
	assert.deepEqual(live(OFFER, { isActive: false }), {});
});

test('askingSenders: who has a question open that a message to them would close', () => {
	assert.deepEqual(derive.askingSenders([{ sender: 'A', background: false }, { sender: 'B', background: true }]), ['A']);
	assert.deepEqual(derive.askingSenders([{ sender: 'A', background: true }, { sender: 'A' }]), ['A']);
	assert.deepEqual(derive.askingSenders([]), []);
});

test('liveOffers: a taken offer does not bring back an older one', () => {
	assert.deepEqual(live({ '-a': offering('A', ['Old']), ...OFFER }, { taken: ['-b'] }), {});
});

test('liveOffers: only a notice offers', () => {
	assert.deepEqual(live({ '-b': offering('A', ['Yes', 'No'], 'question') }), {});
	assert.deepEqual(live({ '-b': offering('A', []) }), {});
	assert.deepEqual(live({ '-b': null }), {});
});

test('sessionOfSender: the one member of that name, else none', () => {
	const members = { A: { sender: 'A', cli_session_id: 'sid-a' }, B: { sender: 'B', cli_session_id: 'sid-b' } };
	assert.equal(derive.sessionOfSender(members, 'A'), 'sid-a');
	assert.equal(derive.sessionOfSender({ ...members, A2: { sender: 'A', cli_session_id: 'sid-a2' } }, 'A'), null);
	assert.equal(derive.sessionOfSender(members, 'C'), null);
	assert.equal(derive.sessionOfSender({ A: { sender: 'A', cli_session_id: '' } }, 'A'), null);
	assert.equal(derive.sessionOfSender(undefined, 'A'), null);
});

test('areWordsOnTheirWay: until they arrive, or will not', () => {
	const onTheirWay = (states, queued = {}) => derive.areWordsOnTheirWay('c1', states.map((state) => ({ state })), queued);
	assert.equal(onTheirWay([]), false);
	for (const state of ['sending', 'offline', 'notPickedUp']) assert.equal(onTheirWay([state]), true, state);
	for (const state of ['expired', 'notDelivered']) assert.equal(onTheirWay([state]), false, state);
	assert.equal(onTheirWay(['notDelivered', 'sending']), true);
	assert.deepEqual(Object.keys(PENDING_SEND_STATUS).sort(), ['expired', 'notDelivered', 'notPickedUp', 'offline', 'sending']);
});

test('areWordsOnTheirWay: a queued reply to one agent counts, in its own conversation', () => {
	const onTheirWay = (cmd) => derive.areWordsOnTheirWay('c1', [], { k: cmd });
	assert.equal(onTheirWay({ via: 'notification', conversation_id: 'c1', text: 'x' }), true);
	assert.equal(onTheirWay({ via: 'notification', conversation_id: 'c2', text: 'x' }), false);
	// A typed one is judged by its state, among the sends.
	assert.equal(onTheirWay({ conversation_id: 'c1', text: 'x' }), false);
	assert.equal(onTheirWay(null), false);
	assert.equal(derive.areWordsOnTheirWay('c1', [], undefined), false);
});

test('offerReplyNote names the agent, and says nothing of a reply that arrived', () => {
	const note = (state) => derive.offerReplyNote(state, 'Claude Win', 'Merge it');
	assert.equal(note('delivered'), null);
	assert.equal(note('overtaken'), 'Claude Win has a question open for you, so this was not sent. Answer it in its box below. You said: Merge it');
	assert.equal(note('held'), 'Claude Win is not running, and gets this when it is resumed. You said: Merge it');
	for (const state of ['failed', 'whatever']) assert.equal(note(state), 'This was not delivered to Claude Win. You said: Merge it');
});
