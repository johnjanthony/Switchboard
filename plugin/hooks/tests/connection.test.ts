import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import { canAsk, linkState, mcpDownNotice, NOTICE_RETRY_MS, OWED_MS, REDIAL_MS } from '../connection'
import { REDIRECT_CAP_NOTICE, REDIRECT_REASON_AWAY_MODE } from '../turn-end'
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

test('a state only a newer engine names is told by its own word', () => {
	expect(mcpDownNotice('hibernating' as 'failed')).toContain('(hibernating)')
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
})

test('the redial pause, the wait before the notice and between its tries', () => {
	expect([REDIAL_MS, OWED_MS, NOTICE_RETRY_MS]).toEqual([30_000, 60_000, 30_000])
})

const DONE = { answer: '', durationMs: 1, isAborted: false, reason: 'answer' as const }

// `count` inbox polls, each answered with `answer`.
async function poll(w: World, count = 1, answer: Record<string, unknown> = AWAY): Promise<void> {
	for (let i = 0; i < count; i += 1) {
		w.inbox.push(answer)
		await w.clock.advance(2000)
	}
}

// Holds every redial open until the answer is called.
function holdRedials(w: World): () => void {
	let open = (): void => {}
	w.mcpGate = new Promise<void>(done => {
		open = done
	})
	return () => open()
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
		const open = holdRedials(w)
		await poll(w, 20)
		expect(inboxPolls(w)).toHaveLength(20)
		expect(w.mcpCalls).toHaveLength(1)
		w.isServerUp = false
		open()
		// The pause counts from the end of the slow one.
		await poll(w, 14)
		expect(w.mcpCalls).toHaveLength(1)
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

	test('it gets it however long the outage lasts', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 31)
		await poll(w, 1, { away: true, notices: [HI] })
		await endTurn($, w, 'T2')
		await poll(w, 40)
		expect(texts(w)).toEqual([HI])
		setLink(w, 'connected')
		await poll(w, 3)
		expect(texts(w)).toEqual([HI, R])
		expect(notices(w)).toHaveLength(1)
	})

	test('a notice the server did not take is tried again after 30 s, until it does', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		w.notifyStatus = 503
		await endTurn($, w, 'T1')
		await poll(w, 30)
		expect(notices(w)).toHaveLength(1)
		w.notifyStatus = 200
		w.notifyReply = 'ERROR: rate limited'
		await poll(w, 14)
		expect(notices(w)).toHaveLength(1)
		await poll(w)
		expect(notices(w)).toHaveLength(2)
		w.notifyReply = 'ok'
		await poll(w, 15)
		expect(notices(w)).toHaveLength(3)
		await poll(w, 40)
		expect(notices(w)).toHaveLength(3)
		setLink(w, 'connected')
		await poll(w)
		expect(texts(w)).toEqual([])
	})

	test('a turn that ends while the notice is on its way keeps its own check', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		await endTurn($, w, 'T1')
		await poll(w, 29)
		w.notifyAfterMs = 3000
		await poll(w)
		expect(notices(w)).toHaveLength(1)
		await endTurn($, w, 'T2')
		await poll(w, 3)
		setLink(w, 'connected')
		await poll(w)
		expect(texts(w)).toEqual([R])
		expect(notices(w)).toHaveLength(1)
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

	test('once its check has run, a turn end is owed nothing more, a notice included', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		for (const id of ['T1', 'T2']) await endTurn($, w, id)
		setLink(w, 'disabled')
		await endTurn($, w, 'T3')
		setLink(w, 'connected')
		await poll(w)
		expect(notices(w)).toEqual([REDIRECT_CAP_NOTICE])
		setLink(w, 'disabled')
		await poll(w, 40)
		expect(notices(w)).toEqual([REDIRECT_CAP_NOTICE])
	})

	test('nor is one that was checked at once, when the connection drops later', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		for (const id of ['T1', 'T2', 'T3']) await endTurn($, w, id)
		setLink(w, 'disabled')
		await poll(w, 40)
		expect(notices(w)).toEqual([REDIRECT_CAP_NOTICE])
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

	test('a turn that ends as the server goes, its connection not yet given up, gets its check on the way back', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		await poll(w)
		w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
		await endTurn($, w, 'T1')
		expect(texts(w)).toEqual([])
		setLink(w, 'pending')
		await w.clock.advance(3000)
		w.fetchError = null
		setLink(w, 'connected')
		w.inbox = Array.from({ length: 80 }, () => AWAY)
		await w.clock.advance(150_000)
		expect(texts(w)).toEqual([R])
		expect(notices(w)).toEqual([])
	})

	test('a question found open once the server answers again needs no notice', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		await poll(w)
		setLink(w, 'disabled')
		w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
		await endTurn($, w, 'T1')
		w.fetchError = null
		w.inbox = []
		await poll(w, 40, { away: true, pending_ask: true })
		expect(notices(w)).toEqual([])
		expect(texts(w)).toEqual([])
	})

	test('a stop that a poll takes as the turn ends owes nothing', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'disabled')
		w.onServersRead = () => poll(w, 1, { away: true, stop: true })
		await endTurn($, w, 'T1')
		expect(w.onServersRead).toBeNull()
		await poll(w, 40)
		expect(notices(w)).toEqual([])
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

	test('no notice while a slow redial runs, and one if it did not help', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		w.isServerUp = false
		setLink(w, 'failed')
		const open = holdRedials(w)
		await endTurn($, w, 'T1')
		await poll(w, 35)
		expect(w.mcpCalls).toHaveLength(1)
		expect(notices(w)).toEqual([])
		open()
		await poll(w)
		expect(notices(w)).toEqual([FAILED_NOTICE])
	})

	test('a redial that connects as a poll reads the state is no reason for a notice', async ($, on) => {
		const w = world(on)
		await startSession($, w)
		setLink(w, 'failed')
		const open = holdRedials(w)
		await endTurn($, w, 'T1')
		await poll(w, 35)
		w.onServersRead = async () => {
			open()
			await w.clock.settle()
		}
		await poll(w)
		expect(notices(w)).toEqual([])
		await poll(w)
		expect(texts(w)).toEqual([R])
	})

	test('a run that does not poll is left alone when only the inbox is unreachable', async ($, on) => {
		const w = world(on)
		await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
		await endTurn($, w, 'T1')
		w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
		await endTurn($, w, 'T2')
		expect(texts(w)).toEqual([R])
		expect(notices(w)).toEqual([])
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
