import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import { lastWordsReport } from '../last-words'
import { postsTo, startSession, world } from './harness'
import type { World } from './harness'

const DONE = { reason: 'answer' as const, answer: 'Both builds pass. Shall I push?', durationMs: 1000, isAborted: false }
const said = (w: World) => postsTo(w, '/last_words').map(s => [s.url.split('/sessions/')[1], s.body?.text, s.body?.failed])

async function turn($: Engine, w: World, id: string, over: Record<string, unknown> = {}): Promise<void> {
	await $.turn.start({ text: 'go', turnId: id })
	await $.turn.complete({ ...DONE, turnId: id, ...over } as Parameters<Engine['turn']['complete']>[0])
	await w.clock.settle()
}

describe('lastWordsReport', () => {
	test('an answer is what it said, a dead turn why it died', () => {
		expect(lastWordsReport('answer', 'Done.', '', 5)).toEqual({ text: 'Done.', failed: false, said_at: 5 })
		expect(lastWordsReport('error', '', 'API Error: 529', 5)).toEqual({ text: 'API Error: 529', failed: true, said_at: 5 })
		expect(lastWordsReport('refusal', '', ' ', 5)).toEqual({ text: 'the engine gave no reason', failed: true, said_at: 5 })
	})

	test('a stopped turn and one with nothing to say leave what was said before', () => {
		expect(lastWordsReport('aborted', 'half a sen', '', 5)).toBe(null)
		for (const text of ['', '  \n', 'nothing new', '**Nothing new.**']) expect(lastWordsReport('answer', text, '', 5)).toBe(null)
	})

	test('the line of replies is no part of what it said, in a turn that carried the note', () => {
		const said = 'Not merged.\nReply buttons: Merge it'
		expect(lastWordsReport('answer', said, '', 5, true)?.text).toBe('Not merged.')
		expect(lastWordsReport('answer', said, '', 5, false)?.text).toBe(said)
		expect(lastWordsReport('answer', said, '', 5)?.text).toBe(said)
		expect(lastWordsReport('answer', 'Reply buttons: Merge it', '', 5, true)).toBe(null)
		const long = `Not merged.\nReply buttons: ${'x'.repeat(65)} | Leave it`
		expect(lastWordsReport('answer', long, '', 5, true)?.text).toBe(long)
	})

	test('a very long text goes out as its end', () => {
		const sent = lastWordsReport('answer', 'x'.repeat(50_000) + ' Shall I push?', '', 5)
		expect(sent?.text.length).toBe(20_000)
		expect(sent?.text.endsWith(' Shall I push?')).toBe(true)
	})
})

test('a turn that ends reports what it said, at the desk too', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await turn($, w, 'T1')
	expect(said(w)).toEqual([[`${w.sessionId}/last_words`, 'Both builds pass. Shall I push?', false]])
	await w.clock.advance(10_000)
	expect(said(w).length).toBe(1)
})

test('a subagent reports nothing, and neither does a run that does not poll', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: 'look', turnId: 'T-A', agentId: 'A1' })
	await $.turn.complete({ ...DONE, turnId: 'T-A', agentId: 'A1' })
	await w.clock.settle()
	expect(said(w)).toEqual([])
})

test('a claude -p run reports nothing', async ($, on) => {
	const w = world(on)
	await $.session.start({ cwd: 'C:/Work/X', surface: 'terminal', isInteractive: false })
	await turn($, w, 'T1')
	expect(said(w)).toEqual([])
})

test('a turn that died reports why, at the desk too', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await turn($, w, 'T1', { reason: 'refusal', answer: '', refusal: { explanation: 'It broke a rule.' } })
	expect(said(w)).toEqual([[`${w.sessionId}/last_words`, 'it was refused. It broke a rule.', true]])
})

test('a report the server did not take goes out again with a later poll', async ($, on) => {
	const w = world(on)
	w.lastWordsStatus = 503
	await startSession($, w)
	await turn($, w, 'T1')
	await w.clock.advance(4_000)
	const tries = said(w).length
	expect(tries).toBeGreaterThan(1)
	w.lastWordsStatus = 200
	await w.clock.advance(4_000)
	const taken = said(w).length
	await w.clock.advance(10_000)
	expect(said(w).length).toBe(taken)
	expect(new Set(postsTo(w, '/last_words').map(s => s.body?.said_at)).size).toBe(1)
})

test('a newer text takes the place of one still waiting', async ($, on) => {
	const w = world(on)
	w.lastWordsStatus = 503
	await startSession($, w)
	await turn($, w, 'T1', { answer: 'old' })
	await turn($, w, 'T2', { answer: 'new' })
	const before = said(w).length
	w.lastWordsStatus = 200
	await w.clock.advance(6_000)
	expect(said(w).slice(before).map(s => s[1])).toEqual(['new'])
})

test('a server that will never take it is not asked again', async ($, on) => {
	const w = world(on)
	w.lastWordsStatus = 404
	await startSession($, w)
	await turn($, w, 'T1')
	await w.clock.advance(10_000)
	expect(said(w).length).toBe(1)
})
