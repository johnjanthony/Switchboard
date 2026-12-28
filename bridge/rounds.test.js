import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOW, relay, request, round, whole, workPr } from './fixtures.js'
import { rules, skip } from './real-rules.js'
import { createRoundReader, drawRound, heldSessions, wantedRounds } from './rounds.js'

const opts = { skip }
const at = hoursAgo => new Date(NOW - hoursAgo * 3_600_000).toISOString()
const listing = requests => ({ ...relay(), requests })
const draw = (answer, over = {}, listed = round(answer.key, answer.phase, { at_work: answer.view.at_work, updated_at: answer.updated_at })) =>
	drawRound(rules, { round: answer }, { listed, relay: relay(), seen: {}, nowMs: NOW, merges: {}, respondOn: false, woken: {}, ...over })
const view = (answer, over) => ({ ...answer.view, ...over })

test('rounds not over, recent sent ones and today\'s resolved ones are wanted', opts, () => {
	const rounds = [
		round('DM-1', 'triage-ready'), round('DM-2', 'failed'), round('DM-3', 'sent', { updated_at: at(24 * 6) }), round('DM-4', 'resolved', { updated_at: at(23) }),
		round('DM-5', 'sent', { updated_at: at(24 * 8) }), round('DM-6', 'sent'), round('DM-7', 'resolved', { updated_at: at(25) }),
		round('DM-8', 'dropped'), round('DM-9', 'done'), { key: 'DM-10', error: 'bad file' },
	]
	const work = [workPr(3), workPr(5)]
	assert.deepEqual(wantedRounds(rules, rounds, work, NOW).map(r => r.key), ['DM-1', 'DM-2', 'DM-3', 'DM-4'])
	assert.ok(wantedRounds(rules, rounds, null, NOW).some(r => r.key === 'DM-6'), 'a sent round stays while your pull requests are unread')
})

test('a sent round keyed by a pull request is wanted while that pull request is open', opts, () => {
	const sent = [round('DM-rpdmx-7', 'sent')]
	assert.equal(wantedRounds(rules, sent, [workPr(7, { tickets: [], title: 'No ticket', from_branch: 'x' })], NOW).length, 1)
	assert.equal(wantedRounds(rules, sent, [workPr(8, { tickets: [], title: 'No ticket', from_branch: 'x' })], NOW).length, 0)
})

/** A reader over a store that answers from `rounds` and records which it was asked for. */
function reader(rounds, now = () => NOW) {
	const asked = []
	const run = async (_tool, args) => {
		asked.push(args[1])
		return rounds[args[1]] === undefined ? { error: 'locked', code: 3 } : { json: structuredClone(rounds[args[1]]) }
	}
	return { asked, reader: createRoundReader(run, now) }
}

test('a round is read again only when it changed', async () => {
	const { asked, reader: r } = reader({ 'DM-7': whole('DM-7'), 'DM-8': whole('DM-8') })
	const listed = [round('DM-7', 'triage-ready'), round('DM-8', 'triage-ready')]
	await r.read(listed)
	await r.read(listed)
	assert.deepEqual(asked, ['DM-7', 'DM-8'])
	await r.read([round('DM-7', 'triage-ready', { updated_at: '2026-12-22T17:59:58Z' }), listed[1]])
	assert.deepEqual(asked, ['DM-7', 'DM-8', 'DM-7'])
})

test('a round read in the second it was written is read again, since another write may share that second', async () => {
	let now = Date.parse('2026-12-22T17:59:00.900Z')
	const { asked, reader: r } = reader({ 'DM-7': whole('DM-7') }, () => now)
	await r.read([round('DM-7', 'triage-ready')])
	now += 5000
	await r.read([round('DM-7', 'triage-ready')])
	await r.read([round('DM-7', 'triage-ready')])
	assert.equal(asked.length, 2)
})

test('one unreadable round leaves the others, and is tried again', async () => {
	const { asked, reader: r } = reader({ 'DM-7': whole('DM-7') })
	const listed = [round('DM-6', 'fixing'), round('DM-7', 'triage-ready')]
	const read = await r.read(listed)
	assert.deepEqual([read['DM-6'], read['DM-7'].round.key], [{ error: 'locked' }, 'DM-7'])
	await r.read(listed)
	assert.deepEqual(asked, ['DM-6', 'DM-7', 'DM-6'])
})

test('a ready triage carries the store\'s label, pins and reason', opts, () => {
	const held = whole('DM-7')
	held.view = view(held, { can_press: { ...held.view.can_press, approve: { ok: false, why: 'question Q1 is open' } } })
	assert.deepEqual(draw(held).press, {
		which: 'approve', label: 'APPROVED: 1 fix, pushes 1 branch', ok: false, why: 'question Q1 is open', pins: { T1: 2, '@plan': 3 }, covers_send: false,
	})
	assert.equal(draw(whole('DM-7'), { respondOn: true }).press.covers_send, true)
	assert.equal(draw(whole('DM-7', 'fixing')).press, null)
	assert.equal(draw(whole('DM-7', 'replies-ready'), { respondOn: true }).press.covers_send, false)
})

test('resolve is offered only after its merge check passed', opts, () => {
	const sent = whole('DM-7', 'sent', {
		report: { text: 'Done.', resolve: { offered: true, label: 'merges DM/rpdmx #7 into next-gen', prs: [{ pr: 'DM/rpdmx/7', target: 'next-gen' }], why_not: [] } }, report_rev: 2,
	})
	sent.view = view(sent, { labels: { ...sent.view.labels, resolve: 'RESOLVE: merges DM/rpdmx #7 into next-gen' }, can_press: { ...sent.view.can_press, resolve: { ok: true } }, pins: { ...sent.view.pins, resolve: { '@report': 2 } } })
	assert.equal(draw(sent).press, null)
	assert.equal(draw(sent, { merges: { 'DM-7#1#2': { ok: false, why: 'x' } } }).press, null)
	const press = draw(sent, { merges: { 'DM-7#1#2': { ok: true } } }).press
	assert.deepEqual([press.which, press.pins, press.ok], ['resolve', { '@report': 2 }, true])
	assert.deepEqual(draw(sent).report, { text: 'Done.', why_not: [] })
})

test('a row carries the store\'s verdict, whether it takes a ruling, and its questions with their notes', opts, () => {
	const r = whole('DM-7', 'triage-ready', {
		queries: [{ id: 'A1', row: 'T1', text: 'Why?', at: 'x', note: 'N1' }, { id: 'A2', row: 'T1', text: 'And?', at: 'x', note: null }],
		notes: [{ id: 'N1', row: 'T1', text: 'Because.', at: 'x', query: 'A1' }, { id: 'N2', row: 'T1', text: 'Seen it.', at: 'x', query: null }],
	})
	r.view = view(r, { rows: [{ id: 'T1', effective: 'push-back', overruled: true, ruling_stale: false, needs_verdict: false }] })
	const [row] = draw(r).rows
	assert.deepEqual([row.verdict, row.effective, row.overruled, row.rulable, row.rev], ['fix', 'push-back', true, true, 2])
	assert.deepEqual([row.queries, row.notes], [[{ id: 'A1', text: 'Why?', note: 'Because.' }, { id: 'A2', text: 'And?', note: null }], ['Seen it.']])
	assert.equal(draw({ ...r, phase: 'fixing' }).rows[0].rulable, false)
	assert.equal(row.ruling_stale, false)
	const lapsed = { ...r, view: view(r, { rows: [{ id: 'T1', effective: 'fix', overruled: false, ruling_stale: true, needs_verdict: false }] }) }
	assert.equal(draw(lapsed).rows[0].ruling_stale, true)
})

test('the replies carry the person\'s edit, their tasks, commits and tests', opts, () => {
	const r = whole('DM-7', 'replies-ready', { batch: {
		threads: [{
			id: 'B1', rev: 4, pr: 'DM/rpdmx/7', thread: 20214, rows: ['T1'], reply: 'Fixed.', edit: { text: 'Fixed, thanks.', rev: 3 },
			tasks: [{ task: 20215, action: 'resolve' }], commits: [{ pr: 'DM/rpdmx/7', sha: 'abc', subject: 'Check' }], tests: '12 pass',
		}],
		resets: [{ id: 'R1', rev: 1, pr: 'DM/rpdmx/7', reviewer: 'alee', reason: 'fix after approval', expect_commit: 'abc', rows: ['T1'], struck: true }],
		tickets: [{ id: 'K1', rev: 1, thread: 'B1', action: 'file', project: 'DM', type: 'Task', priority: 'default', summary: 'Later', description: 'long', key: null }],
		top_comment: { pr: 'DM/rpdmx/7', text: 'All answered.' },
	} })
	r.view = view(r, { threads: [{ id: 'B1', edited: true, edit_stale: true }] })
	const drawn = draw(r)
	assert.deepEqual(drawn.replies, [{
		id: 'B1', rev: 4, pr: 'DM/rpdmx/7', rows: ['T1'], reply: 'Fixed.', edit: 'Fixed, thanks.', edit_stale: true,
		tasks: [{ task: 20215, action: 'resolve' }], commits: [{ sha: 'abc', subject: 'Check' }], tests: '12 pass',
	}])
	assert.deepEqual(drawn.resets, [{ id: 'R1', pr: 'DM/rpdmx/7', reviewer: 'alee', reason: 'fix after approval', struck: true }])
	assert.deepEqual(drawn.tickets, [{ id: 'K1', action: 'file', project: 'DM', summary: 'Later', key: null }])
	assert.deepEqual(drawn.top_comment, { pr: 'DM/rpdmx/7', text: 'All answered.' })
})

test('the top-level comment is the text that posts: the edit of the person while it is current', opts, () => {
	const top = (stored, seen) => {
		const r = whole('DM-7', 'replies-ready', { batch: { threads: [], resets: [], tickets: [], top_comment: stored } })
		return draw({ ...r, view: view(r, seen === undefined ? {} : { top_comment: seen }) }).top_comment
	}
	const own = { pr: 'DM/rpdmx/7', text: 'All answered.', rev: 3, edit: null }
	const edited = { ...own, edit: { text: 'All answered, thank you.', rev: 3 } }
	assert.deepEqual(top(own, { edited: false, edit_stale: false }), { pr: 'DM/rpdmx/7', text: 'All answered.' })
	assert.deepEqual(top(edited, { edited: true, edit_stale: false }), { pr: 'DM/rpdmx/7', text: 'All answered, thank you.' })
	assert.deepEqual(top({ ...edited, rev: 4 }, { edited: true, edit_stale: true }), { pr: 'DM/rpdmx/7', text: 'All answered.' }, 'the session rewrote it since')
	assert.deepEqual(top({ pr: 'DM/rpdmx/7', text: 'All answered.' }), { pr: 'DM/rpdmx/7', text: 'All answered.' }, 'a store that keeps no edit of it')
	assert.equal(top(null, null), null)
})

const old = '2026-12-22T17:50:00Z'
const working = ({ view: seen = {}, ...over } = {}) => {
	const r = whole('DM-7', 'fixing', { updated_at: old, ...over })
	return { ...r, view: view(r, { at_work: true, ...seen }) }
}

test('a stalled round is stuck, but not while a question is open or it is handed off', opts, () => {
	assert.equal(draw(working()).stuck, 'stalled')
	assert.equal(draw(working({ updated_at: '2026-12-22T17:59:30Z' })).stuck, null)
	assert.equal(draw(working({ view: { open_questions: ['Q1'] } })).stuck, null)
	const off = draw(working({ handoff: { from: {}, round: 1, phase: 'fixing', at: old, token_sha256: 'secret' } }))
	assert.deepEqual([off.stuck, off.handoff], [null, 'round'])
	const failed = draw(whole('DM-7', 'failed', { failure: { step: 'push', why: 'rejected', phase: 'fixing', at: old } }))
	assert.deepEqual([failed.stuck, failed.failure], ['failed', { step: 'push', why: 'rejected' }])
})

test('a requested round is judged by the session the bridge woke', opts, () => {
	const r = whole('DM-7', 'requested', { owner: null, updated_at: old, prs: [{ pr: 'DM/rpdmx/7' }], rows: [] })
	r.view = view(r, { at_work: true, rows: [] })
	const listed = round('DM-7', 'requested', { owner: null, at_work: true, updated_at: old })
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const woken = { 'DM-7': { sessionId: 'owner-1', env: 'WSL' } }
	assert.equal(draw(r, { relay: busy }, listed).stuck, 'stalled')
	const drawn = draw(r, { relay: busy, woken }, listed)
	assert.deepEqual([drawn.stuck, drawn.session], [null, { env: 'WSL', name: 'x', running: true }])
})

test('a press on its way, one refused and one that needs a yes say so', opts, () => {
	const r = working({ phase: 'approved', updated_at: '2026-12-22T17:59:30Z' })
	const shown = over => draw(r, { relay: listing([request('DM-7', over)]) })
	assert.deepEqual(shown({}).relay, { id: 'req-1', line: 'Sent to WSL: a cerebro session there will pick it up.', yes: null, warn: false })
	const result = (outcome, more = {}) => ({ outcome, text: `It was ${outcome}.`, at: 'x', by: 's', ...more })
	assert.equal(shown({ result: result('delivered') }).relay, null)
	const refused = shown({ result: result('refused') })
	assert.deepEqual([refused.relay.line, refused.relay.warn, refused.stuck], ['It was refused.', true, 'stalled'])
	const asks = shown({ result: result('needs-yes', { asks: ['resume'] }) })
	assert.equal(typeof asks.relay.yes, 'string')
	assert.equal(asks.stuck, null)
	assert.equal(draw(r, { relay: listing([request('DM-7', { round: 0, result: result('refused') })]) }).relay, null)
})

// A cerebro whose relayShown takes only the press and its freshness says the line as the relay wrote it.
const takesWay = !skip && rules.relayShown.length >= 4
test('a refused press points at Retry only while the round offers one', { skip: skip || (!takesWay && 'this cerebro\'s relayShown takes no round') }, () => {
	const refusal = { outcome: 'refused', text: 'Nobody could take it. Press Retry to reach it.', at: 'x', by: 's' }
	const shown = seen => draw(working({ phase: 'approved', updated_at: '2026-12-22T17:59:30Z', view: seen }), { relay: listing([request('DM-7', { result: refusal })]) })
	const stuck = shown({})
	assert.deepEqual([stuck.stuck, stuck.relay.line], ['stalled', 'Nobody could take it. Press Retry to reach it.'])
	const asked = shown({ open_questions: ['Q1'] })
	assert.deepEqual([asked.stuck, asked.relay.line], [null, 'Nobody could take it.'])
})

test('the session says whether it runs, and unknown when nobody there can tell', opts, () => {
	assert.deepEqual([draw(whole('DM-7')).session, draw(whole('DM-7')).receiver], [{ env: 'WSL', name: 'x', running: true }, true])
	const closed = relay()
	closed.live.WSL = []
	assert.deepEqual(draw(whole('DM-7'), { relay: closed }).session, { env: 'WSL', name: 'x', running: false })
	const quiet = draw(whole('DM-7'), { seen: { WSL: { at: relay().beats.WSL, seenAt: NOW - 600_000 } } })
	assert.deepEqual([quiet.session.running, quiet.receiver], [null, false])
})

test('a round that cannot be drawn says why and offers nothing', opts, () => {
	const bad = whole('DM-7')
	bad.rows[0].ask = 7
	const drawn = draw(bad)
	assert.match(drawn.problem, /T1's ask is 7/)
	assert.deepEqual([drawn.rows, drawn.press], [[], null])
	const unread = drawRound(rules, { error: 'locked' }, { listed: round('DM-7', 'fixing'), relay: relay(), seen: {}, nowMs: NOW, merges: {}, respondOn: false, woken: {} })
	assert.deepEqual([unread.key, unread.round, unread.phase, unread.problem, unread.press], ['DM-7', 1, 'fixing', 'locked', null])
})

test('nothing private is posted', opts, () => {
	const r = whole('DM-7', 'fixing', { presses: { approve: { by: 'person', at: 'x', pins: { T1: 2 }, label: 'APPROVED', plan: { secret: 'frozen-plan' } } } })
	const text = JSON.stringify(draw(r))
	for (const word of ['example.com', '/home/jo', 'frozen-plan', 'owner-1']) assert.equal(text.includes(word), false, word)
	assert.equal(draw(r).presses, 'approved in the pane')
})

test('a 20 KB comment with code, emoji and < is unchanged', opts, () => {
	const comment = '```java\nif (a < b && "x") {}\n``` 🚀 café '.repeat(500)
	const r = whole('DM-7')
	r.rows[0].comment = comment
	assert.equal(JSON.parse(JSON.stringify(draw(r))).rows[0].comment, comment)
})

test('a round whose session was not told of a press is stuck, whatever its phase', opts, () => {
	const untold = { 'DM-7': { round: 1, what: 'question answered', env: 'WSL' } }
	assert.equal(draw(whole('DM-7'), { untold }).stuck, 'stalled')
	assert.equal(draw(whole('DM-7', 'triage-ready', { round: 2 }), { untold }).stuck, null)
})

test('the sessions whose next move is a press of the person\'s are named, and no others', opts, () => {
	const by = (phase, over = {}, seen = {}) => {
		const r = whole('DM-7', phase, { owner: { session_id: phase, env: 'WIN', cwd: 'x' }, ...over })
		return heldSessions(rules, { 'DM-7': { round: { ...r, view: view(r, seen) } } })
	}
	// Waiting on the person, or on a press already made that is about to reach them.
	for (const phase of ['triage-ready', 'replies-ready', 'failed', 'approved', 'sending', 'resolving']) assert.deepEqual(by(phase), [phase])
	// At work of their own accord: ending a turn there is worth a word.
	for (const phase of ['triaging', 'fixing']) {
		assert.deepEqual(by(phase), [])
		assert.deepEqual(by(phase, {}, { open_questions: ['Q1'] }), [phase])
	}
	const offers = { report: { text: 'x', resolve: { offered: true, label: 'x', prs: [], why_not: [] } } }
	assert.deepEqual([by('sent'), by('sent', offers), by('resolved'), by('dropped')], [[], ['sent'], [], []])
	assert.deepEqual(by('triage-ready', { handoff: { from: {}, round: 1 } }), [])
	assert.deepEqual(heldSessions(rules, { 'DM-7': { round: whole('DM-7', 'requested', { owner: null }) }, 'DM-8': { error: 'locked' } }), [])
})

test('a round carries the session\'s summary of it, and none reads as none', opts, () => {
	assert.equal(draw(whole('DM-7', 'triage-ready', { summary: 'Four points.\n\nT1 is a "real" bug <b>.' })).summary, 'Four points.\n\nT1 is a "real" bug <b>.')
	assert.equal(draw(whole('DM-7')).summary, null)
	assert.equal(draw(whole('DM-7', 'triage-ready', { summary: '  ' })).summary, null)
})
