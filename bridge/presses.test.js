import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOW, relay, request, round, whole, workPr } from './fixtures.js'
import { carryOut } from './presses.js'
import { rules, skip } from './real-rules.js'

const opts = { skip }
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
		{ run, rules, rounds: [round('DM-7', 'triage-ready')], myWork: [workPr(7)], relay: relay(), seen: {}, woken: {}, untold: {}, now: () => NOW, sleep: async () => {}, ...over.d })
	const writes = calls.filter(c => !['show', 'session', 'respond-switch', 'merge-check', 'workspaces', 'relay-list'].includes(c.args[0]))
	return { result, calls, writes, ran: calls.map(c => c.args[0]) }
}
const put = (what, phase, more = []) => ['relay-put', 'DM-7', '--env', 'WSL', '--what', what, '--round', '1', '--phase', phase, '--manual', ...more,
	'--session', 'owner-1', '--cwd', '/home/jo/work/x', '--pr', 'DM/rpdmx/7']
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
	assert.deepEqual(await run('defer', 'triage-ready'), ['done', [['rule', 'DM-7', 'T1', '--verdict', 'defer', '--expect-rev', '2']]])
	assert.deepEqual(await run('fix', 'triage-ready'), ['done', [['rule', 'DM-7', 'T1', '--clear']]])
	assert.deepEqual(await run('fix', 'replies-ready'), ['done', [['rule', 'DM-7', 'T1', '--verdict', 'fix', '--expect-rev', '2']]])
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
	assert.deepEqual(await args('edit', { reply: 'B1', rev: 4, text: 'New <b> text' }), [{ args: ['edit', 'DM-7', 'B1', '--expect-rev', '4', '--stdin'], stdin: 'New <b> text' }])
	assert.deepEqual((await args('edit', { reply: 'B1', rev: 4, text: null })).map(w => w.args), [['edit', 'DM-7', 'B1', '--clear']])
	assert.deepEqual((await args('strike', { target: 'hold:DM/rpdmx/7', undo: false })).map(w => w.args), [['strike', 'DM-7', 'hold:DM/rpdmx/7']])
	assert.deepEqual((await args('strike', { target: 'R1', undo: true })).map(w => w.args), [['strike', 'DM-7', 'R1', '--undo']])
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
		assert.match(result.text, /The replies will wait for your Send\.$/)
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
	assert.deepEqual((await act('retry', { rev: 7, may_resume: false }, { show: failed })).writes.map(w => w.args), [['retry', 'DM-7'], put('retry', 'fixing')])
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
	const yes = req => act('yes', { request_id: 'req-1' }, { 'relay-list': { json: { ...relay(), requests: [req] } } })
	assert.deepEqual((await yes(needsYes(['resume']))).writes.map(w => w.args), [put('triage approved', 'approved', ['--may-resume'])])
	assert.deepEqual((await yes(needsYes(['resume', 'edits']))).writes.map(w => w.args), [put('triage approved', 'approved', ['--may-resume', '--allow-edits', '/home/jo/work/x'])])
	assert.deepEqual((await yes({ ...needsYes(['edits']), may_resume: true })).writes.map(w => w.args), [put('triage approved', 'approved', ['--may-resume', '--allow-edits', '/home/jo/work/x'])])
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
		['edit', { reply: 'B1', rev: 1, text: 'x' }], ['edit', { reply: 'B1', rev: 1, text: null }], ['strike', { target: 'R1' }], ['retry', { rev: 7 }],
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
	assert.deepEqual((await act('rule', { row: 'T1', rev: 2, verdict: 'fix' }, ruled)).writes.map(w => w.args), [['rule', 'DM-7', 'T1', '--clear']])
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
	assert.deepEqual([writes[0].args.includes('--picked'), writes[0].args.includes('--manual'), writes[0].args.slice(-8, -6)], [true, false, ['/before', '--session']])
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
