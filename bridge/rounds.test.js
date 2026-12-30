import assert from 'node:assert/strict'
import { test } from 'node:test'

import { NOW, answer, relay, request, round, whole, workPr } from './fixtures.js'
import { roundRules, rules, skip } from './real-rules.js'
import { buildLists } from './lists.js'
import { createRoundReader, drawPast, drawRound, heldSessions, wantedRounds, withoutPaths } from './rounds.js'

const opts = { skip }
const at = hoursAgo => new Date(NOW - hoursAgo * 3_600_000).toISOString()
const listing = requests => ({ ...relay(), requests })
const draw = (answer, over = {}, listed = round(answer.key, answer.phase, { at_work: answer.view.at_work, updated_at: answer.updated_at })) =>
	drawRound(rules, { round: answer }, { listed, relay: relay(), seen: {}, nowMs: NOW, merges: {}, respondOn: false, woken: {}, roundRules, roundError: null, line: null, listedPrs: [], ...over })
const view = (answer, over) => ({ ...answer.view, ...over })
const PR = whole('DM-7').prs[0].pr
const NAME = PR.replace(/\/(\d+)$/, ' #$1')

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
		under: [{ text: '1 fix, pushes 1 branch', warn: false }, { text: 'answer 1 question first', warn: true }],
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
		id: 'B1', rev: 4, pr: PR, rows: ['T1'], reply: 'Fixed.', edit: 'Fixed, thanks.', edit_stale: true, whose: 'stale', led: true,
		facts: ['resolves task 20215', `abc Check (${NAME})`, 'Tests: 12 pass'],
	}])
	assert.deepEqual(drawn.resets, [{ id: 'R1', pr: PR, reviewer: 'alee', reason: 'fix after approval', struck: true, line: `alee's approval on ${NAME} - fix after approval (kept)` }])
	assert.deepEqual(drawn.tickets, [{ id: 'K1', action: 'file', project: 'DM', summary: 'Later', key: null, line: 'files a DM ticket (Task, default): Later (answers T1)' }])
	assert.deepEqual(drawn.top_comment, { id: '@top-comment', rev: 0, pr: PR, text: 'All answered.', own: 'All answered.', whose: 'none' })
})

test('the top-level comment is the text that posts: the edit of the person while it is current', opts, () => {
	const top = (stored, seen) => {
		const r = whole('DM-7', 'replies-ready', { batch: { threads: [], resets: [], tickets: [], top_comment: stored } })
		const at = { ...r, view: view(r, seen === undefined ? {} : { top_comment: seen }) }
		const drawn = draw(at).top_comment
		assert.deepEqual(draw(at, { roundRules: null }).top_comment, drawn, 'the same without the page\'s code')
		return drawn
	}
	const own = { pr: PR, text: 'All answered.', rev: 3, edit: null }
	const is = (rev, text, whose) => ({ id: '@top-comment', rev, pr: PR, text, own: 'All answered.', whose })
	const edited = { ...own, edit: { text: 'All answered, thank you.', rev: 3 } }
	assert.deepEqual(top(own, { edited: false, edit_stale: false }), is(3, 'All answered.', 'none'))
	assert.deepEqual(top(edited, { edited: true, edit_stale: false }), is(3, 'All answered, thank you.', 'current'))
	assert.deepEqual(top({ ...edited, rev: 4 }, { edited: true, edit_stale: true }), is(4, 'All answered.', 'stale'), 'the session rewrote it since')
	assert.deepEqual(top({ pr: PR, text: 'All answered.' }), is(0, 'All answered.', 'none'), 'a store that keeps no edit of it')
	assert.equal(top(null, null), null)
})

const old = '2026-12-22T17:50:00Z'
const working = ({ view: seen = {}, ...over } = {}) => {
	const r = whole('DM-7', 'fixing', { updated_at: old, ...over })
	return { ...r, view: view(r, { at_work: true, ...seen }) }
}

test('a stalled round offers a Retry, but not while a question is open or it is handed off', opts, () => {
	assert.equal(draw(working()).way.retry, true)
	assert.equal(draw(working({ updated_at: '2026-12-22T17:59:30Z' })).way.retry, false)
	assert.equal(draw(working({ view: { open_questions: ['Q1'] } })).way.retry, false)
	const off = draw(working({ handoff: { from: {}, round: 1, phase: 'fixing', at: old, token_sha256: 'secret' } }))
	assert.deepEqual(off.way, { retry: false, drop: true, end_handoff: false })
	assert.match(off.lines[0].text, /^DM-7 is being handed off to a new session/)
})

test('a requested round is judged by the session the bridge woke', opts, () => {
	const r = whole('DM-7', 'requested', { owner: null, updated_at: old, prs: [{ pr: 'DM/rpdmx/7' }], rows: [] })
	r.view = view(r, { at_work: true, rows: [] })
	const listed = round('DM-7', 'requested', { owner: null, at_work: true, updated_at: old })
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const woken = { 'DM-7': { sessionId: 'owner-1', env: 'WSL' } }
	assert.equal(draw(r, { relay: busy }, listed).way.retry, true)
	const drawn = draw(r, { relay: busy, woken }, listed)
	assert.deepEqual([drawn.way.retry, drawn.session], [false, { id: 'owner-1', env: 'WSL', name: 'x', running: true }])
})

test('a press on its way, one refused and one that needs a yes say so', opts, () => {
	const r = working({ phase: 'approved', updated_at: '2026-12-22T17:59:30Z' })
	const shown = over => draw(r, { relay: listing([request('DM-7', over)]) })
	const { line: sentTo, ...onItsWay } = shown({}).relay
	assert.match(sentTo, /^Sent to WSL: .+ will pick it up\.$/)
	assert.deepEqual(onItsWay, { id: 'req-1', yes: null, no: false, warn: false })
	const result = (outcome, more = {}) => ({ outcome, text: `It was ${outcome}.`, at: 'x', by: 's', ...more })
	assert.equal(shown({ result: result('delivered') }).relay, null)
	const refused = shown({ result: result('refused') })
	assert.deepEqual([refused.relay.line, refused.relay.warn, refused.way.retry], ['It was refused.', true, true])
	const asks = shown({ result: result('needs-yes', { asks: ['resume'] }) })
	assert.deepEqual([typeof asks.relay.yes, asks.relay.no, asks.way.retry], ['string', true, false])
	assert.equal(draw(r, { relay: listing([request('DM-7', { round: 0, result: result('refused') })]) }).relay, null)
})

// A cerebro whose relayShown takes only the press and its freshness says the line as the relay wrote it.
const takesWay = !skip && rules.relayShown.length >= 4
test('a refused press points at Retry only while the round offers one', { skip: skip || (!takesWay && 'this cerebro\'s relayShown takes no round') }, () => {
	const refusal = { outcome: 'refused', text: 'Nobody could take it. Press Retry to reach it.', at: 'x', by: 's' }
	const shown = (status, over = {}) => {
		const at = listing([request('DM-7', { result: refusal })])
		at.live.WSL[0].status = status
		return draw(working({ phase: 'approved', updated_at: '2026-12-22T17:59:30Z' }), { relay: at, ...over })
	}
	const idle = shown('idle')
	assert.deepEqual([idle.way.retry, idle.relay.line, idle.lines[0]], [true, 'Nobody could take it. Press Retry to reach it.', { text: idle.relay.line, warn: true, dim: false, cut: false }])
	const busy = shown('busy')
	assert.deepEqual([busy.way.retry, busy.relay.line], [false, 'Nobody could take it.'])
	const unknown = shown('idle', { roundRules: null, roundError: 'x' })
	assert.deepEqual([unknown.way, unknown.relay.line], [null, 'Nobody could take it.'], 'with no ways out known none is pointed at')
})

test('the session says whether it runs, and unknown when nobody there can tell', opts, () => {
	assert.deepEqual([draw(whole('DM-7')).session, draw(whole('DM-7')).receiver], [{ id: 'owner-1', env: 'WSL', name: 'x', running: true }, true])
	const closed = relay()
	closed.live.WSL = []
	assert.deepEqual(draw(whole('DM-7'), { relay: closed }).session, { id: 'owner-1', env: 'WSL', name: 'x', running: false })
	const quiet = draw(whole('DM-7'), { seen: { WSL: { at: relay().beats.WSL, seenAt: NOW - 600_000 } } })
	assert.deepEqual([quiet.session.running, quiet.receiver], [null, false])
})

const state = ({ v, phase_words, title, lines, way, next }) => ({ v, phase_words, title, lines, way, next })
test('a round that cannot be drawn says why and offers nothing', opts, () => {
	const bad = whole('DM-7')
	bad.rows[0].ask = 7
	const drawn = draw(bad)
	assert.match(drawn.problem, /T1's ask is 7/)
	assert.deepEqual([drawn.rows, drawn.press], [[], null])
	assert.deepEqual(state(drawn), { v: 2, phase_words: 'triage ready', title: [], lines: [], way: null, next: null })
	assert.deepEqual([drawn.also, drawn.earlier_count, drawn.earlier], [[], 0, null])
	const url = (key, over) => drawRound(rules, { error: 'locked' }, { listed: round(key, 'fixing'), relay: relay(), seen: {}, nowMs: NOW, merges: {}, respondOn: false, woken: {}, roundRules, ...over }).ticket_url
	assert.ok(drawn.ticket_url.endsWith('/browse/DM-7') && url('DM-7').endsWith('/browse/DM-7'), 'its ticket can still be opened')
	assert.deepEqual([url(PR.replaceAll('/', '-')), url('DM-7', { roundRules: null }), url('DM-7', { roundRules: { ...roundRules, ticketUrl: () => { throw new Error('x') } } })], [null, null, null])
	const unread = drawRound(rules, { error: 'locked' }, { listed: round('DM-7', 'fixing'), relay: relay(), seen: {}, nowMs: NOW, merges: {}, respondOn: false, woken: {} })
	assert.deepEqual([unread.key, unread.round, unread.phase, unread.problem, unread.press], ['DM-7', 1, 'fixing', 'locked', null])
	assert.deepEqual(state(unread), { v: 2, phase_words: 'fixing', title: [], lines: [], way: null, next: null })
	assert.deepEqual(Object.keys(unread).sort(), Object.keys(draw(whole('DM-7'))).sort(), 'both shapes hold the same fields')
})

test('nothing private is posted', opts, () => {
	const r = whole('DM-7', 'fixing', { presses: { approve: { by: 'person', at: 'x', pins: { T1: 2 }, label: 'APPROVED', plan: { secret: 'frozen-plan' } } } })
	r.rows[0] = { ...r.rows[0], path: 'src/a.txt', line: 12 }
	const past = whole('DM-7', 'sent', { round: 0, rows: r.rows })
	const drawn = draw(r, { listedPrs: LISTED, earlier: { round: 1, rounds: [past] } })
	const text = JSON.stringify(drawn)
	for (const word of ['/home/jo', 'frozen-plan', 'listedPrs']) assert.equal(text.includes(word), false, word)
	// The only addresses are the ticket's and each comment's.
	const links = [drawn.ticket_url, drawn.rows[0].location.url, drawn.earlier[0].rows[0].location.url]
	assert.deepEqual([...text.matchAll(/https?:[^"]+/g)].map(m => m[0]).sort(), links.sort())
	assert.equal(draw(r).session.id, 'owner-1', 'which session a press goes to is said')
	assert.equal(draw(r).presses, 'approved in the pane')
})

test('a 20 KB comment with code, emoji and < is unchanged', opts, () => {
	const comment = '```java\nif (a < b && "x") {}\n``` 🚀 café '.repeat(500)
	const r = whole('DM-7')
	r.rows[0].comment = comment
	assert.equal(JSON.parse(JSON.stringify(draw(r))).rows[0].comment, comment)
})

test('a round whose session was not told of a press offers a Retry, whatever its phase', opts, () => {
	const untold = { 'DM-7': { round: 1, what: 'question answered', env: 'WSL' } }
	assert.equal(draw(whole('DM-7'), { untold }).way.retry, true)
	assert.equal(draw(whole('DM-7', 'triage-ready', { round: 2 }), { untold }).way.retry, false)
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

const NO_WAY = { retry: false, drop: false, end_handoff: false }

test('a triage that is ready can be dropped, and says whose move it is', opts, () => {
	const drawn = draw(whole('DM-7'))
	assert.deepEqual(drawn.way, { ...NO_WAY, drop: true })
	assert.match(drawn.lines[0].text, /^Your move:/)
	assert.deepEqual([drawn.v, drawn.phase_words, drawn.title, drawn.lines[0].warn, drawn.lines[0].dim], [2, 'triage ready', ['triage ready', '1 row'], false, false])
	for (const gone of ['stuck', 'failure', 'handoff', 'auto_send_reasons']) assert.equal(gone in drawn, false, gone)
})

test('a failed round says at what and why, to be cut when long, and offers Retry and Drop', opts, () => {
	const drawn = draw(whole('DM-7', 'failed', { failure: { step: 'push', why: 'rejected', phase: 'fixing', at: old } }))
	assert.deepEqual(drawn.way, { ...NO_WAY, retry: true, drop: true })
	assert.deepEqual(drawn.lines, [{ text: 'Failed at push: rejected', warn: true, dim: false, cut: true }])
})

test('a round at work offers nothing, and says so dim', opts, () => {
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const drawn = draw(working(), { relay: busy })
	assert.deepEqual([drawn.way, drawn.lines.map(l => [l.dim, l.warn, l.cut])], [NO_WAY, [[true, false, false]]])
	const covers = draw({ ...working(), presses: { approve: { by: 'person', at: 'x', covers_send: true } } }, { relay: busy, respondOn: true })
	assert.match(covers.lines[0].text, /posts the replies when they are done/)
})

test('a handoff between rounds can be ended', opts, () => {
	const drawn = draw(whole('DM-7', 'sent'), {}, round('DM-7', 'sent', { handing_off: true }))
	assert.deepEqual(drawn.way, { ...NO_WAY, end_handoff: true })
})

test('a press its session was not told of can be retried, and says so', opts, () => {
	const untold = { 'DM-7': { key: 'DM-7', round: 1, what: 'triage approved', env: 'WSL' } }
	const drawn = draw(whole('DM-7', 'approved'), { untold })
	assert.equal(drawn.way.retry, true)
	assert.ok(drawn.lines.some(l => l.warn && /was not reached/.test(l.text)), JSON.stringify(drawn.lines))
})

test('a session at a prompt is named with where it runs', opts, () => {
	const held = relay()
	Object.assign(held.live.WSL[0], { status: 'waiting', waitingFor: 'permission prompt' })
	const drawn = draw(working(), { relay: held })
	assert.deepEqual([drawn.way, drawn.lines[0].warn], [{ ...NO_WAY, drop: true }, true])
	assert.match(drawn.lines[0].text, /the session in WSL is waiting on permission prompt nobody has answered\. Go to the session to answer it\.$/)
})

test('a stalled round names its session\'s folder, never the path', opts, () => {
	const [line] = draw(working()).lines
	assert.match(line.text, /open in its own window in WSL \(x, in x\)\. Retry wakes it\.$/)
})

test('a sent round says how its merge check stands', opts, () => {
	const sent = whole('DM-7', 'sent', { report: { text: 'Done.', resolve: { offered: true, label: 'x', prs: [], why_not: [] } }, report_rev: 2 })
	const said = merges => draw(sent, { merges }).lines.map(l => l.text)
	assert.deepEqual(said({}), ['The round has responded.'], 'one nobody has checked is not said to be under way')
	assert.ok(said({ 'DM-7#1#2': { ok: false, why: 'no approval' } }).includes('Resolve waits: no approval'))
	assert.deepEqual(said({ 'DM-7#1#2': { ok: true } }), ['The round has responded.'])
})

test('a triage that triaged nothing has no Approve, and says what to do', opts, () => {
	const stopped = whole('DM-7', 'triage-ready', { rows: [], prs: [{ ...whole('DM-7').prs[0], stop: 'no checkout' }] })
	const drawn = draw(stopped)
	assert.deepEqual([drawn.press, drawn.way], [null, { ...NO_WAY, drop: true }])
	assert.match(drawn.lines[0].text, /^Nothing was triaged/)
	assert.equal(draw(stopped, { roundRules: null }).press.which, 'approve', 'not known without the page\'s code')
})

const LISTED = [{ project: 'x', repo: 'y', id: 1, url: null }, { ...workPr(7), url: 'https://example.com/7' }]
const plain = drawn => ({ ...drawn, lines: null, way: null, next: null, phase_words: null, title: null })
const unread = why => [{ text: `The round's state could not be read: ${why}`, warn: true, dim: false, cut: false }]
const line = (over = {}) => ({ row: { glyph: 'triage', move: null, press: 'triage', title: 'open' }, prs: [workPr(7, { comment_owed_last: NOW - 60_000 })], atWork: new Map(), triage: { key: 'DM-7', prs: [rules.myWorkKey(workPr(7))] }, ...over })

test('without the page\'s code a round still draws, and says why its state is missing', opts, () => {
	const r = whole('DM-7')
	const drawn = draw(r, { roundRules: null, roundError: 'x', line: line() })
	assert.deepEqual([drawn.way, drawn.next, drawn.lines, drawn.problem], [null, null, unread('x'), null])
	assert.deepEqual([drawn.phase_words, drawn.title], ['triage ready', ['triage ready', '1 row']])
	assert.deepEqual([drawn.press, drawn.session, drawn.rows[0].comment], [draw(r).press, draw(r).session, 'Can this be null?'])
	assert.equal(draw(r, { roundRules: undefined, roundError: undefined }).lines.length, 1)
})

test('a call that throws costs the round its state, never the round', opts, () => {
	const r = whole('DM-7')
	for (const name of ['stateLines', 'wayOut', 'ownerIs', 'envName', 'phaseWords', 'nextShown']) {
		const broken = { ...roundRules, [name]: () => { throw new Error('no such field') } }
		const drawn = draw(r, { roundRules: broken, line: line() })
		assert.deepEqual([drawn.problem, plain(drawn)], [null, plain(draw(r))], name)
		if (name !== 'phaseWords') assert.deepEqual([drawn.way, drawn.next, drawn.lines], [null, null, unread('no such field')], name)
	}
	const bad = whole('DM-7')
	bad.rows[0].ask = 7
	assert.equal(draw(bad, { roundRules: { ...roundRules, phaseWords: () => { throw new Error('x') } } }).phase_words, 'triage ready')
})

test('a round older than a field the state goes by still draws', opts, () => {
	const { top_comment: _t, earlier: _e, auto_send_reasons: _a, ...seen } = whole('DM-7').view
	const { path: _p, ...bare } = whole('DM-7').rows[0]
	for (const [phase, which] of [['triage-ready', 'approve'], ['replies-ready', 'send']]) {
		const { presses: _s, ...r } = whole('DM-7', phase, { rows: [bare] })
		const drawn = draw({ ...r, view: seen })
		assert.deepEqual([drawn.problem, drawn.press.which, drawn.lines.length, drawn.lines[0].warn], [null, which, 1, false])
	}
})

test('two draws of the same input are the same', opts, () => {
	const sent = whole('DM-7', 'sent')
	for (const r of [whole('DM-7'), working(), sent]) assert.deepEqual(draw(r, { line: line() }), draw(r, { line: line() }))
})

test('a round whose line offers a triage offers it too, and says on what', opts, () => {
	const drawn = draw(whole('DM-7', 'sent'), { line: line() })
	assert.deepEqual(drawn.next, { busy: null, triage: line().triage })
	assert.match(drawn.lines.at(-1).text, /^New feedback to triage on \S+ #7 \(.+\)\. Triage starts the next round\.$/)
	const busy = draw(whole('DM-7', 'sent'), { line: line({ atWork: new Map([[rules.myWorkKey(workPr(7)), { who: 'Ann Lee', doing: 'reviewing' }]]) }) })
	assert.equal(busy.next.busy, 'Ann Lee is reviewing')
	assert.match(busy.lines.at(-1).text, /Triage waits while Ann Lee is reviewing\.$/)
})

test('a next triage that is starting says so, and none is offered while the lists are unread or offer none', opts, () => {
	const sent = whole('DM-7', 'sent')
	const starting = draw(sent, { line: line({ row: { glyph: 'starting', move: 'starting', press: null, title: null, activity: true } }) })
	assert.deepEqual([starting.next, starting.lines.at(-1).text, starting.title[0]], ['starting', 'The next triage is starting.', 'starting'])
	assert.deepEqual([draw(sent).next, draw(sent).title], [null, ['responded', '1 row']])
	assert.equal(draw(sent, { line: line({ row: undefined }) }).next, null)
	assert.equal(draw(sent, { line: line({ triage: null }) }).next.triage, null)
})

test('the lists\' own line of a sent round is what its next triage is drawn from', opts, () => {
	const listed = round('DM-7', 'sent')
	const pr = workPr(7, { comment_owed_last: NOW - 60_000, waiting_since: NOW - 60_000 })
	const raw = { sessions: [], botSessions: [], live: answer({ my_work: [pr] }), bot: answer(), jira: {}, merges: {}, errors: {} }
	const { roundLines, lists } = buildLists(rules, raw, { rounds: [listed], relay: relay(), error: null }, {}, NOW)
	const drawn = draw(whole('DM-7', 'sent'), { line: { ...roundLines.get('DM-7'), triage: lists.mine[0].triage } }, listed)
	assert.deepEqual([drawn.next.busy, drawn.next.triage.key], [null, 'DM-7'])
})

test('a press its session was not told of counts only in the phase it was made in', opts, () => {
	const untold = { 'DM-7': { round: 1, phase: 'approved', what: 'triage approved', env: 'WSL' } }
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const taken = draw(working(), { relay: busy, untold })
	assert.deepEqual([taken.way, taken.lines.length], [NO_WAY, 1])
	assert.match(taken.lines[0].text, /^Claude is making the approved fixes/)
	const done = draw(whole('DM-7', 'replies-ready'), { untold })
	assert.deepEqual([done.way, done.lines.length], [{ ...NO_WAY, drop: true }, 1])
	assert.match(done.lines[0].text, /^Your move: the fixes are pushed/)
	assert.equal(draw(whole('DM-7', 'approved'), { untold }).way.retry, true)
})

test('the list\'s line is left out while the round read is not where the list has it', opts, () => {
	const starts = draw(whole('DM-7', 'triaging', { round: 2 }), { line: line() }, round('DM-7', 'sent'))
	assert.deepEqual([starts.next, starts.lines.some(l => /^New feedback/.test(l.text))], [null, false])
	const lead = line({ row: { glyph: 'yours', move: 'triage ready', press: 'open', title: 'open' } })
	assert.equal(draw(whole('DM-7', 'fixing'), { line: lead }, round('DM-7', 'triage-ready')).title[0], 'fixing')
	assert.equal(draw(whole('DM-7', 'triage-ready', { round: 2 }), { line: line({ row: { ...lead.row, move: 'x' } }) }, round('DM-7', 'triage-ready')).title[0], 'triage ready')
})

test('an environment that never reported is said to be that, not a list that failed', opts, () => {
	const never = relay()
	delete never.beats.WSL
	assert.match(draw(working(), { relay: never }).lines[0].text, /session in WSL has reported to this store/)
	assert.equal(draw(working(), { relay: null }).lines[0].text, 'The running sessions could not be listed.')
})

test('a press that waits on a yes takes none once the round is over', opts, () => {
	const asks = { outcome: 'needs-yes', text: 'It is not running.', at: 'x', by: 's', asks: ['resume'] }
	const at = phase => draw(whole('DM-7', phase), { relay: listing([request('DM-7', { phase, result: asks })]) }).relay
	assert.deepEqual([at('sent').yes, at('sent').no], [null, false])
	assert.deepEqual([typeof at('approved').yes, at('approved').no], ['string', true])
})

/** A round whose every part says something, its row's comment at a line. */
const full = (over = {}) => {
	const r = whole('DM-7', 'replies-ready', {
		rows: [{ ...whole('DM-7').rows[0], path: 'src/a.txt', line: 12, twin: 'T3' }], cherry_picks: [{ row: 'T1', onto_pr: PR, branch: 'b-7' }],
		batch: {
			threads: [
				{ id: 'B1', rev: 4, pr: PR, thread: 20214, rows: ['T1'], reply: 'Fixed.', edit: { text: 'Mine.', rev: 4 }, tasks: [], commits: [{ pr: PR, sha: 'abc', subject: 'Check' }], tests: null },
				{ id: 'B2', rev: 1, pr: PR, thread: null, rows: [], reply: 'Thanks.', edit: null, tasks: [], commits: [], tests: null },
			],
			resets: [{ id: 'R1', rev: 1, pr: PR, reviewer: 'alee', reason: null, expect_commit: 'abc', rows: ['T1'], struck: false }],
			tickets: [{ id: 'K1', rev: 1, thread: 'B2', action: 'file', project: 'DM', type: null, priority: null, summary: 'Later', description: null, key: null }],
			top_comment: { pr: PR, text: 'All answered.' },
		}, ...over,
	})
	return { ...r, view: view(r, { threads: [{ id: 'B1', edited: true, edit_stale: false }], earlier: [2, 1] }) }
}

test('a pull request says why the round does nothing on it, and its details', opts, () => {
	const drawn = over => draw(whole('DM-7', 'triage-ready', { prs: [{ ...whole('DM-7').prs[0], ...over }] })).prs[0]
	assert.deepEqual([drawn({}).stop, drawn({}).stop_warn, drawn({}).details], [null, false, ['hold in draft until the replies post', 'push bugfix/DM-7']])
	assert.deepEqual([drawn({ stop: 'conflicts' }).stop, drawn({ stop: 'conflicts' }).stop_warn], ['stopped: conflicts', true])
	assert.deepEqual([drawn({ stop: 'nothing owed' }).stop, drawn({ stop: 'nothing owed' }).stop_warn], ['nothing owed', false])
})

test('a row says its notes, what it is, where its comment is and what its reasoning explains', opts, () => {
	const [row] = draw(full(), { listedPrs: LISTED }).rows
	assert.deepEqual([row.said, row.kind, row.reasoning_title], [['your edit', 'also T3'], 'task', 'Fix reasoning'])
	assert.equal(row.location.text, 'src/a.txt:12')
	assert.ok(row.location.url.endsWith('/overview?commentId=20215'), row.location.url)
	const own = over => draw(full({ rows: [{ ...full().rows[0], ...over }] }), { listedPrs: LISTED }).rows[0]
	assert.equal(own({ task: null }).kind, 'comment')
	assert.ok(own({ task: null }).location.url.endsWith('/overview?commentId=20214'))
	assert.deepEqual(own({ gone: true }).location, { text: 'src/a.txt:12', url: null }, 'a deleted comment has no address')
	assert.deepEqual(draw(full()).rows[0].location, { text: 'src/a.txt:12', url: null }, 'none while no list holds the pull request')
	assert.deepEqual(draw(full(), { listedPrs: [...LISTED, ...LISTED] }).rows[0], row, 'held twice is held once')
	assert.equal(own({ path: undefined }).location.text, 'Open the comment')
	assert.equal(draw(full({ rows: [{ ...full().rows[0], path: undefined }] })).rows[0].location, null)
})

test('a reply says whose words post, what goes with it and whether a row leads to it', opts, () => {
	const drawn = draw(full())
	assert.deepEqual(drawn.replies.map(t => [t.whose, t.facts, t.led]), [['current', [`abc Check (${NAME})`], true], ['none', [], false]])
	for (const gone of ['tasks', 'commits', 'tests']) assert.equal(gone in drawn.replies[0], false, gone)
	assert.deepEqual([drawn.resets[0].line, drawn.tickets[0].line], [`alee's approval on ${NAME}`, `files a DM ticket: Later (on ${NAME})`])
	const twice = full()
	twice.batch.threads[1].rows = ['T1']
	assert.deepEqual(draw(twice).replies.map(t => t.led), [true, false], 'a row leads to the first that answers it')
})

test('a round says its ticket\'s address, the pull requests it leaves out and how many rounds came before', opts, () => {
	const other = PR.replace(/\d+$/, '8')
	const drawn = draw(full(), { keyPrs: [PR, other] })
	assert.ok(drawn.ticket_url.endsWith('/browse/DM-7'))
	assert.deepEqual([drawn.also, drawn.earlier_count, drawn.earlier], [[NAME.replace('#7', '#8')], 2, null])
	const named = full({ rows: [full().rows[0], { ...full().rows[0], id: 'T2', pr: other }] })
	assert.deepEqual(draw(named, { keyPrs: [other] }).also, [], 'one a row names is in the round')
	const byPr = PR.replaceAll('/', '-')
	assert.equal(draw({ ...full(), key: byPr }, {}, round(byPr, 'replies-ready')).ticket_url, null)
	assert.deepEqual([draw(whole('DM-7')).also, draw(whole('DM-7')).earlier_count], [[], 0])
})

/** What `drawn` holds in the page's words, for each part that needs its code. */
const worded = d => ({
	said: d.rows.map(x => x.said), location: d.rows.map(x => x.location), facts: d.replies.map(x => x.facts), whose: d.replies.map(x => x.whose), led: d.replies.map(x => x.led),
	resets: d.resets.map(x => x.line), tickets: d.tickets.map(x => x.line), top: d.top_comment,
})
const PLAIN = {
	said: [[]], location: [null], facts: [[], []], whose: ['current', 'none'], led: [true, false], resets: [`alee's approval on ${PR}`], tickets: [`files a DM ticket: Later (on ${PR})`],
	top: { id: '@top-comment', rev: 0, pr: PR, text: 'All answered.', own: 'All answered.', whose: 'none' },
}

test('what a round holds is drawn plain without the page\'s code, or when a call into it throws, which costs it no way out', opts, () => {
	const c = { listedPrs: LISTED, keyPrs: [PR, `${PR}0`] }
	const without = draw(full(), { ...c, roundRules: null, roundError: 'x' })
	assert.deepEqual([worded(without), without.ticket_url, without.also, without.problem], [PLAIN, null, [], null])
	assert.deepEqual([without.prs[0].details.length, without.rows[0].kind, without.rows[0].reasoning_title, without.earlier_count], [3, 'task', 'Fix reasoning', 2])
	for (const name of ['prName', 'threadFor', 'ticketUrl', 'roundCommentUrl']) {
		const drawn = draw(full(), { ...c, line: line(), roundRules: { ...roundRules, [name]: () => { throw new Error('no such field') } } })
		const { way, next, lines } = draw(full(), { ...c, line: line() })
		assert.deepEqual([drawn.way, drawn.next, plain(drawn)], [way, next, plain(without)], name)
		assert.deepEqual(drawn.lines, [...lines, { text: 'Some of this round could not be drawn: no such field', warn: true, dim: false, cut: false }], name)
	}
	assert.deepEqual(without.lines, unread('x'), 'with no code at all that is said once')
})

const past = (over = {}) => ({ ...full({ round: 2, phase: 'sent', updated_at: '2026-12-20T10:00:00Z', summary: 'Two points.', presses: { approve: { by: 'person', at: 'x' } }, report: { text: 'Done.' }, ...over }) })
const EMPTY = { prs: [], rows: [], replies: [], resets: [], tickets: [], top_comment: null, report: null }

test('an earlier round is drawn as the round is, and offers nothing', opts, () => {
	const ready = past({ phase: 'triage-ready' })
	assert.equal(draw(ready).rows[0].rulable, true)
	const drawn = drawPast(rules, roundRules, ready, { listedPrs: LISTED })
	const { prs, rows, replies, resets, tickets, top_comment, report } = draw(ready, { listedPrs: LISTED })
	assert.deepEqual(drawn, {
		round: 2, label: 'Round 2 · triage ready · 2026-12-20 · started from the pane', presses: 'approved in the pane', summary: 'Two points.', problem: null,
		prs, rows: rows.map(row => ({ ...row, rulable: false })), replies, resets, tickets, top_comment, report,
	})
	assert.deepEqual(drawn.report, { text: 'Done.', why_not: [] })
})

test('an earlier round that cannot be read or drawn says why, and holds nothing', opts, () => {
	const at = x => drawPast(rules, roundRules, x, { listedPrs: [] })
	assert.deepEqual(at({ round: 2, error: 'x' }), { round: 2, label: 'Round 2', presses: null, summary: null, problem: 'It could not be read: x', ...EMPTY })
	const bad = past()
	bad.rows[0].ask = 7
	assert.match(at(bad).problem, /T1's ask is 7/)
	assert.deepEqual({ ...at(bad), problem: null }, { round: 2, label: 'Round 2 · responded · 2026-12-20 · started from the pane', presses: 'approved in the pane', summary: null, problem: null, ...EMPTY })
	assert.match(at({ ...past(), view: undefined }).problem, /came with no view/)
	assert.match(at({ ...past(), notes: undefined }).problem, /^It could not be drawn: /)
})

test('an earlier round whose drawing throws says so and holds nothing, and the round itself keeps its state', opts, () => {
	const odd = past()
	odd.batch.threads[0].commits = [{ sha: 'abc', subject: 'x' }]
	const c = { listedPrs: LISTED }
	const alone = draw(full(), c)
	const drawn = draw(full(), { ...c, earlier: { round: 1, rounds: [odd, past({ round: 1 })] } })
	const { problem, ...rest } = drawn.earlier[0]
	assert.match(problem, /^It could not be drawn: ./)
	assert.deepEqual(rest, { round: 2, label: 'Round 2 · responded · 2026-12-20 · started from the pane', presses: null, summary: null, ...EMPTY })
	assert.equal(drawn.earlier[1].problem, null, 'the others are drawn')
	assert.deepEqual({ ...drawn, earlier: null }, alone)
})

test('an earlier round is drawn plain without the page\'s code, which the round itself says', opts, () => {
	const drawn = drawPast(rules, null, past(), { listedPrs: LISTED })
	assert.deepEqual([drawn.problem, worded(drawn)], [null, PLAIN])
})

test('the earlier rounds are drawn only under the round they were read for, newest first', opts, () => {
	const rounds = [past({ round: 1 }), { round: 3, error: 'x' }, past()]
	const at = round => draw(full({ round: 4 }), { earlier: { round, rounds } }).earlier
	assert.deepEqual(at(4).map(x => x.round), [3, 2, 1])
	assert.deepEqual(rounds.map(x => x.round), [1, 3, 2], 'what is held is left as it is')
	assert.deepEqual([at(3), draw(full()).earlier], [null, null])
})

test('whose words post, and which, are told without the page\'s code, or with it failing', opts, () => {
	const at = edit_stale => {
		const r = full()
		r.batch.top_comment = { pr: PR, text: 'All answered.', rev: 3, edit: { text: 'Thank you.', rev: 3 } }
		return { ...r, view: view(r, { threads: [{ id: 'B1', edited: true, edit_stale }], top_comment: { edited: true, edit_stale } }) }
	}
	const throws = () => { throw new Error('x') }
	for (const rulesOf of [null, { ...roundRules, wayOut: throws }, { ...roundRules, prName: throws }, roundRules]) {
		const said = stale => {
			const { replies: [reply], top_comment } = draw(at(stale), { roundRules: rulesOf })
			return [reply.whose, reply.edit_stale, top_comment.whose, top_comment.text, top_comment.own]
		}
		assert.deepEqual(said(false), ['current', false, 'current', 'Thank you.', 'All answered.'])
		assert.deepEqual(said(true), ['stale', true, 'stale', 'All answered.', 'All answered.'])
	}
	assert.deepEqual(draw(at(false)).rows[0].said, ['your edit', 'also T3'], 'and its row says so')
})

test('a call for the round\'s state that throws leaves what it holds drawn', opts, () => {
	const c = { listedPrs: LISTED, keyPrs: [PR, `${PR}0`] }
	const whole = draw(full(), c)
	for (const name of ['wayOut', 'stateLines']) {
		const drawn = draw(full(), { ...c, roundRules: { ...roundRules, [name]: () => { throw new Error('no such field') } } })
		assert.deepEqual([drawn.way, drawn.lines, plain(drawn)], [null, unread('no such field'), plain(whole)], name)
	}
	const both = draw(full(), { ...c, roundRules: { ...roundRules, wayOut: () => { throw new Error('a') }, prName: () => { throw new Error('b') } } })
	assert.deepEqual(both.lines.map(l => l.text), ["The round's state could not be read: a", 'Some of this round could not be drawn: b'])
})

test('a yes asked for on an earlier round is not asked on this one', opts, () => {
	const asks = { outcome: 'needs-yes', text: 'It is not running.', at: 'x', by: 's', asks: ['resume'] }
	const at = n => draw(whole('DM-7', 'approved', { round: 2 }), { relay: listing([request('DM-7', { round: n, result: asks })]) }).relay
	assert.deepEqual([at(1), typeof at(2).yes], [null, 'string'])
})

test('a row\'s notes go by what the store sees of it, and its reasoning by the session\'s own verdict', opts, () => {
	const r = full()
	r.view.rows = [{ id: 'T1', effective: 'refuted', overruled: true, ruling_stale: false, needs_verdict: true }]
	const [row] = draw(r).rows
	assert.deepEqual([row.said, row.reasoning_title], [['your edit', 'your ruling', 'needs a verdict', 'also T3'], 'Fix reasoning'])
})

test('an earlier round with no phase costs the round shown nothing, without the page\'s code either', opts, () => {
	for (const by of [roundRules, null]) {
		const [one] = draw(full(), { roundRules: by, earlier: { round: 1, rounds: [{ ...past(), phase: undefined }] } }).earlier
		assert.ok(one.label.startsWith('Round 2'), one.label)
	}
	const [one] = draw(full(), { roundRules: null, earlier: { round: 1, rounds: [{ ...past(), phase: undefined }] } }).earlier
	assert.deepEqual([one.label, /^It could not be drawn: /.test(one.problem)], ['Round 2', true])
})

test('what goes out with the replies is posted only where the page draws it, a row\'s own reply everywhere', opts, () => {
	const has = d => [d.replies.map(t => t.id), d.resets.length, d.tickets.length, d.top_comment !== null]
	const at = phase => ({ ...full(), phase, failure: { step: 'x', why: 'x', phase: 'sending', at: 'x' } })
	for (const phase of ['replies-ready', 'sending', 'sent', 'resolved', 'done', 'dropped']) {
		assert.deepEqual(has(draw(at(phase))), [['B1', 'B2'], 1, 1, true], phase)
	}
	for (const phase of ['failed', 'fixing', 'resolving']) {
		for (const by of [roundRules, null]) assert.deepEqual(has(draw(at(phase), { roundRules: by })), [['B1'], 0, 0, false], phase)
		assert.deepEqual(has(drawPast(rules, roundRules, at(phase), {})), [['B1'], 0, 0, false], `an earlier ${phase} one`)
	}
})

test('the error of a round that cannot be read names a file, never where it is', opts, () => {
	const said = {
		'C:\\Users\\Jo Doe\\.cache\\store\\rounds\\DM-7.1.json is not JSON: Expecting value': 'DM-7.1.json is not JSON: Expecting value',
		'round file is malformed: /home/jo/.cache/store/rounds/DM-7.1.json: a fix/refuted row': 'round file is malformed: DM-7.1.json: a fix/refuted row',
		'could not read C:/x/y/a.json: denied; run python "C:\\x\\tools\\tool.py" drop DM-7': 'could not read a.json: denied; run python "tool.py" drop DM-7',
		'\\\\host\\share\\a.json is gone, see fix/refuted': 'a.json is gone, see fix/refuted',
		"[Errno 2] No such file: 'C:\\\\x\\\\y\\\\a.json'": "[Errno 2] No such file: 'a.json'",
		'locked': 'locked', 'DM/x/7 is on https://example.com/a/b': 'DM/x/7 is on https://example.com/a/b',
		'Start one with /tool:hand-over take DM-7, on DM/x #7 at src/main/a.txt:4': 'Start one with /tool:hand-over take DM-7, on DM/x #7 at src/main/a.txt:4',
	}
	for (const [error, shown] of Object.entries(said)) {
		const c = { listed: round('DM-7', 'fixing'), relay: relay(), seen: {}, nowMs: NOW, merges: {}, respondOn: false, woken: {} }
		assert.equal(drawRound(rules, { error }, c).problem, shown)
		assert.equal(drawPast(rules, roundRules, { round: 2, error }, {}).problem, `It could not be read: ${shown}`)
	}
})

test('a relayed press says nothing of where its folder is, on its line and in the state', opts, () => {
	const text = 'next in WSL (/home/jo/work/next) would refuse the fixes in a background session.'
	const asks = { outcome: 'needs-yes', text, at: 'x', by: 's', asks: ['edits'], edits_cwd: '/home/jo/work/next' }
	for (const by of [roundRules, null]) {
		const drawn = draw(whole('DM-7', 'approved'), { roundRules: by, relay: listing([request('DM-7', { result: asks })]) })
		assert.match(drawn.relay.line, /^next in WSL \(next\) would refuse/)
		assert.equal(JSON.stringify(drawn).includes('/home/jo'), false)
		if (by !== null) assert.equal(drawn.lines[0].text, drawn.relay.line)
	}
	const failed = draw(whole('DM-7'), { roundRules: null, roundError: 'could not read C:\\work\\tools\\page.ts' })
	assert.equal(failed.lines[0].text, "The round's state could not be read: could not read page.ts")
})

test('an offer to resolve with no triage behind it has no press, and says where to resolve it', opts, () => {
	const LINE = { text: 'This is an offer to resolve with no triage behind it: resolve it at your desk.', warn: false, dim: false, cut: false }
	const at = (over = {}, offered = true) => {
		const r = whole('DM-7', 'sent', { mode: 'offer', rows: [], report: { text: 'x', resolve: { offered, label: 'x', prs: [], why_not: [] } }, report_rev: 2, ...over })
		r.view = view(r, { labels: { ...r.view.labels, resolve: 'RESOLVE: x' }, can_press: { ...r.view.can_press, resolve: { ok: true } } })
		return r
	}
	const ok = { merges: { 'DM-7#1#2': { ok: true } } }
	const drawn = draw(at(), { ...ok, line: line() })
	assert.deepEqual([drawn.press, drawn.title[0], drawn.lines.at(-1)], [null, 'resolve', LINE])
	assert.ok(drawn.lines.length > 1 && /^New feedback/.test(drawn.lines.at(-2).text), 'after the page\'s own')
	assert.deepEqual(draw(at(), { ...ok, roundRules: null }).lines.at(-1), LINE)
	const says = r => draw(r, ok).lines.some(l => l.text === LINE.text)
	assert.deepEqual([says(at({}, false)), says(at({ mode: 'pane' })), says(at({ phase: 'resolved' }))], [false, false, false])
	assert.equal(draw(at({ mode: 'pane' }), ok).press.which, 'resolve')
})

test('a path is cut wherever it stands, and what only looks like one is not', () => {
	const texts = {
		// A host by forward slashes, and a path straight after a colon.
		'gone: //host/share/jo/a.json': 'gone: a.json', 'cwd:/home/jo/work/next is gone': 'cwd:next is gone', 'at file:///home/jo/a.json': 'at file:a.json',
		// A server's own addresses, and web addresses with whatever they hold.
		'not found: /projects/X/repos/y/pull-requests/7': 'not found: /projects/X/repos/y/pull-requests/7', 'failed at "/rest/api/1.0/x": 404': 'failed at "/rest/api/1.0/x": 404',
		'see https://example.com:8443/a/b?at=/c/d/e, http://example.com//x/y': 'see https://example.com:8443/a/b?at=/c/d/e, http://example.com//x/y',
		'~/projects/x/a.json is gone': 'a.json is gone', '/home/jo/projects/x/a.json is gone': 'a.json is gone',
		// What follows a path is no part of it.
		'/home/jo/work/next is behind origin/next-gen': 'next is behind origin/next-gen', 'next (/home/jo/work/next) has fix/DM-7 checked out': 'next (next) has fix/DM-7 checked out',
		'Run /tool-name DM-7, then look at src/main/a.txt:4': 'Run /tool-name DM-7, then look at src/main/a.txt:4', 'fix / refuted / defer': 'fix / refuted / defer',
		// A folder's name with a space in it, where one can be told.
		'open "/mnt/c/Users/Jo Doe/a.json" failed': 'open "a.json" failed', "open '~/Jo Doe/x/a.json' failed": "open 'a.json' failed",
		'C:\\Users\\Jo Doe\\x\\a.json is gone': 'a.json is gone', '\\\\host\\my share\\x\\a.json is gone': 'a.json is gone',
	}
	for (const [text, cut] of Object.entries(texts)) assert.equal(withoutPaths(text), cut)
})
