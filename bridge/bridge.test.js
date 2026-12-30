import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { READ_EVERY_MS, createBridge } from './bridge.js'
import { BOT, NOW, answer, queuePr, relay, request, round, whole, workPr } from './fixtures.js'
import { carryOut } from './presses.js'
import { autoRules, roundRules, rules, skip } from './real-rules.js'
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
		stored: null, saveFails: false, posted: [], reads: 0, logged: [], loaded: { rules, commit: 'abc1234', fingerprint: 'f1', auto: autoRules, autoError: null, round: roundRules, roundError: null }, responds: 0, gate: null, taken: true, tries: 0, sent: [],
		locals: 0, shareds: 0, settingsTime: 1, local: { settings: { ...autoRules?.DEFAULT_AUTO, triage: true }, readings: [], queue: null, error: null, at: 't1' },
		shared: { sharing: { on: true, projects: ['DM'] }, people: [], error: null, at: 't1' },
		whole: {}, carried: [], results: [], resultsTaken: true, checks: [], respond: false, carry: async () => ({ state: 'done', text: 'Recorded.' }), follow: async i => ({ made: i.made, approved: i.approved, refused: {} }), ...over,
	}
	w.make = () => createBridge({
		load: async () => { if (w.loaded instanceof Error) throw w.loaded; return w.loaded },
		readAll: async () => { w.reads++; await w.gate; if (w.raw instanceof Error) throw w.raw; return structuredClone(w.raw) },
		readRounds: async () => structuredClone(w.rounds),
		readLocal: async () => { w.locals++; return structuredClone(w.local) },
		changeAuto: async (command, auto) => { w.carried.push([command.id, auto === w.loaded.auto]); return w.carry(command) },
		readShared: async (_before) => { w.shareds++; await w.sharedGate; return structuredClone(w.shared) },
		settingsTime: async () => w.settingsTime,
		readWhole: async wanted => (await w.wholeGate, Object.fromEntries(wanted.map(r => [r.key, structuredClone(w.whole[r.key] ?? { round: whole(r.key, r.phase) })]))),
		readMerges: async (_rules, rounds) => { w.checks.push(rounds.map(r => r.key)); return Object.fromEntries(rounds.map(r => [`${r.key}#${r.round}#${r.resolve.report_rev}`, { ok: true }])) },
		respondOn: async () => { w.responds++; return w.respond },
		carryOut: async (command, context) => { w.carried.push([command.id, context]); return w.carry(command) },
		follow: async (input, context) => w.follow(input, context),
		postResult: async (id, result) => { await w.resultGate; w.onResult?.(id); if (w.resultsTaken) w.results.push([id, result]); return w.resultsTaken },
		folderTimes: async () => { if (w.times instanceof Error) throw w.times; return w.times },
		getCommands: async () => (w.up ? { instance: w.instance, commands: w.commands.splice(0) } : null),
		post: async s => {
			w.tries++
			await w.postGate
			w.onPost?.(s)
			w.sent.push(structuredClone(s))
			if (w.up && w.taken) w.posted.push(structuredClone(s))
			return w.up && w.taken
		},
		state: {
			load: async () => w.stored,
			save: async state => { const now = JSON.parse(JSON.stringify(state)); await w.savePause?.(); if (w.saveFails) throw new Error('disk full'); w.stored = now },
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

const command = (id, action = 'approve') => ({ id, action, args: { key: 'DM-7' }, issued_at: new Date(NOW).toISOString() })
const ready = (over = {}) => ({ rounds: [round('DM-7', 'triage-ready', over)], relay: relay(), error: null })

test('commands run one at a time, in order, and each result reaches the service', opts, async () => {
	const w = world()
	await w.step()
	const running = []
	let most = 0
	w.carry = async c => {
		running.push(c.id)
		most = Math.max(most, running.length)
		await new Promise(r => setImmediate(r))
		running.pop()
		return { state: 'done', text: c.id }
	}
	w.commands = [command('c1'), command('c2'), command('c3')]
	await w.step()
	assert.deepEqual([w.carried.map(c => c[0]), most, w.results.map(r => r[0])], [['c1', 'c2', 'c3'], 1, ['c1', 'c2', 'c3']])
	assert.deepEqual(w.results[0][1], { state: 'done', text: 'c1' })
})

test('a command runs while a list read is out, and the polls go on while a command runs', opts, async () => {
	const w = world()
	await w.step()
	let open
	w.gate = new Promise(r => { open = r })
	w.commands = [{ action: 'refresh' }]
	await w.bridge.tick()
	w.commands = [command('c1')]
	await w.bridge.tick()
	await new Promise(r => setTimeout(r, 20))
	assert.deepEqual([w.carried.length, w.results.length], [1, 1])
	open()
	await w.bridge.settled()
	let done
	w.carry = () => new Promise(r => { done = () => r({ state: 'done', text: 'x' }) })
	w.commands = [command('c2')]
	await w.bridge.tick()
	w.commands = [command('c3')]
	await w.bridge.tick()
	assert.deepEqual([w.commands.length, w.carried.length], [0, 2])
	w.carry = async () => ({ state: 'done', text: 'x' })
	done()
	await w.bridge.settled()
	assert.equal(w.carried.length, 3)
})

test('a result the service did not take is sent again, and the press is not repeated', opts, async () => {
	const w = world({ resultsTaken: false })
	await w.step()
	w.commands = [command('c1')]
	await w.step()
	assert.deepEqual([w.carried.length, w.results.length], [1, 0])
	w.resultsTaken = true
	await w.step()
	await w.step()
	assert.deepEqual([w.carried.length, w.results.length], [1, 1])
})

test('a command before the first read loads cerebro\'s code itself, and says so when it cannot', opts, async () => {
	const w = world({ commands: [command('c1')], loaded: new Error('cerebro was not found') })
	await w.step()
	assert.deepEqual([w.carried.length, w.results[0][1]], [0, { state: 'failed', text: "cerebro's code could not be read, so nothing was done: cerebro was not found" }])
})

test('the rounds go out whole right after a press, with no Bitbucket read', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].phase, w.last().rounds['DM-7'].press.which], ['triage-ready', 'approve'])
	w.carry = async () => {
		w.rounds = { rounds: [round('DM-7', 'approved')], relay: relay(), error: null }
		return { state: 'done', text: 'Approved.' }
	}
	w.commands = [command('c1')]
	await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].phase, w.reads], ['approved', 1])
})

test('a round change while the lists are being read still goes out', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	let open
	w.gate = new Promise(r => { open = r })
	w.commands = [{ action: 'refresh' }]
	await w.bridge.tick()
	w.rounds = { rounds: [round('DM-7', 'fixing')], relay: relay(), error: null }
	w.times = 'b'
	await w.bridge.tick()
	await new Promise(r => setTimeout(r, 20))
	assert.equal(w.last().rounds['DM-7'].phase, 'fixing')
	open()
	await w.bridge.settled()
})

test('rounds that could not be read keep the last ones, and none read yet is told from none', opts, async () => {
	const w = world({ rounds: { rounds: null, relay: null, error: 'locked' } })
	await w.step()
	assert.equal(w.last().rounds, null)
	w.rounds = ready()
	w.times = 'b'
	await w.step()
	w.rounds = { rounds: null, relay: null, error: 'locked' }
	w.times = 'c'
	await w.step()
	assert.deepEqual([Object.keys(w.last().rounds), w.last().errors.rounds], [['DM-7'], 'locked'])
	w.rounds = { rounds: [], relay: relay(), error: null }
	w.times = 'd'
	await w.step()
	assert.deepEqual(w.last().rounds, {})
})

test('a round newly sent that offers resolve gets its merge check at once, and once', opts, async () => {
	const w = world({ raw: raw({ live: answer({ my_work: [workPr(7, { waiting_on: 'reviewers' })] }) }) })
	await w.step()
	const resolve = { offered: true, prs: [{ pr: 'DM/rpdmx/7', target: 'next-gen' }], report_rev: 2 }
	w.rounds = { rounds: [round('DM-7', 'sent', { resolve })], relay: relay(), error: null }
	w.times = 'b'
	await w.step()
	assert.match(w.last().lists.mine[0].status, /^can merge/)
	assert.deepEqual([w.checks, w.reads], [[['DM-7']], 1])
	// The read its end brings forward makes its own check.
	w.raw.merges = { 'DM-7#1#2': { ok: true } }
	w.times = 'c'
	await w.step()
	await w.step()
	assert.deepEqual([w.checks, w.reads], [[['DM-7']], 2])
})

test('what a round needs goes out after a round change; pull request moves still do not', opts, async () => {
	const w = world()
	await w.step()
	assert.deepEqual(w.last().events, [])
	w.raw = two()
	w.rounds = ready()
	w.times = 'b'
	await w.step()
	assert.deepEqual([w.last().events, w.last().announce], [[{ id: 'triage:DM-7#1', key: 'DM-7', text: 'DM-7: the triage is ready' }], null])
	w.times = 'c'
	await w.step()
	assert.deepEqual(w.last().events, [])
})

test('an event is said until the service has it, then never again, by a restarted bridge either', opts, async () => {
	const w = world()
	await w.step()
	w.rounds = ready()
	w.times = 'b'
	w.taken = false
	await w.step()
	w.times = 'c'
	await w.step()
	w.taken = true
	await w.step(31_000)
	assert.deepEqual([w.last().events.length, w.stored.events], [1, ['triage:DM-7#1']])
	w.bridge = w.make()
	await w.step()
	assert.deepEqual(w.last().events, [])
})

test('a request the bridge left is followed, across a restart, and its session is who a requested round is judged by', opts, async () => {
	const w = world()
	await w.step()
	const made = { key: 'DM-7', id: 'req-1', env: 'WSL', what: 'triage requested', round: 1, target: { sessionId: 'owner-1', env: 'WSL', cwd: '/x' } }
	const busy = { ...relay(), requests: [request('DM-7', { phase: 'requested', what: 'triage requested' })] }
	busy.live.WSL[0].status = 'busy'
	w.carry = async () => {
		w.rounds = { rounds: [round('DM-7', 'requested', { owner: null, at_work: true, updated_at: '2026-12-22T17:50:00Z' })], relay: busy, error: null }
		const r = whole('DM-7', 'requested', { owner: null, rows: [], updated_at: '2026-12-22T17:50:00Z' })
		w.whole = { 'DM-7': { round: { ...r, view: { ...r.view, rows: [], at_work: true } } } }
		return { state: 'done', text: 'x', made, covered: { key: 'DM-7', round: 1 } }
	}
	w.commands = [command('c1', 'triage')]
	const followed = []
	w.follow = async i => { followed.push(structuredClone(i)); return { made: i.made, approved: i.approved, refused: {} } }
	await w.step()
	assert.deepEqual([followed.at(-1).made, followed.at(-1).approved], [[made], { 'DM-7#1': { left: null } }])
	assert.equal(w.last().rounds['DM-7'].way.retry, false)
	w.bridge = w.make()
	await w.step()
	assert.deepEqual([followed.at(-1).made, w.last().rounds['DM-7'].way.retry], [[made], false])
})

test('why a triage was refused stays on its line until another is started', opts, async () => {
	const w = world()
	await w.step()
	assert.equal(w.last().lists.mine[0].triage.last, null)
	w.follow = async i => ({ ...i, refused: { 'DM-7': { text: 'No checkout there.', round: 1 } } })
	w.times = 'b'
	await w.step()
	w.follow = async i => ({ ...i, refused: {} })
	w.times = 'c'
	await w.step()
	assert.equal(w.last().lists.mine[0].triage.last, 'No checkout there.')
	w.carry = async () => ({ state: 'done', text: 'x', made: { key: 'DM-7', id: 'r', env: 'WSL', what: 'triage requested', round: 1, target: null } })
	w.commands = [command('c1', 'triage')]
	await w.step()
	assert.equal(w.last().lists.mine[0].triage.last, null)
})

test('a round at work is looked at every half minute, so a stall shows though nothing was written', opts, async () => {
	const w = world({ rounds: { rounds: [round('DM-7', 'fixing', { at_work: true, updated_at: new Date(NOW).toISOString() })], relay: relay(), error: null } })
	const r = whole('DM-7', 'fixing', { updated_at: new Date(NOW).toISOString() })
	w.whole = { 'DM-7': { round: { ...r, view: { ...r.view, at_work: true } } } }
	await w.step()
	const before = w.posted.length
	assert.equal(w.last().rounds['DM-7'].way.retry, false)
	for (let i = 0; i < 30; i++) await w.step()
	assert.equal(w.posted.length, before, 'nothing is posted while nothing changed')
	for (let i = 0; i < 50; i++) await w.step()
	assert.equal(w.last().rounds['DM-7'].way.retry, true)
	assert.equal(w.reads, 1)
})

test('an approval is drawn as sending the replies while Respond is on', opts, async () => {
	const w = world({ rounds: ready(), respond: true })
	await w.step()
	assert.equal(w.last().rounds['DM-7'].press.covers_send, true)
})

test('a snapshot that arrived while another was being sent is not lost', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	w.rounds = { rounds: [round('DM-7', 'fixing')], relay: relay(), error: null }
	w.times = 'b'
	const first = w.bridge.tick()
	w.rounds = { rounds: [round('DM-7', 'replies-ready')], relay: relay(), error: null }
	w.commands = [command('c1')]
	await Promise.all([first, w.bridge.tick()])
	await w.step()
	assert.equal(w.last().rounds['DM-7'].phase, 'replies-ready')
})

test('a press before the lists were ever read still shows its round', opts, async () => {
	let open
	const w = world({ gate: new Promise(r => { open = r }) })
	const resolve = { offered: true, prs: [], report_rev: 2 }
	w.rounds = { rounds: [round('DM-7', 'triage-ready'), round('DM-8', 'sent', { resolve })], relay: relay(), error: null }
	w.commands = [command('c1')]
	await w.bridge.tick()
	await new Promise(r => setTimeout(r, 30))
	assert.deepEqual([w.results.length, Object.keys(w.last()?.rounds ?? {})], [1, ['DM-7', 'DM-8']])
	assert.deepEqual([w.last().lists.mine, w.last().read_at.mine, w.logged.filter(l => /failed/.test(l))], [null, null, []])
	open()
	await w.bridge.settled()
})

test('replies that just went by themselves are shown as sent, not announced as waiting', opts, async () => {
	const batch = { threads: [], resets: [], tickets: [], top_comment: null }
	const w = world({ stored: { keys: [], at: 1, shown: null, events: [], approved: { 'DM-7#1': { left: null } } } })
	w.rounds = { rounds: [round('DM-7', 'replies-ready')], relay: relay(), error: null }
	w.whole = { 'DM-7': { round: whole('DM-7', 'replies-ready', { batch, batch_at: 't1' }) } }
	w.follow = async i => {
		if (i.approved['DM-7#1']?.left !== null) return { ...i, refused: {}, wrote: false }
		w.rounds = { rounds: [round('DM-7', 'sending')], relay: relay(), error: null }
		w.whole = { 'DM-7': { round: whole('DM-7', 'sending', { batch, batch_at: 't1' }) } }
		return { made: i.made, approved: { 'DM-7#1': { left: 't1' } }, refused: {}, wrote: true }
	}
	await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].phase, w.last().events], ['sending', []])
})

test('a session that was not told is remembered, across a restart, until a press reaches it', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	w.carry = async () => ({ state: 'failed', text: 'x', untold: { key: 'DM-7', round: 1, phase: 'triage-ready', what: 'question answered', env: 'WSL' } })
	w.commands = [command('c1', 'answer')]
	await w.step()
	assert.equal(w.last().rounds['DM-7'].way.retry, true)
	w.bridge = w.make()
	await w.step()
	w.carry = async () => ({ state: 'done', text: 'x', made: { key: 'DM-7', id: 'r', env: 'WSL', what: 'question answered', round: 1, target: null } })
	w.commands = [command('c2', 'retry')]
	await w.step()
	assert.deepEqual(w.carried.at(-1)[1].untold, { 'DM-7': { round: 1, phase: 'triage-ready', what: 'question answered', env: 'WSL' } })
	assert.equal(w.last().rounds['DM-7'].way.retry, false)
})

test('a result is handed over once, though a look comes by while it is being sent', opts, async () => {
	const w = world()
	await w.step()
	let open
	w.resultGate = new Promise(r => { open = r })
	w.commands = [command('c1')]
	await w.bridge.tick()
	await new Promise(r => setTimeout(r, 20))
	const look = w.bridge.tick()
	await new Promise(r => setTimeout(r, 20))
	open()
	await look
	await w.bridge.settled()
	assert.equal(w.results.length, 1)
})

test('why a triage was refused goes once a later round began elsewhere', opts, async () => {
	const w = world()
	await w.step()
	w.follow = async i => ({ ...i, refused: { 'DM-7': { text: 'No checkout there.', round: 1 } } })
	w.times = 'b'
	await w.step()
	w.follow = async i => ({ ...i, refused: {} })
	w.rounds = { rounds: [round('DM-7', 'resolved', { round: 2, updated_at: '2026-12-01T00:00:00Z' })], relay: relay(), error: null }
	w.times = 'c'
	await w.step()
	assert.equal(w.last().lists.mine[0].triage.last, null)
})

test('a press is judged by the sessions open now, not at the last look', opts, async () => {
	const w = world()
	await w.step()
	const later = { ...relay(), beats: { WIN: '2026-12-22T18:04:50Z', WSL: '2026-12-22T18:04:50Z' } }
	w.rounds = { rounds: [round('DM-7', 'approved')], relay: later, error: null }
	w.now += 200_000
	w.commands = [command('c1')]
	await w.step()
	const context = w.carried[0][1]
	assert.equal(rules.beatFresh(context.relay.beats, 'WSL', w.now, context.seen), true)
	assert.equal(context.rounds[0].phase, 'approved')
})

test('a look under way when a press lands does not forget the request it left', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	const made = { key: 'DM-7', id: 'req-1', env: 'WSL', what: 'triage approved', round: 1, target: { sessionId: 'owner-1', env: 'WSL', cwd: '/x' } }
	const seen = []
	// As follow does: a request the listing does not hold is gone.
	w.follow = async i => { seen.push(i.relay.requests.length); return { made: i.made.filter(m => i.relay.requests.some(r => r.id === m.id)), approved: i.approved, refused: {} } }
	let open
	const gate = new Promise(r => { open = r })
	w.wholeGate = gate
	w.times = 'b'
	const look = w.bridge.tick()
	await new Promise(r => setTimeout(r, 10))
	w.carry = async () => {
		w.rounds = { rounds: [round('DM-7', 'approved')], relay: { ...relay(), requests: [request('DM-7')] }, error: null }
		return { state: 'done', text: 'x', made, untold: { key: 'DM-7', round: 1, what: 'x', env: null } }
	}
	w.commands = [command('c1')]
	const polled = w.bridge.tick()
	await new Promise(r => setTimeout(r, 30))
	open()
	await Promise.all([look, polled])
	await w.bridge.settled()
	assert.deepEqual(w.stored.made, [made])
})

test('a round the list could not read this time stays, and so does its approval', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	w.carry = async () => ({ state: 'done', text: 'x', covered: { key: 'DM-7', round: 1 } })
	w.commands = [command('c1')]
	await w.step()
	const followed = []
	w.follow = async i => { followed.push(Object.keys(i.read)); return { made: i.made, approved: i.approved, refused: {} } }
	w.rounds = { rounds: [{ key: 'DM-7', error: 'half written' }], relay: relay(), error: null }
	w.times = 'z'
	await w.step()
	assert.deepEqual([followed.at(-1), Object.keys(w.last().rounds)], [['DM-7'], ['DM-7']])
})

test('a round that could not be read is looked at again within half a minute', opts, async () => {
	const w = world({ rounds: ready(), whole: { 'DM-7': { error: 'locked' } } })
	await w.step()
	assert.equal(w.last().rounds['DM-7'].problem, 'locked')
	w.whole = {}
	for (let i = 0; i < 16; i++) await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].problem, w.reads], [null, 1])
})

test('two saves never overlap, and the last one holds the newest state', opts, async () => {
	let running = 0
	let most = 0
	const w = world({ rounds: ready() })
	w.savePause = async () => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 5)); running-- }
	w.carry = async c => ({ state: 'done', text: 'x', covered: { key: 'DM-7', round: Number(c.id) } })
	w.commands = ['1', '2', '3'].map(n => command(n))
	const ticks = [w.step()]
	w.times = 'b'
	ticks.push(w.step())
	await Promise.all(ticks)
	await w.step()
	assert.equal(most, 1)
	assert.deepEqual(Object.keys(w.stored.approved).length, 3)
})

test('the service is told which sessions wait on a press, and nothing while the rounds are unread', opts, async () => {
	const w = world({ rounds: { rounds: null, relay: null, error: 'locked' } })
	await w.step()
	assert.equal(w.last().held_sessions, null)
	w.rounds = ready()
	w.times = 'b'
	await w.step()
	assert.deepEqual(w.last().held_sessions, ['owner-1'])
	w.rounds = { rounds: [round('DM-7', 'fixing')], relay: relay(), error: null }
	w.times = 'c'
	await w.step()
	assert.deepEqual(w.last().held_sessions, [])
})

test('the usage page goes out with the lists, and is read again with each cycle', opts, async () => {
	const w = world()
	await w.step()
	assert.deepEqual([w.last().auto.triage.on.triage, w.last().lists.mine.length], [true, 1])
	await w.step()
	assert.deepEqual([w.locals, w.shareds], [1, 1])
	await w.step(READ_EVERY_MS)
	assert.deepEqual([w.locals, w.shareds], [2, 2])
})

test('the page asks for its own read, which leaves the lists alone', opts, async () => {
	const w = world()
	await w.step()
	w.local.settings.triage = false
	w.commands = [{ action: 'auto_refresh' }]
	await w.step()
	assert.deepEqual([w.locals, w.shareds, w.reads], [2, 2, 1])
	assert.equal(w.last().auto.triage.on.triage, false)
	assert.deepEqual(w.carried, [])
})

test('a switch changed at the desk is read within a look, without asking for the team', opts, async () => {
	const w = world()
	await w.step()
	w.local.settings.triage = false
	w.settingsTime = 2
	await w.step()
	assert.deepEqual([w.locals, w.shareds, w.reads, w.last().auto.triage.on.triage], [2, 1, 1, false])
})

test('a slow team holds up neither the lists nor the switches', opts, async () => {
	const w = world()
	let open
	w.sharedGate = new Promise(resolve => { open = resolve })
	w.now += 2000
	await w.bridge.tick()
	await new Promise(resolve => setTimeout(resolve, 50))
	assert.deepEqual([w.last().lists.mine.length, w.last().auto.triage.on.triage, w.last().auto.team], [1, true, null])
	open()
	await w.bridge.settled()
	assert.deepEqual(w.last().auto.team.rows, [])
})

test('cerebro without something the page needs says so there, and the lists go on', opts, async () => {
	const w = world()
	w.loaded = { ...w.loaded, auto: null, autoError: 'cerebro no longer has floorEnd' }
	await w.step()
	assert.equal(w.last().lists.mine.length, 1)
	assert.deepEqual([w.last().auto.errors.cerebro, w.last().auto.reviews, w.last().auto.team, w.last().errors.cerebro], ['cerebro no longer has floorEnd', null, null, null])
})

test('a change from the usage page goes to the settings, not to a round, and the page shows them read again', opts, async () => {
	const w = world()
	await w.step()
	w.carry = async () => { w.local.settings.triage = false; return { state: 'done', text: 'Triage is off.' } }
	w.commands = [{ id: 'c1', action: 'auto_switch', args: { which: 'triage', on: false }, issued_at: 'now' }]
	await w.step()
	assert.deepEqual([w.carried, w.results, w.last().auto.triage.on.triage], [[['c1', true]], [['c1', { state: 'done', text: 'Triage is off.' }]], false])
})

test('changes from the usage page go one at a time, in the order they were made', opts, async () => {
	const w = world()
	await w.step()
	const order = []
	w.carry = async c => { order.push(`${c.id} in`); await new Promise(resolve => setTimeout(resolve, 5)); order.push(`${c.id} out`); return { state: 'done', text: '' } }
	w.commands = ['c1', 'c2'].map(id => ({ id, action: 'auto_limit', args: {}, issued_at: 'now' }))
	await w.step()
	assert.deepEqual(order, ['c1 in', 'c1 out', 'c2 in', 'c2 out'])
})

test('a team that reads as before is not posted again', opts, async () => {
	const w = world()
	await w.step()
	const posts = w.posted.length
	w.shared.at = 't2'
	w.commands = [{ action: 'auto_refresh' }]
	await w.step()
	assert.equal(w.posted.length, posts)
})

test('the page is on its way before a change is said to be done, though an earlier post is still out', opts, async () => {
	const w = world()
	await w.step()
	let open
	const order = []
	w.postGate = new Promise(resolve => { open = resolve })
	w.onPost = s => order.push(`page ${s.auto.triage.on.triage}`)
	w.onResult = id => order.push(id)
	w.carry = async () => { w.local.settings.triage = false; return { state: 'done', text: '' } }
	w.local.readings = [{ kind: 'five_hour', percentUsed: 50, resetsAt: null, at: NOW }]
	w.commands = [{ action: 'auto_refresh' }, { id: 'c1', action: 'auto_switch', args: { which: 'triage', on: false }, issued_at: 'now' }]
	setTimeout(open, 100)
	await w.step()
	assert.equal(order.at(-1), 'c1')
	assert.equal(order.at(-2), 'page false')
})

test('a Respond switched anywhere changes what an Approve on screen covers', opts, async () => {
	const w = world({ rounds: { rounds: [round('DM-7', 'triage-ready')], relay: relay(), error: null } })
	await w.step()
	const before = JSON.stringify(w.last().rounds)
	w.respond = true
	w.settingsTime = 2
	await w.step()
	assert.notEqual(JSON.stringify(w.last().rounds), before)
})

test('a Jira read that failed whole holds what waits, though the last answers are kept for the lists', opts, async () => {
	const w = world()
	w.local.settings = { ...w.local.settings, level: 'review' }
	w.local.readings = [{ kind: 'five_hour', hours: 1 }, { kind: 'seven_day', hours: 24 }].map(({ kind, hours }) => ({ kind, percentUsed: 0, resetsAt: new Date(NOW + hours * 3_600_000).toISOString(), at: NOW }))
	w.raw = raw({ live: answer({ open: [queuePr(1, { activity_at: NOW - 30 * 60_000 })] }) })
	await w.step()
	assert.equal(w.last().auto.reviews.next.kind, 'ready')
	w.raw = { ...w.raw, errors: { mine: null, bot: null, jira: 'HTTP 401' } }
	await w.step(READ_EVERY_MS)
	assert.equal(w.last().auto.reviews.next.kind, 'blocked')
})

const ending = phase => ({ rounds: [round('DM-7', phase, { at_work: phase === 'sending' })], relay: relay(), error: null })

test('the end of a round brings the next read of the lists forward, once', opts, async () => {
	const w = world({ rounds: ending('sending') })
	await w.step()
	w.rounds = ending('sent')
	w.times = 'b'
	await w.step()
	await w.step()
	assert.equal(w.reads, 2)
	await w.step()
	w.times = 'c'
	await w.step()
	assert.equal(w.reads, 2)
})

test('a round that ends while a read is out is read after it', opts, async () => {
	const w = world({ rounds: ending('sending') })
	await w.step()
	let open
	w.gate = new Promise(resolve => { open = resolve })
	w.now += READ_EVERY_MS
	await w.bridge.tick()
	await new Promise(resolve => setTimeout(resolve, 20))
	w.rounds = ending('sent')
	w.times = 'b'
	w.now += 2000
	await w.bridge.tick()
	assert.equal(w.reads, 2)
	open()
	w.gate = null
	await w.bridge.settled()
	await w.step()
	assert.equal(w.reads, 3)
})

test('rounds seen for the first time, or not read for a moment, bring no read forward', opts, async () => {
	const w = world({ rounds: ending('sent') })
	await w.step()
	w.rounds = { rounds: null, relay: null, error: 'busy' }
	w.times = 'b'
	await w.step()
	w.rounds = ending('sent')
	w.times = 'c'
	await w.step()
	await w.step()
	assert.equal(w.reads, 1)
})

test('the lists know when their read began, a failed one keeping the last one\'s', opts, async () => {
	const w = world({ rounds: ending('sending') })
	w.raw = raw({ live: answer({ my_work: [workPr(7, { draft: true })] }) })
	await w.step()
	w.raw = raw({ live: null, sessions: null, errors: { mine: 'VPN down', bot: null, jira: null } })
	w.rounds = { ...ending('sent'), rounds: [round('DM-7', 'sent', { updated_at: new Date(w.now + 1000).toISOString() })] }
	await w.step(READ_EVERY_MS)
	assert.equal(w.last().lists.mine.length, 1)
})

const over = (phase, at = {}) => ({ rounds: [round('DM-7', phase, at)], relay: relay(), error: null })

test('a sent round offers the triage its line offers, with why the last one was refused, and the line is not kept', opts, async () => {
	const w = world({ rounds: over('sent'), raw: raw({ live: answer({ my_work: [workPr(7, { comment_owed_last: NOW, waiting_since: NOW })] }) }) })
	w.follow = async i => ({ ...i, refused: { 'DM-7': { text: 'No checkout there.', round: 1 } } })
	await w.step()
	const [item] = w.last().lists.mine
	assert.equal(item.triage.last, 'No checkout there.')
	assert.deepEqual(w.last().rounds['DM-7'].next, { busy: null, triage: item.triage })
	assert.match(w.last().rounds['DM-7'].lines.at(-1).text, /^New feedback to triage on /)
	assert.equal(JSON.stringify([w.last(), w.stored]).includes('roundLines'), false)
})

test('a round\'s line is taken from the whole list when it hides some of its pull requests', opts, async () => {
	const my_work = [workPr(7, { waiting_on: 'reviewers', waiting_actor: 'Jo Doe' }), workPr(8, { tickets: ['DM-7'], draft: true, comment_owed_last: NOW, waiting_since: NOW })]
	const w = world({ rounds: over('sent'), raw: raw({ live: answer({ my_work }) }) })
	await w.step()
	assert.deepEqual([w.last().lists.mine[0].triage, w.last().all.mine[0].triage.key], [null, 'DM-7'])
	assert.deepEqual(w.last().rounds['DM-7'].next.triage, w.last().all.mine[0].triage)
})

test('a restarted bridge that cannot read the lists draws its rounds, with no next triage', opts, async () => {
	const w = world({ rounds: over('sent'), raw: raw({ live: answer({ my_work: [workPr(7, { comment_owed_last: NOW, waiting_since: NOW })] }) }) })
	await w.step()
	assert.notEqual(w.last().rounds['DM-7'].next, null)
	w.raw = raw({ live: null, sessions: null, errors: { mine: 'VPN down', bot: null, jira: null } })
	w.bridge = w.make()
	await w.step(READ_EVERY_MS)
	const drawn = w.last().rounds['DM-7']
	assert.deepEqual([w.last().lists.mine[0].triage.key, drawn.next, drawn.title, drawn.problem], ['DM-7', null, ['responded', '1 row'], null])
	assert.deepEqual(w.logged.filter(l => /could not be drawn|failed/.test(l)), [])
})

test('a round is titled by the move its line in the list leads with', opts, async () => {
	const resolve = { offered: true, prs: [], report_rev: 2 }
	const live = answer({ my_work: [workPr(7, { waiting_on: 'reviewers', waiting_actor: 'Jo Doe' })] })
	const w = world({ rounds: over('sent', { resolve }), raw: raw({ live, merges: { 'DM-7#1#2': { ok: true } } }) })
	await w.step()
	assert.match(w.last().lists.mine[0].status, /^can merge/)
	assert.deepEqual([w.last().rounds['DM-7'].title, w.last().rounds['DM-7'].phase_words], [['can merge', '1 row'], 'responded'])
})

test('code for a round\'s state that did not load is said on the round, and nowhere else', opts, async () => {
	const w = world({ rounds: ready() })
	w.loaded = { ...w.loaded, round: null, roundError: 'it no longer has wayOut' }
	await w.step()
	const drawn = w.last().rounds['DM-7']
	assert.deepEqual([drawn.lines.map(l => l.text), drawn.press.which], [["The round's state could not be read: it no longer has wayOut"], 'approve'])
	assert.deepEqual([Object.values(w.last().errors).filter(e => e !== null), w.last().lists.mine.length], [[], 1])
})

test('whether Respond is on is read while a round says it, and only then', opts, async () => {
	for (const phase of ['triage-ready', 'approved', 'fixing', 'replies-ready', 'triaging', 'sent']) {
		const says = !['triaging', 'sent'].includes(phase)
		const w = world({ rounds: over(phase) })
		await w.step()
		const before = w.responds
		w.times = 'b'
		await w.step()
		assert.equal(w.responds > before, says, `${phase}: a look`)
		const looked = w.responds
		w.settingsTime++
		await w.step()
		assert.equal(w.responds > looked, says, `${phase}: the settings changed`)
	}
})

test('a round at work says what comes after its fixes by the switch as it is now', opts, async () => {
	const presses = { approve: { by: 'person', at: 'x', covers_send: true } }
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const w = world({ rounds: { ...over('fixing'), relay: busy }, whole: { 'DM-7': { round: whole('DM-7', 'fixing', { presses }) } } })
	await w.step()
	assert.match(w.last().rounds['DM-7'].lines[0].text, /nothing is posted until you press Respond/)
	w.respond = true
	w.settingsTime++
	await w.step()
	assert.match(w.last().rounds['DM-7'].lines[0].text, /posts the replies when they are done/)
})

test('a round shown before the lists were ever read is whole, with no next triage', opts, async () => {
	let open
	const w = world({ gate: new Promise(r => { open = r }), rounds: over('sent'), commands: [command('c1')] })
	await w.bridge.tick()
	await new Promise(r => setTimeout(r, 30))
	const drawn = w.last().rounds['DM-7']
	assert.deepEqual([w.last().lists.mine, drawn.problem, drawn.next, drawn.title], [null, null, null, ['responded', '1 row']])
	open()
	await w.bridge.settled()
})

test('a press its session was not told of is over once the round goes on, whoever took it up', opts, async () => {
	const w = world({ rounds: over('triage-ready') })
	await w.step()
	w.carry = async () => {
		w.rounds = over('approved')
		return { state: 'failed', text: 'x', untold: { key: 'DM-7', round: 1, phase: 'approved', what: 'triage approved', env: 'WSL' } }
	}
	w.commands = [command('c1')]
	await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].way.retry, w.last().rounds['DM-7'].title[0]], [true, 'session not reached'])
	w.rounds = over('fixing')
	w.times = 'b'
	await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].way.retry, w.last().rounds['DM-7'].title[0], w.stored.untold], [false, 'fixing', {}])
	w.rounds = over('approved', { updated_at: new Date(w.now).toISOString() })
	w.times = 'c'
	await w.step()
	assert.equal(w.last().rounds['DM-7'].way.retry, false, 'it does not come back with the phase')
})

test('a press not told, kept from before its phase was, is held to the phase its round is next seen in', opts, async () => {
	for (const kept of [{ round: 1, what: 'triage approved', env: 'WSL' }, { round: 1, phase: null, what: 'triage approved', env: 'WSL' }]) {
		const w = world({ stored: { keys: [], at: 1, shown: null, events: [], untold: { 'DM-7': kept } }, rounds: over('approved') })
		await w.step()
		assert.deepEqual([w.last().rounds['DM-7'].way.retry, w.stored.untold], [true, { 'DM-7': { ...kept, phase: 'approved' } }])
		w.rounds = over('fixing')
		w.times = 'b'
		await w.step()
		assert.deepEqual([w.last().rounds['DM-7'].way.retry, w.stored.untold], [false, {}])
	}
})

test('a round its listing cannot read is not titled by that', opts, async () => {
	const w = world({ rounds: ready() })
	await w.step()
	w.rounds = { rounds: [{ key: 'DM-7', error: 'half written' }], relay: relay(), error: null }
	w.times = 'b'
	await w.step()
	assert.match(w.last().lists.mine[0].status, /unreadable/)
	assert.deepEqual([w.last().rounds['DM-7'].title, w.last().rounds['DM-7'].problem], [['triage ready', '1 row'], null])
})

test('a round\'s comments and the pull requests it leaves out come from the lists', opts, async () => {
	const mine = [workPr(7), workPr(8, { tickets: ['DM-7'], draft: true })]
	const w = world({ rounds: over('triage-ready'), raw: raw({ live: answer({ my_work: mine, open: [queuePr(7, { url: null })] }) }) })
	const r = whole('DM-7')
	w.whole = { 'DM-7': { round: { ...r, rows: [{ ...r.rows[0], path: null }] } } }
	await w.step()
	const drawn = w.last().rounds['DM-7']
	assert.ok(drawn.rows[0].location.url?.endsWith('/7/overview?commentId=20215'))
	assert.deepEqual(drawn.also.map(pr => pr.split(' ')[1]), ['#8'], 'a hidden one too')
	assert.equal(JSON.stringify(w.last()).includes('listedPrs'), false)
})

test('a pull request one list gives with no address has the one another gives', opts, async () => {
	const live = answer({ my_work: [], open: [queuePr(7, { url: null })] })
	const w = world({ rounds: over('triage-ready'), raw: raw({ live, bot: answer({ me: BOT, open: [queuePr(7)] }) }) })
	const r = whole('DM-7')
	w.whole = { 'DM-7': { round: { ...r, rows: [{ ...r.rows[0], path: null }] } } }
	await w.step()
	assert.ok(w.last().rounds['DM-7'].rows[0].location.url?.endsWith('/7/overview?commentId=20215'))
})

test('a press not told is remembered through a look that cannot read its round', opts, async () => {
	for (const phase of ['approved', null]) {
		const w = world({ rounds: over('triage-ready') })
		await w.step()
		const unreadable = { rounds: [{ key: 'DM-7', error: 'half written' }], relay: relay(), error: null }
		w.carry = async () => {
			w.rounds = unreadable
			return { state: 'failed', text: 'x', untold: { key: 'DM-7', round: 1, phase, what: 'triage approved', env: 'WSL' } }
		}
		w.commands = [command('c1')]
		await w.step()
		assert.deepEqual(w.stored.untold, { 'DM-7': { round: 1, phase, what: 'triage approved', env: 'WSL' } }, `${phase}: as it was made`)
		w.times = 'b'
		await w.step()
		w.rounds = over('approved')
		w.times = 'c'
		await w.step()
		const drawn = w.last().rounds['DM-7']
		assert.deepEqual([w.stored.untold['DM-7']?.phase, drawn.way.retry, drawn.title[0]], ['approved', true, 'session not reached'], String(phase))
	}
})

test('a press that was not sent after all can be retried', opts, async () => {
	const w = world({ rounds: over('approved') })
	await w.step()
	assert.equal(w.last().rounds['DM-7'].way.retry, false)
	w.rounds = { ...w.rounds, relay: { ...relay(), requests: [request('DM-7', { result: { outcome: 'needs-yes', text: 'x', at: 'x', by: 's', asks: ['resume'] } })] } }
	const run = async (_tool, args) => {
		if (args[0] === 'relay-list') return { json: w.rounds.relay }
		if (args[0] === 'show') return { json: whole('DM-7', 'approved') }
		if (args[0] === 'relay-clear') w.rounds = { ...w.rounds, relay: relay() }
		return { json: {} }
	}
	w.carry = c => carryOut(c, { ...w.carried.at(-1)[1], run, now: () => w.now, sleep: async () => {} })
	w.commands = [{ ...command('c1', 'decline'), args: { key: 'DM-7', request_id: 'req-1' } }]
	await w.step()
	assert.deepEqual(w.results[0][1], { state: 'done', text: 'Not sent. It stays recorded: Retry sends it after all, or Drop ends the round.' })
	assert.deepEqual([w.last().rounds['DM-7'].way.retry, w.last().rounds['DM-7'].relay], [true, null])
	assert.equal(w.carried[0][1].roundRules, roundRules, 'a press is judged by the same code as the round is drawn by')
})

const MINUTE = 60_000
/** A bridge that was asked for the earlier rounds of a sent round 3. */
async function withEarlier() {
	const w = world({ rounds: over('sent', { round: 3 }), raw: raw({ live: answer({ my_work: [workPr(7, { waiting_on: 'reviewers' })] }) }) })
	w.whole = { 'DM-7': { round: whole('DM-7', 'sent', { round: 3 }) } }
	await w.step()
	assert.equal(w.last().rounds['DM-7'].earlier, null)
	w.carry = async () => ({ state: 'done', text: 'Shown.', earlier: { key: 'DM-7', round: 3, rounds: [whole('DM-7', 'sent', { round: 1 }), { round: 2, error: 'x' }] } })
	w.commands = [command('c1', 'earlier')]
	await w.step()
	return w
}
const shownEarlier = w => w.last().rounds['DM-7']?.earlier?.map(x => x.round) ?? null

test('the earlier rounds asked for go out with their round, in nothing else, and are not kept on disk', opts, async () => {
	const w = await withEarlier()
	assert.deepEqual(shownEarlier(w), [2, 1])
	assert.deepEqual(w.results, [['c1', { state: 'done', text: 'Shown.' }]])
	assert.equal('earlier' in w.stored, false)
	assert.equal(JSON.stringify(w.stored).includes('"rounds"'), false)
	await w.step(20 * MINUTE)
	assert.deepEqual(shownEarlier(w), [2, 1])
})

test('the earlier rounds are forgotten half an hour after they were asked for', opts, async () => {
	const w = await withEarlier()
	await w.step(29 * MINUTE)
	assert.deepEqual(shownEarlier(w), [2, 1])
	await w.step(READ_EVERY_MS)
	assert.equal(shownEarlier(w), null)
})

test('the earlier rounds are forgotten with the round they were asked under, though its number came back', opts, async () => {
	const w = await withEarlier()
	const back = w.rounds
	const whole3 = w.whole
	w.rounds = over('triage-ready', { round: 4 })
	w.whole = { 'DM-7': { round: whole('DM-7', 'triage-ready', { round: 4 }) } }
	w.times = 'b'
	await w.step()
	assert.equal(shownEarlier(w), null)
	Object.assign(w, { rounds: back, whole: whole3, times: 'c' })
	await w.step()
	assert.equal(shownEarlier(w), null)
})

test('the earlier rounds are forgotten once their key is no longer shown', opts, async () => {
	const w = await withEarlier()
	const back = w.rounds
	w.rounds = { rounds: [], relay: relay(), error: null }
	w.times = 'b'
	await w.step()
	Object.assign(w, { rounds: back, times: 'c' })
	await w.step()
	assert.deepEqual([w.last().rounds['DM-7'].round, shownEarlier(w)], [3, null])
})

test('a pull request only the queue to review holds gives its comments an address', opts, async () => {
	const w = world({ rounds: over('triage-ready'), raw: raw({ live: answer({ my_work: [], open: [queuePr(7)] }) }) })
	const r = whole('DM-7')
	w.whole = { 'DM-7': { round: { ...r, rows: [{ ...r.rows[0], path: null }] } } }
	await w.step()
	assert.ok(w.last().rounds['DM-7'].rows[0].location.url?.endsWith('/7/overview?commentId=20215'))
})

test('the earlier rounds of one key are held at a time', opts, async () => {
	const w = world({ rounds: { rounds: [round('DM-7', 'triage-ready'), round('DM-8', 'triage-ready')], relay: relay(), error: null } })
	await w.step()
	const shown = () => ['DM-7', 'DM-8'].map(key => w.last().rounds[key].earlier?.length ?? null)
	w.carry = async c => ({ state: 'done', text: 'Shown.', earlier: { key: c.args.key, round: 1, rounds: [{ round: 0, error: 'x' }] } })
	w.commands = [command('c1', 'earlier')]
	await w.step()
	assert.deepEqual(shown(), [1, null])
	w.commands = [{ ...command('c2', 'earlier'), args: { key: 'DM-8' } }]
	await w.step()
	assert.deepEqual(shown(), [null, 1])
})

test('why a read failed is posted without where on this machine it was', opts, async () => {
	const why = 'could not read C:\\Users\\Jo Doe\\store\\a.json: denied'
	const w = world({ raw: raw({ errors: { mine: why, bot: why, jira: why } }), rounds: { rounds: null, relay: null, error: why } })
	await w.step()
	const { mine, bot, jira, rounds, ...rest } = w.last().errors
	assert.deepEqual([mine, bot, jira, rounds], Array(4).fill('could not read a.json: denied'))
	assert.deepEqual(Object.values(rest), [null], 'none stays none')
	w.loaded = new Error('it was not found: C:\\Users\\Jo Doe\\plugins\\known.json names none')
	await w.step(READ_EVERY_MS)
	assert.ok(Object.values(w.last().errors).includes('it was not found: known.json names none'))
})

test('why the usage page cannot be shown is posted without where on this machine it was', opts, async () => {
	const why = 'could not read C:\\Users\\Jo Doe\\plugins\\page.ts: denied'
	const at = async (loaded, over = {}) => {
		const w = world(over)
		w.loaded = loaded instanceof Error ? loaded : { ...w.loaded, ...loaded }
		await w.step()
		return JSON.stringify(w.last().auto)
	}
	const throws = () => { throw new Error(why) }
	const broken = Object.fromEntries(Object.keys(autoRules).map(name => [name, typeof autoRules[name] === 'function' ? throws : autoRules[name]]))
	for (const loaded of [new Error(why), { auto: null, autoError: why }, { auto: broken }]) {
		const page = await at(loaded)
		assert.ok(page.includes('could not read page.ts: denied'), page)
		assert.equal(page.includes('Jo Doe'), false)
	}
})

test('a press while the page\'s code cannot be loaded says why without where on this machine it was', opts, async () => {
	const w = world({ commands: [command('c1')], loaded: new Error('could not read C:\\Users\\Jo Doe\\plugins\\known.json: denied') })
	await w.step()
	const { state, text } = w.results[0][1]
	assert.deepEqual([state, text.endsWith('so nothing was done: could not read known.json: denied')], ['failed', true], text)
	assert.ok(w.logged.some(l => l.includes('Jo Doe') && l.includes('so nothing was done')), 'the log keeps the whole of it')
})
