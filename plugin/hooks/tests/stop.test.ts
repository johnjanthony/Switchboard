import { describe, expect, test } from 'claude-code/testing'

import { abortedTaskId, STOP_NOTE, wakeUpTaskId } from '../stop'
import type { World } from './harness'
import { postsTo, startSession, world } from './harness'

type $ = Parameters<typeof startSession>[0]
const HI = 'John (from phone): hi'
// The shape the engine gave a command its turn's abort moved to the background.
const ABORTED = { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b3j4819nu', backgroundedByTurnAbort: true }
const wakeUp = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>killed</status>\n</task-notification>`

const counts = (w: World, sessionId = 'S1') =>
	postsTo(w, `/sessions/${sessionId}/telemetry`).flatMap(s => (s.body?.background_agents === undefined ? [] : [s.body.background_agents]))
const start = ($: $, turnId: string, agentId?: string) => $.turn.start({ text: '', turnId, ...(agentId === undefined ? {} : { agentId }) })

async function end($: $, w: World, turnId: string, reason: 'answer' | 'aborted', agentId?: string): Promise<void> {
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: reason === 'aborted', turnId, reason, ...(agentId === undefined ? {} : { agentId }) })
	await w.clock.settle()
}

async function poll(w: World, answer: Record<string, unknown> = {}): Promise<void> {
	w.inbox.push(answer)
	await w.clock.advance(2000)
	await w.clock.settle()
}

const typed = ($: $, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
const notified = ($: $, id: string) => $.prompt.submit({ text: wakeUp(id), wait: false, origin: { kind: 'task-notification' } })

describe('what the engine said about a task', () => {
	test('a command is ours to end only when the abort moved it to the background', () => {
		expect(abortedTaskId({ result: ABORTED })).toBe('b3j4819nu')
		expect(abortedTaskId({ result: { ...ABORTED, backgroundedByTurnAbort: undefined } })).toBeNull()
		expect(abortedTaskId({ result: 'ran' })).toBeNull()
		expect(abortedTaskId({ deny: 'no' })).toBeNull()
		expect(abortedTaskId(undefined)).toBeNull()
	})

	test('a wake-up names its task', () => {
		expect(wakeUpTaskId(wakeUp('a1c208'))).toBe('a1c208')
		expect(wakeUpTaskId('run the tests')).toBeNull()
	})
})

test("a subagent's turn is not the session's running turn", async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await start($, 'T-A', 'A1')
	await poll(w, { stop: true })
	expect(w.aborted).toEqual(['T1'])
})

test('a subagent starting while the session is idle does not hold back a phone message', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T-A', 'A1')
	await poll(w, { notices: [HI] })
	expect(w.prompts.map(p => p.text)).toEqual([HI])
})

test('a stop ends the turn, the command it was running and its agents', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await start($, 'T-A', 'A1')
	await start($, 'T-B', 'A2')
	let release = (): void => {}
	w.toolGate = new Promise<void>(done => { release = done })
	w.toolResult = ABORTED
	const call = $.tool.call({ tool: 'Bash', command: 'sleep 60' })
	await poll(w, { stop: true })
	release()
	await call
	await end($, w, 'T1', 'aborted')
	expect(w.aborted).toEqual(['T1'])
	expect([...w.stoppedTasks].sort()).toEqual(['A1', 'A2', 'b3j4819nu'])
	expect(w.logs.map(l => l.text)).toContain('Stopped from phone')
})

test('a command Esc sent to the background at the desk is left alone', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	w.toolResult = ABORTED
	await $.tool.call({ tool: 'Bash', command: 'sleep 60' })
	await end($, w, 'T1', 'aborted')
	expect(w.stoppedTasks).toEqual([])
})

test('a stop with only agents running ends them', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await start($, 'T-A', 'A1')
	await end($, w, 'T1', 'answer')
	await poll(w, { stop: true })
	expect(w.aborted).toEqual([])
	expect(w.stoppedTasks).toEqual(['A1'])
})

test("a stopped agent's wake-up is dropped, another task's is not", async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T-A', 'A1')
	await poll(w, { stop: true })
	await notified($, 'A1')
	expect(w.prompts).toEqual([])
	await notified($, 'dev-server')
	expect(w.prompts).toEqual([{ text: wakeUp('dev-server'), context: [STOP_NOTE] }])
})

test('a session whose agents were stopped reads idle again', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T-A', 'A1')
	await poll(w, { stop: true })
	await $.tool.call({ tool: 'Bash', command: 'sleep 60', agentId: 'A1' } as Parameters<typeof $.tool.call>[0])
	await notified($, 'A1')
	await w.clock.settle()
	expect(postsTo(w, '/agent_status').at(-1)?.body?.state).toBe('clear')
})

test('the note rides the next typed prompt, once', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await poll(w, { stop: true })
	await end($, w, 'T1', 'aborted')
	await typed($, 'try the other way')
	await typed($, 'and another')
	expect(w.prompts).toEqual([{ text: 'try the other way', context: [STOP_NOTE] }, { text: 'and another', context: [] }])
})

test('the note leads a phone message, and comes back if the engine refuses it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await poll(w, { stop: true })
	await end($, w, 'T1', 'aborted')
	w.rejectSubmit = true
	await poll(w, { notices: [HI] })
	w.rejectSubmit = false
	await poll(w)
	expect(w.prompts.map(p => p.text)).toEqual([`${STOP_NOTE}\n\n${HI}`])
	await typed($, 'next')
	expect(w.prompts[1]?.context).toEqual([])
})

test('an abort the engine rejects leaves no note and ends no later command', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	w.abortError = 'turn T1 is not the running turn'
	await poll(w, { stop: true })
	w.toolResult = ABORTED
	await $.tool.call({ tool: 'Bash', command: 'sleep 60' })
	await end($, w, 'T1', 'answer')
	await typed($, 'go on')
	expect(w.stoppedTasks).toEqual([])
	expect(w.prompts).toEqual([{ text: 'go on', context: [] }])
})

test('an agent that cannot be stopped stays counted, John is told, and its own report still arrives', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T-A', 'A1')
	await start($, 'T-B', 'A2')
	w.taskStopErrors = ['A1']
	await poll(w, { stop: true })
	await poll(w)
	expect(w.stoppedTasks).toEqual(['A2'])
	expect(counts(w).at(-1)).toBe(1)
	expect(w.mcpCalls.map(c => c.args.message)).toEqual(['Stop could not end 1 background agent, which is still working.'])
	await end($, w, 'T-A', 'answer', 'A1')
	await notified($, 'A1')
	expect(w.prompts.map(p => p.text)).toEqual([wakeUp('A1')])
})

test('a teammate waiting for a message is not something to stop', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.agents = [{ id: 'mate', status: 'idle' }]
	await poll(w, { stop: true })
	expect(w.stoppedTasks).toEqual([])
	expect(counts(w)).toEqual([0])
})

test('a phone message held while a command runs is not lost to the stop', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	let release = (): void => {}
	w.toolGate = new Promise<void>(done => { release = done })
	w.toolResult = ABORTED
	const call = $.tool.call({ tool: 'Bash', command: 'sleep 60' })
	await poll(w, { notices: [HI] })
	await poll(w, { stop: true })
	release()
	expect((await call).context).toBeUndefined()
	await end($, w, 'T1', 'aborted')
	await poll(w)
	expect(w.prompts.map(p => p.text)).toEqual([`${STOP_NOTE}\n\n${HI}`])
})

test('a stop the turn-end check takes ends the agents and starts no redirect', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await start($, 'T-A', 'A1')
	w.inbox.push({ stop: true, away: true })
	await end($, w, 'T1', 'answer')
	await poll(w, { away: true })
	expect(w.stoppedTasks).toEqual(['A1'])
	expect(w.prompts).toEqual([])
	await typed($, 'go on')
	expect(w.prompts).toEqual([{ text: 'go on', context: [STOP_NOTE] }])
})

test('a stop between a submitted prompt and its turn aborts that turn, and no later one', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w, { notices: [HI] })
	await poll(w, { stop: true })
	expect(w.aborted).toEqual([])
	await start($, 'T2')
	await w.clock.advance(1)
	await w.clock.settle()
	expect(w.aborted).toEqual(['T2'])
	await end($, w, 'T2', 'aborted')
	await start($, 'T3')
	await w.clock.advance(1)
	await w.clock.settle()
	expect(w.aborted).toEqual(['T2'])
})

test('a stop for a prompt the engine then refuses is not kept for a later turn', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await end($, w, 'T1', 'answer')
	w.inbox.push({ away: true })
	await start($, 'T2')
	await end($, w, 'T2', 'answer')
	await poll(w, { stop: true, away: true })
	await end($, w, 'T3', 'aborted')
	await start($, 'T4')
	await w.clock.advance(1)
	await w.clock.settle()
	expect(w.aborted).toEqual([])
})

test('the count is reported at the first poll and when it changes', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await poll(w)
	await poll(w)
	expect(counts(w)).toEqual([0])
	await start($, 'T-A', 'A1')
	await start($, 'T-B', 'A2')
	await poll(w)
	await end($, w, 'T-A', 'answer', 'A1')
	await poll(w)
	expect(counts(w)).toEqual([0, 2, 1])
})

test('/clear drops the note', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await start($, 'T1')
	await poll(w, { stop: true })
	await end($, w, 'T1', 'aborted')
	w.sessionId = 'S2'
	await typed($, 'something new')
	expect(w.prompts).toEqual([{ text: 'something new', context: [] }])
})
