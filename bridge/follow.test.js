import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOW, relay, request, whole } from './fixtures.js'
import { follow } from './follow.js'
import { rules, skip } from './real-rules.js'

const opts = { skip }
const RECORD = { key: 'DM-7', session_id: 'owner-1', cwd: '/home/jo/work/x', env: 'WSL', at: 'x', handing_off: null }

/** One look over whole rounds and relay requests; `answers` by subcommand. */
async function go({ rounds = [], requests = [], made = [], approved = {}, answers = {} }) {
	const calls = []
	const by = {
		session: { json: RECORD }, 'respond-switch': { json: { on: true } }, press: { json: {} }, 'relay-put': { json: { request: request('DM-7', { id: 'sent-1' }) } },
		show: { json: rounds.find(r => r.key === 'DM-7') }, ...answers,
	}
	const run = async (_tool, args, options) => {
		calls.push({ args: args.slice(0, -2), stdin: options?.stdin })
		return structuredClone(by[args[0]] ?? { json: {} })
	}
	const listing = { ...relay(), requests }
	const logged = []
	const out = await follow({ read: Object.fromEntries(rounds.map(r => [r.key, { round: r }])), relay: listing, made, approved },
		{ run, rules, rounds: [], relay: listing, seen: {}, now: () => NOW, sleep: async () => {}, log: t => logged.push(t) })
	return { ...out, logged, calls: calls.map(c => c.args), writes: calls.filter(c => ['press', 'relay-put', 'relay-clear', 'drop'].includes(c.args[0])) }
}
const result = (outcome, text = 'x') => ({ outcome, text, at: 'x', by: 's' })
const mine = over => ({ key: 'DM-7', id: 'req-1', env: 'WSL', what: 'triage approved', round: 1, target: null, ...over })

test('only our own delivered requests are cleared, by their id', opts, async () => {
	const requests = [request('DM-7', { result: result('delivered') }), request('DM-8', { id: 'pane-1', result: result('delivered') })]
	const { writes, made } = await go({ requests, made: [mine()] })
	assert.deepEqual([writes.map(w => w.args), made], [[['relay-clear', 'DM-7', '--expect-id', 'req-1']], []])
})

test('a request still under way, or waiting behind another, is kept; one that is gone is forgotten', opts, async () => {
	const behind = request('DM-8', { id: 'before', claimed: { session_id: 's', at: 'x' }, next: { id: 'req-2' } })
	const made = [mine(), mine({ key: 'DM-8', id: 'req-2' }), mine({ key: 'DM-9', id: 'req-3' })]
	const out = await go({ requests: [request('DM-7'), behind], made })
	assert.deepEqual([out.made.map(m => m.id), out.writes], [['req-1', 'req-2'], []])
})

test('a clear that is refused is tried again', opts, async () => {
	const out = await go({ requests: [request('DM-7', { result: result('delivered') })], made: [mine()], answers: { 'relay-clear': { error: 'claimed', code: 4 } } })
	assert.equal(out.made.length, 1)
})

const refusal = { requests: [request('DM-7', { what: 'triage requested', phase: 'requested', result: result('refused', 'No checkout there.') })], made: [mine({ what: 'triage requested' })] }

test('a refused triage\'s round is dropped once, pinned, and its reason kept', opts, async () => {
	const rounds = [whole('DM-7', 'requested', { owner: null, rev: 1 })]
	const first = await go({ ...refusal, rounds })
	assert.deepEqual(first.writes.map(w => w.args), [['drop', 'DM-7', '--expect-round', '1', '--expect-rev', '1']])
	assert.deepEqual(first.refused, { 'DM-7': { text: 'No checkout there.', round: 1 } })
	assert.deepEqual((await go({ ...refusal, rounds, made: first.made })).writes, [])
})

test('a refused triage somebody took up meanwhile is left alone', opts, async () => {
	for (const show of [{ json: whole('DM-7', 'triaging') }, { json: whole('DM-7', 'requested', { owner: null, round: 2 }) }, { error: 'DM-7 has no round', code: 2 }]) {
		const first = await go({ ...refusal, answers: { show } })
		assert.deepEqual([first.writes, first.logged], [[], []])
		assert.deepEqual((await go({ ...refusal, answers: { show }, made: first.made })).calls, [], 'it is settled, and not looked at again')
	}
	const unread = await go({ ...refusal, answers: { show: { error: 'locked', code: 1 } } })
	assert.equal((await go({ ...refusal, answers: { show: { error: 'locked', code: 1 } }, made: unread.made })).calls.length, 1, 'one that could not be read is')
})

test('a refused approval drops nothing', opts, async () => {
	const { writes } = await go({ rounds: [whole('DM-7', 'approved')], requests: [request('DM-7', { result: result('refused') })], made: [mine()] })
	assert.deepEqual(writes, [])
})

const batch = { threads: [], resets: [], tickets: [], top_comment: null }
const ready = (over = {}, view = {}) => {
	const r = whole('DM-7', 'replies-ready', { batch, batch_at: 't1', ...over })
	return { ...r, view: { ...r.view, auto_sendable: true, pins: { ...r.view.pins, send: { B1: 1, '@plan': 4 } }, can_press: { ...r.view.can_press, send: { ok: true } }, ...view } }
}
const waiting = { 'DM-7#1': { left: null } }

test('covered replies go with Respond on: pressed as automatic, then the session told without asking', opts, async () => {
	const { writes, approved, made } = await go({ rounds: [ready()], approved: waiting })
	assert.deepEqual(writes, [
		{ args: ['press', 'DM-7', 'send', '--pins-stdin', '--by', 'auto'], stdin: '{"B1":1,"@plan":4}' },
		{ args: ['relay-put', 'DM-7', '--env', 'WSL', '--what', 'send pressed', '--round', '1', '--phase', 'replies-ready', '--session', 'owner-1', '--cwd', '/home/jo/work/x', '--pr', 'DM/rpdmx/7'], stdin: undefined },
	])
	assert.deepEqual([approved, made.map(m => m.id)], [{ 'DM-7#1': { left: 't1' } }, ['sent-1']])
})

test('they wait when Respond is off, or the store says they may not go', opts, async () => {
	const waits = async over => {
		const { writes, approved } = await go({ rounds: [ready()], approved: waiting, ...over })
		assert.deepEqual([writes, approved], [[], { 'DM-7#1': { left: 't1' } }])
	}
	await waits({ answers: { 'respond-switch': { json: { on: false, why: 'off' } } } })
	await waits({ answers: { 'respond-switch': { error: 'no such command', code: 1 } } })
	await waits({ rounds: [ready({}, { auto_sendable: false, auto_send_reasons: ['a question is open'] })] })
	await waits({ rounds: [ready({}, { can_press: { ...ready().view.can_press, send: { ok: false, why: 'x' } } })] })
})

test('a batch once left stays left though Respond comes back, and one written again is looked at', opts, async () => {
	const left = { 'DM-7#1': { left: 't1' } }
	assert.deepEqual((await go({ rounds: [ready()], approved: left })).writes, [])
	assert.equal((await go({ rounds: [ready({ batch_at: 't2' })], approved: left })).writes.length, 2)
})

test('a round approved elsewhere is left alone, and Respond is not even read', opts, async () => {
	const { writes, calls } = await go({ rounds: [ready()] })
	assert.deepEqual([writes, calls], [[], []])
})

test('a pane that sent first is a repeat, and one the store refuses waits', opts, async () => {
	const repeat = await go({ rounds: [ready()], approved: waiting, answers: { press: { json: { repeat: true } } } })
	assert.deepEqual([repeat.writes.length, repeat.made], [1, []])
	const refused = await go({ rounds: [ready()], approved: waiting, answers: { press: { error: 'changed', code: 4 } } })
	assert.deepEqual([refused.writes.length, refused.approved], [1, { 'DM-7#1': { left: 't1' } }])
})

test('an approval is forgotten once its round is over or another began', opts, async () => {
	assert.deepEqual((await go({ rounds: [whole('DM-7', 'sent')], approved: waiting })).approved, {})
	assert.deepEqual((await go({ rounds: [whole('DM-7', 'triaging', { round: 2 })], approved: waiting })).approved, {})
	assert.deepEqual((await go({ rounds: [whole('DM-7', 'fixing')], approved: waiting })).approved, waiting)
	assert.deepEqual((await go({ rounds: [], approved: waiting })).approved, {})
})

test('it says when it changed a round, so the round is read again before it is shown', opts, async () => {
	assert.equal((await go({ rounds: [ready()], approved: waiting })).wrote, true)
	assert.equal((await go({ ...refusal, rounds: [whole('DM-7', 'requested', { owner: null, rev: 1 })] })).wrote, true)
	assert.equal((await go({ rounds: [ready()], approved: waiting, answers: { 'respond-switch': { json: { on: false } } } })).wrote, false)
	assert.equal((await go({ requests: [request('DM-7', { result: result('delivered') })], made: [mine()] })).wrote, false)
})

test('why a triage was refused is kept without where on this machine it was', opts, async () => {
	const requests = [request('DM-7', { what: 'triage requested', phase: 'requested', result: result('refused', 'No checkout at /home/jo/work/next.') })]
	const { refused } = await go({ requests, made: [mine({ what: 'triage requested' })], rounds: [whole('DM-7', 'triaging')] })
	assert.equal(refused['DM-7'].text, 'No checkout at next.')
})
