import assert from 'node:assert/strict'
import { test } from 'node:test'

import { roundEvents } from './events.js'
import { NOW, relay, request, round, whole } from './fixtures.js'
import { rules, skip } from './real-rules.js'
import { drawRound } from './rounds.js'

const opts = { skip }
const RESOLVE = { offered: true, label: 'merges', prs: [{ pr: 'DM/rpdmx/7', target: 'next-gen' }], why_not: [] }

/** What is announced of `answers` (whole rounds), heard before as `heard`. */
function look(answers, heard = [], over = {}) {
	const { requests = [], made = [], approved = {}, merges = {} } = over
	const listing = { ...relay(), requests }
	const read = Object.fromEntries(answers.map(a => [a.key, 'error' in a ? { error: a.error } : { round: a }]))
	const drawn = Object.fromEntries(answers.map(a => [a.key, drawRound(rules, read[a.key],
		{ listed: round(a.key, a.phase ?? 'fixing'), relay: listing, seen: {}, nowMs: NOW, merges, respondOn: false, woken: {} })]))
	return roundEvents(rules, { drawn, read, relay: listing, seen: {}, made, approved, nowMs: NOW }, heard)
}
const seen = (answer, over) => ({ ...answer, view: { ...answer.view, ...over } })
const batch = { threads: [], resets: [], tickets: [], top_comment: null }

test('a ready triage', opts, () => {
	assert.deepEqual(look([whole('DM-7')]).events, [{ id: 'triage:DM-7#1', key: 'DM-7', text: 'DM-7: the triage is ready' }])
})

test('each open question, once, and not the triage again when Approve is there as soon as they are answered', opts, () => {
	const asked = seen(whole('DM-7'), { open_questions: ['Q1', 'Q2'] })
	const first = look([asked])
	assert.deepEqual(first.events.map(e => e.id), ['question:DM-7#1#Q1', 'question:DM-7#1#Q2'])
	assert.equal(first.events[0].text, 'DM-7: a question about the triage')
	assert.deepEqual(look([whole('DM-7')], first.heard).events, [])
})

test('replies that wait for a press, again when the session writes others', opts, () => {
	const ready = at => whole('DM-7', 'replies-ready', { batch, batch_at: at })
	const first = look([ready('t1')])
	assert.deepEqual(first.events, [{ id: 'send:DM-7#1#t1', key: 'DM-7', text: 'DM-7: the replies wait for you to respond' }])
	assert.deepEqual(look([ready('t2')], first.heard).events.map(e => e.id), ['send:DM-7#1#t2'])
})

test('replies that go by themselves are not announced, until they are left for the person', opts, () => {
	const ready = whole('DM-7', 'replies-ready', { batch, batch_at: 't1' })
	const looking = look([ready], [], { approved: { 'DM-7#1': { left: null } } })
	assert.deepEqual([looking.events, looking.heard], [[], []])
	assert.equal(look([ready], looking.heard, { approved: { 'DM-7#1': { left: 't1' } } }).events.length, 1)
})

const sent = whole('DM-7', 'sent', { report: { text: 'x', resolve: RESOLVE }, report_rev: 2 })
const offers = seen(sent, { labels: { ...sent.view.labels, resolve: 'RESOLVE: merges' }, can_press: { ...sent.view.can_press, resolve: { ok: true } } })

test('a round that can be resolved, only once its merge check passed, and once though the check fails for a while', opts, () => {
	assert.deepEqual(look([offers]).events, [])
	const ok = { 'DM-7#1#2': { ok: true } }
	const first = look([offers], [], { merges: ok })
	assert.deepEqual(first.events, [{ id: 'resolve:DM-7#1#2', key: 'DM-7', text: 'DM-7: ready to resolve' }])
	const down = look([offers], first.heard, { merges: { 'DM-7#1#2': { ok: false, why: 'timed out' } } })
	assert.deepEqual(look([offers], down.heard, { merges: ok }).events, [])
})

test('a failed round, again when it fails again', opts, () => {
	const failed = at => whole('DM-7', 'failed', { failure: { step: 'push', why: 'rejected', phase: 'fixing', at } })
	const first = look([failed('t1')])
	assert.deepEqual(first.events, [{ id: 'failed:DM-7#1#t1', key: 'DM-7', text: 'DM-7: the round failed: push' }])
	assert.equal(look([failed('t2')], first.heard).events.length, 1)
})

test('our own press that was refused or needs a yes, not one made in a pane', opts, () => {
	const result = (outcome, text, more = {}) => ({ outcome, text, at: 'x', by: 's', ...more })
	const at = (req, made) => look([whole('DM-7', 'approved')], [], { requests: [req], made }).events
	const refused = request('DM-7', { result: result('refused', 'Nobody could take it.') })
	assert.deepEqual(at(refused, [{ key: 'DM-7', id: 'req-1' }]), [{ id: 'relay:req-1#refused', key: 'DM-7', text: 'DM-7: Nobody could take it.' }])
	const yes = request('DM-7', { result: result('needs-yes', 'x is not running in WSL.', { asks: ['resume'] }) })
	assert.match(at(yes, [{ key: 'DM-7', id: 'req-1' }])[0].text, /^DM-7: x is not running in WSL\. Run it in the background\?/)
	assert.deepEqual(at(refused, []), [])
	assert.deepEqual(at(request('DM-7', { result: result('delivered', 'Told.') }), [{ key: 'DM-7', id: 'req-1' }]), [])
})

test('the first run announces nothing and hears everything', opts, () => {
	const first = look([whole('DM-7')], null)
	assert.deepEqual([first.events, first.heard], [[], ['triage:DM-7#1']])
	assert.deepEqual(look([whole('DM-7')], first.heard).events, [])
})

test('a round that is gone leaves nothing behind, one that could not be read keeps what was heard', opts, () => {
	const heard = ['triage:DM-7#1', 'triage:DM-8#1', 'relay:gone#refused']
	assert.deepEqual(look([whole('DM-7')], heard).heard, ['triage:DM-7#1'])
	const unread = look([{ key: 'DM-7', error: 'locked' }], heard)
	assert.deepEqual([unread.events, unread.heard], [[], ['triage:DM-7#1']])
})

test('a triage whose answers the session still had to apply is ready once it has', opts, () => {
	const asked = look([seen(whole('DM-7'), { open_questions: ['Q1'] })])
	const held = whole('DM-7')
	const applying = look([seen(held, { can_press: { ...held.view.can_press, approve: { ok: false, why: 'T1: your answer is not applied yet' } } })], asked.heard)
	assert.deepEqual(applying.events, [])
	const ready = look([whole('DM-7')], applying.heard)
	assert.deepEqual(ready.events.map(e => e.id), ['triage:DM-7#1'])
	assert.deepEqual(look([whole('DM-7')], ready.heard).events, [])
})

test('an offer to resolve is not announced as one to resolve here', opts, () => {
	const ok = { 'DM-7#1#2': { ok: true } }
	assert.deepEqual(look([{ ...offers, mode: 'offer' }], [], { merges: ok }).events, [])
})

test('what became of a press is announced without where on this machine it was', opts, () => {
	const req = request('DM-7', { result: { outcome: 'refused', text: 'next in WSL (/home/jo/work/next) would refuse the fixes.', at: 'x', by: 's' } })
	const [event] = look([whole('DM-7', 'approved')], [], { requests: [req], made: [{ key: 'DM-7', id: 'req-1' }] }).events
	assert.equal(event.text, 'DM-7: next in WSL (next) would refuse the fixes.')
})
