import assert from 'node:assert/strict'
import { test } from 'node:test'

import { whole } from './fixtures.js'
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
