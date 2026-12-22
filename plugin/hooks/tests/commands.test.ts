import { describe, expect, test } from 'claude-code/testing'

import { MAX_DESCRIPTION, offeredCommands } from '../commands'
import type { World } from './harness'
import { postsTo, startSession, world } from './harness'

const LISTED = [
	{ name: 'simplify', description: 'Tidy the code' },
	{ name: 'compact', description: 'Compact the conversation' },
	{ name: 'cerebro:jira', description: 'Read Jira' },
	{ name: 'ship', description: 'Ship it' },
]

describe('offeredCommands', () => {
	test('offers what is both listed and runnable, sorted by name', () => {
		expect(offeredCommands(LISTED, ['simplify', 'cerebro:jira', 'unlisted'])).toEqual([
			{ name: 'cerebro:jira', description: 'Read Jira' },
			{ name: 'simplify', description: 'Tidy the code' },
		])
	})

	test('leaves out the skills that only a typed line may start', () => {
		expect(offeredCommands(LISTED, ['ship', 'steward'])).toEqual([])
	})

	test('a name listed twice is offered once', () => {
		expect(offeredCommands([...LISTED, { name: 'simplify', description: 'Other' }], ['simplify'])).toEqual([{ name: 'simplify', description: 'Tidy the code' }])
	})

	test('a description becomes one line of at most 120 characters', () => {
		const long = offeredCommands([{ name: 'x', description: `a\n  b ${'c'.repeat(200)}` }], ['x'])[0]?.description ?? ''
		expect(long.startsWith('a b ccc')).toBe(true)
		expect(long.endsWith('...')).toBe(true)
		expect(long.length).toBe(MAX_DESCRIPTION)
	})
})

const posted = (w: World, sessionId = 'S1') => postsTo(w, `/sessions/${sessionId}/commands`).map(s => s.body)

async function turn($: Parameters<typeof startSession>[0], w: World, agentId?: string): Promise<void> {
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T1', reason: 'answer', ...(agentId === undefined ? {} : { agentId }) })
	await w.clock.settle()
}

function withCommands(w: World): void {
	w.commands = LISTED
	w.skills = ['simplify']
}

const SIMPLIFY = { commands: [{ name: 'simplify', description: 'Tidy the code' }] }

test('the session start posts the commands, and an unchanged list is not posted again', async ($, on) => {
	const w = world(on)
	withCommands(w)
	await startSession($, w)
	await turn($, w)
	expect(posted(w)).toEqual([SIMPLIFY])
})

test('a list that changed is posted after the next main-loop turn, not after a subagent turn', async ($, on) => {
	const w = world(on)
	withCommands(w)
	await startSession($, w)
	w.skills = ['simplify', 'cerebro:jira']
	await turn($, w, 'A1')
	expect(posted(w)).toHaveLength(1)
	await turn($, w)
	expect(posted(w)[1]).toEqual({ commands: [{ name: 'cerebro:jira', description: 'Read Jira' }, ...SIMPLIFY.commands] })
})

test('a refused post is retried after the next turn', async ($, on) => {
	const w = world(on)
	withCommands(w)
	w.commandsStatus = 404
	await startSession($, w)
	w.commandsStatus = 200
	await turn($, w)
	await turn($, w)
	expect(posted(w)).toHaveLength(2)
})

test('without a skill listing nothing is posted', async ($, on) => {
	const w = world(on)
	withCommands(w)
	w.skills = null
	await startSession($, w)
	expect(posted(w)).toEqual([])
})

test('a new session id reports afresh', async ($, on) => {
	const w = world(on)
	withCommands(w)
	await startSession($, w)
	w.sessionId = 'S2'
	await turn($, w)
	expect(posted(w, 'S2')).toEqual([SIMPLIFY])
})
