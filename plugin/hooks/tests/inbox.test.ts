import { expect, test } from 'claude-code/testing'

import { backoffMs } from '../inbox'
import { AWAY_NOTE } from '../turn-end'
import { inboxPolls, questionPosts, startSession, world } from './harness'

const HI = 'John (from phone): hi'

test('backoff doubles from 2 s and stops at 30 s', () => {
	expect([0, 1, 2, 3, 4, 9].map(backoffMs)).toEqual([2000, 4000, 8000, 16000, 30000, 30000])
})

test('an idle session submits held phone messages as one prompt', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inbox.push({ notices: ['John (from phone): run the tests', 'John (from phone): then push'] })
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): run the tests\n\nJohn (from phone): then push'])
})

test('it polls the inbox of the current session id, so /clear carries over', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await w.clock.advance(2000)
	w.sessionId = 'S2'
	await w.clock.advance(2000)
	expect(inboxPolls(w).map(s => s.url)).toEqual([
		'http://127.0.0.1:9876/sessions/S1/inbox',
		'http://127.0.0.1:9876/sessions/S2/inbox',
	])
})

test('a headless run never polls', async ($, on) => {
	const w = world(on)
	await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
	await w.clock.advance(10_000)
	expect(inboxPolls(w)).toEqual([])
})

test('a busy session holds messages and hands them to the next tool result', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	w.inbox.push({ notices: ['John (from phone): stop after this file'] })
	await w.clock.advance(2000)
	expect(w.prompts).toEqual([])
	const ran = await $.tool.call({ tool: 'Bash', command: 'ls' })
	expect(ran.context).toEqual(['John (from phone): stop after this file'])
	const again = await $.tool.call({ tool: 'Bash', command: 'ls' })
	expect(again.context).toBeUndefined()
})

test('the session stays busy after its own submit, so a second message waits for the turn', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inbox.push({ notices: ['John (from phone): one'] }, { notices: ['John (from phone): two'] })
	await w.clock.advance(4000)
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): one'])
	await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'T1', reason: 'answer' })
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): one', 'John (from phone): two'])
})

test('at the desk a draft defers delivery, and the typed prompt carries the messages', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.draft = 'half-typed'
	w.inbox.push({ notices: [HI], away: false })
	await w.clock.advance(2000)
	expect(w.prompts).toEqual([])
	await $.prompt.submit({ text: 'my own prompt', wait: false, origin: { kind: 'composer' } })
	expect(w.prompts).toEqual([{ text: 'my own prompt', context: [HI] }])
})

test('in away mode a leftover draft does not hold delivery back', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.draft = 'left behind'
	w.inbox.push({ notices: [HI], away: true })
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual([`${HI}\n\n${AWAY_NOTE}`])
})

test('stop cancels the running turn', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T7' })
	w.inbox.push({ stop: true })
	await w.clock.advance(2000)
	expect(w.aborted).toEqual(['T7'])
	expect(w.logs.map(l => l.text)).toContain('Stopped from phone')
})

test('a stop that arrives while idle is dropped, not applied to a later turn', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inbox.push({ stop: true })
	await w.clock.advance(2000)
	await $.turn.start({ text: '', turnId: 'T8' })
	await w.clock.advance(2000)
	expect(w.aborted).toEqual([])
})

test('a server outage backs off, and the first good poll delivers what was queued', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
	await w.clock.advance(2000)
	await w.clock.advance(2000)
	expect(inboxPolls(w)).toHaveLength(1)
	w.fetchError = null
	w.inbox.push({ notices: ['John (from phone): back?'] })
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): back?'])
})

test('an inbox answer that is not JSON is a failed poll and submits nothing', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inboxRaw = '<html>502 Bad Gateway</html>'
	await w.clock.advance(2000)
	expect(w.prompts).toEqual([])
	expect(w.logs.some(l => l.to === 'debug' && l.text.includes('inbox poll failed'))).toBe(true)
})

test('a 401 is written to the transcript once, not on every poll', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inboxStatus = 401
	await w.clock.advance(2000)
	await w.clock.advance(4000)
	expect(inboxPolls(w)).toHaveLength(2)
	expect(w.logs.filter(l => l.to === 'transcript' && l.text.includes('401'))).toHaveLength(1)
})

test('a refused submit puts the messages back and the next poll retries', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.rejectSubmit = true
	w.inbox.push({ notices: [HI] })
	await w.clock.advance(2000)
	expect(w.prompts).toEqual([])
	w.rejectSubmit = false
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual([HI])
})

test('a poll the server never answers times out, and the poller recovers', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.hangFetch = true
	await w.clock.advance(2000)
	await w.clock.advance(1499)
	const timedOut = () => w.logs.some(l => l.to === 'debug' && l.text.includes('no answer within 1500 ms'))
	expect(timedOut()).toBe(false)
	await w.clock.advance(1)
	expect(timedOut()).toBe(true)
	w.hangFetch = false
	w.inbox.push({ notices: ['John (from phone): still there?'] })
	await w.clock.advance(4000)
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): still there?'])
})

test('a desktop session polls once the app attaches', async ($, on) => {
	const w = world(on)
	await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
	await w.clock.advance(10_000)
	expect(inboxPolls(w)).toEqual([])
	await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
	await w.clock.advance(2000)
	expect(inboxPolls(w)).toHaveLength(1)
})

test('a desktop session whose mod reloads after the attach polls from its start', async ($, on) => {
	const w = world(on)
	w.surfaces = ['desktop']
	await $.session.start({ cwd: 'C:/Work/X', surface: null, isInteractive: false })
	await w.clock.advance(2000)
	expect(inboxPolls(w)).toHaveLength(1)
})

test('a second start or an attach adds no second timer', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.session.start({ cwd: 'C:/Work/X', surface: 'terminal', isInteractive: true })
	await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
	await w.clock.advance(2000)
	expect(inboxPolls(w)).toHaveLength(1)
})

const ASK = { tool: 'mcp__switchboard__ask_human', question: 'Which one?', sender: 'Claude' }

test('a message already waiting answers a question instead of waiting behind it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	w.inbox.push({ notices: [HI], away: true }, { away: true })
	await w.clock.advance(2000)
	const ran = await $.tool.call(ASK as Parameters<typeof $.tool.call>[0])
	expect(w.toolInputs).toEqual([])
	expect(String(ran.result)).toContain(HI)
	expect(String(ran.result)).toContain('was not sent')
	await $.tool.call(ASK as Parameters<typeof $.tool.call>[0])
	expect(w.toolInputs).toHaveLength(1)
})

test('a message still at the server is fetched before a question goes out', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	w.inbox.push({ notices: [HI], away: true })
	const ran = await $.tool.call(ASK as Parameters<typeof $.tool.call>[0])
	expect(String(ran.result)).toContain(HI)
	expect(w.toolInputs).toEqual([])
})

test('a waiting message also overtakes an AskUserQuestion bound for the phone', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	w.inbox.push({ notices: [HI], away: true })
	const questions = [{ question: 'Which one?', header: 'Pick', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], multiSelect: false }]
	const ran = await $.tool.call({ tool: 'AskUserQuestion', questions } as Parameters<typeof $.tool.call>[0])
	expect(String(ran.deny ?? ran.result)).toContain(HI)
	expect(questionPosts(w)).toEqual([])
})

test('a background question, a subagent\'s and one at the desk go out as before', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	w.inbox.push({ notices: [HI], away: true })
	await w.clock.advance(2000)
	await $.tool.call({ ...ASK, agentId: 'A1' } as Parameters<typeof $.tool.call>[0])
	await $.tool.call({ ...ASK, background: true } as Parameters<typeof $.tool.call>[0])
	expect(w.toolInputs).toHaveLength(2)
	w.inbox.push({ notices: [HI], away: false }, { away: false })
	await w.clock.advance(2000)
	await $.tool.call(ASK as Parameters<typeof $.tool.call>[0])
	expect(w.toolInputs).toHaveLength(3)
})
