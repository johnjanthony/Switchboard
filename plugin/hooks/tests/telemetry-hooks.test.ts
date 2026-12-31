import type { Engine } from 'claude-code/testing'
import { expect, test } from 'claude-code/testing'

import type { World } from './harness'
import { inboxPolls, postsTo, runCommand, startSession, step, world } from './harness'

const PATH = 'C:/Users/J/.claude/projects/C--Work-X/S1.jsonl'
const LIMITS = [{ kind: 'five_hour', percentUsed: 10, resetsAt: '2026-10-10T23:20:00.000Z' }]
const REPORTED = [{ kind: 'five_hour', percent_used: 10, resets_at: '2026-10-10T23:20:00.000Z' }]
const ai = (name: string) => `${JSON.stringify({ type: 'ai-title', aiTitle: name, sessionId: 'S1' })}\n`
const custom = (name: string) => `${JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: 'S1' })}\n`

function telemetry(w: World, sessionId = 'S1'): Array<Record<string, unknown> | null> {
	return postsTo(w, `/sessions/${sessionId}/telemetry`).map(s => s.body)
}

// The title reports alone: a session the server was never told of reports its folder too.
function titles(w: World): Array<Record<string, unknown> | null> {
	return telemetry(w).filter(body => body !== null && 'title' in body)
}

async function turn($: Parameters<typeof startSession>[0], w: World, id: string): Promise<void> {
	await $.turn.start({ text: 'go', turnId: id })
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: id, reason: 'answer' })
	await w.clock.settle()
}

test('a measurement after a model request posts the context and the rate limits', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await $.session.measure({ context: { tokens: 65416, window: 1000000, percent: 7 }, rateLimits: LIMITS, changed: ['context'] })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([
		{ model: 'claude-opus-5-5', effort: 'high' },
		{ context: { tokens: 65416, window: 1000000 }, rate_limits: REPORTED },
	])
})

test('a measurement before any model request, as at startup, leaves the rate limits out', async ($, on) => {
	const w = world(on)
	await $.session.measure({ context: { window: 1000000 }, rateLimits: LIMITS, changed: ['context', 'rateLimits'] })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([{ context: { window: 1000000 } }])
})

test('the rate limits go once per model request, a subagent request included', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-haiku-5-5', agentId: 'A1' })
	await $.session.measure({ context: { tokens: 1, window: 100 }, rateLimits: LIMITS, changed: ['context'] })
	await $.session.measure({ context: { tokens: 2, window: 100 }, rateLimits: LIMITS, changed: ['context'] })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([
		{ context: { tokens: 1, window: 100 }, rate_limits: REPORTED },
		{ context: { tokens: 2, window: 100 } },
	])
})

test('after /clear the new session id sends no rate limits until its own model request', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-haiku-5-5', agentId: 'A1' })
	w.sessionId = 'S2'
	await $.session.measure({ context: { tokens: 1, window: 100 }, rateLimits: LIMITS, changed: ['context', 'rateLimits'] })
	await w.clock.settle()
	expect(telemetry(w, 'S2')).toEqual([{ context: { tokens: 1, window: 100 } }])
})

test('a measurement that moved only cost posts nothing', async ($, on) => {
	const w = world(on)
	await $.session.measure({ context: { window: 1000000 }, rateLimits: [], cost: { usd: 1 }, changed: ['cost'] })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([])
})

test('the main loop model and effort post once, then again only on a change', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await step($, { model: 'claude-opus-5-5', effort: 'xhigh' })
	await step($, { model: 'claude-haiku-5-5' })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([
		{ model: 'claude-opus-5-5', effort: 'high' },
		{ model: 'claude-opus-5-5', effort: 'xhigh' },
		{ model: 'claude-haiku-5-5', effort: null },
	])
})

test('a subagent step reports nothing', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-haiku-5-5', agentId: 'A1' })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([])
})

test('after /clear the new session id reports its model afresh', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	w.sessionId = 'S2'
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await w.clock.settle()
	expect(telemetry(w, 'S1')).toHaveLength(1)
	expect(telemetry(w, 'S2')).toEqual([{ model: 'claude-opus-5-5', effort: 'high' }])
})

test('the title is read after a turn, and posted once', async ($, on) => {
	const w = world(on)
	await startSession($, w) // the transcript is not written yet
	expect(telemetry(w)).toEqual([])
	w.files[PATH] = ai('Fix undo')
	await turn($, w, 'T1')
	await turn($, w, 'T2')
	expect(telemetry(w)).toEqual([{ title: { name: 'Fix undo', source: 'ai-title' } }])
})

test('a title changed with no /rename is reported while the turn still runs', async ($, on) => {
	// As after a handoff: /clear carries the old title over, and another plugin's hook
	// names the session as its first prompt goes in.
	const w = world(on)
	w.files[PATH] = custom('The old ticket')
	await startSession($, w)
	await $.turn.start({ text: 'go', turnId: 'T1' })
	w.files[PATH] += custom('The new ticket')
	await w.clock.advance(12_000)
	expect(titles(w)).toEqual([
		{ title: { name: 'The old ticket', source: 'custom-title' } },
		{ title: { name: 'The new ticket', source: 'custom-title' } },
	])
})

test('only what was added to the transcript is read again, and nothing while it stands still', async ($, on) => {
	const w = world(on)
	w.files[PATH] = custom('One')
	await startSession($, w)
	await w.clock.advance(30_000)
	expect(w.reads).toEqual([PATH])
	const old = w.files[PATH]
	w.files[PATH] += custom('Two')
	await w.clock.advance(12_000)
	expect(w.reads).toEqual([PATH, PATH])
	expect(w.readRanges.at(-1)).toEqual({ offset: old.length, length: custom('Two').length })
	expect(titles(w).at(-1)).toEqual({ title: { name: 'Two', source: 'custom-title' } })
})

test('a transcript over 4 MiB is read in ranges, a row across two of them included', async ($, on) => {
	const w = world(on)
	const filler = `${JSON.stringify({ type: 'user', text: 'x'.repeat(1024 * 1024) })}\n`
	const start = filler.repeat(2)
	const cut = 3 * 1024 * 1024 - start.length - 20
	w.files[PATH] = `${start}${'y'.repeat(cut - 1)}\n${custom('Across')}${filler.repeat(2)}`
	await startSession($, w)
	expect(titles(w)).toEqual([{ title: { name: 'Across', source: 'custom-title' } }])
})

test('a row longer than a range does not stop the search', async ($, on) => {
	const w = world(on)
	w.files[PATH] = `${'z'.repeat(7 * 1024 * 1024)}\n${custom('Behind')}`
	await startSession($, w)
	expect(titles(w)).toEqual([{ title: { name: 'Behind', source: 'custom-title' } }])
})

test('a row still being written is read once it is whole', async ($, on) => {
	const w = world(on)
	const row = custom('Whole')
	w.files[PATH] = ai('First') + row.slice(0, 25)
	await startSession($, w)
	expect(titles(w)).toEqual([{ title: { name: 'First', source: 'ai-title' } }])
	w.files[PATH] = ai('First') + row
	await w.clock.advance(12_000)
	expect(titles(w).at(-1)).toEqual({ title: { name: 'Whole', source: 'custom-title' } })
})

test('a custom title outlives an ai-title that comes after it', async ($, on) => {
	const w = world(on)
	w.files[PATH] = custom('Mine')
	await startSession($, w)
	w.files[PATH] += ai('Generated')
	await w.clock.advance(12_000)
	expect(titles(w)).toEqual([{ title: { name: 'Mine', source: 'custom-title' } }])
})

test('a transcript that became shorter is read from its start', async ($, on) => {
	const w = world(on)
	w.files[PATH] = custom('The first and longer one')
	await startSession($, w)
	w.files[PATH] = custom('Short')
	await w.clock.advance(12_000)
	expect(titles(w).at(-1)).toEqual({ title: { name: 'Short', source: 'custom-title' } })
})

test('a transcript that cannot be read is tried again, and logged once', async ($, on) => {
	const w = world(on)
	w.files[PATH] = custom('Mine')
	w.readError = 'EBUSY: resource busy or locked'
	await startSession($, w)
	await w.clock.advance(30_000)
	expect(titles(w)).toEqual([])
	expect(w.logs.filter(l => l.to === 'debug' && l.text.includes("could not report the session's title"))).toHaveLength(1)
	w.readError = null
	await w.clock.advance(12_000)
	expect(titles(w)).toEqual([{ title: { name: 'Mine', source: 'custom-title' } }])
})

test('a title the server did not take goes again', async ($, on) => {
	const w = world(on)
	w.files[PATH] = custom('Mine')
	w.telemetryStatus = 503
	await startSession($, w)
	const refused = titles(w).length
	expect(refused).toBe(1)
	w.telemetryStatus = 200
	await w.clock.advance(30_000)
	expect(titles(w)).toHaveLength(refused + 1)
})

test('a /rename is reported at once', async ($, on) => {
	const w = world(on)
	w.files[PATH] = ai('Generated')
	await turn($, w, 'T1')
	w.files[PATH] += custom('Mine')
	await runCommand($, 'rename', 'Mine')
	await w.clock.settle()
	expect(titles(w)).toEqual([
		{ title: { name: 'Generated', source: 'ai-title' } },
		{ title: { name: 'Mine', source: 'custom-title' } },
	])
})

test('a title goes again when its name or its source changed, and only then', async ($, on) => {
	const w = world(on)
	w.files[PATH] = ai('One')
	await turn($, w, 'T1')
	for (const name of ['One', 'Two', 'Two']) {
		w.files[PATH] += custom(name)
		await runCommand($, 'rename', name)
		await w.clock.settle()
	}
	expect(titles(w)).toEqual([
		{ title: { name: 'One', source: 'ai-title' } },
		{ title: { name: 'One', source: 'custom-title' } },
		{ title: { name: 'Two', source: 'custom-title' } },
	])
})

test('a session that keeps no transcript reports no title and logs nothing', async ($, on) => {
	const w = world(on)
	w.transcript = ''
	await startSession($, w)
	await w.clock.advance(30_000)
	expect(titles(w)).toEqual([])
	expect(w.logs.filter(l => l.text.includes('title'))).toEqual([])
})

test("another session's transcript names no session but its own", async ($, on) => {
	// The engine has moved on to another session while this one's title was asked for.
	const w = world(on)
	w.transcript = PATH.replace('S1', 'S2')
	w.files[w.transcript] = custom('Not mine')
	await startSession($, w)
	expect(titles(w)).toEqual([])
})

test('one title search runs at a time', async ($, on) => {
	const w = world(on)
	w.files[PATH] = ai('Fix undo')
	let open: () => void = () => {}
	w.readGate = new Promise<void>(resolve => {
		open = resolve
	})
	await $.session.start({ cwd: 'C:/Work/X', surface: 'terminal', isInteractive: true })
	await turn($, w, 'T1')
	await w.clock.advance(12_000)
	expect(w.reads).toEqual([PATH])
	open()
	await w.clock.settle()
	expect(titles(w)).toEqual([{ title: { name: 'Fix undo', source: 'ai-title' } }])
})

test('a main-thread model request reads the session id once', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await w.clock.settle()
	const before = w.sessionIdReads
	await step($, { model: 'claude-opus-5-5', effort: 'xhigh' })
	expect(w.sessionIdReads - before).toBe(1)
})

test('a failing server is logged once per failure streak', async ($, on) => {
	const w = world(on)
	const failures = () => w.logs.filter(l => l.text.includes('telemetry post failed')).length
	const measure = (tokens: number) =>
		$.session.measure({ context: { tokens, window: 100 }, rateLimits: [], changed: ['context'] })
	w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
	await measure(1)
	await measure(2)
	await w.clock.settle()
	expect(failures()).toBe(1)
	w.fetchError = null
	await measure(3)
	await w.clock.settle()
	w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
	await measure(4)
	await w.clock.settle()
	expect(failures()).toBe(2)
})

const VECTOR = '32495c7f04ecccc8c3dddc24cf463335502ae7eb098a8cffce64442bb67c06b5'
const MOD = { 'a.ts': 'one\r\ntwo\n', 'b.ts': 'three' }

function fingerprints(w: World, sessionId = 'S1'): Array<Record<string, unknown> | null> {
	return telemetry(w, sessionId).filter(body => body !== null && 'mod_fingerprint' in body)
}

test('a session reports the fingerprint of its mod once', async ($, on) => {
	const w = world(on)
	w.modFiles = { ...MOD }
	await step($, { model: 'claude-opus-5-5', effort: 'high' })
	await step($, { model: 'claude-sonnet-5-5', effort: 'high' })
	await w.clock.settle()
	expect(fingerprints(w)).toEqual([{ mod_fingerprint: VECTOR }])
})

test('a new session id gets its own fingerprint', async ($, on) => {
	const w = world(on)
	w.modFiles = { ...MOD }
	await step($, { model: 'claude-opus-5-5' })
	w.sessionId = 'S2'
	await step($, { model: 'claude-opus-5-5' })
	await w.clock.settle()
	expect(fingerprints(w, 'S1')).toEqual([{ mod_fingerprint: VECTOR }])
	expect(fingerprints(w, 'S2')).toEqual([{ mod_fingerprint: VECTOR }])
})

test('a mod with no hook files reports no fingerprint', async ($, on) => {
	const w = world(on)
	await step($, { model: 'claude-opus-5-5' })
	await w.clock.settle()
	expect(fingerprints(w)).toEqual([])
})

test('a failed read reports no fingerprint and says why in the debug log', async ($, on) => {
	const w = world(on)
	w.modFiles = { ...MOD }
	w.readError = 'refused'
	await step($, { model: 'claude-opus-5-5' })
	await w.clock.settle()
	expect(fingerprints(w)).toEqual([])
	expect(w.logs.some(l => l.to === 'debug' && l.text.includes('could not fingerprint the mod'))).toBe(true)
})

// What the session was reported as waiting for, in order.
function waits(w: World, sessionId = 'S1'): unknown[] {
	return telemetry(w, sessionId).flatMap(body => (body !== null && 'waiting_for' in body ? [body.waiting_for] : []))
}

const PERMISSION = { status: 'waiting', waitingFor: 'permission prompt' } as const
const INPUT = { status: 'waiting', waitingFor: 'input needed' } as const

// A call held open while the session waits on its dialog; returns what lets it go.
async function openCall($: Engine, w: World, call: { tool: string; agentId?: string }): Promise<() => Promise<void>> {
	let open: () => void = () => {}
	w.toolGate = new Promise<void>(resolve => {
		open = resolve
	})
	const ran = $.tool.call({ ...call, plan: 'do it' } as never).catch(() => undefined)
	await w.clock.settle()
	return async () => {
		open()
		await ran
		w.toolGate = null
	}
}

test('each word the session waits on is reported, and null once it waits no more', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	const words = ['input needed', 'dialog open', 'permission prompt', 'goal proposal', 'sandbox request'] as const
	for (const waitingFor of words) {
		w.state = { status: 'waiting', waitingFor }
		await w.clock.advance(2000)
	}
	w.state = { status: 'busy' }
	await w.clock.advance(2000)
	w.state = { status: 'idle' }
	await w.clock.advance(2000)
	expect(waits(w)).toEqual([...words, null])
})

test('a wait is sent again every minute, and no wait is sent once', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await w.clock.advance(180_000)
	expect(waits(w)).toEqual([null])
	w.state = INPUT
	await w.clock.advance(2000)
	await w.clock.advance(58_000)
	expect(waits(w)).toEqual([null, 'input needed'])
	await w.clock.advance(2000)
	expect(waits(w)).toEqual([null, 'input needed', 'input needed'])
	await w.clock.advance(58_000)
	expect(waits(w)).toHaveLength(3)
})

test('a wait the server did not take goes again at the next poll', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.state = INPUT
	w.telemetryStatus = 429
	await w.clock.advance(4000)
	expect(waits(w)).toEqual(['input needed', 'input needed'])
	w.telemetryStatus = 200
	await w.clock.advance(6000)
	expect(waits(w)).toHaveLength(3)
})

test('a wait goes again once the server took the session for new', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.state = INPUT
	await w.clock.advance(2000)
	await $.session.load({ id: 'S1' })
	await w.clock.settle()
	await w.clock.advance(2000)
	expect(waits(w)).toEqual(['input needed', 'input needed'])
})

test('after /clear the new session id reports its wait afresh', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await w.clock.advance(2000)
	w.sessionId = 'S2'
	await w.clock.advance(2000)
	expect(waits(w, 'S2')).toEqual([null])
})

test("the permission prompt of the main loop's plan is a plan to approve", async ($, on) => {
	const w = world(on)
	await startSession($, w)
	const close = await openCall($, w, { tool: 'ExitPlanMode' })
	w.state = PERMISSION
	await w.clock.advance(2000)
	w.state = INPUT
	await w.clock.advance(2000)
	w.state = PERMISSION
	await w.clock.advance(2000)
	await close()
	await w.clock.advance(2000)
	expect(waits(w)).toEqual(['plan approval', 'input needed', 'plan approval', 'permission prompt'])
})

test("a subagent's plan and another tool's dialog stay a permission prompt", async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.state = PERMISSION
	const sub = await openCall($, w, { tool: 'ExitPlanMode', agentId: 'A1' })
	await w.clock.advance(2000)
	await sub()
	const shell = await openCall($, w, { tool: 'Bash' })
	await w.clock.advance(60_000)
	await shell()
	expect(waits(w)).toEqual(['permission prompt', 'permission prompt'])
})

test('a plan refused at its dialog leaves no plan behind', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.callDecision = 'deny'
	await $.tool.call({ tool: 'ExitPlanMode', plan: 'do it' } as never)
	w.state = PERMISSION
	await w.clock.advance(2000)
	expect(waits(w)).toEqual(['permission prompt'])
})

test('a plan whose call fails, as an aborted one does, leaves no plan behind', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.toolThrows = 'aborted'
	await $.tool.call({ tool: 'ExitPlanMode', plan: 'do it' } as never).catch(() => undefined)
	w.state = PERMISSION
	await w.clock.advance(2000)
	expect(waits(w)).toEqual(['permission prompt'])
})

test('an absent state is reported as no wait, once, and logged once per streak', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	const failures = () => w.logs.filter(l => l.to === 'debug' && l.text.includes("could not read the session's state")).length
	w.state = INPUT
	await w.clock.advance(2000)
	w.state = undefined
	await w.clock.advance(6000)
	expect(waits(w)).toEqual(['input needed', null])
	expect(failures()).toBe(1)
	w.state = INPUT
	await w.clock.advance(2000)
	w.state = undefined
	await w.clock.advance(4000)
	expect(failures()).toBe(2)
})

test('a failed read of the state is reported as no wait, and says why', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.state = INPUT
	await w.clock.advance(2000)
	w.infoError = 'no state here'
	await w.clock.advance(6000)
	expect(waits(w)).toEqual(['input needed', null])
	expect(w.logs.filter(l => l.to === 'debug' && l.text.includes('no state here'))).toHaveLength(1)
	expect(w.logs.some(l => l.text.includes('inbox poll failed'))).toBe(false)
})

test('a telemetry route that hangs holds up neither a phone message nor the polls', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await w.clock.advance(2000)
	w.hangTelemetry = true
	w.state = INPUT
	w.inbox.push({ notices: ['from the phone'] })
	const before = inboxPolls(w).length
	// The poll that finds the message delivers it, before its own post has timed out.
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual(['from the phone'])
	await w.clock.advance(8000)
	expect(inboxPolls(w).length - before).toBe(5)
	expect(w.logs.filter(l => l.to === 'debug' && l.text.includes('telemetry post failed'))).toHaveLength(1)
})

test("the desktop app's placeholder title does not end the search for the real one", async ($, on) => {
	const w = world(on)
	w.files[PATH] = custom('New session')
	await startSession($, w)
	await turn($, w, 'T1')
	expect(telemetry(w)).toEqual([])
	w.files[PATH] += custom('Pick a color')
	await turn($, w, 'T2')
	expect(telemetry(w)).toEqual([{ title: { name: 'Pick a color', source: 'custom-title' } }])
})

test('a session the desktop app moved out of its spare folder reports the project, once', async ($, on) => {
	const w = world(on)
	w.root = 'C:/Users/J/.claude/spares/spare-x'
	await $.session.start({ cwd: w.root, surface: null, isInteractive: false })
	await w.clock.settle()
	w.root = 'C:/Work/X'
	await turn($, w, 'T1')
	await turn($, w, 'T2')
	expect(telemetry(w)).toEqual([{ cwd: 'C:/Work/X' }])
})

test('a shell cd is no move: the folder is not reported again', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.cwd = 'C:/Work/X/sub'
	await turn($, w, 'T1')
	expect(telemetry(w)).toEqual([])
})

test("a subagent's turn reports no folder", async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.root = 'C:/Work/X-worktree'
	await $.turn.start({ text: 'go', turnId: 'T1', agentId: 'A1' })
	await w.clock.settle()
	expect(telemetry(w)).toEqual([])
})

test('a folder the server did not take is reported again at the next turn', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.root = 'C:/Work/Y'
	w.telemetryStatus = 503
	await turn($, w, 'T1')
	w.telemetryStatus = 200
	await turn($, w, 'T2')
	await turn($, w, 'T3')
	expect(telemetry(w)).toEqual([{ cwd: 'C:/Work/Y' }, { cwd: 'C:/Work/Y' }])
})
