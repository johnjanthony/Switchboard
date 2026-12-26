import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import { canAsk, linkState, mcpDownNotice, OWED_MS, REDIAL_MS } from '../connection'
import { REDIRECT_REASON_AWAY_MODE } from '../turn-end'
import type { World } from './harness'
import { inboxPolls, notices, postsTo, setLink, startSession, world } from './harness'

const R = REDIRECT_REASON_AWAY_MODE
const AWAY = { away: true }
const HI = 'John (from phone): hi'
const FAILED_NOTICE = mcpDownNotice('failed')

describe('linkState', () => {
	const other = { name: 'atlassian', state: 'connected' as const }

	test("the engine's state of the switchboard server", () => {
		expect(linkState([other, { name: 'switchboard', state: 'failed' }])).toBe('failed')
	})

	test('no list is unknown, a list without the server is absent', () => {
		expect(linkState(undefined)).toBe('unknown')
		expect(linkState([other])).toBe('absent')
	})
})

test('the agent can ask when connected, or when nothing is known', () => {
	expect((['connected', 'unknown', 'failed', 'pending', 'disabled', 'needs-auth', 'absent'] as const).filter(canAsk)).toEqual(['connected', 'unknown'])
})

test('the notice says in plain words why the tools are out of reach', () => {
	const said = (why: string): string =>
		`This session's agent cannot reach switchboard's tools (${why}), so it cannot ask you anything. It is idle; reply here to give it its next instruction.`
	expect(mcpDownNotice('failed')).toBe(said('the connection failed'))
	expect(mcpDownNotice('disabled')).toBe(said('the server is turned off'))
	expect(mcpDownNotice('needs-auth')).toBe(said('it needs a sign-in'))
	expect(mcpDownNotice('pending')).toBe(said('still connecting'))
	expect(mcpDownNotice('absent')).toBe(said('the server is not set up in this session'))
	expect(mcpDownNotice('held')).toBe(said('held'))
})

test('the redial pause and the wait before the notice', () => {
	expect([REDIAL_MS, OWED_MS]).toEqual([30_000, 60_000])
})

const DONE = { answer: '', durationMs: 1, isAborted: false, reason: 'answer' as const }

// `count` inbox polls, each answered with `answer`.
async function poll(w: World, count = 1, answer: Record<string, unknown> = AWAY): Promise<void> {
	for (let i = 0; i < count; i += 1) {
		w.inbox.push(answer)
		await w.clock.advance(2000)
	}
}

async function endTurn($: Engine, w: World, id: string, answer: Record<string, unknown> = AWAY): Promise<void> {
	await $.turn.start({ text: 'go', turnId: id })
	w.inbox.push(answer)
	await $.turn.complete({ ...DONE, turnId: id })
	await w.clock.settle()
}

const texts = (w: World): string[] => w.prompts.map(p => p.text)

describe('redial', () => {
	test('a failed server is redialled at the desk with a call that does nothing', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'failed')
		await poll(w, 1, {})
		expect(w.mcpCalls).toEqual([{ server: 'switchboard', tool: 'lookup_conversation_ids', args: {} }])
		await poll(w, 20, {})
		expect(w.mcpCalls).toHaveLength(1)
		expect(texts(w)).toEqual([])
		expect(notices(w)).toEqual([])
	})

	test('while it stays failed, once per 30 s', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		w.isServerUp = false
		setLink(w, 'failed')
		await poll(w, 15)
		expect(w.mcpCalls).toHaveLength(1)
		await poll(w)
		expect(w.mcpCalls).toHaveLength(2)
		await poll(w, 14)
		expect(w.mcpCalls).toHaveLength(2)
		await poll(w)
		expect(w.mcpCalls).toHaveLength(3)
	})

	test('a busy session is redialled too', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		await $.turn.start({ text: 'go', turnId: 'T1' })
		setLink(w, 'failed')
		await poll(w)
		expect(w.mcpCalls).toHaveLength(1)
	})

	test('no other state is redialled', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		for (const state of ['pending', 'connected', 'disabled', 'needs-auth'] as const) {
			setLink(w, state)
			await poll(w)
		}
		w.servers = []
		await poll(w)
		w.servers = undefined
		await poll(w)
		w.serversError = 'no such value'
		await poll(w)
		expect(w.mcpCalls).toEqual([])
		expect(w.logs.some(l => l.to === 'debug' && l.text.includes("could not read the MCP servers' state") && l.text.includes('no such value'))).toBe(true)
	})

	test('not after a poll that failed', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'failed')
		w.inboxStatus = 503
		await w.clock.advance(20_000)
		expect(inboxPolls(w).length).toBeGreaterThan(1)
		expect(w.mcpCalls).toEqual([])
	})

	test('a slow redial holds up no poll, and no second one starts beside it', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'failed')
		let open = (): void => {}
		w.mcpGate = new Promise<void>(done => {
			open = done
		})
		await poll(w, 20)
		expect(inboxPolls(w)).toHaveLength(20)
		expect(w.mcpCalls).toHaveLength(1)
		w.isServerUp = false
		open()
		await poll(w)
		expect(w.mcpCalls).toHaveLength(2)
	})

	test('a refused redial is logged and tried again', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'failed')
		w.mcpError = 'no such server'
		await poll(w)
		expect(w.logs.some(l => l.to === 'debug' && l.text.includes('redial failed') && l.text.includes('no such server'))).toBe(true)
		await poll(w, 15)
		expect(w.mcpCalls).toHaveLength(2)
	})
})

describe('a turn that ends in away mode without the tools', () => {
	test('no redirect until the redial connects', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'failed')
		await endTurn($, w, 'T1')
		expect(texts(w)).toEqual([])
		await poll(w)
		expect(texts(w)).toEqual([])
		await poll(w)
		expect(texts(w)).toEqual([R])
		// Submitted once; the turn it starts is what is waited for now.
		await poll(w, 40)
		expect(texts(w)).toEqual([R])
		expect(notices(w)).toEqual([])
	})

	test('the engine reconnecting by itself is enough', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'pending')
		await endTurn($, w, 'T1')
		await poll(w, 3)
		expect(texts(w)).toEqual([])
		setLink(w, 'connected')
		await poll(w)
		expect(texts(w)).toEqual([R])
		expect(w.mcpCalls).toEqual([])
	})

	test('still down after 60 s: one notice, and no redirect once it is back', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 29)
		expect(notices(w)).toEqual([])
		await poll(w)
		expect(notices(w)).toEqual([mcpDownNotice('disabled')])
		expect(postsTo(w, '/notify').map(s => [s.url.split('/sessions/')[1], s.body?.cwd])).toEqual([['S1/notify', 'C:/Work/X']])
		await poll(w, 40)
		setLink(w, 'connected')
		await poll(w, 3)
		expect(notices(w)).toHaveLength(1)
		expect(texts(w)).toEqual([])
	})

	test('a server that is not set up here is told the same way', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		w.servers = []
		await endTurn($, w, 'T1')
		await poll(w, 30)
		expect(notices(w)).toEqual([mcpDownNotice('absent')])
	})

	test("John's reply to the notice starts the next turn, and that turn's end tells him nothing more", async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 30)
		await poll(w, 1, { away: true, notices: [HI] })
		expect(texts(w)).toEqual([HI])
		await endTurn($, w, 'T2')
		await poll(w, 60)
		expect(notices(w)).toHaveLength(1)
		expect(texts(w)).toEqual([HI])
	})

	test('a second turn end in the same outage still gets its redirect on the way back', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 31)
		await endTurn($, w, 'T2')
		await poll(w)
		setLink(w, 'connected')
		await poll(w)
		expect(texts(w)).toEqual([R])
	})

	test('a new outage gets its own notice', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 30)
		setLink(w, 'connected')
		await poll(w)
		setLink(w, 'pending')
		await endTurn($, w, 'T2')
		await poll(w, 30)
		expect(notices(w)).toEqual([mcpDownNotice('disabled'), mcpDownNotice('pending')])
	})

	test('an unreadable state in between does not make it a new outage', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 30)
		w.serversError = 'busy'
		await poll(w)
		w.serversError = null
		await endTurn($, w, 'T2')
		await poll(w, 31)
		expect(notices(w)).toHaveLength(1)
	})

	test('messages waiting at the turn end go without the redirect', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1', { away: true, notices: [HI] })
		expect(texts(w)).toEqual([HI])
		await poll(w, 40)
		expect(notices(w)).toEqual([])
	})

	test('a new turn cancels what is owed', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await $.turn.start({ text: 'go', turnId: 'T2' })
		await poll(w, 40)
		await $.turn.complete({ ...DONE, turnId: 'T2', isAborted: true, reason: 'aborted' })
		await poll(w, 40)
		setLink(w, 'connected')
		await poll(w)
		expect(notices(w)).toEqual([])
		expect(texts(w)).toEqual([])
	})

	test("John's message goes in alone, and nothing follows it before its turn starts", async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 1, { away: true, notices: [HI] })
		setLink(w, 'connected')
		await poll(w)
		expect(texts(w)).toEqual([HI])
	})

	test('/clear cancels what is owed', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		w.sessionId = 'S2'
		await poll(w, 40)
		setLink(w, 'connected')
		await poll(w)
		expect(notices(w)).toEqual([])
		expect(texts(w)).toEqual([])
	})

	test('away mode off cancels what is owed', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 1, {})
		await poll(w, 40)
		setLink(w, 'connected')
		await poll(w)
		expect(notices(w)).toEqual([])
		expect(texts(w)).toEqual([])
	})

	test('a stop during the wait leaves the session quiet', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 1, { away: true, stop: true })
		await poll(w, 40)
		setLink(w, 'connected')
		await poll(w)
		expect(notices(w)).toEqual([])
		expect(texts(w)).toEqual([])
	})

	test('a stop at the turn end owes nothing', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1', { away: true, stop: true })
		await poll(w, 40)
		expect(notices(w)).toEqual([])
	})

	test('a live question is the handback, with or without the connection', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1', { away: true, pending_ask: true })
		await poll(w, 40)
		expect(notices(w)).toEqual([])
	})

	test('a question that turned live during the wait ends it quietly', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		setLink(w, 'connected')
		await poll(w, 1, { away: true, pending_ask: true })
		await poll(w, 3)
		expect(texts(w)).toEqual([])
	})

	test('at the desk nothing is owed', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1', {})
		await poll(w, 40)
		setLink(w, 'connected')
		await poll(w)
		expect(notices(w)).toEqual([])
		expect(texts(w)).toEqual([])
	})

	test('an unknown state counts as connected', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		w.servers = undefined
		await endTurn($, w, 'T1')
		expect(texts(w)).toEqual([R])
	})

	test('a turn that ends with the whole server down gets its check once it is back', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		await poll(w)
		w.isServerUp = false
		w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
		setLink(w, 'failed')
		await endTurn($, w, 'T1')
		// Past the 60 s: the first poll that gets through only redials, and John hears nothing.
		await w.clock.advance(90_000)
		w.inbox = Array.from({ length: 40 }, () => AWAY)
		w.isServerUp = true
		w.fetchError = null
		await w.clock.advance(34_000)
		expect(w.mcpCalls).toHaveLength(1)
		expect(texts(w)).toEqual([R])
		expect(notices(w)).toEqual([])
	})

	test('with the server unreachable and the connection not yet lost, no redirect', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		await poll(w)
		w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
		await endTurn($, w, 'T1')
		expect(texts(w)).toEqual([])
	})

	test('a redial sent as the 60 s end is given one more poll before the notice', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		w.isServerUp = false
		setLink(w, 'failed')
		await poll(w)
		await endTurn($, w, 'T1')
		await poll(w, 30)
		expect(w.mcpCalls).toHaveLength(3)
		expect(notices(w)).toEqual([])
		await poll(w)
		expect(notices(w)).toEqual([FAILED_NOTICE])
	})

	test('a run that does not poll tells John at the turn end', async ($, on) => {
		const w = world(on)
		await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
		setLink(w, 'failed')
		// The run may exit once the turn's hooks are done, so they wait for the notice.
		w.notifyAfterMs = 3000
		let isOver = false
		await $.turn.start({ text: 'go', turnId: 'T1' })
		w.inbox.push(AWAY)
		const ended = $.turn.complete({ ...DONE, turnId: 'T1' }).then(() => {
			isOver = true
		})
		await w.clock.advance(2000)
		expect([notices(w), isOver]).toEqual([[FAILED_NOTICE], false])
		await w.clock.advance(1000)
		await ended
		await endTurn($, w, 'T2')
		await w.clock.advance(90_000)
		expect(notices(w)).toEqual([FAILED_NOTICE])
		expect(texts(w)).toEqual([])
		expect(w.mcpCalls).toEqual([])
	})
})
