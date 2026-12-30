import assert from 'node:assert/strict'
import { test } from 'node:test'

import { whole } from './fixtures.js'
import { pageOriginals } from './page-originals.js'
import { roundRules, skip } from './real-rules.js'
import { phaseWords, pressUnder, titleParts } from './round-words.js'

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

const page = await pageOriginals(['titleState', 'leftWhy', 'drawGrants'])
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
