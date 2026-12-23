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
		stored: null, saveFails: false, posted: [], reads: 0, logged: [], loaded: { rules, commit: 'abc1234', fingerprint: 'f1' }, gate: null, taken: true, tries: 0, sent: [], ...over,
	}
	w.make = () => createBridge({
		load: async () => { if (w.loaded instanceof Error) throw w.loaded; return w.loaded },
		readAll: async () => { w.reads++; await w.gate; if (w.raw instanceof Error) throw w.raw; return structuredClone(w.raw) },
		readRounds: async () => structuredClone(w.rounds),
		folderTimes: async () => { if (w.times instanceof Error) throw w.times; return w.times },
		getCommands: async () => (w.up ? { instance: w.instance, commands: w.commands.splice(0) } : null),
		post: async s => {
			w.tries++
			w.sent.push(structuredClone(s))
			if (w.up && w.taken) w.posted.push(structuredClone(s))
			return w.up && w.taken
		},
		state: {
			load: async () => w.stored,
			save: async state => { if (w.saveFails) throw new Error('disk full'); w.stored = JSON.parse(JSON.stringify(state)) },
		},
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
	assert.deepEqual(w.stored?.keys, ['mine:DM/rpdmx/7'])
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
	assert.deepEqual(w.stored?.keys, ['mine:DM/rpdmx/7'])
	w.up = true
	await w.step()
	assert.match(w.last().announce, /rpdmx #8/)
	assert.equal(w.stored?.keys.length, 2)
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
	assert.deepEqual([w.last().lists.mine, w.last().lists.asked, w.last().read_at.mine, w.stored?.keys], [null, null, null, null])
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
	assert.deepEqual([w.posted.length, w.stored?.keys], [1, ['mine:DM/rpdmx/7']])
})

test('a state that cannot be saved does not send the announcement again', opts, async () => {
	const w = world()
	await w.step()
	w.raw = two()
	w.saveFails = true
	await w.step(READ_EVERY_MS)
	for (let i = 0; i < 5; i++) await w.step()
	assert.equal(w.posted.filter(s => s.announce !== null).length, 1)
	assert.equal(w.logged.filter(l => /disk full/.test(l)).length, 1)
	await w.step(READ_EVERY_MS)
	assert.equal(w.last().announce, null)
})

test('an announcement keeps its id until it is taken, and the next one has another', opts, async () => {
	const w = world()
	await w.step()
	assert.equal(w.last().announce_id, null)
	w.raw = two()
	w.taken = false
	await w.step(READ_EVERY_MS)
	const first = w.sent.at(-1).announce_id
	await w.step(READ_EVERY_MS)
	w.taken = true
	await w.step(31_000)
	assert.equal(typeof first, 'string')
	assert.equal(w.last().announce_id, first)
	w.raw = raw()
	await w.step(READ_EVERY_MS)
	w.raw = two()
	await w.step(READ_EVERY_MS)
	assert.match(w.last().announce, /rpdmx #8/)
	assert.notEqual(w.last().announce_id, first)
})

test('rows cerebro can no longer make keep the time they were read', opts, async () => {
	const w = world()
	await w.step()
	const readAt = w.last().read_at
	w.loaded = { rules: { ...rules, groupMyWork: () => { throw new Error('bad row') } }, commit: 'x', fingerprint: 'f' }
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().errors.cerebro, w.last().lists.mine.length, w.last().read_at], ['bad row', 1, readAt])
})

test('a restarted bridge that cannot read shows the last lists, with their time', opts, async () => {
	const w = world({ raw: raw({ bot: answer({ me: BOT, open: [queuePr(4)] }) }) })
	await w.step()
	const before = w.last()
	assert.deepEqual([before.lists.mine.length, before.lists.bot.length], [1, 1])
	w.raw = raw({ live: null, sessions: null, bot: null, botSessions: null, errors: { mine: 'VPN down', bot: 'VPN down', jira: null } })
	w.bridge = w.make()
	await w.step(READ_EVERY_MS)
	const after = w.last()
	assert.deepEqual([after.lists, after.read_at, after.waiting, after.errors.mine], [before.lists, before.read_at, 1, 'VPN down'])
	w.loaded = new Error('cerebro no longer has rowRounds')
	w.bridge = w.make()
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().lists, w.last().read_at, w.last().errors.cerebro], [before.lists, before.read_at, 'cerebro no longer has rowRounds'])
})

test('a restarted bridge keeps the hidden rows of the lists it cannot read', opts, async () => {
	const w = world({ raw: raw({ live: answer({ my_work: [workPr(7), workPr(8, { draft: true })] }) }) })
	await w.step()
	const before = w.last()
	assert.deepEqual([before.lists.mine.length, before.all.mine.length, before.hidden.mine], [1, 2, 1])
	w.raw = raw({ live: null, sessions: null, errors: { mine: 'VPN down', bot: null, jira: null } })
	w.bridge = w.make()
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().all.mine, w.last().hidden.mine], [before.all.mine, 1])
})

test('a state file from before the hidden rows were kept still starts', opts, async () => {
	const w = world({ raw: raw({ live: null, sessions: null, errors: { mine: 'x', bot: null, jira: null } }) })
	w.stored = { keys: [], at: 1, shown: { lists: { mine: [], asked: [], bot: [] }, hidden: { mine: 1, asked: 0, bot: 0 }, waiting: 0, readAt: { mine: 'then', bot: 'then' } } }
	await w.step()
	assert.deepEqual([w.last().lists.mine, w.last().all.mine], [[], null])
})

test('a restarted bridge whose bot read fails keeps only that list old', opts, async () => {
	const w = world({ raw: raw({ bot: answer({ me: BOT, open: [queuePr(4)] }) }) })
	await w.step()
	const before = w.last()
	w.raw = { ...two(), bot: null, botSessions: null, errors: { mine: null, bot: 'no login', jira: null } }
	w.bridge = w.make()
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().lists.mine.length, w.last().lists.bot, w.last().read_at.bot], [2, before.lists.bot, before.read_at.bot])
	assert.notEqual(w.last().read_at.mine, before.read_at.mine)
})

test('folders that cannot be looked at do not stop the read that says why', opts, async () => {
	const w = world({ times: new Error('no cerebro'), loaded: new Error('cerebro was not found') })
	await w.step()
	assert.equal(w.last().errors.cerebro, 'cerebro was not found')
})

test('a read that throws is said on the phone', opts, async () => {
	const w = world()
	await w.step()
	w.raw = new Error('stored.json.filter is not a function')
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.last().errors.mine, w.last().errors.bot, w.last().lists.mine.length], ['stored.json.filter is not a function', 'stored.json.filter is not a function', 1])
})

test('the state file round-trips, and a missing or broken one is a first run', async () => {
	const path = join(await mkdtemp(join(tmpdir(), 'pr-state-')), 'sub', 'state.json')
	assert.equal(await loadState(path), null)
	const state = { keys: ['mine:DM/rpdmx/7'], at: 5, shown: { waiting: 1 } }
	await saveState(path, state)
	assert.deepEqual(await loadState(path), state)
	assert.equal(JSON.parse(await readFile(path, 'utf8')).v, 1)
	await writeFile(path, '{"v":1,"ke')
	assert.equal(await loadState(path), null)
})
