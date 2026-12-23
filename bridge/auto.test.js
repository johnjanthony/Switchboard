import assert from 'node:assert/strict'
import { test } from 'node:test'

import { drawAuto, readLocal, readShared } from './auto.js'
import { BOT, ME, NOW, answer, queuePr, relay, round, workPr } from './fixtures.js'
import { autoRules, rules, skip } from './real-rules.js'

const opts = { skip }
const MIN = 60_000
const ago = minutes => NOW - minutes * MIN
const iso = ms => new Date(ms).toISOString()

/** The settings with every switch on and nothing held, as the file holds them. */
const settings = (over = {}) => ({
	version: 1, level: 'review-send', cushions: { five_hour: 0, seven_day: 0 }, runner: null, stopped: null, triage: true, replies: true,
	triageLimits: { cushions: { five_hour: 0, seven_day: 0 } }, roundsStopped: null, ...over,
})
// Nearly unused windows, so no limit holds unless a test says so.
const readings = (five = 0, seven = 0) => [
	{ kind: 'five_hour', percentUsed: five, resetsAt: iso(NOW + 150 * MIN), at: ago(1) },
	{ kind: 'seven_day', percentUsed: seven, resetsAt: iso(NOW + 84 * 60 * MIN), at: ago(1) },
]
const person = (name, over = {}) => ({
	name, display: name, mine: false, last_seen: ago(1), panes: 1, state: 'available', until: null, window: null, busy_with: null, stopped_why: null,
	sends: true, machines: [{ machine: 'pc', platform: 'win32', state: 'available', until: null, window: null }], detail: { windows: [] }, jira_hold: null, sends_held: null,
	version: '8.7.1', tool_version: '8.7.1', last: null, ...over,
})
const me = (over = {}) => person(ME.name, { mine: true, display: ME.display_name, ...over })
const closed = me({ state: 'not_running', panes: 0, machines: [], last: { state: 'closed', until: null, at: ago(9) } })
const sharing = { on: true, projects: ['DM'] }

const raw = (over = {}) => ({ sessions: [], botSessions: [], live: answer(), bot: answer({ me: BOT }), jira: {}, merges: {}, records: {}, errors: { mine: null, bot: null, jira: null }, ...over })
const draw = (over = {}, { rounds = [], listing = relay() } = {}) => drawAuto(autoRules, rules, {
	local: { settings: settings(over.settings), readings: over.readings ?? readings(), queue: over.queue ?? null, error: null, at: iso(NOW) },
	shared: { sharing: over.sharing === undefined ? sharing : over.sharing, people: over.people ?? [me()], error: over.peopleError ?? null, at: iso(over.peopleAt ?? NOW) },
}, raw(over.raw), { rounds, relay: listing, error: null }, {}, NOW, {})

const mine = (id, over) => queuePr(id, { reviewer: true, ...over })
const quiet = { activity_at: ago(30) }
const waits = id => ({ live: answer({ my_work: [workPr(id)] }), records: { [`DM-${id}`]: { record: { key: `DM-${id}`, session_id: 's1', env: 'WIN', cwd: 'C:/x', handing_off: null } } } })

test('reviews: something quiet long enough starts at the pane\'s next look', opts, () => {
	const { reviews } = draw({ raw: { live: answer({ open: [mine(1, quiet)] }) } })
	assert.deepEqual(reviews.next, { kind: 'ready', at: null, window: null, text: null })
	assert.deepEqual(reviews.on, { review: true, send: true })
})

test('reviews: with everything too fresh, the time is when the first of it has been quiet for 10 minutes', opts, () => {
	const { reviews } = draw({ raw: { live: answer({ open: [mine(1, { activity_at: ago(2) }), mine(2, { activity_at: ago(6) })] }) } })
	assert.deepEqual([reviews.next.kind, reviews.next.at], ['quiet', ago(6) + 10 * MIN])
})

test('reviews: nothing waiting', opts, () => {
	assert.equal(draw().reviews.next.kind, 'nothing')
	// Not in a project whose reviews are shared, approved already, a draft, or listing the review bot too: none is yours to be started.
	const open = [mine(1, { ...quiet, project: 'IR' }), mine(2, { ...quiet, my_status: 'APPROVED' }), mine(3, { ...quiet, draft: true }), mine(4, quiet)]
	const bot = answer({ me: BOT, open: [queuePr(4, quiet)] })
	assert.equal(draw({ settings: { level: 'review' }, raw: { live: answer({ open }), bot } }).reviews.next.kind, 'nothing')
	// Once the bot has approved it the list offers it to you again, but the mode still leaves it.
	const approved = answer({ me: BOT, open: [queuePr(4, { ...quiet, my_status: 'APPROVED' })] })
	assert.equal(draw({ settings: { level: 'review' }, raw: { live: answer({ open: [mine(4, quiet)] }), bot: approved } }).reviews.next.kind, 'nothing')
})

test('reviews: the review bot\'s pull requests count only while Send is on', opts, () => {
	const bot = answer({ me: BOT, open: [queuePr(4, quiet)] })
	assert.equal(draw({ raw: { bot } }).reviews.next.kind, 'ready')
	assert.equal(draw({ settings: { level: 'review' }, raw: { bot } }).reviews.next.kind, 'nothing')
})

test('reviews: your own pull request is never the review bot\'s to start from here', opts, () => {
	const bot = answer({ me: BOT, open: [queuePr(4, { ...quiet, author: ME.display_name, author_name: ME.name })] })
	assert.equal(draw({ raw: { bot } }).reviews.next.kind, 'nothing')
})

test('reviews: Jira not reached for a ticket holds that one only', opts, () => {
	const failed = { 'DM-1': { at: NOW, answer: { error: 'HTTP 500', kind: 'ticket' } } }
	const one = draw({ raw: { live: answer({ open: [mine(1, quiet)] }), jira: failed } }).reviews.next
	assert.equal(one.kind, 'blocked')
	assert.match(one.text, /Jira/)
	assert.equal(draw({ raw: { live: answer({ open: [mine(1, quiet), mine(2, quiet)] }), jira: failed } }).reviews.next.kind, 'ready')
})

test('a usage limit holds until the window frees, reviews and triage each by their own', opts, () => {
	const d = draw({ readings: readings(80, 0), settings: { triageLimits: { cushions: { five_hour: -50, seven_day: 0 } } } })
	assert.deepEqual([d.reviews.next.kind, d.reviews.next.window], ['floor', 'five_hour'])
	assert.ok(d.reviews.next.at > NOW && d.reviews.next.at <= NOW + 150 * MIN)
	assert.notEqual(d.triage.next.kind, 'floor')
})

test('a window nobody has reported holds with no time', opts, () => {
	const { next } = draw({ readings: [] }).reviews
	assert.deepEqual([next.kind, next.at], ['floor', null])
	assert.match(next.text, /reading/)
})

test('a switch that is off says so', opts, () => {
	const d = draw({ settings: { level: 'off', triage: false, replies: false } })
	assert.deepEqual([d.reviews.next.kind, d.triage.next.kind], ['off', 'off'])
	assert.deepEqual([d.reviews.on, d.triage.on], [{ review: false, send: false }, { triage: false, replies: false }])
})

test('a stop shows while either switch of its pair is on, and is not the other pair\'s', opts, () => {
	const why = { at: ago(5), why: 'a review failed' }
	const send = draw({ settings: { level: 'send', stopped: why } })
	assert.deepEqual([send.reviews.next.kind, send.reviews.next.text, send.reviews.stopped], ['stopped', 'a review failed', 'a review failed'])
	assert.equal(send.triage.stopped, null)
	assert.deepEqual([send.reviews.stopped_at, send.triage.stopped_at], [why.at, null])
	const respond = draw({ settings: { triage: false, roundsStopped: why } })
	assert.deepEqual([respond.triage.next.kind, respond.reviews.stopped], ['stopped', null])
	const off = draw({ settings: { level: 'off', stopped: why } })
	assert.deepEqual([off.reviews.next.kind, off.reviews.stopped], ['off', null])
})

test('what holds the open pane\'s reviews holds no triage', opts, () => {
	for (const [state, says] of [['busy', /review is running/], ['asking', /question/], ['unshared', /shared/]]) {
		const d = draw({ people: [me({ state })], raw: { ...waits(7), live: answer({ my_work: [workPr(7)], open: [mine(1, quiet)] }) } })
		assert.equal(d.reviews.next.kind, 'held', state)
		assert.match(d.reviews.next.text, says)
		assert.equal(d.triage.next.kind, 'ready', state)
	}
})

test('a reload the pane needs holds both', opts, () => {
	const d = draw({ people: [me({ state: 'stopped', stopped_why: 'versions differ', sends_held: 'versions differ' })] })
	for (const part of [d.reviews, d.triage]) {
		assert.equal(part.next.kind, 'held')
		assert.match(part.next.text, /reload/)
	}
})

test('triage: feedback quiet long enough starts at the pane\'s next look, fresher feedback at a time', opts, () => {
	assert.equal(draw({ raw: waits(7) }).triage.next.kind, 'ready')
	const w = waits(7)
	// Triage waits 5 minutes, half of what a review does.
	w.live.my_work[0].waiting_since = ago(4)
	const { next } = draw({ raw: w }).triage
	assert.deepEqual([next.kind, next.at], ['quiet', ago(4) + 5 * MIN])
	assert.equal(draw().triage.next.kind, 'nothing')
})

test('triage: a round at work holds the next one', opts, () => {
	const { next } = draw({ raw: waits(7) }, { rounds: [round('DM-9', 'fixing', { at_work: true })] }).triage
	assert.equal(next.kind, 'held')
	assert.match(next.text, /already/)
})

test('triage: what waits but cannot start says why', opts, () => {
	const at = (record, listing, over = {}) => {
		const w = waits(7)
		w.records = { 'DM-7': record === null ? null : { record: { ...w.records['DM-7'].record, ...record } } }
		return draw({ raw: w, ...over }, { listing }).triage.next
	}
	const busy = relay()
	busy.live.WIN = [{ sessionId: 's1', kind: 'interactive', status: 'busy', waitingFor: null, cwd: 'C:/x', id: null, name: 'x' }]
	for (const [next, says] of [
		[at({}, busy), /busy/], [at({ handing_off: { at: iso(NOW) } }), /handed/], [at({ env: 'WSL' }), /WSL/], [at(null), /session/],
	]) {
		assert.equal(next.kind, 'blocked')
		assert.match(next.text, says)
	}
	// With no pane open, nothing says which environment the next one opens in.
	assert.equal(at({ env: 'WSL' }, relay(), { people: [closed] }).kind, 'ready')
})

test('the environment is the running session\'s own where it is known', opts, () => {
	const listing = relay()
	listing.live.WSL = [{ sessionId: 'pane-1', kind: 'interactive', status: 'idle', waitingFor: null, cwd: '/x', id: null, name: 'x' }]
	const over = { settings: { runner: { claudeSession: 'pane-1', beatAt: ago(1) } }, raw: waits(7) }
	assert.match(draw(over, { listing }).triage.next.text ?? '', /Windows/)
})

test('whether a pane is open: by your own row, by a beating session, or not known', opts, () => {
	assert.equal(draw().pane_open, true)
	assert.equal(draw({ people: [closed] }).pane_open, false)
	assert.equal(draw({ people: [closed], settings: { runner: { claudeSession: 'x', beatAt: ago(1) } } }).pane_open, true)
	assert.equal(draw({ people: [], peopleError: 'VPN down' }).pane_open, null)
	// Shared mode on and you in no row: no pane of yours has published for a week.
	assert.equal(draw({ people: [person('alee')] }).pane_open, false)
})

test('the limits are what the pane works out, under or not, whether or not the switch is on', opts, () => {
	const d = draw({ readings: readings(60, 0), settings: { level: 'off', cushions: { five_hour: 10, seven_day: 0 } } })
	assert.deepEqual(d.reviews.limits, [
		{ window: 'five_hour', needs: 60, cushion: 10, under: true }, { window: 'seven_day', needs: 50, cushion: 0, under: false },
	])
	assert.equal(d.triage.limits[0].cushion, 0)
	assert.deepEqual(draw({ readings: [] }).reviews.limits[0], { window: 'five_hour', needs: null, cushion: 0, under: true })
})

test('the team is the others, in the Team box\'s words, with who is next when nobody is free', opts, () => {
	const held = person('Ann Lee', { state: 'held', until: NOW + 60 * MIN, window: 'five_hour' })
	const { team } = draw({ people: [me(), held] })
	assert.deepEqual(team.rows.map(r => r.name), ['Ann Lee'])
	assert.match(team.rows[0].status, /^held until .*5-hour floor/)
	assert.match(team.next, /^Next available: Ann Lee/)
	assert.equal(team.rows[0].tone, 'warn')
	assert.ok(team.rows[0].detail.length > 0)
	assert.equal(draw({ people: [me(), person('Bo')] }).team.next, null)
})

test('a team that could not be read keeps its last rows, with why', opts, () => {
	const { team } = draw({ people: [person('Bo')], peopleError: 'VPN down' })
	assert.equal(team.rows.length, 1)
	assert.match(team.error, /VPN down/)
	assert.match(draw({ sharing: { on: false, projects: [] }, people: [] }).team.note, /shared store/)
})

test('with shared mode off no review can start', opts, () => {
	const { next } = draw({ sharing: { on: false, projects: [] }, people: [], raw: { live: answer({ open: [mine(1, quiet)] }) } }).reviews
	assert.equal(next.kind, 'held')
	assert.match(next.text, /shared/)
})

test('settings that cannot be read are never drawn as off', opts, () => {
	const d = drawAuto(autoRules, rules, {
		local: { settings: null, readings: readings(), error: 'locked', at: null }, shared: { sharing, people: [me(), person('Bo')], error: null, at: iso(NOW) },
	}, raw(), { rounds: [], relay: relay(), error: null }, {}, NOW, {})
	assert.deepEqual([d.reviews, d.triage, d.errors.settings, d.team.rows.length], [null, null, 'locked', 1])
})

test('lists not read yet leave what waits unknown', opts, () => {
	const d = drawAuto(autoRules, rules, {
		local: { settings: settings(), readings: readings(), error: null, at: iso(NOW) }, shared: { sharing, people: [me()], error: null, at: iso(NOW) },
	}, null, { rounds: null, relay: null, error: 'x' }, {}, NOW, {})
	assert.deepEqual([d.reviews.next.kind, d.triage.next.kind], ['unknown', 'unknown'])
})

const files = texts => ({ read: async name => (texts[name] instanceof Error ? Promise.reject(texts[name]) : texts[name] ?? null) })
const file = o => JSON.stringify({ ...o, pace: true })

test('the settings file: read, missing, unreadable, or not one this bridge knows', opts, async () => {
	const good = await readLocal(autoRules, files({ auto: file(settings()), usage: JSON.stringify({ version: 1, readings: readings() }) }), NOW)
	assert.deepEqual([good.settings.level, good.readings.length, good.error], ['review-send', 2, null])
	const none = await readLocal(autoRules, files({}), NOW)
	assert.deepEqual([none.settings.level, none.readings, none.error], ['off', [], null])
	const locked = await readLocal(autoRules, files({ auto: new Error('EBUSY') }), NOW)
	assert.deepEqual([locked.settings, locked.error], [null, 'EBUSY'])
	for (const text of ['{', file(settings({ version: 2 }))]) {
		const bad = await readLocal(autoRules, files({ auto: text }), NOW)
		assert.equal(bad.settings, null)
		assert.match(bad.error, /not settings/)
	}
})

test('usage readings that cannot be read leave the settings standing', opts, async () => {
	const r = await readLocal(autoRules, files({ auto: file(settings()), usage: new Error('EBUSY') }), NOW)
	assert.deepEqual([r.settings.level, r.readings], ['review-send', []])
})

test('the team and the shared store are read by cerebro\'s tool, each failing alone', async () => {
	const dir = { dir: 'C:/x/findings-store', shared: 'https://blob', shared_projects: ['DM'], shared_ready: true, shared_reason: null }
	const run = answers => async (_tool, args) => answers[args[0]]
	const good = await readShared(run({ dir: { json: dir }, people: { json: { people: [person('Bo')] } } }), null, NOW)
	assert.deepEqual([good.sharing, good.people.length, good.error], [{ on: true, projects: ['DM'] }, 1, null])
	const lost = await readShared(run({ dir: { json: dir }, people: { error: 'VPN down', code: 1 } }), good, NOW + MIN)
	assert.deepEqual([lost.people.length, lost.error, lost.at], [1, 'VPN down', good.at])
	const unready = await readShared(run({ dir: { json: { ...dir, shared_ready: false, shared_reason: 'no az' } }, people: { error: 'x' } }), null, NOW)
	assert.deepEqual(unready.sharing, { on: false, projects: ['DM'], notReady: { reason: 'no az' } })
	const nothing = await readShared(run({ dir: { error: 'broken' }, people: { error: 'broken' } }), good, NOW)
	assert.deepEqual([nothing.sharing, nothing.error], [good.sharing, 'broken'])
})

test('a queue that could not be read promises no start from the rows of before', opts, () => {
	const live = answer({ my_work: [workPr(7)], open: [mine(1, quiet)] })
	const d = draw({ raw: { ...waits(7), live, errors: { mine: 'VPN down', bot: null, jira: null } } })
	for (const part of [d.reviews, d.triage]) {
		assert.equal(part.next.kind, 'unknown')
		assert.match(part.next.text, /could not be read.*VPN down/)
	}
})

test('the review bot\'s rows of before are left out while its queue cannot be read', opts, () => {
	const errors = { mine: null, bot: 'no login', jira: null }
	const bot = answer({ me: BOT, open: [queuePr(4, quiet)] })
	const only = draw({ raw: { bot, errors } }).reviews.next
	assert.equal(only.kind, 'unknown')
	assert.match(only.text, /review bot.*no login/)
	assert.equal(draw({ raw: { bot, errors, live: answer({ open: [mine(1, quiet)] }) } }).reviews.next.kind, 'ready')
	assert.equal(draw({ settings: { level: 'review' }, raw: { bot, errors } }).reviews.next.kind, 'nothing')
})

test('a Jira that answers nothing at all holds every ticket of yours', opts, () => {
	const live = answer({ open: [mine(1, quiet)] })
	const { next } = draw({ raw: { live, jiraLost: true, errors: { mine: null, bot: null, jira: 'HTTP 401' } } }).reviews
	assert.equal(next.kind, 'blocked')
	assert.match(next.text, /Jira/)
})

const failed = id => ({ version: 1, claudeSession: 'pane-1', paused: false, running: null, waiting: [], held: [], busy: [], failed: [{ session: `DM-rpdmx-${id}`, pr: { project: 'DM', repo: 'rpdmx', id }, kind: 'review', queuedAt: ago(20), reason: 'ended', failedAt: ago(10) }] })

test('a review that failed in the running pane\'s queue starts nothing until its Retry', opts, () => {
	const over = { settings: { runner: { claudeSession: 'pane-1', beatAt: ago(1) } }, queue: failed(1) }
	const { next } = draw({ ...over, raw: { live: answer({ open: [mine(1, quiet)] }) } }).reviews
	assert.equal(next.kind, 'blocked')
	assert.match(next.text, /failed.*Retry/)
	assert.equal(draw({ ...over, raw: { live: answer({ open: [mine(1, quiet), mine(2, quiet)] }) } }).reviews.next.kind, 'ready')
})

test('your own state is not believed once it is a quarter of an hour old', opts, () => {
	const over = { people: [me({ state: 'busy' })], peopleError: 'VPN down', raw: { live: answer({ open: [mine(1, quiet)] }) } }
	assert.equal(draw({ ...over, peopleAt: ago(14) }).reviews.next.kind, 'held')
	const old = draw({ ...over, peopleAt: ago(16) })
	assert.deepEqual([old.reviews.next.kind, old.pane_open], ['ready', null])
})

test('a store not read yet is not said to be your pull requests', opts, () => {
	const { next } = draw({ sharing: null, people: [], raw: { live: answer({ open: [mine(1, quiet)] }) } }).reviews
	assert.equal(next.kind, 'unknown')
	assert.match(next.text, /shared findings store/)
})

test('the running session\'s queue is read beside the settings, and one that cannot be is none', opts, async () => {
	const auto = file(settings({ runner: { claudeSession: 'pane-1', beatAt: NOW } }))
	const asked = []
	const with_ = queue => ({ ...files({ auto }), queue: async id => { asked.push(id); return queue() } })
	assert.equal((await readLocal(autoRules, with_(() => JSON.stringify(failed(1))), NOW)).queue.failed.length, 1)
	assert.equal((await readLocal(autoRules, with_(() => { throw new Error('EBUSY') }), NOW)).queue, null)
	assert.equal((await readLocal(autoRules, with_(() => '{'), NOW)).queue, null)
	assert.deepEqual(asked, ['pane-1', 'pane-1', 'pane-1'])
})
