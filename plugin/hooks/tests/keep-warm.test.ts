import type { Engine } from 'claude-code/testing'
import { expect, test } from 'claude-code/testing'

import { LEAD_MS, MIN_LEFT_MS, MIN_TOKENS, PING_TEXT, pingOutcome, pingPlan } from '../keep-warm'
import type { World } from './harness'
import { inboxPolls, notices, postsTo, runCommand, startSession, step, world } from './harness'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MODEL = 'claude-opus-5-6'
const usage = (read: number, written: number) => ({ input_tokens: 13, output_tokens: 4, cache_read_input_tokens: read, cache_creation_input_tokens: written })

test('a ping is due in the last minutes of a large warm cache, and never too late to reach it', () => {
	const cache = { isWarm: true, expiresAt: 10 * HOUR, ttl: '1h' as const, recacheTokens: MIN_TOKENS }
	expect(pingPlan(cache, 9 * HOUR)).toEqual({ lookAt: 10 * HOUR - LEAD_MS })
	expect(pingPlan(cache, 10 * HOUR - LEAD_MS)).toEqual({ tokens: MIN_TOKENS })
	expect(pingPlan(cache, 10 * HOUR - MIN_LEFT_MS)).toEqual({ tokens: MIN_TOKENS })
	expect(pingPlan(cache, 10 * HOUR - MIN_LEFT_MS + 1)).toBe('over')
	expect(pingPlan({ ...cache, isWarm: false }, 9 * HOUR)).toBe('over')
	expect(pingPlan({ ...cache, recacheTokens: MIN_TOKENS - 1 }, 9 * HOUR)).toBe('over')
	expect(pingPlan({ ...cache, recacheTokens: undefined }, 9 * HOUR)).toBe('over')
	expect(pingPlan({ ...cache, expiresAt: undefined }, 9 * HOUR)).toBe('over')
	expect(pingPlan({ ...cache, ttl: '5m' }, 9 * HOUR)).toBe('over')
	expect(pingPlan(undefined, 9 * HOUR)).toBe('over')
})

test('a ping counts as warm only when it read more than it wrote', () => {
	expect(pingOutcome({ isAnswered: true, text: 'OK', usage: usage(86_131, 4) })).toEqual({ outcome: 'warm', read: 86_131, written: 4 })
	expect(pingOutcome({ isAnswered: true, text: 'OK', usage: usage(29_432, 57_042) })).toEqual({ outcome: 'missed', read: 29_432, written: 57_042 })
	expect(pingOutcome({ isAnswered: false, reason: 'empty-reply', usage: usage(173_688, 397) })).toEqual({ outcome: 'empty-reply', read: 173_688, written: 397 })
	expect(pingOutcome({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) })).toEqual({ outcome: 'api-error 529', read: 0, written: 0 })
	expect(pingOutcome({ isAnswered: false, reason: 'nothing-to-fork' })).toEqual({ outcome: 'nothing-to-fork', read: 0, written: 0 })
})

function pings(w: World): unknown[] {
	return postsTo(w, `/sessions/${w.sessionId}/telemetry`).map(s => s.body?.cache_ping).filter(p => p !== undefined)
}

// The cache lives 8 minutes in these tests, since each simulated minute runs 30 polls: a
// ping is due 3 minutes after the turn, and the next one 3 minutes after that.
const LIFE = 8 * MINUTE

// A main-loop turn that leaves the cache warm.
async function turn($: Engine, w: World, id: string, reason: 'answer' | 'error' = 'answer'): Promise<void> {
	await $.turn.start({ text: 'go', turnId: id })
	await step($, { model: MODEL, effort: 'high' })
	w.promptCache = { isWarm: true, expiresAt: w.clock.now() + LIFE, ttl: '1h', recacheTokens: 428_000 }
	await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: id, reason })
	await w.clock.settle()
}

async function pass(w: World, minutes: number): Promise<void> {
	for (let i = 0; i < minutes; i += 1) await w.clock.advance(MINUTE)
	await w.clock.settle()
}

async function idleSession($: Engine, w: World): Promise<void> {
	w.keepWarm = true
	w.cacheLifeMs = LIFE
	await startSession($, w)
	await turn($, w, 'T1')
}

test('an idle session is pinged twice, five minutes before its cache runs out, and then left alone', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	await pass(w, 2)
	expect(w.forks).toEqual([])
	await pass(w, 2)
	expect(w.forks).toEqual([PING_TEXT])
	await pass(w, 1)
	expect(w.forks.length).toBe(1)
	await pass(w, 2)
	expect(w.forks.length).toBe(2)
	await pass(w, 12)
	expect(w.forks.length).toBe(2)
	expect(pings(w)).toEqual([
		{ nth: 1, tokens: 428_000, read: 428_000, written: 4, outcome: 'warm' },
		{ nth: 2, tokens: 428_000, read: 428_000, written: 4, outcome: 'warm' },
	])
})

test('a turn starts the count again, and no ping goes out while it runs', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	await pass(w, 4)
	await $.turn.start({ text: 'go', turnId: 'T2' })
	await pass(w, 9)
	expect(w.forks.length).toBe(1)
	await step($, { model: MODEL, effort: 'high' })
	await turn($, w, 'T3')
	await pass(w, 8)
	expect(w.forks.length).toBe(3)
})

test('a subagent turn neither ends the idle spell nor starts one', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	await $.turn.start({ text: 'go', turnId: 'A', agentId: 'A1' })
	await step($, { model: 'claude-haiku-5-5', agentId: 'A1' })
	await pass(w, 4)
	expect(w.forks.length).toBe(1)
})

test('the server decides whether to ping at all', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.keepWarm = false
	await pass(w, 9)
	expect(w.forks).toEqual([])
})

test('a ping that missed the cache is the last one', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.forkUsage = usage(29_432, 398_000)
	await pass(w, 12)
	expect(w.forks.length).toBe(1)
	expect(pings(w)).toEqual([{ nth: 1, tokens: 428_000, read: 29_432, written: 398_000, outcome: 'missed' }])
})

test('a ping that failed is the last one, and is reported', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.forkError = 529
	await pass(w, 12)
	expect(w.forks.length).toBe(1)
	expect(pings(w)).toEqual([{ nth: 1, tokens: 428_000, read: 0, written: 0, outcome: 'api-error 529' }])
})

test('a cache already gone, as after a sleep, gets no ping', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	await w.clock.advance(MINUTE)
	w.promptCache = { isWarm: false, expiresAt: w.clock.now() - 1, ttl: '1h', recacheTokens: 428_000 }
	await pass(w, 9)
	expect(w.forks).toEqual([])
})

test('a model changed since the last request gets no ping: it would write everything again', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.model = 'claude-haiku-5-5'
	await pass(w, 9)
	expect(w.forks).toEqual([])
})

test('/model and /effort at the desk end the pings until the next turn', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	await runCommand($, 'effort')
	await pass(w, 9)
	expect(w.forks).toEqual([])
	await turn($, w, 'T2')
	await pass(w, 4)
	expect(w.forks.length).toBe(1)
})

async function pickedSession($: Engine, w: World): Promise<void> {
	w.keepWarm = true
	await startSession($, w)
	w.inbox.push({ control: { id: 'c1', model: 'haiku', effort: null } })
	await w.clock.advance(2_000)
}

test('a session on a phone pick gets no ping', async ($, on) => {
	const w = world(on)
	await pickedSession($, w)
	await turn($, w, 'T1')
	await pass(w, 9)
	expect(w.forks).toEqual([])
})

test('nor does one whose pick failed and is gone: its last request ran on the picked model', async ($, on) => {
	const w = world(on)
	await pickedSession($, w)
	await turn($, w, 'T1', 'error')
	expect(notices(w).length).toBe(1)
	await pass(w, 9)
	expect(w.forks).toEqual([])
	await turn($, w, 'T2')
	await pass(w, 4)
	expect(w.forks.length).toBe(1)
})

test('a cache state that cannot be read ends the pings, not the inbox polls', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.usageError = 'no usage'
	const before = inboxPolls(w).length
	await pass(w, 9)
	expect(w.forks).toEqual([])
	expect(inboxPolls(w).length - before).toBe(270)
	expect(w.logs.filter(l => l.text.includes('keep the prompt cache warm')).length).toBe(1)
})

test('a pick made while the session is idle ends the pings', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.inbox.push({ control: { id: 'c1', model: 'haiku', effort: null } })
	await pass(w, 9)
	expect(w.forks).toEqual([])
})

test('a cleared session is not pinged for the one before it', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	await runCommand($, 'clear')
	await pass(w, 9)
	expect(w.forks).toEqual([])
})

test('a ping that tried a tool leaves the session shown as idle', async ($, on) => {
	const w = world(on)
	await idleSession($, w)
	w.forkError = 'empty-reply'
	const before = postsTo(w, '/agent_status').length
	await pass(w, 4)
	expect(postsTo(w, '/agent_status').slice(before).map(s => s.body?.state)).toEqual(['clear'])
})
