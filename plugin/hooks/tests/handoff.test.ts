import { describe, expect, test } from 'claude-code/testing'

import type { Handoff } from '../handoff'
import { acceptedHandoff, HAND_OFF_TOOL, HANDOFF_CANCELLED, successorPrompt } from '../handoff'
import type { World } from './harness'
import { notices, postsTo, startSession, world } from './harness'

type $ = Parameters<typeof startSession>[0]
const HI = 'John (from phone): hi'
const INPUT = { sender: 'Claude Win', summary: 'Done: the "parser".\nLeft: tests.', next_prompt: '/cerebro:handoff-ticket take DM-1 tok', approved: true }
const OK = JSON.stringify({ result: JSON.stringify({ status: 'ok', conversation_id: 'conv-1', next: 'End your turn now.' }) })
const H: Handoff = { sender: 'Claude Win', summary: INPUT.summary, nextPrompt: INPUT.next_prompt, approved: true, conversationId: 'conv-1' }

const AWAY = { isAway: true, isLinked: true, messages: [], lateTurns: [] }

async function handOff($: $, w: World, input: Record<string, unknown> = INPUT, answer: unknown = OK): Promise<void> {
	await $.turn.start({ text: '', turnId: 'T1' })
	w.toolResult = answer
	await $.tool.call({ tool: HAND_OFF_TOOL, ...input } as Parameters<typeof $.tool.call>[0])
}

async function end($: $, w: World, reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: reason === 'aborted', turnId: 'T1', reason })
	// The switch is a chain of engine calls, each settling on its own.
	for (let i = 0; i < 8; i += 1) {
		await w.clock.advance(1)
		await w.clock.settle()
	}
}

async function poll(w: World, answer: Record<string, unknown> = {}): Promise<void> {
	w.inbox.push(answer)
	await w.clock.advance(2000)
	await w.clock.settle()
}

const cancels = (w: World) => postsTo(w, '/sessions/S1/telemetry').filter(s => s.body?.handoff_cancelled === true).length
const reports = (w: World) => postsTo(w, '/succeed').map(s => [s.url.split('/sessions/')[1], s.body])

describe('the pure parts', () => {
	test('only an accepted call is a handoff', () => {
		expect(acceptedHandoff(INPUT, { result: OK })).toEqual(H)
		expect(acceptedHandoff(INPUT, { result: 'x', text: OK } as never)).toEqual(H)
		expect(acceptedHandoff(INPUT, { result: JSON.stringify({ result: 'ERROR: no' }) })).toBeNull()
		expect(acceptedHandoff(INPUT, { result: OK, isError: true })).toBeNull()
		expect(acceptedHandoff(INPUT, { deny: 'no' })).toBeNull()
	})

	test('the first prompt never starts with a slash, and says whether to go ahead', () => {
		const away = successorPrompt(H, AWAY)
		expect(away.startsWith('/')).toBe(false)
		for (const part of [H.summary, H.nextPrompt, 'sender "Claude Win"', 'already approved', 'notify_human']) expect(away).toContain(part)
		const ask = successorPrompt({ ...H, approved: false }, { ...AWAY, messages: [HI] })
		for (const part of ['has not approved', 'ask_human', 'change nothing', HI]) expect(ask).toContain(part)
		const desk = successorPrompt({ ...H, approved: false }, { ...AWAY, isAway: false, isLinked: false })
		expect(desk).not.toContain('ask_human')
		expect(desk).toContain('join_conversation with ref "conv-1"')
		expect(away).not.toContain('join_conversation')
	})

	test('the take line of a ticket is run whatever is approved, and only the work after it waits for John', () => {
		const take = successorPrompt({ ...H, approved: false }, AWAY)
		for (const part of ['Run the take line', 'has not approved', 'change nothing more', 'ask_human']) expect(take).toContain(part)
		const padded = successorPrompt({ ...H, approved: false, nextPrompt: `\n ${H.nextPrompt}\n\nStart it in C:\\Work\\x.` }, AWAY)
		expect(padded).toContain('Run the take line')
		const work = successorPrompt({ ...H, approved: false, nextPrompt: 'Read the plan, then /cerebro:work-ticket DM-1.' }, AWAY)
		expect(work).not.toContain('take line')
		expect(work).toContain('change nothing:')
		const other = successorPrompt({ ...H, approved: false, nextPrompt: '/cerebro:work-ticket DM-1' }, AWAY)
		expect(other).not.toContain('take line')
		expect(successorPrompt(H, AWAY)).not.toContain('take line')
	})
})

test('a handed-off session clears itself after its turn and starts the fresh one, with no redirect', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, { away: true })
	await handOff($, w)
	expect(w.commandsRun).toEqual([])
	w.inbox.push({ away: true })
	await end($, w)
	expect(w.commandsRun).toEqual(['clear'])
	expect(reports(w)).toEqual([['S2/succeed', { from: 'S1' }]])
	expect(postsTo(w, '/seen')).toEqual([])
	expect(w.prompts.map(p => p.text)).toEqual([successorPrompt(H, AWAY)])
})

test('a refused hand_off, and an ordinary turn, clear nothing', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w, INPUT, JSON.stringify({ result: 'ERROR: hand_off needs both' }))
	await end($, w)
	expect(w.commandsRun).toEqual([])
	expect(w.prompts).toEqual([])
})

test('a turn John stopped after hand_off is not handed off, now or later', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	await end($, w, 'aborted')
	expect(w.commandsRun).toEqual([])
	expect(notices(w)).toEqual([HANDOFF_CANCELLED])
	expect(cancels(w)).toBe(1)
	await $.turn.start({ text: '', turnId: 'T1' })
	await end($, w)
	expect(w.commandsRun).toEqual([])
})

test('a message waiting before the switch is in the first prompt, and one during it waits', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	await poll(w, { notices: [HI] })
	await end($, w)
	expect(w.prompts).toHaveLength(1)
	expect(w.prompts[0]?.text).toContain(HI)
	await poll(w, { notices: ['John (from phone): two'] })
	expect(w.prompts).toHaveLength(1)
	await $.turn.start({ text: '', turnId: 'T2' })
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T2', reason: 'answer' })
	await poll(w)
	expect(w.prompts.map(p => p.text).slice(1)).toEqual(['John (from phone): two'])
})

test('a message that comes with the hand_off call itself goes to the fresh session, not the old one', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	await poll(w, { notices: [HI], away: true })
	w.toolResult = OK
	const ran = await $.tool.call({ tool: HAND_OFF_TOOL, ...INPUT } as Parameters<typeof $.tool.call>[0])
	expect(ran.context).toBeUndefined()
	await end($, w)
	expect(w.prompts[0]?.text).toContain(HI)
})

test('a session that was not cleared stays as it was, and John gets the prompt', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.loadRefused = true
	await handOff($, w)
	await poll(w, { notices: [HI] })
	await end($, w)
	expect(reports(w)).toEqual([])
	expect(String(notices(w)[0])).toContain(H.nextPrompt)
	expect(String(notices(w)[0])).toContain('still the same session')
	expect(cancels(w)).toBe(1)
	await poll(w)
	expect(w.prompts.map(p => p.text)).toEqual([HI])
})

test('the report is retried while the server restarts', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	w.succeedStatus = 503
	await end($, w)
	expect(w.prompts).toEqual([])
	await w.clock.advance(2000)
	await w.clock.settle()
	w.succeedStatus = 200
	await w.clock.advance(2000)
	for (let i = 0; i < 4; i += 1) await w.clock.settle()
	expect(reports(w)).toHaveLength(3)
	const told = w.logs.filter(l => l.text.includes(' the handoff')).map(l => l.text)
	expect(told).toEqual(['switchboard: reported the handoff on try 3, after: answered 503'])
	expect(w.prompts).toHaveLength(1)
	expect(w.prompts[0]?.text).not.toContain('join_conversation')
})

test('a server that knows no such conversation does not hold the switch up', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.succeedStatus = 404
	await handOff($, w)
	await end($, w)
	expect(reports(w)).toHaveLength(1)
	expect(w.prompts[0]?.text).toContain('join_conversation with ref "conv-1"')
})

test('a fresh session the server could not link is reported like one after a typed /clear', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.succeedStatus = 404
	await handOff($, w)
	await end($, w)
	expect(postsTo(w, '/seen').map(s => [s.url.split('/sessions/')[1], s.body])).toEqual([
		['S2/seen', { cwd: 'C:/Work/X', interactive: true, resumed: false }],
	])
})

test('that report goes again too, although the handoff itself made it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.succeedStatus = 404
	w.seenStatus = 503
	await handOff($, w)
	await end($, w)
	w.seenStatus = 200
	await poll(w)
	await poll(w)
	expect(postsTo(w, '/seen')).toHaveLength(2)
})

test('nor does a slow end of the handoff cut its tries short', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.succeedStatus = 404
	w.seenStatus = 503
	w.rejectSubmit = true
	w.notifyAfterMs = 10_000
	await handOff($, w)
	await end($, w)
	for (let i = 0; i < 7; i += 1) await poll(w)
	expect(postsTo(w, '/seen').length).toBeGreaterThan(1)
	// Let the tries end with the test.
	w.seenStatus = 200
	await poll(w)
})

test('a handoff that begins ends the tries to report the session it leaves', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.seenStatus = 503
	await $.session.load({ id: 'S7' })
	await w.clock.settle()
	await handOff($, w)
	w.onClear = async () => {
		await w.clock.advance(2000)
		await w.clock.settle()
	}
	await end($, w)
	await poll(w)
	expect(reports(w)).toEqual([['S8/succeed', { from: 'S7' }]])
	expect(postsTo(w, '/seen')).toHaveLength(1)
})

test('a reload after a handoff is a reload of the fresh session', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	await end($, w)
	await startSession($, w)
	expect(postsTo(w, '/session_start').at(-1)?.body).toMatchObject({ session_id: 'S2', reload: true })
})

const offers = (w: World): unknown[] =>
	w.sent.filter(s => s.url.endsWith('/telemetry')).flatMap(s => (s.body?.can_hand_off === undefined ? [] : [s.body.can_hand_off]))

test('a terminal session says it can hand off', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w)
	expect(offers(w)).toEqual([true])
})

test('so does a desktop session, once the app attaches', async ($, on) => {
	const w = world(on)
	await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
	await $.session.attach({ surface: 'desktop', clientId: 'desktop-2' })
	await poll(w)
	expect(offers(w)).toEqual([true])
})

test('and one whose mod reloaded after the app attached', async ($, on) => {
	const w = world(on)
	w.surfaces = ['desktop']
	await $.session.start({ cwd: 'C:/Work/X', surface: 'desktop', isInteractive: false })
	await poll(w)
	expect(offers(w)).toEqual([true])
})

test('any other surface does not, until the desktop app attaches as well', async ($, on) => {
	const w = world(on)
	await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
	await $.session.attach({ surface: 'vscode', clientId: 'v1' })
	await poll(w)
	expect(offers(w)).toEqual([false])
	await $.session.attach({ surface: 'desktop', clientId: 'desktop-2' })
	await poll(w)
	expect(offers(w)).toEqual([false, true])
})

test('Stop pressed as the turn ends cancels the handoff', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	w.inbox.push({ stop: true, away: true })
	await end($, w)
	expect(w.commandsRun).toEqual([])
	expect(cancels(w)).toBe(1)
	expect(notices(w)).toEqual([HANDOFF_CANCELLED])
	await poll(w, { notices: [HI] })
	expect(w.prompts.map(p => p.text)).toHaveLength(1)
	expect(w.prompts[0]?.text).toContain(HI)
})

test('a turn that ends in an API error is still handed off', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	await end($, w, 'error')
	expect(w.commandsRun).toEqual(['clear'])
	expect(w.prompts).toHaveLength(1)
})

test('nothing is polled while the session is being cleared, so no message is lost with its state', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	let during = -1
	w.onClear = async () => {
		const before = w.sent.filter(s => s.url.includes('/inbox')).length
		w.inbox.push({ notices: [HI] })
		await w.clock.advance(4000)
		during = w.sent.filter(s => s.url.includes('/inbox')).length - before
	}
	await end($, w)
	expect(during).toBe(0)
	await $.turn.start({ text: '', turnId: 'T2' })
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T2', reason: 'answer' })
	await poll(w)
	expect(w.prompts.map(p => p.text).slice(1)).toEqual([HI])
})

test('a turn that slips in before the clear gets no redirect, and the fresh session hears of it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, { away: true })
	await handOff($, w)
	w.onClear = async () => {
		await $.prompt.submit({ text: 'one more thing at the desk', wait: false, origin: { kind: 'composer' } })
		await $.turn.start({ text: '', turnId: 'T9' })
		w.inbox.unshift({ away: true })
		await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T9', reason: 'answer' })
		await w.clock.settle()
	}
	w.inbox.push({ away: true })
	await end($, w)
	expect(w.prompts.map(p => p.text)).toEqual(['one more thing at the desk', successorPrompt(H, { ...AWAY, lateTurns: ['one more thing at the desk'] })])
})

test('a fresh session that does not start is told to John as such', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await handOff($, w)
	w.rejectSubmit = true
	await end($, w)
	expect(String(notices(w)[0])).toContain('was cleared')
	expect(String(notices(w)[0])).not.toContain('still the same session')
})
