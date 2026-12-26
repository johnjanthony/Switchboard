import { expect, test } from 'claude-code/testing'

import type { World } from './harness'
import { inboxPolls, LOADED, postsTo, runCommand, startSession, step, world } from './harness'

type $ = Parameters<typeof startSession>[0]
const HOME = { HOME: 'C:/Users/J' }
const PATH = 'C:/Users/J/.claude/projects/C--Work-X/S1.jsonl'
const TITLE = { name: 'Fix undo', source: 'ai-title' }
const ROW = `${JSON.stringify({ type: 'ai-title', aiTitle: 'Fix undo', sessionId: 'S1' })}\n`
const COMMANDS = { commands: [{ name: 'simplify', description: 'Tidy the code' }] }
const ROWS = [{ role: 'user' as const, text: 'hi', toolUses: [] }]

const seen = (w: World) => postsTo(w, '/seen').map(s => [s.url.split('/sessions/')[1], s.body])
const telemetry = (w: World, sessionId = 'S1') => postsTo(w, `/sessions/${sessionId}/telemetry`).map(s => s.body)
const commands = (w: World, sessionId = 'S1') => postsTo(w, `/sessions/${sessionId}/commands`).map(s => s.body)

// A gate a test holds shut, and the way to open it.
function gate(): [Promise<void>, () => void] {
	let open = (): void => {}
	const shut = new Promise<void>(resolve => { open = resolve })
	return [shut, open]
}

async function poll(w: World, answer: Record<string, unknown> = {}): Promise<void> {
	w.inbox.push(answer)
	await w.clock.advance(2000)
	await w.clock.settle()
}

// Lets this many pauses between two tries go by.
async function pauses(w: World, count: number): Promise<void> {
	for (let i = 0; i < count; i += 1) {
		await w.clock.advance(2000)
		await w.clock.settle()
	}
}

// What the debug log says of the reports of a new session.
const told = (w: World) => w.logs.filter(l => l.to === 'debug' && l.text.includes(' the new session')).map(l => l.text)

// S1, cleared and resumed, with the server's answer to the resume held back.
async function resumeUnanswered($: $, w: World): Promise<() => Promise<void>> {
	await startSession($, w)
	await $.session.load({ messages: [] })
	await w.clock.settle()
	const [shut, open] = gate()
	w.seenGate = shut
	w.sent = []
	await $.session.load({ id: 'S1' })
	await w.clock.settle()
	return async () => {
		w.sent = []
		open()
		await w.clock.settle()
	}
}

test('/clear and /branch tell the server the new id, where it runs and whether it is a terminal', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	expect(await $.session.load({ messages: [] })).toEqual(LOADED)
	w.cwd = 'C:/Work/Y'
	expect(await $.session.load({ messages: ROWS })).toEqual(LOADED)
	await w.clock.settle()
	expect(seen(w)).toEqual([
		['S2/seen', { cwd: 'C:/Work/X', interactive: true, resumed: false }],
		['S3/seen', { cwd: 'C:/Work/Y', interactive: true, resumed: false }],
	])
})

test('/resume says so', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	expect(seen(w)).toEqual([['S7/seen', { cwd: 'C:/Work/X', interactive: true, resumed: true }]])
})

test('/resume of the session already running is reported, and tried again, since the engine ends it first', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w)
	w.seenStatus = 503
	await $.session.end({ sessionId: 'S1', reason: 'resume', resume: { id: 'S1' } })
	await $.session.load({ id: 'S1' })
	await w.clock.settle()
	w.seenStatus = 200
	w.sent = []
	await pauses(w, 2)
	expect(seen(w)).toEqual([['S1/seen', { cwd: 'C:/Work/X', interactive: true, resumed: true }]])
	expect(telemetry(w)).toContainEqual({ background_agents: 0, can_hand_off: true })
})

test('a session that is no terminal says that too', async ($, on) => {
	const w = world(on)
	await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
	await $.session.load({ messages: [] })
	await w.clock.settle()
	expect(seen(w)).toEqual([['S2/seen', { cwd: 'C:/Work/X', interactive: false, resumed: false }]])
})

test('/rewind keeps the id, and a refused swap the session: neither is reported', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.session.load({ id: 'S1', messages: ROWS })
	w.loadRefused = true
	expect(await $.session.load({ id: 'S7' })).toEqual(LOADED)
	await w.clock.settle()
	expect(seen(w)).toEqual([])
})

test('a reload after a /clear is a reload of the new session', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.session.load({ messages: [] })
	await startSession($, w)
	expect(postsTo(w, '/session_start').map(s => [s.body?.session_id, s.body?.reload])).toEqual([['S1', false], ['S2', true]])
})

test('a server that never answers does not hold the swap up', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.hangFetch = true
	expect(await $.session.load({ messages: [] })).toEqual(LOADED)
	await w.clock.settle()
	expect(seen(w)).toHaveLength(1)
	await w.clock.advance(3500)
	await w.clock.settle()
	expect(seen(w)).toHaveLength(2)
	await $.session.load({ messages: [] })
	await w.clock.advance(3500)
	await w.clock.settle()
	expect(told(w)).toHaveLength(1)
	expect(told(w)[0]).toContain('no answer within 1500 ms')
	// Let the tries end with the test.
	w.hangFetch = false
	await pauses(w, 2)
})

test('a report the server does not take goes again until it does, while polls and a turn go on', async ($, on) => {
	const w = world(on)
	w.commands = [{ name: 'simplify', description: 'Tidy the code' }]
	w.skills = ['simplify']
	await startSession($, w)
	w.seenStatus = 503
	expect(await $.session.load({ id: 'S7' })).toEqual(LOADED)
	await w.clock.settle()
	const polls = inboxPolls(w).length
	await pauses(w, 1)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	expect(seen(w)).toHaveLength(2)
	expect(inboxPolls(w).length).toBeGreaterThan(polls)
	expect(commands(w, 'S7')).toEqual([])
	w.seenStatus = 200
	w.sent = []
	await pauses(w, 1)
	expect(seen(w)).toEqual([['S7/seen', { cwd: 'C:/Work/X', interactive: true, resumed: true }]])
	expect(telemetry(w, 'S7')).toContainEqual({ model: 'claude-opus-5-5', effort: 'high' })
	expect(commands(w, 'S7')).toEqual([COMMANDS])
	await pauses(w, 5)
	expect(seen(w)).toHaveLength(1)
	expect(told(w)).toEqual(['switchboard: reported the new session on try 3, after: answered 503'])
})

test('after 30 tries the mod gives up, with one line in the debug log', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.seenStatus = 503
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	await pauses(w, 28)
	expect(seen(w)).toHaveLength(29)
	expect(told(w)).toEqual([])
	await pauses(w, 6)
	expect(seen(w)).toHaveLength(30)
	expect(told(w)).toEqual(['switchboard: could not report the new session (try 30): answered 503'])
})

test('a second swap ends the tries for the session left behind', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.seenStatus = 503
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	w.seenStatus = 200
	await $.session.load({ messages: [] })
	await pauses(w, 5)
	expect(seen(w).map(([path]) => path)).toEqual(['S7/seen', 'S8/seen'])
	expect(told(w)).toEqual(['switchboard: could not report the new session (try 1): answered 503'])
})

test('the end of the session ends the tries, before the next one is bound or the process is gone', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.seenStatus = 503
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	w.seenStatus = 200
	await $.session.end({ sessionId: 'S7', reason: 'clear', resume: { id: 'S7' } })
	await pauses(w, 3)
	expect(seen(w)).toHaveLength(1)
	expect(told(w)).toEqual(['switchboard: could not report the new session (try 1): answered 503'])
})

test('the end of the session before does not end them', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.seenStatus = 503
	await $.session.end({ sessionId: 'S1', reason: 'resume', resume: { id: 'S1' } })
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	w.seenStatus = 200
	await pauses(w, 1)
	expect(seen(w)).toHaveLength(2)
})

test('tries that break off are logged', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.seenStatus = 503
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	w.sessionIdError = 'gone'
	await pauses(w, 1)
	expect(told(w)).toHaveLength(1)
	expect(told(w)[0]).toContain('gone')
})

for (const status of [401, 404]) {
	test(`a ${status} is not asked again`, async ($, on) => {
		const w = world(on)
		await startSession($, w)
		w.seenStatus = status
		await $.session.load({ id: 'S7' })
		await pauses(w, 5)
		expect(seen(w)).toHaveLength(1)
		expect(told(w)).toEqual([`switchboard: could not report the new session (try 1): answered ${status}`])
	})
}

test('a swap goes through although the hook fails, and the failure is logged', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.sessionIdError = 'gone'
	expect(await $.session.load({ messages: [] })).toEqual(LOADED)
	expect(w.sessionId).toBe('S2')
	expect(w.logs.some(l => l.to === 'debug' && l.text.startsWith('switchboard: could not follow a session swap: ') && l.text.includes('gone'))).toBe(true)
})

test('the title and the commands follow the answer, and wait for the next turn when the server refuses', async ($, on) => {
	const w = world(on, HOME)
	w.dirs = ['C--Work-X']
	w.commands = [{ name: 'simplify', description: 'Tidy the code' }]
	w.skills = ['simplify']
	w.files[PATH] = ROW
	const answer = await resumeUnanswered($, w)
	expect([telemetry(w), commands(w)]).toEqual([[], []])
	await answer()
	expect([telemetry(w), commands(w)]).toEqual([[{ title: TITLE }], [COMMANDS]])

	w.seenGate = null
	w.seenStatus = 404
	await $.session.load({ id: 'S5' })
	await w.clock.settle()
	expect(seen(w)).toHaveLength(1)
	expect(commands(w, 'S5')).toEqual([])
})

test('what was reported before the server knew of the resume is reported again', async ($, on) => {
	const w = world(on, HOME)
	w.dirs = ['C--Work-X']
	w.commands = [{ name: 'simplify', description: 'Tidy the code' }]
	w.skills = ['simplify']
	w.modFiles = { 'a.ts': 'one' }
	w.files[PATH] = ''
	const answer = await resumeUnanswered($, w)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await $.session.measure({ context: { tokens: 5, window: 100 }, rateLimits: [], changed: ['context'] })
	await $.session.measure({ context: { tokens: 5, window: 100 }, rateLimits: [], changed: ['cost'] })
	// A title the transcript does not hold: only the report itself can go again.
	await runCommand($, 'rename', 'Mine')
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T1', reason: 'answer' })
	await poll(w)
	const print = telemetry(w).find(body => body !== null && 'mod_fingerprint' in body)
	const model = { model: 'claude-opus-5-5', effort: 'high' }
	const title = { title: { name: 'Mine', source: 'custom-title' } }
	const context = { context: { tokens: 5, window: 100 } }
	const reports = [{ control: { id: null, model: null, effort: null } }, { background_agents: 0, can_hand_off: true }, { waiting_for: null }]
	expect(print).toBeDefined()
	for (const report of [model, title, context, ...reports]) expect(telemetry(w)).toContainEqual(report)
	expect(commands(w)).toEqual([COMMANDS])

	await answer()
	await poll(w)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await w.clock.settle()
	expect(telemetry(w)).toHaveLength(5)
	for (const report of [{ ...model, ...title, ...context }, print, ...reports]) expect(telemetry(w)).toContainEqual(report)
	expect(commands(w)).toEqual([COMMANDS])
	w.sent = []
	await poll(w)
	expect(telemetry(w)).toEqual([])
})

test('a report still under way when the answer comes does not count as told', async ($, on) => {
	const w = world(on)
	const answer = await resumeUnanswered($, w)
	const [shut, open] = gate()
	w.telemetryGate = shut
	await poll(w)
	const control = { control: { id: null, model: null, effort: null } }
	expect(telemetry(w)).toEqual([control])
	await answer()
	expect(telemetry(w)).toEqual([])
	w.telemetryGate = null
	open()
	await w.clock.settle()
	w.sent = []
	await poll(w)
	expect(telemetry(w)).toContainEqual(control)
})

test('the effort the session itself asked for is kept', async ($, on) => {
	const w = world(on)
	const answer = await resumeUnanswered($, w)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await answer()
	await poll(w, { control: { id: 'C1', model: 'sonnet', effort: null } })
	expect(telemetry(w)).toContainEqual({ model: 'sonnet', effort: 'high' })
})

test('a title search under way goes on alone, and its title is reported', async ($, on) => {
	const w = world(on, HOME)
	w.dirs = ['C--Work-X']
	const answer = await resumeUnanswered($, w)
	w.files[PATH] = ROW
	const [shut, open] = gate()
	w.readGate = shut
	w.reads = []
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T1', reason: 'answer' })
	await w.clock.settle()
	await answer()
	expect(w.reads).toEqual([PATH])
	open()
	await w.clock.settle()
	expect(telemetry(w)).toContainEqual({ title: TITLE })
	expect(w.reads).toEqual([PATH])
})

test('an answer for a session the process has left repeats nothing for the next one', async ($, on) => {
	const w = world(on)
	const answer = await resumeUnanswered($, w)
	w.seenGate = null
	await $.session.load({ messages: [] })
	await w.clock.settle()
	await poll(w)
	await answer()
	await poll(w)
	expect(telemetry(w, 'S2')).toEqual([])
})
