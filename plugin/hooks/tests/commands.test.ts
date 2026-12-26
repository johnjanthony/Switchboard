import { describe, expect, test } from 'claude-code/testing'

import { MAX_DESCRIPTION, MAX_HINT, RESEND_MS, offeredCommands } from '../commands'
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

test('a cut never splits an emoji', () => {
	const text = offeredCommands([{ name: 'x', description: '\u{1F600}'.repeat(200) }], ['x'])[0]?.description
	expect(text).toBe(`${'\u{1F600}'.repeat(MAX_DESCRIPTION - 3)}...`)
})

describe('argument hints', () => {
	test('a hint rides with its command, and a command without one carries none', () => {
		expect(offeredCommands(LISTED, ['simplify', 'cerebro:jira'], new Map([['cerebro:jira', '<issue-key> | search <jql>'], ['simplify', ' ']]))).toEqual([
			{ name: 'cerebro:jira', description: 'Read Jira', argument_hint: '<issue-key> | search <jql>' },
			{ name: 'simplify', description: 'Tidy the code' },
		])
	})

	test('a hint is at most 200 characters', () => {
		expect(offeredCommands(LISTED, ['simplify'], new Map([['simplify', 'x'.repeat(300)]]))[0]?.argument_hint).toHaveLength(MAX_HINT)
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

test('with a list it takes, the server hears of the pick and the subagents again', async ($, on) => {
	const w = world(on)
	withCommands(w)
	await startSession($, w)
	const reports = () => postsTo(w, '/telemetry').map(s => Object.keys(s.body ?? {})[0]).filter(key => key === 'control' || key === 'background_agents')
	await w.clock.advance(4000)
	await w.clock.settle()
	expect(reports()).toEqual(['control', 'background_agents'])
	w.skills = ['simplify', 'cerebro:jira']
	await turn($, w)
	await w.clock.advance(4000)
	await w.clock.settle()
	expect(reports()).toEqual(['control', 'background_agents', 'control', 'background_agents'])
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

test('an accepted list is posted again a day later', async ($, on) => {
	const w = world(on)
	withCommands(w)
	// Not interactive, so no inbox poller: a day of 2 s polls would time the test out.
	await $.session.start({ cwd: 'C:/Work/X', surface: 'terminal', isInteractive: false })
	await w.clock.settle()
	await w.clock.advance(RESEND_MS)
	await turn($, w)
	expect(posted(w)).toEqual([SIMPLIFY, SIMPLIFY])
})

test('without a skill listing nothing is posted', async ($, on) => {
	const w = world(on)
	withCommands(w)
	w.skills = null
	await startSession($, w)
	expect(posted(w)).toEqual([])
})

test('the hint the engine describes a command with is posted, and one it drops goes', async ($, on) => {
	const w = world(on)
	withCommands(w)
	const described = { command: 'simplify', description: 'Tidy the code', isHidden: false, immediate: false, provider: { plugin: 'engine', tier: 'core' } } as const
	await $.command.describe({ ...described, argumentHint: '[<target>]' })
	await startSession($, w)
	expect(posted(w)).toEqual([{ commands: [{ ...SIMPLIFY.commands[0], argument_hint: '[<target>]' }] }])
	await $.command.describe(described)
	await turn($, w)
	expect(posted(w)[1]).toEqual(SIMPLIFY)
})

test('a freshly loaded module asks for the descriptions again before it reports', async ($, on) => {
	const w = world(on)
	withCommands(w)
	await startSession($, w)
	expect(w.invalidated).toEqual(['command.describe'])
})

test('a new session id reports afresh', async ($, on) => {
	const w = world(on)
	withCommands(w)
	await startSession($, w)
	w.sessionId = 'S2'
	await turn($, w)
	expect(posted(w, 'S2')).toEqual([SIMPLIFY])
})
