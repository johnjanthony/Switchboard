import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createAutoFiles } from './auto-files.js'
import { changeAuto } from './auto-write.js'
import { NOW } from './fixtures.js'
import { autoRules, skip } from './real-rules.js'

const opts = { skip }
const start = {
	version: 1, level: 'off', cushions: { five_hour: 0, seven_day: 5 }, runner: null, stopped: null, triage: false, replies: false,
	triageLimits: { cushions: { five_hour: -5, seven_day: -5 } }, roundsStopped: null, pace: true,
}
const runner = { claudeSession: 'pane-1', beatAt: NOW - 60_000 }
const stop = { at: NOW - 1000, why: 'a review failed' }

/** A settings file of its own, changed by `command`; `meanwhile(n)` runs during the nth wait, as a pane writing then would. */
async function world(settings = start, meanwhile = async () => {}) {
	const store = join(await mkdtemp(join(tmpdir(), 'pr-auto-')), 'findings-store')
	const path = `${store}-auto.json`
	if (settings !== null) await writeFile(path, typeof settings === 'string' ? settings : JSON.stringify(settings))
	const w = {
		path, store, waits: [], read: async () => JSON.parse(await readFile(path, 'utf8')),
		put: over => writeFile(path, JSON.stringify({ ...start, ...over })),
	}
	w.change = (action, args, issued = NOW) => changeAuto({ id: 'c1', action, args, issued_at: new Date(issued).toISOString() }, {
		auto: autoRules, files: createAutoFiles(async () => store), now: () => NOW, sleep: async ms => { w.waits.push(ms); await meanwhile(w.waits.length, w) },
	})
	return w
}

test('each switch changes only itself', opts, async () => {
	for (const [which, on, over] of [
		['review', true, { level: 'review' }], ['send', true, { level: 'send' }], ['triage', true, { triage: true }], ['replies', true, { replies: true }],
	]) {
		const w = await world()
		assert.equal((await w.change('auto_switch', { which, on })).state, 'done')
		assert.deepEqual(await w.read(), { ...start, ...over })
	}
	const w = await world({ ...start, level: 'review-send', triage: true, replies: true })
	await w.change('auto_switch', { which: 'review', on: false })
	assert.deepEqual(await w.read(), { ...start, level: 'send', triage: true, replies: true })
})

test('a switch already as asked is left alone and said to be so', opts, async () => {
	const w = await world({ ...start, triage: true, roundsStopped: stop })
	const r = await w.change('auto_switch', { which: 'triage', on: true })
	assert.equal(r.state, 'done')
	assert.deepEqual((await w.read()).roundsStopped, stop)
})

test('the session that runs the mode keeps running it, its beat untouched', opts, async () => {
	for (const [action, args] of [
		['auto_switch', { which: 'review', on: true }], ['auto_switch', { which: 'replies', on: true }], ['auto_limit', { set: 'review', window: 'five_hour', cushion: 20 }],
	]) {
		const w = await world({ ...start, triage: true, runner })
		assert.equal((await w.change(action, args)).state, 'done')
		assert.deepEqual((await w.read()).runner, runner, JSON.stringify(args))
	}
	const last = await world({ ...start, triage: true, runner })
	await last.change('auto_switch', { which: 'triage', on: false })
	assert.equal((await last.read()).runner, null)
})

test('a limit is set to the value asked for, one set and window at a time', opts, async () => {
	const w = await world()
	await w.change('auto_limit', { set: 'triage', window: 'seven_day', cushion: 15 })
	await w.change('auto_limit', { set: 'triage', window: 'seven_day', cushion: 15 })
	await w.change('auto_limit', { set: 'review', window: 'five_hour', cushion: -50 })
	const now = await w.read()
	assert.deepEqual([now.cushions, now.triageLimits.cushions], [{ five_hour: -50, seven_day: 5 }, { five_hour: -5, seven_day: 15 }])
})

test('resume clears its own stop and nothing else', opts, async () => {
	const both = { ...start, level: 'send', triage: true, stopped: stop, roundsStopped: stop, runner }
	const reviews = await world(both)
	await reviews.change('auto_resume', { which: 'reviews', at: stop.at })
	assert.deepEqual(await reviews.read(), { ...both, stopped: null })
	const rounds = await world(both)
	await rounds.change('auto_resume', { which: 'triage', at: stop.at })
	assert.deepEqual(await rounds.read(), { ...both, roundsStopped: null })
})

test('a change is looked at again a second later, and made once more when a pane wrote over it', opts, async () => {
	const w = await world(start, async (n, at) => { if (n === 1) await at.put({ level: 'review' }) })
	assert.equal((await w.change('auto_switch', { which: 'triage', on: true })).state, 'done')
	assert.deepEqual(w.waits, [1000, 1000])
	assert.deepEqual([(await w.read()).triage, (await w.read()).level], [true, 'review'])
})

test('a change lost twice is said not to have held', opts, async () => {
	const w = await world(start, async (_n, at) => at.put({}))
	const r = await w.change('auto_switch', { which: 'triage', on: true })
	assert.equal(r.state, 'failed')
	assert.match(r.text, /did not hold/)
	assert.deepEqual(w.waits, [1000, 1000])
})

test('a pane stopping the mode after the change does not read as the change lost', opts, async () => {
	const w = await world({ ...start, level: 'review', stopped: stop }, async (_n, at) => at.put({ level: 'review', stopped: { at: NOW, why: 'again' } }))
	const r = await w.change('auto_resume', { which: 'reviews', at: stop.at })
	assert.equal(r.state, 'done')
	assert.equal((await w.read()).stopped.why, 'again')
})

test('settings that cannot be read, or are another version\'s, are never written over', opts, async () => {
	for (const text of ['{ not json', JSON.stringify({ ...start, version: 2 }), JSON.stringify({ ...start, level: 'everything' })]) {
		const w = await world(text)
		const r = await w.change('auto_switch', { which: 'triage', on: true })
		assert.equal(r.state, 'failed')
		assert.match(r.text, /not ones cerebro can read, so nothing was changed/)
		assert.equal(await readFile(w.path, 'utf8'), text)
	}
})

test('with no file yet the change starts from the defaults', opts, async () => {
	const w = await world(null)
	assert.equal((await w.change('auto_switch', { which: 'triage', on: true })).state, 'done')
	const now = await w.read()
	assert.deepEqual([now.level, now.triage, now.pace], ['off', true, true])
	assert.equal((await readdir(join(w.store, '..'))).length, 1)
})

test('what is over a minute old, or not a change this page makes, writes nothing', opts, async () => {
	const w = await world()
	const late = await w.change('auto_switch', { which: 'triage', on: true }, NOW - 61_000)
	assert.equal(late.state, 'refused')
	assert.equal((await w.change('auto_switch', { which: 'triage', on: true }, NOW + 61_000)).state, 'refused')
	for (const [action, args] of [
		['auto_switch', { which: 'everything', on: true }], ['auto_switch', { which: 'triage', on: 'yes' }], ['auto_limit', { set: 'review', window: 'five_hour', cushion: 55 }],
		['auto_limit', { set: 'review', window: 'five_hour', cushion: 2.5 }], ['auto_limit', { set: 'x', window: 'five_hour', cushion: 5 }], ['auto_limit', { set: 'review', window: 'constructor', cushion: 5 }],
		['auto_resume', { which: 'send', at: 1 }], ['auto_resume', { which: 'reviews' }], ['auto_resume', undefined],
	]) assert.equal((await w.change(action, args)).state, 'failed', JSON.stringify([action, args]))
	assert.deepEqual(await w.read(), start)
})

test('a page whose cerebro code did not load changes nothing', async () => {
	const r = await changeAuto({ id: 'c1', action: 'auto_switch', args: { which: 'triage', on: true }, issued_at: new Date(NOW).toISOString() }, { auto: null, files: null, now: () => NOW, sleep: null })
	assert.equal(r.state, 'failed')
})

test('resume clears only the stop that was on the phone', opts, async () => {
	const w = await world({ ...start, level: 'review', stopped: { at: NOW, why: 'something newer' } })
	const r = await w.change('auto_resume', { which: 'reviews', at: stop.at })
	assert.equal(r.state, 'refused')
	assert.match(r.text, /something newer/)
	assert.equal((await w.read()).stopped.why, 'something newer')
})

test('a stop that lands while a switch is being made again stays', opts, async () => {
	const w = await world({ ...start, level: 'send' }, async (n, at) => { if (n === 1) await at.put({ level: 'send', stopped: stop }) })
	assert.equal((await w.change('auto_switch', { which: 'review', on: true })).state, 'done')
	const now = await w.read()
	assert.deepEqual([now.level, now.stopped], ['review-send', stop])
})

test('settings that go unreadable after the write are not said to be unchanged', opts, async () => {
	const w = await world(start, async (_n, at) => writeFile(at.path, '{ half'))
	const r = await w.change('auto_switch', { which: 'triage', on: true })
	assert.equal(r.state, 'failed')
	assert.doesNotMatch(r.text, /nothing was changed/)
	assert.match(r.text, /not known/)
})

test('a setting a newer cerebro added is kept', opts, async () => {
	const w = await world({ ...start, brandNew: { x: 1 } })
	await w.change('auto_switch', { which: 'triage', on: true })
	assert.deepEqual(await w.read(), { ...start, brandNew: { x: 1 }, triage: true })
})
