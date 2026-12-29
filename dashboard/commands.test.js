import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	answerCmd, awayOnCmd, awayOffCmd, spawnFreshCmd, resumeCmd, combineCmd, forceEndCmd, setHiddenCmd,
	conveneCmd, ackSessionCmd, stopCmd, handOffCmd, messageCmd, sessionReplyCmd, deleteMessageCmd, dismissAdminNotificationCmd,
	offerReplyCmd,
} from './commands.js';

const FIXED_ISO = '2026-06-15T12:00:00.000Z';
const nowIso = () => FIXED_ISO;

test('answerCmd builds the answer write at answers/<id>/<request_id>', () => {
	const cmd = answerCmd('c1', 'r9', 'hello', 'John', nowIso);
	assert.deepEqual(cmd, {
		path: 'answers/c1/r9',
		value: { text: 'hello', sender: 'John', request_id: 'r9', written_at: FIXED_ISO },
	});
});

test('awayOnCmd pushes enter_global into away_mode_commands', () => {
	const cmd = awayOnCmd(nowIso);
	assert.equal(cmd.path, 'away_mode_commands');
	assert.deepEqual(cmd.value, { type: 'enter_global', issued_at: FIXED_ISO });
});

test('awayOffCmd({}) yields exit_global with NO decision and NO default_text keys', () => {
	const cmd = awayOffCmd({}, nowIso);
	assert.equal(cmd.path, 'away_mode_commands');
	assert.deepEqual(cmd.value, { type: 'exit_global', issued_at: FIXED_ISO });
	assert.equal('decision' in cmd.value, false);
	assert.equal('default_text' in cmd.value, false);
});

test('awayOffCmd with send_default decision includes decision and default_text', () => {
	const cmd = awayOffCmd({ decision: 'send_default', defaultText: 'busy now' }, nowIso);
	assert.deepEqual(cmd.value, {
		type: 'exit_global',
		issued_at: FIXED_ISO,
		decision: 'send_default',
		default_text: 'busy now',
	});
});

test('awayOffCmd with skip decision includes decision but not default_text', () => {
	const cmd = awayOffCmd({ decision: 'skip' }, nowIso);
	assert.deepEqual(cmd.value, { type: 'exit_global', issued_at: FIXED_ISO, decision: 'skip' });
	assert.equal('default_text' in cmd.value, false);
});

test('spawnFreshCmd builds a fresh spawn with surface and project', () => {
	const cmd = spawnFreshCmd({ surface: 'windows', project: 'C:/Work/X' }, nowIso);
	assert.equal(cmd.path, 'spawn_commands');
	assert.deepEqual(cmd.value, { type: 'fresh', agent: 'claude', surface: 'windows', project: 'C:/Work/X', issued_at: FIXED_ISO });
});

test('spawnFreshCmd includes optional prompt and target_conversation_id when given', () => {
	const cmd = spawnFreshCmd({ surface: 'wsl', project: '/work/y', prompt: 'go', targetConversationId: 'c2' }, nowIso);
	assert.deepEqual(cmd.value, {
		type: 'fresh',
		agent: 'claude',
		surface: 'wsl',
		project: '/work/y',
		issued_at: FIXED_ISO,
		prompt: 'go',
		target_conversation_id: 'c2',
	});
});

test('spawnFreshCmd always sends agent claude', () => {
	const cmd = spawnFreshCmd({ surface: 'windows', project: 'C:/Work/X' }, nowIso);
	assert.equal(cmd.value.agent, 'claude');
});

test('spawnFreshCmd includes model/effort only when provided', () => {
	const withPicks = spawnFreshCmd(
		{ surface: 'windows', project: 'x', model: 'sonnet', effort: 'low' },
		() => 'T',
	);
	assert.equal(withPicks.value.model, 'sonnet');
	assert.equal(withPicks.value.effort, 'low');
	const without = spawnFreshCmd({ surface: 'windows', project: 'x' }, () => 'T');
	assert.ok(!('model' in without.value));
	assert.ok(!('effort' in without.value));
});

test('resumeCmd has source_conversation_id and NO surface/project/target', () => {
	const cmd = resumeCmd({ sourceConversationId: 'c3' }, nowIso);
	assert.equal(cmd.path, 'spawn_commands');
	assert.deepEqual(cmd.value, { type: 'resume', source_conversation_id: 'c3', issued_at: FIXED_ISO });
	assert.equal('surface' in cmd.value, false);
	assert.equal('project' in cmd.value, false);
	assert.equal('target_conversation_id' in cmd.value, false);
});

test('resumeCmd includes optional prompt when given', () => {
	const cmd = resumeCmd({ sourceConversationId: 'c3', prompt: 'continue' }, nowIso);
	assert.deepEqual(cmd.value, { type: 'resume', source_conversation_id: 'c3', issued_at: FIXED_ISO, prompt: 'continue' });
});

test('combineCmd builds source/target combine command', () => {
	const cmd = combineCmd({ sourceConversationId: 'c1', targetConversationId: 'c2' }, nowIso);
	assert.equal(cmd.path, 'combine_commands');
	assert.deepEqual(cmd.value, { source_conversation_id: 'c1', target_conversation_id: 'c2', issued_at: FIXED_ISO });
});

test('forceEndCmd builds the force-end command', () => {
	const cmd = forceEndCmd({ conversationId: 'c7' }, nowIso);
	assert.equal(cmd.path, 'force_end_commands');
	assert.deepEqual(cmd.value, { conversation_id: 'c7', issued_at: FIXED_ISO });
});

test('setHiddenCmd targets meta/hidden with the boolean', () => {
	assert.deepEqual(setHiddenCmd('c1', true), { path: 'conversations/c1/meta/hidden', value: true });
	assert.deepEqual(setHiddenCmd('c1', false), { path: 'conversations/c1/meta/hidden', value: false });
});

test('conveneCmd builds the convene write with session_ids, target, title, issued_at', () => {
	const cmd = conveneCmd({ sessionIds: ['a', 'b'], target: 'new', title: 'Pairing' }, () => 'T');
	assert.deepEqual(cmd, {
		path: 'convene_commands',
		value: { session_ids: ['a', 'b'], target: 'new', title: 'Pairing', issued_at: 'T' },
	});
});

test('conveneCmd defaults target to "new" when omitted', () => {
	const cmd = conveneCmd({ sessionIds: ['a'] }, () => 'T');
	assert.equal(cmd.value.target, 'new');
});

test('conveneCmd omits title from value when null', () => {
	const cmd = conveneCmd({ sessionIds: ['a', 'b'], target: 'new', title: null }, () => 'T');
	assert.deepEqual(cmd.value, { session_ids: ['a', 'b'], target: 'new', issued_at: 'T' });
	assert.equal('title' in cmd.value, false);
});

test('conveneCmd omits title from value when absent', () => {
	const cmd = conveneCmd({ sessionIds: ['a', 'b'], target: 'new' }, () => 'T');
	assert.equal('title' in cmd.value, false);
});

test('ackSessionCmd builds the ack write at session_acks/<sessionId>', () => {
	const cmd = ackSessionCmd('s1', () => 'T');
	assert.deepEqual(cmd, { path: 'session_acks/s1', value: 'T' });
});

test('stopCmd builds the stop push into stop_commands', () => {
	assert.deepEqual(stopCmd('s1', () => 'T'), {
		path: 'stop_commands',
		value: { session_id: 's1', issued_at: 'T' },
	});
});

test('handOffCmd builds the handoff push into handoff_commands', () => {
	assert.deepEqual(handOffCmd('s1', () => 'T'), {
		path: 'handoff_commands',
		value: { session_id: 's1', issued_at: 'T' },
	});
});

test('messageCmd builds the free-form message push into message_commands', () => {
	const cmd = messageCmd('c1', 'hello', () => 'T');
	assert.deepEqual(cmd, {
		path: 'message_commands',
		value: { conversation_id: 'c1', text: 'hello', issued_at: 'T' },
	});
});

test('dismissAdminNotificationCmd builds the null write at admin_notifications/<key>', () => {
	const cmd = dismissAdminNotificationCmd('k1');
	assert.deepEqual(cmd, {
		path: 'admin_notifications/k1',
		value: null,
	});
});


test('deleteMessageCmd builds the null write at message_commands/<key>', () => {
	assert.deepEqual(deleteMessageCmd('k1'), { path: 'message_commands/k1', value: null });
});

test('sessionReplyCmd names the one session, with its conversation or without', () => {
	assert.deepEqual(sessionReplyCmd('s1', { conversation_id: 'c1', sender: 'Claude Win' }, 'Yes', () => 'T'), {
		path: 'message_commands',
		value: {
			conversation_id: 'c1', text: 'Yes', issued_at: 'T', via: 'notification',
			reply_to: { message_id: 'last-s1', type: 'last', session_id: 's1', sender: 'Claude Win' },
		},
	});
	const lone = sessionReplyCmd('s2', { name: 'RGO-189' }, 'Yes', () => 'T').value;
	assert.equal(lone.conversation_id, '');
	assert.equal(lone.reply_to.sender, 'RGO-189');
});

test('offerReplyCmd builds a reply to the message that offered it', () => {
	assert.deepEqual(offerReplyCmd('c1', '-m1', 'Claude Win', 's1', 'Merge it', () => 'T'), {
		path: 'message_commands',
		value: {
			conversation_id: 'c1', text: 'Merge it', issued_at: 'T', via: 'notification',
			reply_to: { message_id: '-m1', type: 'notify', session_id: 's1', sender: 'Claude Win' },
		},
	});
	assert.equal('session_id' in offerReplyCmd('c1', '-m1', 'Claude Win', null, 'Merge it', () => 'T').value.reply_to, false);
});
