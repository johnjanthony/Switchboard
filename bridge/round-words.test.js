import assert from 'node:assert/strict'
import { test } from 'node:test'

import { whole } from './fixtures.js'
import { pageOriginals } from './page-originals.js'
import { roundRules, skip } from './real-rules.js'
import {
	TOP_COMMENT, pastLabel, phaseWords, postedAs, prDetails, pressUnder, prStop, reasoningTitle, resetLine, rowLocation, rowSaid, threadFacts, ticketLine, titleParts,
} from './round-words.js'

const opts = { skip }
const seen = (r, over) => ({ ...r, view: { ...r.view, ...over } })
const asked = over => seen(whole('DM-7'), { open_questions: ['Q1'], ...over })
const row = id => ({ ...whole('DM-7').rows[0], id })
const cannot = (r, which, why) => ({ can_press: { ...r.view.can_press, [which]: { ok: false, why } } })

test('a phase is named as the page names it, and by its own name without the page\'s code', opts, () => {
	assert.equal(phaseWords(roundRules, 'sending'), 'responding')
	assert.equal(phaseWords(null, 'triage-ready'), 'triage ready')
	assert.equal(phaseWords({ phaseWords: () => { throw new Error('x') } }, 'replies-ready'), 'replies ready')
})

test('the title says the phase, the rows and the open questions', opts, () => {
	const r = { ...asked(), rows: [row('T1'), row('T2'), row('T3')] }
	assert.deepEqual(titleParts(roundRules, r, null), ['triage ready', '3 rows', '1 question'])
	assert.deepEqual(titleParts(roundRules, whole('DM-7'), null), ['triage ready', '1 row'])
	assert.deepEqual(titleParts(null, { ...whole('DM-7'), rows: [] }, null), ['triage ready'])
})

test('the title leads with the move of the list, and says a question there once', opts, () => {
	assert.deepEqual(titleParts(roundRules, whole('DM-7', 'sent'), 'can merge'), ['can merge', '1 row'])
	assert.deepEqual(titleParts(roundRules, asked({ open_questions: ['Q1', 'Q2'] }), 'question for you'), ['2 questions', '1 row'])
	assert.deepEqual(titleParts(roundRules, whole('DM-7'), 'question for you'), ['question for you', '1 row'], 'none is open any more')
})

test('an offer to resolve is titled by what it offers', opts, () => {
	assert.deepEqual(titleParts(roundRules, whole('DM-7', 'sent', { mode: 'offer', rows: [] }), null), ['resolve'])
	assert.deepEqual(titleParts(roundRules, whole('DM-7', 'sent', { rows: [] }), null), ['responded'])
})

test('a press says what it grants, and an approval that it sends the replies too', () => {
	const r = whole('DM-7')
	assert.deepEqual(pressUnder(r, 'approve', false), [{ text: '1 fix, pushes 1 branch', warn: false }])
	assert.deepEqual(pressUnder(r, 'approve', true), [{ text: '1 fix, pushes 1 branch, sends the replies', warn: false }])
	const bare = label => seen(r, { labels: { ...r.view.labels, approve: label } })
	assert.deepEqual(pressUnder(bare(null), 'approve', true), [{ text: 'sends the replies', warn: false }])
	assert.deepEqual(pressUnder(bare('APPROVED'), 'approve', false), [])
	const sent = seen(whole('DM-7', 'sent'), { labels: { approve: null, send: null, resolve: 'RESOLVE: merges 1 PR' }, can_press: { ...r.view.can_press, resolve: { ok: true } } })
	assert.deepEqual(pressUnder(sent, 'resolve', true), [{ text: 'merges 1 PR', warn: false }])
})

test('a press that waits on questions says how many to answer, and not the refusal that is one of them', () => {
	const r = asked()
	const held = open => seen(r, { open_questions: open, ...cannot(r, 'approve', 'question Q1 is open') })
	assert.deepEqual(pressUnder(held(['Q1']), 'approve', false).slice(1), [{ text: 'answer 1 question first', warn: true }])
	assert.deepEqual(pressUnder(held(['Q1', 'Q2']), 'approve', false).slice(1), [{ text: 'answer 2 questions first', warn: true }])
	assert.deepEqual(pressUnder(r, 'approve', false), [{ text: '1 fix, pushes 1 branch', warn: false }], 'it may be made with one open')
})

test('a press refused for another reason says it, beside the questions', () => {
	const r = whole('DM-7')
	const held = { text: 'T1 needs a verdict', warn: true }
	assert.deepEqual(pressUnder(seen(r, cannot(r, 'approve', 'T1 needs a verdict')), 'approve', false).slice(1), [held])
	assert.deepEqual(pressUnder(asked(cannot(r, 'approve', 'T1 needs a verdict')), 'approve', false).slice(1), [{ text: 'answer 1 question first', warn: true }, held])
})

test('replies the approval covered say why they wait all the same, once', () => {
	const ready = over => {
		const r = whole('DM-7', 'replies-ready', { presses: { approve: { by: 'person', at: 'x', covers_send: true } } })
		return seen(r, { auto_sendable: false, auto_send_reasons: ['a thread changed'], can_press: { ...r.view.can_press, send: { ok: true } }, ...over })
	}
	assert.deepEqual(pressUnder(ready(), 'send', true), [{ text: 'Respond left this for you: a thread changed', warn: true }])
	assert.deepEqual(pressUnder(ready(), 'send', false), [{ text: 'Waits for your press: a thread changed', warn: true }])
	const refused = ready({ can_press: { ...ready().view.can_press, send: { ok: false, why: 'a thread changed' } } })
	assert.deepEqual(pressUnder(refused, 'send', true), [{ text: 'Respond left this for you: a thread changed', warn: true }])
	const both = ready({ can_press: { ...ready().view.can_press, send: { ok: false, why: 'the batch is stale' } } })
	assert.deepEqual(pressUnder(both, 'send', true), [{ text: 'Respond left this for you: a thread changed; the batch is stale', warn: true }])
	const onlyAsks = ready({ open_questions: ['Q1'], auto_send_reasons: ['question Q1 is open'], can_press: { ...ready().view.can_press, send: { ok: false, why: 'question Q1 is open' } } })
	assert.deepEqual(pressUnder(onlyAsks, 'send', true), [{ text: 'answer 1 question first', warn: true }])
	assert.deepEqual(pressUnder({ ...ready(), presses: {} }, 'send', true), [], 'the approval did not cover them')
	assert.deepEqual(pressUnder(ready({ auto_send_reasons: undefined }), 'send', true), [], 'a store that gives no reasons')
	assert.deepEqual(pressUnder(ready({ auto_sendable: true }), 'send', true), [], 'they go by themselves')
})

const page = await pageOriginals([
	'titleState', 'leftWhy', 'drawGrants', 'stopOf', 'detailLines', 'rowExtras', 'replyNote', 'locationOf', 'threadFacts', 'ticketAnswers', 'drawBatch', 'drawPastRound',
	'REASONING_TITLES', 'VERDICTS', 'WARN_GLYPH', 'postedOf',
])
/** Every combination of one value from each list of `lists`. */
const each = lists => lists.reduce((all, list) => all.flatMap(so => list.map(one => [...so, one])), [[]])
const PHASES = ['requested', 'triaging', 'triage-ready', 'approved', 'fixing', 'replies-ready', 'sending', 'sent', 'resolving', 'resolved', 'failed', 'chat', 'done', 'dropped', 'not-known-yet']

test('the title is the page\'s own, whatever the round', opts, () => {
	const rounds = each([PHASES, ['pane', 'offer'], [[], ['T1'], ['T1', 'T2']], [[], ['Q1'], ['Q1', 'Q2']], [null, 'question · 2', 'can merge']])
	for (const [phase, mode, ids, open, move] of rounds) {
		const r = seen(whole('DM-7', phase, { mode, rows: ids.map(row) }), { open_questions: open })
		assert.deepEqual(titleParts(roundRules, r, move), page.titleState(r, move), JSON.stringify([phase, mode, ids, open, move]))
	}
})

test('the lines under a press are the page\'s own, whatever the round', opts, () => {
	/** The lines of what the page draws under a press, on a surface wide enough to break none. */
	const linesOf = box => (box === null ? [] : box.children.filter(c => c !== null).map(c => ({ text: c.children.map(t => t.children.join('')).join(' '), warn: c.children[0].props.color !== undefined })))
	const checks = [{ ok: true }, { ok: true, why: null }, { ok: false }, ...['question Q1 is open', 'a thread changed', 'the batch is stale'].map(why => ({ ok: false, why }))]
	const presses = [{}, { approve: { by: 'person', at: 'x', covers_send: false } }, { approve: { by: 'person', at: 'x', covers_send: true } }]
	const reasons = [[], ['a thread changed'], ['question Q1 is open'], ['question Q1 is open', 'a thread changed', 'a row moved']]
	let said = 0
	for (const [which, phase, prefix] of [['approve', 'triage-ready', 'APPROVED'], ['send', 'replies-ready', 'SEND'], ['resolve', 'sent', 'RESOLVE']]) {
		const rounds = each([[null, prefix, `${prefix}: 2 fixes, 1 push back`], checks, presses, reasons, [true, false], [[], ['Q1'], ['Q1', 'Q2']], [true, false]])
		for (const [label, check, made, auto_send_reasons, auto_sendable, open_questions, respondOn] of rounds) {
			const r = whole('DM-7', phase, { presses: made })
			const at = seen(r, { labels: { ...r.view.labels, [which]: label }, can_press: { ...r.view.can_press, [which]: check }, auto_send_reasons, auto_sendable, open_questions })
			const given = { approve: { respondOn }, send: { left: page.leftWhy(at, null), respondOn }, resolve: {} }[which]
			const lines = linesOf(page.drawGrants({ Box: 'Box', Text: 'Text' }, at, which, 'terminal', 10_000, given))
			assert.deepEqual(pressUnder(at, which, respondOn), lines, JSON.stringify([which, label, check, made, auto_send_reasons, auto_sendable, open_questions, respondOn]))
			said += lines.length
		}
	}
	assert.ok(said > 1000, 'the page drew lines to compare')
})

const PR = whole('DM-7').prs[0].pr
/** A pull request of the same repository, and its name as the page says it. */
const other = PR.replace(/\d+$/, '8')
const named = pr => pr.replace(/\/(\d+)$/, ' #$1')
const withPr = over => whole('DM-7', 'triage-ready', { prs: [{ ...whole('DM-7').prs[0], ...over }] })

test('why a round does nothing on a pull request is a warning, unless nothing is owed there', () => {
	assert.deepEqual(prStop(withPr({ stop: 'conflicts' }), PR), { text: 'stopped: conflicts', warn: true })
	assert.deepEqual(prStop(withPr({ stop: 'nothing owed since the last round' }), PR), { text: 'nothing owed since the last round', warn: false })
	assert.deepEqual([prStop(withPr({}), PR), prStop(withPr({ stop: 'x' }), other)], [null, null])
})

test('a pull request says its hold, what is pushed to it and what is picked onto it', () => {
	const picks = { cherry_picks: [{ row: 'T1', onto_pr: other, branch: 'b-8' }, { row: 'T2', onto_pr: PR, branch: 'b-7' }] }
	assert.deepEqual(prDetails({ ...withPr({}), ...picks }, PR), ['hold in draft until the replies post', 'push bugfix/DM-7', 'cherry-pick T2 onto b-7'], 'the hold first')
	assert.equal(prDetails(withPr({ hold_struck: true }), PR)[0], 'hold in draft until the replies post (struck)')
	assert.deepEqual(prDetails(withPr({ stop: 'conflicts' }), PR), ['push bugfix/DM-7'], 'a stopped one is not held')
	assert.deepEqual(prDetails({ ...withPr({ hold: false }), pushes: [], cherry_picks: undefined }, PR), [])
})

/** What is said of a row changed by `over`, seen by the store as `view`, in a round changed by `at`. */
const said = (over, view = {}, at = {}) => {
	const one = { ...row('T1'), ...over }
	const r = whole('DM-7', at.phase ?? 'triage-ready', { rows: [one], ...at })
	return rowSaid(r, one, { id: 'T1', effective: one.verdict, overruled: false, ruling_stale: false, needs_verdict: false, ...view }, roundRules)
}
const thread = (over = {}) => ({ id: 'B1', rev: 4, pr: PR, thread: 1, rows: ['T1'], reply: 'Fixed.', edit: null, tasks: [], commits: [], tests: null, ...over })
const batch = (...threads) => ({ threads, resets: [], tickets: [], top_comment: null })

test('a row says what posts on it while the replies wait', opts, () => {
	const waits = (...threads) => said({}, {}, { phase: 'replies-ready', batch: batch(...threads) })
	assert.deepEqual([waits(thread()), waits(), waits(thread({ rows: ['T2'] }))], [['reply'], ['no reply'], ['no reply']])
	const edited = whole('DM-7', 'replies-ready', { batch: batch(thread({ edit: { text: 'Mine.', rev: 4 } })) })
	const seenAs = edit_stale => seen(edited, { threads: [{ id: 'B1', edited: true, edit_stale }] })
	assert.deepEqual([false, true].map(stale => rowSaid(seenAs(stale), edited.rows[0], undefined, roundRules)), [['your edit'], ['reply']])
	assert.deepEqual(said({}, {}, { phase: 'sent', batch: batch(thread()) }), [])
})

test('a row says what is particular to it, in the page\'s order', opts, () => {
	assert.deepEqual(said({}), [])
	assert.deepEqual(said({}, { overruled: true, effective: 'refuted' }), ['your ruling'])
	assert.deepEqual(said({}, { ruling_stale: true }), ['stale'])
	assert.deepEqual(said({}, { needs_verdict: true }, { phase: 'replies-ready' }), ['needs a verdict'])
	assert.deepEqual([said({}, { needs_verdict: true }), said({ gone: true }, { needs_verdict: true }, { phase: 'replies-ready' })], [[], ['gone']])
	assert.deepEqual(said({ verdict: 'defer', defer: { ticket: 'DM-9', project: 'DM' } }), ['DM-9'])
	assert.deepEqual(said({ verdict: 'defer', defer: { ticket: null, project: 'DM', priority: 'Minor' } }), ['new in DM · Minor'])
	assert.deepEqual(said({ verdict: 'defer', defer: { ticket: null, project: 'DM' } }), ['new in DM · default'])
	assert.deepEqual(said({ defer: { ticket: 'DM-9', project: 'DM' } }), [], 'it is not deferred any more')
	assert.deepEqual([said({ rereview: 'likely' }), said({ rereview: 'after-fix' })], [['re-review'], ['re-review TBD']])
	assert.deepEqual([said({ bot: true, verdict: 'refuted' }), said({ bot: true }), said({ bot: true, verdict: 'no-reply' })], [['left open for the bot'], [], []])
	assert.deepEqual(said({ twin: 'T3', gone: true }), ['also T3', 'gone'])
	assert.deepEqual(said({ bot: true, verdict: 'later' }), ['verdict: later'])
	assert.deepEqual(rowSaid(whole('DM-7'), { ...row('T1'), gone: true }, undefined, null), [], 'nothing without the page\'s code')
})

test('a row says where its comment is', () => {
	const at = over => rowLocation({ ...row('T1'), ...over })
	assert.deepEqual([at({ path: 'src/a.txt', line: 12 }), at({ path: 'src/a.txt', line: 12, orphaned: true })], ['src/a.txt:12', 'src/a.txt:12 (line changed since)'])
	assert.deepEqual([at({ path: 'src/a.txt', line: null }), at({ path: null }), at({})], ['src/a.txt (whole file)', 'Comment on the whole PR', null])
})

test('a reply says what goes with it, a line each', opts, () => {
	const full = thread({ tasks: [{ task: 5, action: 'resolve' }, { task: 6, action: 'leave-open' }], commits: [{ pr: PR, sha: 'abc', subject: 'Check' }], tests: '12 pass' })
	assert.deepEqual(threadFacts(full, roundRules), ['resolves task 5', 'leaves task 6 open', `abc Check (${named(PR)})`, 'Tests: 12 pass'])
	assert.deepEqual([threadFacts(thread({ tests: '' }), roundRules), threadFacts(thread({ tasks: undefined, commits: undefined }), roundRules), threadFacts(full, null)], [[], [], []])
})

test('an approval to clear and a ticket say what is done with them', opts, () => {
	const reset = over => resetLine({ id: 'R1', pr: PR, reviewer: 'alee', reason: 'a fix since', struck: false, ...over }, roundRules)
	assert.equal(reset({}), `alee's approval on ${named(PR)} - a fix since`)
	assert.deepEqual([reset({ reason: null }), reset({ reason: '', struck: true })], [`alee's approval on ${named(PR)}`, `alee's approval on ${named(PR)} (kept)`])
	assert.equal(resetLine({ pr: PR, reviewer: 'alee' }, null), `alee's approval on ${PR}`)
	const r = whole('DM-7', 'replies-ready', { batch: batch(thread({ rows: ['T1', 'T9'] }), thread({ id: 'B2', rows: [] })) })
	const ticket = (over, rules = roundRules) => ticketLine(r, { id: 'K1', thread: null, action: 'file', project: 'DM', type: 'Task', priority: 'Minor', summary: 'Later', key: null, ...over }, rules)
	assert.equal(ticket({}), 'files a DM ticket (Task, Minor): Later')
	assert.equal(ticket({ project: null, type: null, priority: null, summary: null }), 'files a ticket: ')
	assert.equal(ticket({ thread: 'B1' }), 'files a DM ticket (Task, Minor): Later (answers T1)')
	assert.deepEqual([ticket({ thread: 'B2' }), ticket({ thread: 'B2' }, null)].map(l => l.slice(l.indexOf(' (on'))), [` (on ${named(PR)})`, ` (on ${PR})`])
	assert.equal(ticket({ thread: 'gone' }), 'files a DM ticket (Task, Minor): Later')
	assert.deepEqual([ticket({ action: 'label', key: 'DM-9' }), ticket({ action: 'label' }), ticket({ action: 'label', summary: null })], ['labels DM-9', 'labels Later', 'labels K1'])
})

test('a row\'s reasoning is titled by the verdict it explains', () => {
	const titles = ['fix', 'refuted', 'push-back', 'defer', 'ask', 'no-reply', 'later'].map(reasoningTitle)
	assert.deepEqual(titles, ['Fix reasoning', 'Refuted reasoning', 'Push back reasoning', 'Deferred reasoning', 'Ask reasoning', 'No reply reasoning', 'Reasoning'])
})

test('an earlier round is named by its number, phase, day and start', opts, () => {
	const past = over => pastLabel(roundRules, whole('DM-7', 'sent', { round: 2, updated_at: '2026-12-28T10:00:00Z', ...over }))
	assert.equal(past({}), 'Round 2 · responded · 2026-12-28 · started from the pane')
	assert.deepEqual([past({ mode: 'chat' }), past({ mode: 'offer' })].map(l => l.split(' · ')[3]), ['started in chat', 'offered with no triage'])
	assert.equal(past({ mode: 'later', updated_at: undefined }), 'Round 2 · responded')
	assert.equal(pastLabel(roundRules, { round: 2, error: 'x' }), 'Round 2')
})

/** The text of the drawn box keyed `key` in `drawn`, or null. */
function textAt(drawn, key) {
	const text = n => (n == null || typeof n === 'boolean' ? '' : Array.isArray(n) ? n.map(text).join('') : typeof n === 'object' ? text(n.children) : String(n))
	const find = n => (n == null || typeof n !== 'object' ? null : Array.isArray(n) ? n.reduce((at, one) => at ?? find(one), null) : n.props.key === key ? n : find(n.children))
	const at = find(drawn)
	return at === null ? null : text(at)
}
const els = { Box: 'Box', Text: 'Text', Button: 'Button', Markdown: 'Markdown' }
const VERDICTS = [...(page?.VERDICTS ?? []), 'later']

test('what is said of a pull request is the page\'s own', opts, () => {
	for (const [stop, hold, hold_struck, picks] of each([[null, undefined, 'conflicts', 'nothing owed', 'nothing owed here', 'nothing owedx'], [true, false], [true, false], [0, 1, 2]])) {
		const r = { ...withPr({ stop, hold, hold_struck }), cherry_picks: [{ row: 'T1', onto_pr: PR, branch: 'b' }, { row: 'T2', onto_pr: other, branch: 'c' }].slice(0, picks) }
		for (const pr of [PR, other]) {
			assert.deepEqual(prStop(r, pr), page.stopOf(r, pr))
			assert.deepEqual(prDetails(r, pr), page.detailLines(r, pr))
		}
	}
})

test('what is said of a row is the page\'s own, but for its warning mark', opts, () => {
	const views = each([[true, false], [true, false], [true, false], [undefined, ...VERDICTS]]).map(([overruled, ruling_stale, needs_verdict, effective]) => ({ overruled, ruling_stale, needs_verdict, effective }))
	const defers = [null, { ticket: 'DM-9', project: 'DM' }, { ticket: null, project: 'DM' }, { ticket: null, project: 'DM', priority: 'Minor' }]
	const rows = each([VERDICTS, [true, false], [true, false], ['likely', 'after-fix', 'later', null], [null, 'T3'], defers])
	const replies = [null, batch(), batch(thread()), batch(thread({ edit: { text: 'x', rev: 1 } }))]
	let marks = 0
	rows.forEach(([verdict, bot, gone, rereview, twin, defer], i) => {
		const one = { ...row('T1'), verdict, bot, gone, rereview, twin, defer }
		// Every row under some of the views, and each view under some of the rows: all of both would be half a million.
		for (let n = i % 5; n < views.length; n += 5) {
			for (const phase of ['triage-ready', 'replies-ready', 'sent']) {
				const view = { id: 'T1', ...views[n], effective: views[n].effective ?? verdict }
				const r = seen(whole('DM-7', phase, { rows: [one], batch: replies[(i + n) % 4] }), { rows: [view], threads: [{ id: 'B1', edited: true, edit_stale: n % 2 === 0 }] })
				const theirs = page.rowExtras(r, one, view)
				marks += theirs.filter(t => t.startsWith(page.WARN_GLYPH)).length
				assert.deepEqual(rowSaid(r, one, view, roundRules), theirs.map(t => t.replace(`${page.WARN_GLYPH} `, '')), JSON.stringify([phase, one, view]))
				assert.equal(page.replyNote(r, one), phase === 'replies-ready' && r.batch !== null ? theirs[0] : null)
			}
		}
	})
	assert.ok(marks > 1000, 'the mark that is left out is still the page\'s')
})

test('where a comment is, what goes with a reply and how a reasoning is titled are the page\'s own', opts, () => {
	for (const [path, at, orphaned] of each([[undefined, null, 'src/a.txt'], [undefined, null, 0, 12], [undefined, null, true, false]])) {
		const one = { ...row('T1'), path, line: at, orphaned }
		const theirs = page.locationOf(one)
		assert.equal(rowLocation(one), theirs === null ? null : theirs.place + theirs.after)
	}
	const tasks = [undefined, [], [{ task: 5, action: 'resolve' }, { task: 6, action: 'leave-open' }, { task: 7, action: 'later' }]]
	for (const [t, commits, tests] of each([tasks, [undefined, [{ pr: PR, sha: 'abc', subject: 'Check' }]], [undefined, null, '', '12 pass']])) {
		const one = thread({ tasks: t, commits, tests })
		assert.deepEqual(threadFacts(one, roundRules), page.threadFacts(one))
	}
	assert.deepEqual(Object.keys(page.REASONING_TITLES).sort(), [...page.VERDICTS].sort())
	for (const verdict of page.VERDICTS) assert.equal(reasoningTitle(verdict), page.REASONING_TITLES[verdict])
})

test('the lines of the approvals to clear and of the tickets are the page\'s own', opts, () => {
	const resets = each([[undefined, null, '', 'a fix since'], [true, false]]).map(([reason, struck], i) => ({ id: `R${i}`, rev: 1, pr: PR, reviewer: 'alee', reason, struck }))
	const tickets = each([['file', 'label'], [null, 'DM'], [undefined, 'Task'], [null, 'Minor'], [null, 'Later'], [null, 'DM-9'], [null, 'B1', 'B2', 'B3', 'gone']])
		.map(([action, project, type, priority, summary, key, on], i) => ({ id: `K${i}`, action, project, type, priority, summary, key, thread: on }))
	const threads = [thread(), thread({ id: 'B2', rows: ['T9'], pr: other }), thread({ id: 'B3', rows: ['T1', 'T9', 'T2'] })]
	const r = whole('DM-7', 'sent', { rows: [row('T1'), row('T2')], batch: { threads, resets, tickets, top_comment: null } })
	const drawn = page.drawBatch(els, r, { surface: 'terminal', actions: {} }, true)
	for (const x of resets) assert.equal(resetLine(x, roundRules), textAt(drawn, `triage-reset-text-${x.id}`))
	for (const x of tickets) {
		assert.equal(ticketLine(r, x, roundRules), textAt(drawn, `triage-ticket-${x.id}`))
		assert.ok(ticketLine(r, x, roundRules).endsWith(page.ticketAnswers(r, x.thread)))
	}
})

test('an earlier round\'s label is the page\'s own', opts, () => {
	const shown = { surface: 'terminal', actions: {}, triage: {}, ui: { triageExpandedPrs: [], triageFocused: null, triageLegend: null } }
	for (const [phase, mode, updated_at] of each([PHASES, ['pane', 'chat', 'offer', 'later', undefined], [undefined, '', '2026-12-28T10:00:00Z']])) {
		const x = whole('DM-7', phase, { round: 2, mode, updated_at, rows: [], prs: [] })
		assert.equal(pastLabel(roundRules, x), textAt(page.drawPastRound(els, x, shown, 100), '@2/triage-earlier-label'))
	}
})

test('whose words post, and which, are the page\'s own answer', opts, () => {
	const views = [undefined, null, { edited: false, edit_stale: false }, { edited: true, edit_stale: false }, { edited: true, edit_stale: true }, { edited: true }]
	for (const [edit, view, rev] of each([[undefined, null, { text: 'Mine.', rev: 4 }], views, [undefined, 4]])) {
		const top_comment = { pr: PR, text: 'All answered.', rev, edit }
		const r = seen(whole('DM-7', 'replies-ready', { batch: { ...batch(thread({ edit })), top_comment } }), { top_comment: view, threads: view == null ? [] : [{ id: 'B1', ...view }] })
		for (const id of ['B1', TOP_COMMENT]) {
			const { rev: theirRev, own, text, edited } = page.postedOf(r, id)
			assert.deepEqual(postedAs(r, id), { rev: theirRev, own, text, whose: edited }, JSON.stringify([id, edit, view, rev]))
		}
	}
	assert.deepEqual([postedAs(whole('DM-7'), TOP_COMMENT), postedAs(whole('DM-7'), 'B1')], [null, null])
})

test('a function the page no longer has is named, not left out', opts, async () => {
	await assert.rejects(pageOriginals(['stopOf', 'noSuchFunction']), /noSuchFunction/)
})
