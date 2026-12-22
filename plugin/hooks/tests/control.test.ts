import { describe, expect, test } from 'claude-code/testing'

import { parseControl } from '../control'
import type { World } from './harness'
import { postsTo, runCommand, startSession, step, world } from './harness'

type $ = Parameters<typeof startSession>[0]
const OWN = { model: 'claude-opus-5-6', effort: 'xhigh' as const }
const PICK = { id: 'ctl-1', model: 'sonnet', effort: 'high' }

const controls = (w: World, sessionId = 'S1') =>
	postsTo(w, `/sessions/${sessionId}/telemetry`).flatMap(s => (s.body?.control === undefined ? [] : [s.body.control]))
const shown = (w: World) =>
	postsTo(w, '/sessions/S1/telemetry').flatMap(s => (s.body?.model === undefined ? [] : [`${s.body.model} ${s.body.effort}`]))

async function poll(w: World, control?: Record<string, unknown>): Promise<void> {
	if (control !== undefined) w.inbox.push({ control })
	await w.clock.advance(2000)
	await w.clock.settle()
}

async function end($: $, w: World, reason: 'answer' | 'error' | 'aborted', model?: string): Promise<void> {
	const usage = model === undefined ? undefined : { input_tokens: 1, output_tokens: 1, model }
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T1', reason, ...(usage === undefined ? {} : { usage }) } as Parameters<typeof $.turn.complete>[0])
	await w.clock.settle()
}

describe('parseControl', () => {
	test('takes a request and refuses anything else', () => {
		expect(parseControl(PICK)).toEqual(PICK)
		expect(parseControl({ id: 'x', model: null, effort: 'turbo' })).toEqual({ id: 'x', model: null, effort: null })
		expect(parseControl(null)).toBeNull()
		expect(parseControl({ model: 'sonnet' })).toBeNull()
	})
})

test('the first poll says the session can take a pick, once', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w)
	await poll(w)
	expect(controls(w)).toEqual([{ id: null, model: null, effort: null }])
})

test('a pick goes on the next main-loop request, is confirmed by id and shown at once', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await step($, OWN)
	await poll(w, PICK)
	expect(controls(w)).toContainEqual(PICK)
	expect(shown(w)).toEqual(['claude-opus-5-6 xhigh', 'sonnet high'])
	await step($, OWN)
	await step($, { ...OWN, agentId: 'A1' })
	expect(w.requests.slice(1)).toEqual([{ model: 'sonnet', effort: 'high' }, { ...OWN, agentId: 'A1' }])
})

test('an effort alone leaves the model, and a null pick goes back to the session\'s own', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, { id: 'ctl-1', model: null, effort: 'low' })
	await step($, OWN)
	await poll(w, { id: 'ctl-2', model: null, effort: null })
	await step($, OWN)
	expect(w.requests).toEqual([{ model: 'claude-opus-5-6', effort: 'low' }, OWN])
})

test('a repeat of a request already answered is confirmed again, never applied again', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	await runCommand($, 'effort', 'low')
	await poll(w, PICK)
	await step($, OWN)
	expect(w.requests).toEqual([OWN])
	expect(controls(w)).toContainEqual({ id: 'ctl-1', model: null, effort: null })
})

test('a model switched at the desk clears the pick, however it was switched', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	w.model = 'claude-haiku-5-5'
	await step($, { model: 'claude-haiku-5-5', effort: 'low' })
	expect(w.requests).toEqual([{ model: 'claude-haiku-5-5', effort: 'low' }])
	await poll(w)
	expect(controls(w).at(-1)).toEqual({ id: null, model: null, effort: null })
})

test('running /model or /effort at the desk clears the pick, whatever came of it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	for (const [i, command] of ['model', 'effort'].entries()) {
		await poll(w, { ...PICK, id: `ctl-${i}` })
		await step($, OWN)
		await runCommand($, command)
		await step($, OWN)
	}
	expect(w.requests.map(r => r.model)).toEqual(['sonnet', OWN.model, 'sonnet', OWN.model])
})

test('the engine\'s fallback model goes through, and the pick comes back after it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	await step($, OWN)
	await step($, { model: 'claude-opus-5-5', effort: 'low' })
	await step($, { ...OWN, effort: 'low' })
	expect(w.requests).toEqual([{ model: 'sonnet', effort: 'high' }, { model: 'claude-opus-5-5', effort: 'low' }, { model: 'sonnet', effort: 'high' }])
})

test('a cleared pick is reported until the server answers', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	await runCommand($, 'effort', 'low')
	const before = controls(w).length
	w.telemetryStatus = 503
	await poll(w)
	w.telemetryStatus = 200
	await poll(w)
	await poll(w)
	expect(controls(w).slice(before)).toEqual([{ id: null, model: null, effort: null }, { id: null, model: null, effort: null }])
})

test('a pick made while a request is being prepared is not overwritten', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	w.onModelRead = async () => {
		w.onModelRead = null
		await poll(w, { id: 'ctl-2', model: 'haiku', effort: 'low' })
	}
	await step($, OWN)
	await step($, OWN)
	expect(w.requests.at(-1)).toEqual({ model: 'haiku', effort: 'low' })
})

test('the chip gets the full model id once a turn has ended', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	await step($, OWN)
	await end($, w, 'answer', 'claude-sonnet-5-6')
	await step($, OWN)
	await w.clock.settle()
	expect(shown(w)).toEqual(['sonnet high', 'claude-sonnet-5-6 high'])
	expect(w.requests.at(-1)).toEqual({ model: 'sonnet', effort: 'high' })
})

test('a pick whose first turn fails is dropped and John is told; a later failure keeps it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	await end($, w, 'error')
	expect(w.mcpCalls).toHaveLength(0)
	await step($, OWN)
	await end($, w, 'error')
	expect(w.mcpCalls.map(c => c.args.message)).toEqual(['The first turn on sonnet at high effort ended in an error, so this session is back on its own model and effort.'])
	await step($, OWN)
	expect(w.requests.at(-1)).toEqual(OWN)

	await poll(w, { ...PICK, id: 'ctl-2' })
	await step($, OWN)
	await end($, w, 'answer', 'claude-sonnet-5-6')
	await step($, OWN)
	await end($, w, 'error')
	await step($, OWN)
	expect(w.requests.at(-1)).toEqual({ model: 'sonnet', effort: 'high' })
	expect(w.mcpCalls).toHaveLength(1)
})

test('after /clear the new session runs on its own model and reports so', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, PICK)
	w.sessionId = 'S2'
	await poll(w)
	await step($, OWN)
	expect(w.requests).toEqual([OWN])
	expect(controls(w, 'S2')).toEqual([{ id: null, model: null, effort: null }])
	w.sessionId = 'S1'
	await step($, OWN)
	expect(w.requests.at(-1)).toEqual(OWN)
})
