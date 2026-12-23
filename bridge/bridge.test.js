import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { READ_EVERY_MS, createBridge } from './bridge.js'
import { BOT, NOW, answer, queuePr, relay, round, workPr } from './fixtures.js'
import { rules, skip } from './real-rules.js'
import { loadState, saveState } from './state.js'

const opts = { skip }
const raw = (over = {}) => ({
	sessions: [], botSessions: [], live: answer({ my_work: [workPr(7)] }), bot: answer({ me: BOT }), jira: {}, merges: {},
	errors: { mine: null, bot: null, jira: null }, ...over,
})

/** A bridge over a fake world a test changes between ticks. */
function world(over = {}) {
	const w = {
		now: NOW, raw: raw(), rounds: { rounds: [], relay: relay(), error: null }, times: 'a', instance: 's1', commands: [], up: true,
		keys: null, posted: [], reads: 0, logged: [], loaded: { rules, commit: 'abc1234', fingerprint: 'f1' }, gate: null, taken: true, tries: 0, ...over,
	}
	w.make = () => createBridge({
		load: async () => { if (w.loaded instanceof Error) throw w.loaded; return w.loaded },
		readAll: async () => { w.reads++; await w.gate; return structuredClone(w.raw) },
		readRounds: async () => structuredClone(w.rounds),
		folderTimes: async () => w.times,
		getCommands: async () => (w.up ? { instance: w.instance, commands: w.commands.splice(0) } : null),
		post: async s => {
			w.tries++
			if (w.up && w.taken) w.posted.push(structuredClone(s))
			return w.up && w.taken
		},
		state: { load: async () => w.keys, save: async keys => { w.keys = keys } },
		now: () => w.now, log: text => w.logged.push(text),
	})
	w.bridge = w.make()
	w.step = async (ms = 2000) => { w.now += ms; await w.bridge.tick(); await w.bridge.settled() }
	w.last = () => w.posted.at(-1)
	return w
}
const two = () => raw({ live: answer({ my_work: [workPr(7), workPr(8)] }) })

test('the first run announces nothing and stores what waits', opts, async () => {
	const w = world()
	await w.step()
	assert.deepEqual([w.posted.length, w.last().announce, w.last().waiting], [1, null, 1])
	assert.deepEqual(w.keys, ['mine:DM/rpdmx/7'])
	assert.deepEqual([w.last().v, w.last().cerebro.commit, w.last().lists.mine.length], [1, 'abc1234', 1])
})

test('a new move is announced once, by a restarted bridge too', opts, async () => {
	const w = world()
	await w.step()
	w.raw = two()
	await w.step(READ_EVERY_MS)
	assert.match(w.last().announce, /rpdmx #8/)
	await w.step(READ_EVERY_MS)
	assert.equal(w.last().announce, null)
	w.bridge = w.make()
	await w.step()
	assert.equal(w.last().announce, null)
})

test('a failed post keeps the announcement for the next one', opts, async () => {
	const w = world()
	await w.step()
	w.raw = two()
	w.up = false
	await w.step(READ_EVERY_MS)
	assert.deepEqual(w.keys, ['mine:DM/rpdmx/7'])
	w.up = true
	await w.step()
	assert.match(w.last().announce, /rpdmx #8/)
	assert.equal(w.keys.length, 2)
})

test('a round change while a post waits does not lose the announcement', opts, async () => {
	const w = world()
	await w.step()
	w.raw = two()
	w.up = false
	await w.step(READ_EVERY_MS)
	w.times = 'b'
	await w.step()
	w.up = true
	await w.step()
	assert.match(w.last().announce, /rpdmx #8/)
})

test('a failed read keeps its last list with the error, and announces nothing when it returns', opts, async () => {
	const w = world()
	await w.step()
	const readAt = w.last().read_at.mine
	w.raw = raw({ live: null, sessions: null, errors: { mine: 'VPN down', bot: null, jira: null } })
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().lists.mine.length, w.last().errors.mine, w.last().read_at.mine], [1, 'VPN down', readAt])
	assert.notEqual(w.last().read_at.bot, readAt)
	w.raw = raw()
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().errors.mine, w.last().announce], [null, null])
})

test('a first read that fails has no list and no time', opts, async () => {
	const w = world({ raw: raw({ live: null, sessions: null, errors: { mine: 'x', bot: null, jira: null } }) })
	await w.step()
	assert.deepEqual([w.last().lists.mine, w.last().lists.asked, w.last().read_at.mine, w.keys], [null, null, null, null])
	assert.deepEqual(w.last().lists.bot, [])
})

test('a round change rebuilds the lists without reading Bitbucket, and announces nothing', opts, async () => {
	const w = world()
	await w.step()
	w.rounds = { rounds: [round('DM-7', 'triage-ready')], relay: relay(), error: null }
	w.times = 'b'
	await w.step()
	assert.match(w.last().lists.mine[0].status, /^triage ready/)
	w.rounds = { rounds: [round('DM-7', 'sent')], relay: relay(), error: null }
	w.times = 'c'
	await w.step()
	assert.deepEqual([w.reads, w.posted.length, w.last().announce], [1, 3, null])
})

test('nothing changed means nothing posted between reads', opts, async () => {
	const w = world()
	await w.step()
	await w.step()
	await w.step()
	assert.equal(w.posted.length, 1)
})

test('rounds that cannot be read keep the last ones, with the error', opts, async () => {
	const w = world({ rounds: { rounds: [round('DM-7', 'triage-ready')], relay: relay(), error: null } })
	await w.step()
	w.rounds = { rounds: null, relay: null, error: 'locked' }
	w.times = 'b'
	await w.step()
	assert.match(w.last().lists.mine[0].status, /^triage ready/)
	assert.equal(w.last().errors.rounds, 'locked')
})

test('a refresh reads at once, and one during a read does not start a second', opts, async () => {
	const w = world()
	await w.step()
	w.commands = [{ action: 'refresh' }]
	await w.step()
	assert.equal(w.reads, 2)
	let open
	w.gate = new Promise(r => { open = r })
	w.commands = [{ action: 'refresh' }]
	await w.bridge.tick()
	w.commands = [{ action: 'refresh' }]
	await w.bridge.tick()
	open()
	await w.bridge.settled()
	await w.step()
	assert.equal(w.reads, 3)
})

test('code that does not load keeps the last lists, and the next read tries again', opts, async () => {
	const w = world()
	await w.step()
	w.loaded = new Error('cerebro no longer has rowRounds')
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().errors.cerebro, w.last().lists.mine.length, w.reads], ['cerebro no longer has rowRounds', 1, 1])
	w.loaded = { rules, commit: 'def5678', fingerprint: 'f2' }
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().errors.cerebro, w.last().cerebro.commit, w.reads], [null, 'def5678', 2])
})

test('rows cerebro can no longer make are said, not thrown', opts, async () => {
	const w = world({ loaded: { rules: { ...rules, groupMyWork: () => { throw new Error('bad row') } }, commit: 'x', fingerprint: 'f' } })
	await w.step()
	assert.deepEqual([w.last().errors.cerebro, w.last().lists.mine], ['bad row', null])
})

test('a service that went away is logged once, and gets the lists again when it returns', opts, async () => {
	const w = world()
	await w.step()
	w.up = false
	await w.step()
	await w.step()
	assert.equal(w.logged.filter(l => /not answering/.test(l)).length, 1)
	w.up = true
	w.instance = 's2'
	await w.step()
	assert.deepEqual([w.posted.length, w.last().announce, w.reads], [2, null, 1])
})

test('a service that restarts right after an announcement does not hear it again', opts, async () => {
	const w = world()
	await w.step()
	w.raw = two()
	await w.step(READ_EVERY_MS)
	w.instance = 's2'
	await w.step()
	assert.deepEqual([w.posted.length, w.last().announce], [3, null])
})

test('lists the service will not take are sent again after half a minute, not every look', opts, async () => {
	const w = world({ taken: false })
	await w.step()
	for (let i = 0; i < 14; i++) await w.step()
	assert.equal(w.tries, 1)
	await w.step(4000)
	assert.equal(w.tries, 2)
	w.taken = true
	await w.step(31_000)
	assert.deepEqual([w.posted.length, w.keys], [1, ['mine:DM/rpdmx/7']])
})

test('the state file round-trips, and a missing or broken one is a first run', async () => {
	const path = join(await mkdtemp(join(tmpdir(), 'pr-state-')), 'sub', 'state.json')
	assert.equal(await loadState(path), null)
	await saveState(path, ['mine:DM/rpdmx/7'])
	assert.deepEqual(await loadState(path), ['mine:DM/rpdmx/7'])
	assert.equal(JSON.parse(await readFile(path, 'utf8')).v, 1)
	await writeFile(path, '{"v":1,"ke')
	assert.equal(await loadState(path), null)
})
