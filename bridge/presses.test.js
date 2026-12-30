import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOW, relay, request, round, whole, workPr } from './fixtures.js'
import { carryOut, sendCovered } from './presses.js'
import { roundRules, rules, skip } from './real-rules.js'
import { drawRound } from './rounds.js'

const opts = { skip }
const PR = whole('DM-7').prs[0].pr
const PINS = { T1: 2, '@plan': 3 }
const RECORD = { key: 'DM-7', session_id: 'owner-1', cwd: '/home/jo/work/x', env: 'WSL', at: 'x', handing_off: null }
const mergeable = { state: 'OPEN', draft: false, can_merge: true, conflicted: false, vetoes: [], to_branch: 'next-gen', gated: false, needs_work_unanswered: [], mine: true }

/** Carries out one action over a fake cerebro: `answers` by subcommand, a value or a function of the arguments. */
async function act(action, args, answers = {}, over = {}) {
	const calls = []
	const base = {
		show: { json: whole('DM-7') }, session: { json: RECORD }, 'respond-switch': { json: { on: true, why: null } }, 'merge-check': { json: mergeable },
		request: { json: { round: 1, phase: 'requested', prs: [] } }, workspaces: { json: { workspaces: [{ path: 'C:/Work/x', branch: 'bugfix/DM-7', repo: 'DM/rpdmx' }] } },
		'relay-put': a => ({ json: { request: request('DM-7', { env: a[a.indexOf('--env') + 1], what: a[a.indexOf('--what') + 1] }) } }), 'relay-list': { json: relay() },
	}
	const run = async (tool, a, options = {}) => {
		calls.push({ args: a.filter((x, i) => x !== '--format' && a[i - 1] !== '--format'), stdin: options.stdin })
		const answer = { ...base, ...answers }[a[0]] ?? { json: {} }
		return structuredClone(typeof answer === 'function' ? answer(a, calls) : answer)
	}
	const result = await carryOut({ id: 'c1', action, args: { key: 'DM-7', round: 1, ...args }, issued_at: new Date(NOW - 5000).toISOString(), ...over.command },
		{ run, rules, rounds: [round('DM-7', 'triage-ready')], myWork: [workPr(7)], relay: relay(), seen: {}, woken: {}, untold: {}, roundRules, now: () => NOW, sleep: async () => {}, log: () => {}, ...over.d })
	const writes = calls.filter(c => !['show', 'session', 'respond-switch', 'merge-check', 'workspaces', 'relay-list'].includes(c.args[0]))
	return { result, calls, writes, ran: calls.map(c => c.args[0]) }
}
const put = (what, phase, more = []) => ['relay-put', 'DM-7', '--env', 'WSL', '--what', what, '--round', '1', '--phase', phase, '--manual', ...more,
	'--session', 'owner-1', '--cwd', '/home/jo/work/x', '--pr', 'DM/rpdmx/7']
// The store's own retry, held to the failure the phone had drawn.
const RETRY = ['retry', 'DM-7', '--expect-round', '1', '--expect-rev', '7']
/** A round as `show` answers it before the first write and after it. */
const thenAt = phase => (_a, calls) => ({ json: whole('DM-7', calls.some(c => ['press', 'retry', 'request'].includes(c.args[0])) ? phase : 'triage-ready') })

test('start triage requests the round, then wakes the recorded session', opts, async () => {
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: null, may_resume: true }, { show: { json: whole('DM-7', 'requested', { owner: null }) } })
	assert.deepEqual(writes.map(w => w.args), [['request', 'DM-7', '--pr', 'DM/rpdmx/7'], put('triage requested', 'requested', ['--may-resume'])])
	assert.equal(result.state, 'done')
	assert.match(result.text, /^Triage requested\. Sent to WSL/)
	assert.deepEqual(result.made, { key: 'DM-7', id: 'req-1', env: 'WSL', what: 'triage requested', round: 1, target: { sessionId: 'owner-1', env: 'WSL', cwd: '/home/jo/work/x' }, })
})

test('start triage with no recorded session asks for a new one where the person said', opts, async () => {
	const { result, writes, ran } = await act('triage', { prs: ['DM/rpdmx/7'], env: 'WSL', may_resume: false }, { session: { error: 'none', code: 2 } })
	assert.deepEqual(writes[1].args, ['relay-put', 'DM-7', '--env', 'WSL', '--what', 'triage requested', '--round', '1', '--phase', 'requested', '--manual', '--pr', 'DM/rpdmx/7'])
	assert.deepEqual([result.made.target, ran.includes('workspaces')], [null, false])
})

test('start triage on Windows needs the branch checked out there', opts, async () => {
	const none = { session: { error: 'none', code: 2 }, workspaces: { json: { workspaces: [] } } }
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: 'WIN', may_resume: false }, none)
	assert.deepEqual([result.state, writes], ['refused', []])
	assert.match(result.text, /checked out nowhere/)
})

test('start triage stops before anything is written', opts, async () => {
	const of = async (answers, args = {}, over = {}) => {
		const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: null, may_resume: false, ...args }, answers, over)
		assert.deepEqual([result.state, writes], ['refused', []])
		return result.text
	}
	assert.match(await of({ session: { json: { ...RECORD, handing_off: { at: 'x' } } } }), /handed off/)
	assert.match(await of({ session: { error: 'none', code: 2 } }), /Choose where/)
	assert.match(await of({ session: { error: 'none', code: 2 } }, { key: 'DM-rpdmx-7', env: 'WSL' }), /at your desk/)
	const chat = round('DM-7', 'chat', { owner: { session_id: 'owner-1', env: 'WSL', cwd: '/x' } })
	assert.match(await of({}, {}, { d: { rounds: [chat] } }), /chat/)
})

test('a triage already under way starts nothing', opts, async () => {
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: null, may_resume: false }, { request: { json: { repeat: true, round: 1, phase: 'fixing' } } })
	assert.deepEqual([result.state, writes.length], ['refused', 1])
	assert.match(result.text, /already under way \(fixing\)/)
})

test('a verdict is a ruling at the revision drawn, and the agent\'s own clears one before the approval', opts, async () => {
	const run = async (verdict, phase, rev = 2) => {
		const { result, writes } = await act('rule', { row: 'T1', rev, verdict }, { show: { json: whole('DM-7', phase, { rulings: { T1: { verdict: 'defer', rev: 2, at: 'x' } } }) } })
		return [result.state, writes.map(w => w.args)]
	}
	const rule = (...more) => ['done', [['rule', 'DM-7', 'T1', '--expect-round', '1', ...more]]]
	assert.deepEqual(await run('defer', 'triage-ready'), rule('--verdict', 'defer', '--expect-rev', '2'))
	assert.deepEqual(await run('fix', 'triage-ready'), rule('--clear'))
	assert.deepEqual(await run('fix', 'replies-ready'), rule('--verdict', 'fix', '--expect-rev', '2'))
	assert.deepEqual(await run('fix', 'triage-ready', 1), ['refused', []])
})

const asking = open => {
	const r = whole('DM-7', 'triage-ready')
	return { json: { ...r, view: { ...r.view, open_questions: open } } }
}

test('an answer wakes the session only after the last open question', opts, async () => {
	const answer = open => act('answer', { round: 1, question: 'Q1', text: 'Yes, "both" $(x) 🚀' }, { show: asking(open) })
	const more = await answer(['Q2'])
	assert.deepEqual(more.writes, [{ args: ['answer', 'DM-7', 'Q1', '--stdin', '--expect-round', '1'], stdin: 'Yes, "both" $(x) 🚀' }])
	assert.match(more.result.text, /1 question is still open/)
	const last = await answer([])
	assert.deepEqual(last.writes[1].args, put('question answered', 'triage-ready'))
})

test('answers as recommended go in one write', opts, async () => {
	const { writes } = await act('recommended', { round: 1, questions: ['Q1', 'Q2'] }, { show: asking([]) })
	assert.deepEqual(writes.map(w => w.args), [['answer', 'DM-7', 'Q1', 'Q2', '--recommended', '--expect-round', '1'], put('question answered', 'triage-ready')])
})

test('a question about a row is pinned to it and wakes the session', opts, async () => {
	const { writes } = await act('ask', { round: 1, row: 'T1', rev: 2, text: 'Why?' })
	assert.deepEqual(writes, [
		{ args: ['query', 'DM-7', 'T1', '--stdin', '--expect-round', '1', '--expect-rev', '2'], stdin: 'Why?' }, { args: put('asked about a row', 'triage-ready'), stdin: undefined },
	])
})

test('an edit, a revert and a strike wake nobody', opts, async () => {
	const args = async (action, a) => (await act(action, a)).writes
	assert.deepEqual(await args('edit', { reply: 'B1', rev: 4, text: 'New <b> text' }), [{ args: ['edit', 'DM-7', 'B1', '--expect-round', '1', '--expect-rev', '4', '--stdin'], stdin: 'New <b> text' }])
	assert.deepEqual((await args('edit', { reply: 'B1', rev: 4, text: null })).map(w => w.args), [['edit', 'DM-7', 'B1', '--expect-round', '1', '--clear']])
	assert.deepEqual((await args('strike', { target: `hold:${PR}`, undo: false })).map(w => w.args), [['strike', 'DM-7', `hold:${PR}`, '--expect-round', '1']])
	assert.deepEqual((await args('strike', { target: 'R1', undo: true })).map(w => w.args), [['strike', 'DM-7', 'R1', '--expect-round', '1', '--undo']])
})

test('approve goes in with the pins drawn and the send it said it covers', opts, async () => {
	const { result, writes } = await act('approve', { pins: PINS, covers_send: true, may_resume: false }, { show: thenAt('approved') })
	assert.deepEqual(writes, [
		{ args: ['press', 'DM-7', 'approve', '--pins-stdin', '--covers-send'], stdin: JSON.stringify(PINS) }, { args: put('triage approved', 'approved'), stdin: undefined },
	])
	assert.deepEqual([result.state, result.covered], ['done', { key: 'DM-7', round: 1 }])
})

test('approve goes in without the send when Respond was turned off', opts, async () => {
	for (const off of [{ json: { on: false, why: 'stopped' } }, { error: 'no such command', code: 1 }]) {
		const { result, writes } = await act('approve', { pins: PINS, covers_send: true, may_resume: false }, { show: thenAt('approved'), 'respond-switch': off })
		assert.deepEqual(writes[0].args, ['press', 'DM-7', 'approve', '--pins-stdin'])
		assert.equal(result.covered, undefined)
		assert.match(result.text, /The replies will wait for you to press Respond\.$/)
	}
	const { ran } = await act('approve', { pins: PINS, covers_send: false, may_resume: false }, { show: thenAt('approved') })
	assert.equal(ran.includes('respond-switch'), false)
})

test('send presses, then wakes', opts, async () => {
	const { writes } = await act('send', { pins: { B1: 1, '@plan': 4 }, may_resume: true }, { show: thenAt('sending') })
	assert.deepEqual(writes, [
		{ args: ['press', 'DM-7', 'send', '--pins-stdin'], stdin: '{"B1":1,"@plan":4}' }, { args: put('send pressed', 'sending', ['--may-resume']), stdin: undefined },
	])
})

const sent = prs => whole('DM-7', 'sent', { report: { text: 'x', resolve: { offered: true, label: 'merges', prs, why_not: [] } }, report_rev: 2 })
const two = [{ pr: 'DM/rpdmx/7', target: 'next-gen' }, { pr: 'DM/rpdmx/8', target: 'next-gen' }]

test('resolve checks every pull request at the press, then presses and wakes', opts, async () => {
	const { calls, writes } = await act('resolve', { pins: { '@report': 2 }, may_resume: false },
		{ show: (_a, done) => ({ json: done.some(c => c.args[0] === 'press') ? { ...sent(two), phase: 'resolving' } : sent(two) }) })
	assert.deepEqual(calls.filter(c => c.args[0] === 'merge-check').map(c => c.args), [['merge-check', 'DM/rpdmx', '7'], ['merge-check', 'DM/rpdmx', '8']])
	assert.deepEqual(writes.map(w => w.args), [['press', 'DM-7', 'resolve', '--pins-stdin'], put('resolve pressed', 'resolving')])
})

test('resolve stops at the first pull request that cannot merge', opts, async () => {
	const { result, calls, writes } = await act('resolve', { pins: { '@report': 2 }, may_resume: false }, { show: { json: sent(two) }, 'merge-check': { json: { ...mergeable, conflicted: true, can_merge: false } } })
	assert.deepEqual([result.state, writes, calls.filter(c => c.args[0] === 'merge-check').length], ['refused', [], 1])
	assert.match(result.text, /^Resolve waits: .*conflicts/)
})

test('a report that offers no resolve is not resolved', opts, async () => {
	const { result, writes } = await act('resolve', { pins: { '@report': 2 }, may_resume: false }, { show: { json: sent([]) } })
	assert.deepEqual([result.state, writes], ['refused', []])
})

test('retry returns a failed round and wakes it; a stalled one is only woken, for what it waited on', opts, async () => {
	const old = { updated_at: '2026-12-22T17:50:00Z' }
	const failed = (_a, calls) => ({ json: calls.some(c => c.args[0] === 'retry') ? whole('DM-7', 'fixing') : whole('DM-7', 'failed') })
	assert.deepEqual((await act('retry', { rev: 7, may_resume: false }, { show: failed })).writes.map(w => w.args), [RETRY, put('retry', 'fixing')])
	const stalled = async (phase, requests = []) => {
		const r = whole('DM-7', phase, old)
		return (await act('retry', { rev: 7, may_resume: false }, { show: { json: { ...r, view: { ...r.view, at_work: true } } }, 'relay-list': { json: { ...relay(), requests } } })).writes.map(w => w.args)
	}
	assert.deepEqual(await stalled('approved'), [put('triage approved', 'approved')])
	assert.deepEqual(await stalled('fixing'), [put('retry', 'fixing')])
	const refused = request('DM-7', { what: 'send pressed', phase: 'sending', result: { outcome: 'refused', text: 'x', at: 'x', by: 's' } })
	assert.deepEqual(await stalled('sending', [refused]), [put('send pressed', 'sending')])
	const idle = await act('retry', { rev: 7, may_resume: false })
	assert.deepEqual([idle.result.state, idle.writes], ['refused', []])
})

test('drop is pinned to the round drawn and wakes nobody', opts, async () => {
	const { writes } = await act('drop', { round: 1, rev: 7 })
	assert.deepEqual(writes.map(w => w.args), [['drop', 'DM-7', '--expect-round', '1', '--expect-rev', '7']])
})

const needsYes = asks => request('DM-7', { result: { outcome: 'needs-yes', text: 'x', at: 'x', by: 's', asks, edits_cwd: '/home/jo/work/x' } })

test('a yes puts the same request again with what it asked for', opts, async () => {
	const again = more => [...put('triage approved', 'approved', more), '--expect-id', 'req-1']
	const yes = req => act('yes', { request_id: 'req-1' }, { 'relay-list': { json: { ...relay(), requests: [req] } } })
	assert.deepEqual((await yes(needsYes(['resume']))).writes.map(w => w.args), [again(['--may-resume'])])
	assert.deepEqual((await yes(needsYes(['resume', 'edits']))).writes.map(w => w.args), [again(['--may-resume', '--allow-edits', '/home/jo/work/x'])])
	assert.deepEqual((await yes({ ...needsYes(['edits']), may_resume: true })).writes.map(w => w.args), [again(['--may-resume', '--allow-edits', '/home/jo/work/x'])])
})

test('a yes to a question since replaced or answered writes nothing', opts, async () => {
	for (const req of [{ ...needsYes(['resume']), id: 'req-2' }, request('DM-7'), null]) {
		const { result, writes } = await act('yes', { request_id: 'req-1' }, { 'relay-list': { json: { ...relay(), requests: req === null ? [] : [req] } } })
		assert.deepEqual([result.state, writes], ['refused', []])
	}
})

test('a refused press wakes nobody and gives cerebro\'s reason', opts, async () => {
	const { result, writes } = await act('approve', { pins: PINS, covers_send: false, may_resume: false }, { press: { error: 'T1 changed since the pins were drawn', code: 4 } })
	assert.deepEqual([result, writes.length], [{ state: 'refused', text: 'T1 changed since the pins were drawn' }, 1])
	const broken = await act('approve', { pins: PINS, covers_send: false, may_resume: false }, { press: { error: 'disk full', code: 1 } })
	assert.deepEqual([broken.result, broken.writes.length], [{ state: 'failed', text: 'disk full' }, 1])
})

test('a repeat wakes nobody', opts, async () => {
	const { result, writes } = await act('approve', { pins: PINS, covers_send: true, may_resume: false }, { press: { json: { repeat: true } } })
	assert.deepEqual([result, writes.length], [{ state: 'done', text: 'It was already approved.' }, 1])
})

test('a busy store is tried once more', opts, async () => {
	let n = 0
	const { result, writes } = await act('strike', { target: 'R1', undo: false }, { strike: () => (n++ === 0 ? { error: 'locked', code: 3 } : { json: {} }) })
	assert.deepEqual([result.state, writes.length], ['done', 2])
	const stuck = await act('strike', { target: 'R1', undo: false }, { strike: { error: 'locked', code: 3 } })
	assert.deepEqual([stuck.result.state, stuck.writes.length], ['failed', 2])
})

test('a press recorded whose session was not told says both', opts, async () => {
	const { result } = await act('send', { pins: {}, may_resume: false }, { show: thenAt('sending'), 'relay-put': { error: 'disk full', code: 1 } })
	assert.deepEqual(result, { state: 'failed', text: 'Recorded, but the session was not told: disk full. Retry tells it.', untold: { key: 'DM-7', round: 1, phase: 'sending', what: 'send pressed', env: 'WSL' } })
})

test('a ticket being handed off is not woken, though the press counts', opts, async () => {
	const off = whole('DM-7', 'approved', { handoff: { from: {}, round: 1, phase: 'approved', at: 'x', token_sha256: 'x' } })
	const { result, writes } = await act('approve', { pins: PINS, covers_send: false, may_resume: false }, { show: { json: off } })
	assert.deepEqual([result.state, writes.length], ['done', 1])
	assert.match(result.text, /handed off/)
})

test('a press queued behind another names its own request', opts, async () => {
	const queued = { json: { queued: true, request: request('DM-7', { id: 'before', claimed: { session_id: 's', at: 'x' }, next: { id: 'mine' } }) } }
	const { result } = await act('send', { pins: {}, may_resume: false }, { show: thenAt('sending'), 'relay-put': queued })
	assert.deepEqual([result.state, result.made.id], ['done', 'mine'])
})

test('an old press runs nothing, an old edit still goes', opts, async () => {
	const aged = seconds => ({ command: { issued_at: new Date(NOW - seconds * 1000).toISOString() } })
	for (const [action, args] of [['triage', { prs: ['DM/rpdmx/7'] }], ['approve', { pins: {} }], ['send', { pins: {} }], ['resolve', { pins: {} }]]) {
		const { result, ran } = await act(action, args, {}, aged(61))
		assert.deepEqual([result.state, ran], ['refused', []], action)
		assert.match(result.text, /pressed 61 s ago/)
	}
	assert.equal((await act('edit', { reply: 'B1', rev: 1, text: 'x' }, {}, aged(61))).result.state, 'done')
	assert.equal((await act('edit', { reply: 'B1', rev: 1, text: 'x' }, {}, aged(601))).result.state, 'refused')
	assert.deepEqual((await act('send', { pins: {} }, {}, { command: { issued_at: 'nonsense' } })).ran, [])
})

test('a value that could be read as an option, or is missing, runs nothing', opts, async () => {
	const bad = [
		['send', { key: '--by', pins: {} }], ['send', { key: 'DM-7', pins: null }], ['rule', { row: '--clear', rev: 1, verdict: 'fix' }], ['edit', { reply: 'B1', rev: 'x', text: 'y' }],
		['strike', { target: '--undo' }], ['answer', { round: 1, question: 'Q1', text: '  ' }], ['triage', { prs: ['--by'], env: null }], ['recommended', { round: 1, questions: [] }], ['nonsense', {}],
		['decline', { request_id: '--expect-id' }], ['decline', {}], ['end_handoff', { round: '1' }], ['earlier', { round: null }],
	]
	for (const [action, args] of bad) {
		const { result, ran } = await act(action, args)
		assert.deepEqual([result.state, ran], ['failed', []], `${action} ${JSON.stringify(args)}`)
	}
})

test('text goes on standard input only', opts, async () => {
	const text = '$(x) "q" 🚀 `y`'
	for (const [action, args] of [['answer', { round: 1, question: 'Q1', text }], ['ask', { round: 1, row: 'T1', rev: 2, text }], ['edit', { reply: 'B1', rev: 1, text }]]) {
		const { writes } = await act(action, args, { show: asking([]) })
		assert.equal(writes[0].stdin, text)
		assert.equal(writes.some(w => w.args.includes(text)), false)
	}
})

test('an error nobody foresaw is a failure, never a rejection', opts, async () => {
	const { result } = await act('send', { pins: {}, may_resume: false }, { press: () => { throw new Error('boom') } })
	assert.deepEqual(result, { state: 'failed', text: 'boom' })
})

test('an approval that covers the send is remembered though its session was not told', opts, async () => {
	const { result } = await act('approve', { pins: PINS, covers_send: true, may_resume: false }, { show: thenAt('approved'), 'relay-put': { error: 'disk full', code: 1 } })
	assert.deepEqual([result.state, result.covered], ['failed', { key: 'DM-7', round: 1 }])
	const refused = await act('approve', { pins: PINS, covers_send: true, may_resume: false }, { press: { error: 'changed', code: 4 } })
	assert.equal(refused.result.covered, undefined)
})

test('retry on a triage meant for a new session asks for one in the same environment again', opts, async () => {
	const r = whole('DM-7', 'requested', { owner: null, rows: [], updated_at: '2026-12-22T17:50:00Z' })
	const answers = held => ({
		show: { json: { ...r, view: { ...r.view, rows: [], at_work: true } } }, session: { error: 'none', code: 2 }, 'relay-list': { json: { ...relay(), requests: held } },
	})
	const asked = request('DM-7', { env: 'WSL', what: 'triage requested', phase: 'requested', target: null, result: { outcome: 'refused', text: 'x', at: 'x', by: 's' } })
	const { writes } = await act('retry', { rev: 7, may_resume: false }, answers([asked]))
	assert.deepEqual(writes.map(w => w.args), [['relay-put', 'DM-7', '--env', 'WSL', '--what', 'triage requested', '--round', '1', '--phase', 'requested', '--manual', '--pr', 'DM/rpdmx/7']])
	const lost = await act('retry', { rev: 7, may_resume: false }, answers([]))
	assert.deepEqual([lost.result.state, lost.writes], ['refused', []])
	assert.match(lost.result.text, /Drop it and start again/)
})

test('the tool\'s own name is left out of what the phone shows', opts, async () => {
	const said = async error => (await act('drop', { round: 1, rev: 7 }, { drop: { error, code: 4 } })).result.text
	assert.equal(await said('triage-store-tool: question Q1 is open'), 'question Q1 is open')
	assert.equal(await said('T1: your answer is not applied yet'), 'T1: your answer is not applied yet')
})

const at = (n, phase = 'triage-ready', over = {}) => whole('DM-7', phase, { round: n, ...over })

test('nothing drawn on an earlier round is taken on a later one, whose ids and revisions start again', opts, async () => {
	for (const [action, args] of [
		['approve', { pins: PINS }], ['send', { pins: PINS }], ['resolve', { pins: { '@report': 2 } }], ['rule', { row: 'T1', rev: 2, verdict: 'defer' }],
		['edit', { reply: 'B1', rev: 1, text: 'x' }], ['edit', { reply: 'B1', rev: 1, text: null }], ['strike', { target: 'R1' }], ['retry', { rev: 7 }], ['drop', { rev: 7 }],
		['edit', { reply: '@top-comment', rev: 1, text: 'x' }], ['end_handoff', {}], ['earlier', {}],
	]) {
		const { result, writes } = await act(action, args, { show: { json: at(3) } })
		assert.deepEqual([result.state, writes], ['refused', []], action)
		assert.match(result.text, /another round/)
	}
	const { round: _, ...without } = { round: 1, pins: PINS }
	assert.equal((await act('approve', { ...without, round: undefined })).result.state, 'failed')
})

test('a later round is worked as itself: its number goes with the wake and the cover', opts, async () => {
	const show = (_a, calls) => ({ json: at(4, calls.some(c => c.args[0] === 'press') ? 'approved' : 'triage-ready') })
	const { result, writes } = await act('approve', { round: 4, pins: PINS, covers_send: true, may_resume: true }, { show })
	assert.deepEqual(writes[1].args.slice(6, 8), ['--round', '4'])
	assert.ok(writes[1].args.includes('--may-resume'))
	assert.deepEqual(result.covered, { key: 'DM-7', round: 4 })
})

test('the cover is remembered though the rounds were never listed', opts, async () => {
	const { result } = await act('approve', { pins: PINS, covers_send: true }, { show: thenAt('approved') }, { d: { rounds: null } })
	assert.deepEqual(result.covered, { key: 'DM-7', round: 1 })
})

test('every wake that may start a closed session carries the yes', opts, async () => {
	const resumes = async (action, args, answers) => (await act(action, { may_resume: true, ...args }, answers)).writes.at(-1).args.includes('--may-resume')
	assert.equal(await resumes('resolve', { pins: { '@report': 2 } }, { show: (_a, done) => ({ json: done.some(c => c.args[0] === 'press') ? { ...sent(two), phase: 'resolving' } : sent(two) }) }), true)
	assert.equal(await resumes('retry', { rev: 7 }, { show: (_a, calls) => ({ json: whole('DM-7', calls.some(c => c.args[0] === 'retry') ? 'fixing' : 'failed') }) }), true)
	const r = whole('DM-7', 'fixing', { updated_at: '2026-12-22T17:50:00Z' })
	assert.equal(await resumes('retry', { rev: 7 }, { show: { json: { ...r, view: { ...r.view, at_work: true } } } }), true)
})

test('a repeated send or resolve wakes nobody', opts, async () => {
	const repeat = { press: { json: { repeat: true } } }
	assert.equal((await act('send', { pins: {} }, repeat)).writes.length, 1)
	assert.equal((await act('resolve', { pins: { '@report': 2 } }, { ...repeat, show: { json: sent(two) } })).writes.length, 1)
})

test('a second resolve says it is under way, though its pull request has merged', opts, async () => {
	const { result, ran } = await act('resolve', { pins: { '@report': 2 } }, { show: { json: { ...sent(two), phase: 'resolving' } } })
	assert.deepEqual([result, ran], [{ state: 'done', text: 'It was already being resolved.' }, ['show']])
})

test('an answer whose round could not be read after it says it was recorded, and can be told by Retry', opts, async () => {
	const answers = { show: (_a, calls) => (calls.some(c => c.args[0] === 'answer') ? { error: 'disk full', code: 1 } : asking([])) }
	const { result } = await act('answer', { question: 'Q1', text: 'Yes' }, answers)
	assert.deepEqual(result, { state: 'failed', text: 'Recorded, but the session was not told: disk full. Retry tells it.', untold: { key: 'DM-7', round: 1, phase: null, what: 'question answered', env: null } })
})

test('Retry tells a session what it was not told, in a phase that is not at work too', opts, async () => {
	const untold = { 'DM-7': { round: 1, phase: 'triage-ready', what: 'question answered', env: 'WSL' } }
	const { writes } = await act('retry', { rev: 7 }, {}, { d: { untold } })
	assert.deepEqual(writes.map(w => w.args), [put('question answered', 'triage-ready')])
	const later = await act('retry', { rev: 7 }, {}, { d: { untold: { 'DM-7': { ...untold['DM-7'], round: 0 } } } })
	assert.deepEqual([later.result.state, later.writes], ['refused', []])
	const moved = await act('retry', { rev: 7 }, {}, { d: { untold: { 'DM-7': { ...untold['DM-7'], phase: 'triaging' } } } })
	assert.deepEqual([moved.result.state, moved.writes], ['refused', []], 'the round has moved on since')
})

test('a triage for a new session that nobody was told of is asked for again where it was chosen', opts, async () => {
	const requested = whole('DM-7', 'requested', { owner: null, rows: [] })
	const none = { show: { json: requested }, session: { error: 'none', code: 2 } }
	const lost = await act('triage', { prs: ['DM/rpdmx/7'], env: 'WSL' }, { ...none, 'relay-put': { error: 'disk full', code: 1 } })
	assert.deepEqual(lost.result.untold, { key: 'DM-7', round: 1, phase: 'requested', what: 'triage requested', env: 'WSL' })
	const stale = request('DM-7', { env: 'WIN', round: 0, target: null, what: 'triage requested', result: { outcome: 'refused', text: 'x', at: 'x', by: 's' } })
	const again = await act('retry', { rev: 7 }, { ...none, 'relay-list': { json: { ...relay(), requests: [stale] } } }, { d: { untold: { 'DM-7': lost.result.untold } } })
	assert.deepEqual(again.writes[0].args.slice(0, 4), ['relay-put', 'DM-7', '--env', 'WSL'])
	const only = await act('retry', { rev: 7 }, { ...none, 'relay-list': { json: { ...relay(), requests: [stale] } } })
	assert.deepEqual([only.result.state, only.writes], ['refused', []])
})

test('Retry leaves a round alone that is working, or whose new session is on its way', opts, async () => {
	const busy = whole('DM-7', 'fixing')
	const working = await act('retry', { rev: 7 }, { show: { json: { ...busy, view: { ...busy.view, at_work: true } } } })
	assert.deepEqual([working.result.state, working.writes], ['refused', []])
	const r = whole('DM-7', 'requested', { owner: null, rows: [], updated_at: '2026-12-22T17:50:00Z' })
	const waiting = { ...r, view: { ...r.view, rows: [], at_work: true } }
	for (const result of [null, { outcome: 'delivered', text: 'x', at: 'x', by: 's' }]) {
		const held = request('DM-7', { what: 'triage requested', phase: 'requested', target: null, result })
		const { writes } = await act('retry', { rev: 7 }, { show: { json: waiting }, session: { error: 'none', code: 2 }, 'relay-list': { json: { ...relay(), requests: [held] } } })
		assert.deepEqual(writes, [])
	}
})

test('Retry is pinned to the round as drawn', opts, async () => {
	const { result, writes } = await act('retry', { rev: 6 }, { show: { json: whole('DM-7', 'failed') } })
	assert.deepEqual([result.state, writes], ['refused', []])
})

test('Retry sends a request again only when it is this round\'s, at this phase, and did not arrive', opts, async () => {
	const r = whole('DM-7', 'fixing', { updated_at: '2026-12-22T17:50:00Z' })
	const what = async over => (await act('retry', { rev: 7 }, { show: { json: { ...r, view: { ...r.view, at_work: true } } }, 'relay-list': { json: { ...relay(), requests: [request('DM-7', { phase: 'fixing', what: 'question answered', result: { outcome: 'failed', text: 'x', at: 'x', by: 's' }, ...over })] } } })).writes[0].args[5]
	assert.equal(await what({}), 'question answered')
	assert.equal(await what({ round: 0 }), 'retry')
	assert.equal(await what({ phase: 'approved' }), 'retry')
	assert.equal(await what({ result: null }), 'retry')
})

test('a press whose answer was lost is looked up, and its session told if it landed', opts, async () => {
	const lost = { press: { error: 'timed out after 60 s', code: null } }
	const landed = whole('DM-7', 'approved', { presses: { approve: { by: 'person', at: 'x' } } })
	const did = await act('approve', { pins: PINS, covers_send: true }, { ...lost, show: (_a, calls) => ({ json: calls.some(c => c.args[0] === 'press') ? landed : whole('DM-7') }) })
	assert.deepEqual([did.result.state, did.writes.length, did.result.covered], ['done', 2, { key: 'DM-7', round: 1 }])
	const didNot = await act('approve', { pins: PINS }, lost)
	assert.deepEqual([didNot.result, didNot.writes.length], [{ state: 'failed', text: 'timed out after 60 s, and nothing was recorded.' }, 1])
})

test('an answer or an Ask whose answer was lost is looked up too; an edit says it is not known', opts, async () => {
	const lost = { error: 'answer did not answer JSON', code: 0 }
	const q = whole('DM-7', 'triage-ready', { questions: [{ id: 'Q1', row: null, text: 'x', answer: 'Yes' }], queries: [{ id: 'A1', row: 'T1', text: 'Why?', note: null }] })
	assert.equal((await act('answer', { question: 'Q1', text: 'Yes' }, { answer: lost, show: { json: q } })).result.state, 'done')
	assert.equal((await act('ask', { row: 'T1', rev: 2, text: 'Why?' }, { query: lost, show: { json: q } })).result.state, 'done')
	const edit = await act('edit', { reply: 'B1', rev: 1, text: 'x' }, { edit: lost })
	assert.deepEqual([edit.result.state, /not known whether/.test(edit.result.text)], ['failed', true])
})

test('a triage requested though its answer was lost still tells the session', opts, async () => {
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: null }, { request: { error: 'timed out after 60 s', code: null }, show: { json: whole('DM-7', 'requested', { owner: null, round: 2 }) } })
	assert.deepEqual([result.state, writes[1].args.slice(6, 8)], ['done', ['--round', '2']])
})

test('a repeat says so when its session was never told', opts, async () => {
	const untold = { 'DM-7': { round: 1, phase: 'approved', what: 'triage approved', env: 'WSL' } }
	const at = async phase => (await act('approve', { pins: PINS }, { show: { json: whole('DM-7', phase) }, press: { json: { repeat: true } } }, { d: { untold } })).result.text
	assert.equal(await at('approved'), 'It was already approved, but its session was not told. Retry tells it.')
	assert.equal(await at('fixing'), 'It was already approved.', 'a session has it now')
})

test('a press behind one being delivered elsewhere says so once', opts, async () => {
	const { result } = await act('ask', { row: 'T1', rev: 2, text: 'Why?' }, { 'relay-put': { error: 'triage-store-tool: DM-7 is being delivered in WIN: press again once it is done', code: 4 } })
	assert.equal(result.text, 'Recorded, but the session was not told: another press on DM-7 is still being delivered. Retry tells it.')
	assert.equal(result.untold.what, 'asked about a row')
})

test('the verdict already in force writes nothing', opts, async () => {
	const none = await act('rule', { row: 'T1', rev: 2, verdict: 'fix' })
	assert.deepEqual([none.result, none.writes], [{ state: 'done', text: 'That is the verdict already.' }, []])
	const ruled = { show: { json: whole('DM-7', 'triage-ready', { rulings: { T1: { verdict: 'defer', rev: 2, at: 'x' } } }) } }
	assert.deepEqual((await act('rule', { row: 'T1', rev: 2, verdict: 'fix' }, ruled)).writes.map(w => w.args), [['rule', 'DM-7', 'T1', '--expect-round', '1', '--clear']])
})

test('a session recorded since the person chose where to start one is not taken without a look', opts, async () => {
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: 'WSL' })
	assert.deepEqual([result.state, writes], ['refused', []])
	assert.match(result.text, /has a session now/)
})

test('a pull request the bridge does not know of is not started here', opts, async () => {
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: 'WIN' }, { session: { error: 'none', code: 2 } }, { d: { myWork: [] } })
	assert.deepEqual([result.state, writes], ['refused', []])
	assert.match(result.text, /rpdmx\/7 is not among your open pull requests/)
})

test('a dead round in a chat is left to the desk', opts, async () => {
	const dead = round('DM-7', 'chat', { owner: { session_id: 'gone', env: 'WSL', cwd: '/x' }, updated_at: '2026-12-22T10:00:00Z' })
	const { result, writes } = await act('triage', { prs: ['DM/rpdmx/7'], env: null }, {}, { d: { rounds: [dead] } })
	assert.deepEqual([result.state, writes], ['refused', []])
	assert.match(result.text, /at your desk/)
})

test('a session marked as handing off is not woken, one whose record cannot be read is not guessed at', opts, async () => {
	const off = await act('send', { pins: {} }, { show: thenAt('sending'), session: { json: { ...RECORD, handing_off: { at: 'x' } } } })
	assert.deepEqual([off.result.state, off.writes.length], ['done', 1])
	const unread = await act('send', { pins: {} }, { show: thenAt('sending'), session: { error: 'locked', code: 1 } })
	assert.deepEqual([unread.result.state, unread.writes.length, unread.result.untold.what], ['failed', 1, 'send pressed'])
})

test('a yes keeps what the request carried already', opts, async () => {
	const req = { ...needsYes(['resume']), picked: true, manual: false, allow_edits: '/before' }
	const { writes } = await act('yes', { request_id: 'req-1' }, { 'relay-list': { json: { ...relay(), requests: [req] } } })
	assert.deepEqual([writes[0].args.includes('--picked'), writes[0].args.includes('--manual'), writes[0].args[writes[0].args.indexOf('--allow-edits') + 1]], [true, false, '/before'])
})

test('a press from a phone whose clock is ahead runs nothing', opts, async () => {
	const { result, ran } = await act('resolve', { pins: {} }, {}, { command: { issued_at: new Date(NOW + 90_000).toISOString() } })
	assert.deepEqual([result.state, ran], ['refused', []])
	assert.match(result.text, /clock/)
})

test('Retry of a triage nobody took up asks its recorded session for the triage again', opts, async () => {
	const r = whole('DM-7', 'requested', { owner: null, rows: [], updated_at: '2026-12-22T17:50:00Z' })
	const { writes } = await act('retry', { rev: 7 }, { show: { json: { ...r, view: { ...r.view, rows: [], at_work: true } } } })
	assert.deepEqual(writes.map(w => w.args), [put('triage requested', 'requested')])
})

test('with no cerebro session open there, it says the press waits for one', opts, async () => {
	const quiet = { WSL: { at: relay().beats.WSL, seenAt: NOW - 600_000 } }
	const { result } = await act('send', { pins: {} }, { show: thenAt('sending') }, { d: { seen: quiet } })
	assert.match(result.text, /Waiting for a cerebro session in WSL/)
})

test('the top-level comment is edited and put back by the store\'s flag for it', opts, async () => {
	const edited = await act('edit', { reply: '@top-comment', rev: 3, text: 'Thanks <all>' })
	assert.deepEqual(edited.writes, [{ args: ['edit', 'DM-7', '--top-comment', '--expect-round', '1', '--expect-rev', '3', '--stdin'], stdin: 'Thanks <all>' }])
	assert.deepEqual(edited.result, { state: 'done', text: 'Saved. Your words post in place of the comment.' })
	const cleared = await act('edit', { reply: '@top-comment', rev: 3, text: null })
	assert.deepEqual(cleared.writes.map(w => w.args), [['edit', 'DM-7', '--top-comment', '--expect-round', '1', '--clear']])
	assert.equal(cleared.result.text, "The session's own comment will post.")
	const reply = async text => (await act('edit', { reply: 'B1', rev: 3, text })).result.text
	assert.deepEqual([await reply('x'), await reply(null)], ['Saved. Your words post in place of the reply.', "The session's own reply will post."])
})

test('a strike answers by what it is of', opts, async () => {
	const said = async (target, undo) => (await act('strike', { target, undo })).result.text
	const hold = `hold:${whole('DM-7').prs[0].pr}`
	assert.deepEqual([await said(hold, false), await said(hold, true)], ['Struck.', 'Put back.'])
	assert.deepEqual([await said('R1', false), await said('R1', true)], ['Its approval is kept.', 'Its approval will be cleared.'])
})

const asksYes = (over = {}) => request('DM-7', { result: { outcome: 'needs-yes', text: 'It is not running.', at: 'x', by: 's', asks: ['resume'] }, ...over })
const listing = (...requests) => ({ 'relay-list': { json: { ...relay(), requests } } })
const decline = answers => act('decline', { request_id: 'req-1' }, { show: { json: whole('DM-7', 'approved') }, ...answers })
const MOVED = { state: 'done', text: 'Not sent. Its round has moved on since, so it was left as it is.' }

test('a press that waits on a yes can be withdrawn, and stays recorded as one its session was not told of', opts, async () => {
	const { result, writes } = await decline(listing(asksYes()))
	assert.deepEqual(writes.map(w => w.args), [['relay-clear', 'DM-7', '--expect-id', 'req-1']])
	assert.deepEqual(result, {
		state: 'done', text: 'Not sent. It stays recorded: Retry sends it after all, or Drop ends the round.', untold: { key: 'DM-7', round: 1, phase: 'approved', what: 'triage approved', env: 'WSL' },
	})
})

test('a press that no longer waits on that yes is not withdrawn', opts, async () => {
	const others = [
		[], [asksYes({ id: 'req-2' })], [asksYes({ result: null })], [asksYes({ result: { outcome: 'delivered', text: 'x', at: 'x', by: 's' } })],
		[asksYes({ requested_by: { session_id: null, env: 'WSL' } })], [asksYes({ key: 'DM-8' })],
	]
	for (const requests of others) {
		const { result, writes } = await decline(listing(...requests))
		assert.deepEqual([result, writes], [{ state: 'refused', text: 'The press on DM-7 no longer waits on a yes, so nothing was withdrawn.' }, []])
	}
	const later = await decline({ ...listing(asksYes()), 'relay-clear': { error: 'the relay request for DM-7 is a later press than the one listed', code: 4 } })
	assert.deepEqual(later.result, { state: 'refused', text: 'the relay request for DM-7 is a later press than the one listed' })
	assert.equal(later.writes.length, 1)
})

const newTriage = asksYes({ what: 'triage requested', phase: 'requested' })
const begun = over => ({ show: { json: whole('DM-7', 'requested', { owner: null, rows: [], rev: 5, ...over }) } })

test('a new triage that is not sent takes its round with it', opts, async () => {
	const { result, writes } = await decline({ ...listing(newTriage), ...begun() })
	assert.deepEqual(writes.map(w => w.args), [['relay-clear', 'DM-7', '--expect-id', 'req-1'], ['drop', 'DM-7', '--expect-round', '1', '--expect-rev', '5']])
	assert.deepEqual(result, { state: 'done', text: 'Not sent, and its round was dropped.' })
})

test('a round that went on without the press that is not sent is left as it is', opts, async () => {
	const owner = { session_id: 'owner-1', env: 'WSL', cwd: '/x' }
	for (const now of [begun({ round: 2 }), begun({ phase: 'triaging' }), begun({ owner })]) {
		const { result, writes } = await decline({ ...listing(newTriage), ...now })
		assert.deepEqual([result, writes.length], [MOVED, 1])
	}
	const taken = await decline({ ...listing(newTriage), ...begun(), drop: { error: 'its revision is 2, not 1', code: 4 } })
	assert.deepEqual([taken.result, taken.writes.length], [MOVED, 2], 'somebody took it up in between')
	for (const now of [whole('DM-7', 'fixing'), whole('DM-7', 'approved', { round: 2 })]) assert.deepEqual((await decline({ ...listing(asksYes()), show: { json: now } })).result, MOVED)
})

test('a new triage whose round could not be read or dropped can be sent after all', opts, async () => {
	const untold = { key: 'DM-7', round: 1, phase: 'requested', what: 'triage requested', env: 'WSL' }
	const unread = await decline({ ...listing(newTriage), show: { error: 'disk full', code: 1 } })
	assert.deepEqual(unread.result, { state: 'done', text: 'Not sent. It stays recorded.', untold }, 'what it offers is not known')
	const busy = await decline({ ...listing(newTriage), ...begun(), drop: { error: 'disk full', code: 1 } })
	assert.deepEqual(busy.result, { state: 'done', text: 'Not sent. It stays recorded: Retry sends it after all, or Drop ends the round.', untold })
})

test('a handoff between rounds is ended, and no other', opts, async () => {
	const end = (r, over, answers = {}, d = {}) => act('end_handoff', {}, { show: { json: r }, ...answers }, { d: { rounds: [round('DM-7', r.phase, over)], ...d } })
	const no = { state: 'refused', text: 'DM-7 is not handed off between rounds any more, so nothing was ended.' }
	// With the page's code, and by the bridge's own look without it.
	for (const d of [{}, { roundRules: null }]) {
		const done = await end(whole('DM-7', 'sent'), { handing_off: true }, {}, d)
		assert.deepEqual([done.result, done.writes.map(w => w.args)], [{ state: 'done', text: "DM-7's handoff was ended." }, [['handoff', 'DM-7', '--cancel']]])
		for (const [r, over] of [
			[whole('DM-7', 'sent'), {}], [whole('DM-7', 'triage-ready'), { handing_off: true }], [whole('DM-7', 'sent', { handoff: { from: {}, round: 1 } }), { handing_off: true }],
		]) {
			const { result, writes } = await end(r, over, {}, d)
			assert.deepEqual([result, writes], [no, []])
		}
		assert.deepEqual((await end(whole('DM-7', 'sent'), {}, {}, { ...d, rounds: null })).result, no, 'the rounds were never listed')
	}
	const own = await end(whole('DM-7', 'sent'), { handing_off: true }, { handoff: { error: 'DM-7 has no handoff open', code: 1 } })
	assert.deepEqual(own.result, { state: 'failed', text: 'DM-7 has no handoff open' })
})

test('the earlier rounds are read whole, below the round shown', opts, async () => {
	const rounds = [{ round: 2, error: 'x' }, whole('DM-7', 'sent')]
	const { result, calls } = await act('earlier', { round: 3 }, { show: { json: whole('DM-7', 'sent', { round: 3 }) }, rounds: { json: rounds } })
	assert.deepEqual(calls.at(-1).args, ['rounds', 'DM-7', '--full', '--below', '3'])
	assert.deepEqual(result, { state: 'done', text: 'Shown.', earlier: { key: 'DM-7', round: 3, rounds } })
	assert.deepEqual((await act('earlier', {}, { rounds: { error: 'disk full', code: 1 } })).result, { state: 'failed', text: 'disk full' })
	assert.equal((await act('earlier', {}, { rounds: { json: {} } })).result.state, 'failed', 'what is no list is not kept')
})

const lateBy = { updated_at: '2026-12-22T17:50:00Z' }

test('Retry tells again what its session never acted on', opts, async () => {
	const r = phase => whole('DM-7', phase, lateBy)
	const unapplied = phase => ({ ...r(phase), questions: [{ id: 'Q1', row: 'T1', text: 'x', answer: 'Yes', unapplied: true }] })
	const unanswered = phase => ({ ...r(phase), view: { ...r(phase).view, open_queries: ['A1'] } })
	for (const phase of ['triage-ready', 'replies-ready']) {
		for (const [lost, what] of [[unapplied(phase), 'question answered'], [unanswered(phase), 'asked about a row']]) {
			const { result, writes } = await act('retry', { rev: 7 }, { show: { json: lost } })
			assert.deepEqual([result.state, writes.map(w => w.args)], ['done', [put(what, phase)]])
		}
	}
})

test('Retry tells of an answer while another question is open, as the page does', opts, async () => {
	const untold = { 'DM-7': { round: 1, phase: 'triage-ready', what: 'question answered', env: 'WSL' } }
	const { result, writes } = await act('retry', { rev: 7 }, { show: asking(['Q2']) }, { d: { untold } })
	assert.deepEqual([result.state, writes.map(w => w.args)], ['done', [put('question answered', 'triage-ready')]])
})

test('Retry on a triage nobody took up, with nowhere known to ask again, says to drop it', opts, async () => {
	const r = whole('DM-7', 'requested', { owner: null, rows: [], ...lateBy })
	const show = { json: { ...r, view: { ...r.view, rows: [], at_work: true } } }
	for (const untold of [{}, { 'DM-7': { round: 1, phase: 'requested', what: 'triage requested', env: null } }]) {
		const { result, writes } = await act('retry', { rev: 7 }, { show, session: { error: 'none', code: 2 } }, { d: { untold } })
		assert.deepEqual([result, writes], [{ state: 'refused', text: 'Nobody took up the triage of DM-7. Drop it and start again.' }, []])
	}
})

test('a round that offers no Retry takes none, a failed one that is handed off included', opts, async () => {
	const no = { state: 'refused', text: "DM-7's round offers no retry: there is nothing to tell its session again." }
	const failed = whole('DM-7', 'failed', { failure: { step: 'push', why: 'x', phase: 'fixing', at: 'x' } })
	for (const r of [whole('DM-7'), whole('DM-7', 'sent'), { ...failed, handoff: { from: {}, round: 1 } }]) {
		const { result, writes } = await act('retry', { rev: 7 }, { show: { json: r } })
		assert.deepEqual([result, writes], [no, []])
	}
	const { writes } = await act('retry', { rev: 7 }, { show: (_a, calls) => ({ json: calls.some(c => c.args[0] === 'retry') ? { ...failed, phase: 'fixing', failure: null } : failed }) })
	assert.deepEqual(writes.map(w => w.args), [RETRY, put('retry', 'fixing')])
})

test('Retry without the page\'s code goes by the bridge\'s own look', opts, async () => {
	const without = { roundRules: null }
	const r = whole('DM-7', 'fixing', lateBy)
	const stalled = await act('retry', { rev: 7 }, { show: { json: { ...r, view: { ...r.view, at_work: true } } } }, { d: without })
	assert.deepEqual(stalled.writes.map(w => w.args), [put('retry', 'fixing')])
	assert.match((await act('retry', { rev: 7 }, {}, { d: without })).result.text, /is not stalled/)
	const failed = await act('retry', { rev: 7 }, { show: { json: whole('DM-7', 'failed') } }, { d: without })
	assert.deepEqual(failed.writes[0].args, RETRY)
})

test('what the phone is offered is what a press on it is taken as', opts, async () => {
	const seenAs = { true: 0, false: 0 }
	const phases = ['requested', 'triaging', 'triage-ready', 'approved', 'fixing', 'replies-ready', 'sending', 'sent', 'resolving', 'failed']
	const presses = [null, 'refused', 'failed', 'needs-yes', 'delivered'].map(outcome => (outcome === null ? [] : [request('DM-7', { phase: 'approved', result: { outcome, text: 'x', at: 'x', by: 's', asks: ['resume'] } })]))
	const stale = { WSL: { at: relay().beats.WSL, seenAt: NOW - 600_000 } }
	for (const phase of phases) for (const seen of [{}, stale]) for (const status of ['idle', 'busy', 'waiting', null]) for (const requests of presses) for (const updated_at of [lateBy.updated_at, '2026-12-22T17:59:50Z']) {
		for (const [open_queries, untold, handing_off] of [[[], {}, false], [['A1'], {}, true], [[], { 'DM-7': { round: 1, phase: 'approved', what: 'triage approved', env: 'WSL' } }, true]]) {
			// One nobody has taken up is judged by the session woken for it.
			const owner = phase === 'requested' ? { owner: null } : {}
			const woken = phase === 'requested' ? { 'DM-7': { sessionId: 'owner-1', env: 'WSL' } } : {}
			const at_work = ['requested', 'triaging', 'approved', 'fixing', 'sending', 'resolving'].includes(phase)
			const r = whole('DM-7', phase, { updated_at, failure: phase === 'failed' ? { step: 'x', why: 'x', phase: 'fixing', at: 'x' } : null, ...owner })
			const now = { ...r, view: { ...r.view, at_work, open_queries } }
			const heard = { ...relay(), requests }
			if (status === null) heard.live.WSL = []
			else heard.live.WSL[0].status = status
			const list = round('DM-7', phase, { at_work, updated_at, handing_off, ...owner })
			const { way } = drawRound(rules, { round: now }, { listed: list, relay: heard, seen, nowMs: NOW, merges: {}, respondOn: false, woken, untold, roundRules, line: null })
			const over = { d: { relay: heard, untold, rounds: [list], woken, seen } }
			const answers = { show: { json: now }, 'relay-list': { json: heard } }
			const why = JSON.stringify([phase, seen, status, requests[0]?.result.outcome, updated_at, open_queries, untold, handing_off])
			assert.equal((await act('retry', { rev: 7 }, answers, over)).result.state, way.retry ? 'done' : 'refused', why)
			assert.equal((await act('drop', { rev: 7 }, answers, over)).result.state, way.drop ? 'done' : 'refused', why)
			assert.equal((await act('end_handoff', {}, answers, over)).result.state, way.end_handoff ? 'done' : 'refused', why)
			seenAs[way.retry]++
		}
	}
	assert.ok(seenAs.true > 100 && seenAs.false > 100, JSON.stringify(seenAs))
})

test('replies that went by themselves, their round unreadable after, are kept as not told of that round', opts, async () => {
	let shown = 0
	const run = async (_tool, a) => (a[0] !== 'show' ? { json: {} } : shown++ === 0 ? { json: whole('DM-7', 'replies-ready', { round: 4 }) } : { error: 'disk full', code: 1 })
	const answer = await sendCovered('DM-7', 4, {}, { run, rules, relay: relay(), seen: {}, untold: {}, now: () => NOW, sleep: async () => {} })
	assert.deepEqual(answer.untold, { key: 'DM-7', round: 4, phase: 'sending', what: 'send pressed', env: null })
})

test('a press withdrawn on a round that offers no Retry is said to stay recorded, and no more', opts, async () => {
	const asked = asksYes({ what: 'question answered', phase: 'triage-ready' })
	const untold = { key: 'DM-7', round: 1, phase: 'triage-ready', what: 'question answered', env: 'WSL' }
	const at = async (over, d = {}) => (await act('decline', { request_id: 'req-1' }, { ...listing(asked), show: { json: whole('DM-7', 'triage-ready', over) } }, { d })).result
	const no = { state: 'done', text: 'Not sent. It stays recorded.', untold }
	assert.deepEqual(await at({ handoff: { from: {}, round: 1 } }), no)
	assert.match((await at({})).text, /Retry sends it after all/)
	assert.deepEqual(await at({}, { roundRules: null }), no, 'without the page\'s code none is offered')
	const broken = { ...roundRules, wayOut: () => { throw new Error('x') } }
	assert.deepEqual(await at({}, { roundRules: broken }), no, 'it was withdrawn all the same')
})

test('a press whose round is gone is not kept', opts, async () => {
	const gone = { show: { error: 'DM-7 has no round', code: 2 } }
	for (const asked of [newTriage, asksYes()]) {
		const { result, writes } = await decline({ ...listing(asked), ...gone })
		assert.deepEqual([result, writes.length], [MOVED, 1])
	}
})

test('a drop whose answer was lost is looked up', opts, async () => {
	const lost = { ...listing(newTriage), drop: { error: 'timed out after 60 s', code: null } }
	const after = phase => (_a, calls) => ({ json: { ...begun().show.json, phase: calls.some(c => c.args[0] === 'drop') ? phase : 'requested' } })
	assert.equal((await decline({ ...lost, show: after('dropped') })).result.text, 'Not sent, and its round was dropped.')
	assert.match((await decline({ ...lost, show: after('requested') })).result.text, /It stays recorded/)
})

test('earlier rounds too large to go out are not kept', opts, async () => {
	const comment = 'é'.repeat(1024 * 1024)
	const of = n => Array.from({ length: n }, (_, i) => whole('DM-7', 'sent', { round: i + 1, rows: [{ ...whole('DM-7').rows[0], comment }] }))
	const at = async rounds => (await act('earlier', {}, { rounds: { json: rounds } })).result
	assert.equal((await at(of(1))).earlier.rounds.length, 1)
	assert.deepEqual(await at(of(2)), { state: 'failed', text: 'The earlier rounds of DM-7 are too large to show here.' })
})

test('the earlier rounds are held under the key as the store has it', opts, async () => {
	const { result } = await act('earlier', { key: 'dm-7' }, { rounds: { json: [] } })
	assert.equal(result.earlier.key, 'DM-7')
})

test('a yes to a press withdrawn since it was read sends nothing', opts, async () => {
	const sent = await act('yes', { request_id: 'req-1' }, listing(asksYes()))
	const { args } = sent.writes[0]
	assert.deepEqual([args[0], args[args.indexOf('--expect-id') + 1]], ['relay-put', 'req-1'])
	const { result } = await act('yes', { request_id: 'req-1' }, { ...listing(asksYes()), 'relay-put': { error: 'the relay request for DM-7 is no longer the press this yes answers', code: 4 } })
	assert.deepEqual(result, { state: 'refused', text: 'The press on DM-7 no longer waits on that yes, so nothing was sent.' })
	assert.equal((await act('retry', { rev: 7 }, {}, { d: { untold: { 'DM-7': { round: 1, phase: 'triage-ready', what: 'question answered', env: 'WSL' } } } })).writes[0].args.includes('--expect-id'), false)
})

test('a press is answered by the name its button has', opts, async () => {
	const send = await act('send', { pins: {} }, { show: thenAt('sending') })
	assert.match(send.result.text, /^Respond pressed\. /)
	const resolve = await act('resolve', { pins: { '@report': 2 } }, { show: (_a, done) => ({ json: done.some(c => c.args[0] === 'press') ? { ...sent(two), phase: 'resolving' } : sent(two) }) })
	assert.match(resolve.result.text, /^Merge & Resolve pressed\. /)
})

test('an offer to resolve with no triage behind it is not resolved from here', opts, async () => {
	const { result, ran } = await act('resolve', { pins: { '@report': 2 } }, { show: { json: { ...sent(two), mode: 'offer' } } })
	assert.deepEqual([result, ran], [{ state: 'refused', text: 'DM-7 is an offer to resolve with no triage behind it. Resolve it at your desk.' }, ['show']])
	const under = await act('resolve', { pins: { '@report': 2 } }, { show: { json: { ...sent(two), mode: 'offer', phase: 'resolving' } } })
	assert.equal(under.result.text, 'It was already being resolved.')
})

test('a round whose session came back since it was drawn is not dropped', opts, async () => {
	const r = whole('DM-7', 'fixing', lateBy)
	const show = { json: { ...r, view: { ...r.view, at_work: true } } }
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const drop = (heard, d = {}) => act('drop', { rev: 7 }, { show, 'relay-list': { json: heard } }, { d })
	const back = await drop(busy)
	assert.deepEqual([back.result, back.writes], [{ state: 'refused', text: "DM-7's round changed since you saw it, so it was not dropped. Look again." }, []])
	assert.deepEqual((await drop(relay())).result, { state: 'done', text: 'The round was dropped.' })
	assert.equal((await drop(busy, { roundRules: null })).result.state, 'done', 'without the page\'s code its revision is what holds it')
	const failed = await act('drop', { rev: 7 }, { show: { json: whole('DM-7', 'failed', { failure: { step: 'x', why: 'x', phase: 'fixing', at: 'x' } }) } })
	assert.equal(failed.result.state, 'done')
	const moved = await act('drop', { rev: 6 })
	assert.deepEqual([moved.result.state, moved.writes], ['refused', []])
})

test('no answer names where on this machine a file is, and the log keeps it', opts, async () => {
	const damaged = 'C:\\Users\\Jo Doe\\store\\rounds\\DM-7\\1.json is not JSON: x; to go on, run python "C:\\work\\tools\\tool.py" drop DM-7 --damaged'
	const cut = '1.json is not JSON: x; to go on, run python "tool.py" drop DM-7 --damaged'
	const logged = []
	const over = { d: { log: t => logged.push(t) } }
	assert.deepEqual((await act('earlier', {}, { show: { error: damaged, code: 1 } }, over)).result, { state: 'failed', text: cut })
	assert.ok(logged.some(t => t.includes(damaged)), 'the whole of it is in the log')
	assert.deepEqual((await act('drop', { rev: 7 }, { drop: { error: damaged, code: 4 } }, over)).result, { state: 'refused', text: cut })
	const put = { json: { request: request('DM-7', { result: { outcome: 'refused', text: 'next in WSL (/home/jo/work/next) would refuse the fixes.', at: 'x', by: 's' } }) } }
	const done = await act('send', { pins: {} }, { show: thenAt('sending'), 'relay-put': put }, over)
	assert.deepEqual([done.result.state, /next in WSL \(next\) would refuse/.test(done.result.text)], ['done', true])
	const run = async () => ({ error: damaged, code: 1 })
	assert.deepEqual(await sendCovered('DM-7', 1, {}, { run, rules, relay: relay(), seen: {}, untold: {}, now: () => NOW, sleep: async () => {}, log: () => {} }), { text: cut })
})

test('replies that went by themselves are answered without where on this machine their session is', opts, async () => {
	const held = request('DM-7', { result: { outcome: 'refused', text: 'next in WSL (/home/jo/work/next) would refuse the fixes.', at: 'x', by: 's' } })
	const by = { show: whole('DM-7', 'replies-ready'), session: RECORD, press: {}, 'relay-put': { request: held } }
	const run = async (_tool, a) => ({ json: by[a[0]] })
	const { text } = await sendCovered('DM-7', 1, {}, { run, rules, relay: relay(), seen: {}, untold: {}, now: () => NOW, sleep: async () => {}, log: () => {} })
	assert.match(text, /^Sent\. next in WSL \(next\) would refuse/)
})

test('a failed round is dropped or retried though the relayed presses cannot be read', opts, async () => {
	const failed = whole('DM-7', 'failed', { failure: { step: 'x', why: 'x', phase: 'fixing', at: 'x' } })
	for (const action of ['drop', 'retry']) {
		const at = json => act(action, { rev: 7 }, { show: { json }, 'relay-list': { error: 'disk full', code: 1 } })
		assert.equal((await at(failed)).result.state, 'done', action)
		assert.deepEqual((await at(whole('DM-7'))).result, { state: 'failed', text: 'disk full' }, action)
	}
})
