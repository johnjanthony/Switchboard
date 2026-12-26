import type { EngineInterface } from 'claude-code'
import type { Engine, Plugin } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import { heldDeny, isTerminal, phoneQuestion, ranItsTime, serverGone, STILL_OPEN } from '../ask'
import { askFromPhone } from '../switchboard'
import type { World } from './harness'
import { postsTo, questionPosts, world } from './harness'

const BRANCH = {
	question: 'Which branch?',
	header: 'Branch',
	options: [
		{ label: 'develop', description: 'the default' },
		{ label: 'main', description: 'protected' },
	],
	multiSelect: false,
}
const PUSH = {
	question: 'Push now?',
	header: 'Push',
	options: [
		{ label: 'yes', description: '' },
		{ label: 'no', description: '' },
	],
	multiSelect: false,
}

describe('phoneQuestion', () => {
	test('one question keeps its header and option descriptions', () => {
		expect(phoneQuestion(BRANCH, 0, 1)).toBe('Branch: Which branch?\n- develop: the default\n- main: protected')
	})

	test('several questions are numbered', () => {
		expect(phoneQuestion(PUSH, 1, 2)).toBe('(2 of 2) Push: Push now?')
	})

	test('a multi-select question says how to answer', () => {
		expect(phoneQuestion({ ...PUSH, multiSelect: true }, 0, 1)).toBe('Push: Push now?\nPick one or more, comma-separated.')
	})
})

test('ask_human terminal answers are recognised', () => {
	expect(isTerminal('{"status":"timeout"}')).toBe(true)
	expect(isTerminal('ERROR: John is at his desk. Ask in the terminal.')).toBe(true)
	expect(isTerminal('develop')).toBe(false)
})

const TELLS_LATER = 'If he answers, his reply arrives as a message: do not ask it again before then, and end your turn if there is nothing else to do.'

test('a request ran its time even when its timer fired a little early', () => {
	expect(ranItsTime(590_000, 590_000)).toBe(true)
	expect(ranItsTime(589_998, 590_000)).toBe(true)
	expect(ranItsTime(589_000, 590_000)).toBe(false)
})

describe('heldDeny (the bridge stops waiting for a question that is out)', () => {
	test('it names the question and why the wait ended, and says how the reply will come', () => {
		expect(heldDeny([BRANCH], 0, serverGone('socket closed'), {})).toBe(
			`John has not answered question 1 of 1 ("Which branch?") yet. It may still be on his phone, but the switchboard server is not answering (socket closed). ${TELLS_LATER}`,
		)
		expect(heldDeny([BRANCH], 0, STILL_OPEN, {})).toBe(
			`John has not answered question 1 of 1 ("Which branch?") yet. It is still open on his phone, but this call cannot wait for him any longer. ${TELLS_LATER}`,
		)
	})

	test('it lists what was answered and what was never asked', () => {
		const text = heldDeny([BRANCH, PUSH, { ...PUSH, question: 'Tag it?' }], 1, STILL_OPEN, { 'Which branch?': 'develop' })
		expect(text).toContain('question 2 of 3 ("Push now?")')
		expect(text).toContain('Answered so far: "Which branch?": develop.')
		expect(text).toContain('Not asked yet: "Tag it?". Ask them with ask_human once his reply arrives.')
	})
})

test('at the desk AskUserQuestion runs as usual', async ($, on) => {
	const w = world(on)
	const ran = await $.tool.call({ tool: 'AskUserQuestion', questions: [BRANCH] })
	expect(ran.result).toBe('ran')
	expect(questionPosts(w)).toEqual([])
})

test('with the server down AskUserQuestion runs in the terminal', async ($, on) => {
	const w = world(on)
	w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
	const ran = await $.tool.call({ tool: 'AskUserQuestion', questions: [BRANCH] })
	expect(ran.result).toBe('ran')
	expect(questionPosts(w)).toEqual([])
})

// The call as the engine raises it, John away.
function askAway($: Engine, w: World, questions: unknown[]): ReturnType<Engine['tool']['call']> {
	w.inbox.push({ away: true })
	return $.tool.call({ tool: 'AskUserQuestion', questions } as Parameters<Engine['tool']['call']>[0])
}

const ids = (w: World): string[] => questionPosts(w).map(body => String(body?.id))

test('away, each question goes to the phone and the replies come back as answers', async ($, on) => {
	const w = world(on)
	w.questions.push({ reply: 'develop' }, { reply: 'yes' })
	const ran = await askAway($, w, [BRANCH, PUSH])
	expect(ran.result).toEqual({ questions: [BRANCH, PUSH], answers: { 'Which branch?': 'develop', 'Push now?': 'yes' } })
	const [first, second] = ids(w)
	expect(first).toMatch(/^toolu_\w+-0$/)
	expect(second).toBe(first?.replace(/0$/, '1'))
	expect(questionPosts(w)).toEqual([
		{ id: first, question: '(1 of 2) Branch: Which branch?\n- develop: the default\n- main: protected', suggestions: ['develop', 'main'], cwd: 'C:/Work/X' },
		{ id: second, question: '(2 of 2) Push: Push now?', suggestions: ['yes', 'no'], cwd: 'C:/Work/X' },
	])
	expect(postsTo(w, '/questions').map(s => [s.url, s.timeoutMs])).toEqual([
		['http://127.0.0.1:9876/sessions/S1/questions', 590_000],
		['http://127.0.0.1:9876/sessions/S1/questions', 590_000],
	])
	expect(w.mcpCalls).toEqual([])
	expect(w.toolInputs).toEqual([])
})

test('a waiting question shows the session as waiting for John', async ($, on) => {
	const w = world(on)
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	const statuses = postsTo(w, '/agent_status').map(s => s.body)
	expect(statuses.at(-1)).toEqual({ session_id: 'S1', cwd: 'C:/Work/X', event: 'PreToolUse', state: 'clear' })
	w.questions.push({ reply: 'develop' })
	await w.clock.advance(590_000)
	await call
})

test('a terminal answer denies the call with the reason, and the next question is not asked', async ($, on) => {
	const w = world(on)
	w.questions.push({ reply: '{"status": "timeout"}' })
	const ran = await askAway($, w, [BRANCH, PUSH])
	expect(ran.deny).toBe('John\'s phone did not answer this question: {"status": "timeout"}')
	expect(questionPosts(w)).toHaveLength(1)
})

test('a server that asks for the question again gets the same request after a pause', async ($, on) => {
	const w = world(on)
	w.questions.push({ status: 503 }, { reply: 'develop' })
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	await w.clock.advance(1_999)
	expect(questionPosts(w)).toHaveLength(1)
	await w.clock.advance(1)
	expect((await call).result).toEqual({ questions: [BRANCH], answers: { 'Which branch?': 'develop' } })
	const [first, second] = questionPosts(w)
	expect(second).toEqual(first)
})

test('a request dropped at once is sent again after a pause, one that had lasted at once', async ($, on) => {
	const w = world(on)
	w.questions.push({ dropsAfterMs: 4_999 }, { dropsAfterMs: 5_000 }, { reply: 'develop' })
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	await w.clock.advance(4_999)
	expect(questionPosts(w)).toHaveLength(1)
	await w.clock.advance(2_000)
	expect(questionPosts(w)).toHaveLength(2)
	await w.clock.advance(5_000)
	expect(questionPosts(w)).toHaveLength(3)
	expect((await call).result).toEqual({ questions: [BRANCH], answers: { 'Which branch?': 'develop' } })
	expect(new Set(ids(w)).size).toBe(1)
	expect(w.mcpCalls).toEqual([])
})

test('a request John takes longer than is sent again with no pause', async ($, on) => {
	const w = world(on)
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	await w.clock.advance(589_999)
	expect(questionPosts(w)).toHaveLength(1)
	w.questions.push({ reply: 'develop' })
	await w.clock.advance(1)
	expect(questionPosts(w)).toHaveLength(2)
	expect((await call).result).toEqual({ questions: [BRANCH], answers: { 'Which branch?': 'develop' } })
	expect(new Set(ids(w)).size).toBe(1)
})

test('after 19 minutes the bridge stops waiting, and leaves the question on the phone', async ($, on) => {
	const w = world(on)
	const call = askAway($, w, [BRANCH, PUSH])
	await w.clock.settle()
	await w.clock.advance(19 * 60_000 - 1)
	expect(postsTo(w, '/questions').map(s => s.timeoutMs)).toEqual([590_000, 550_000])
	let ended = false
	void call.then(() => { ended = true })
	await w.clock.settle()
	expect(ended).toBe(false)
	await w.clock.advance(1)
	expect((await call).deny).toBe(heldDeny([BRANCH, PUSH], 0, STILL_OPEN, {}))
	await w.clock.advance(600_000)
	expect(new Set(ids(w)).size).toBe(1)
	expect(questionPosts(w)).toHaveLength(2)
	expect(postsTo(w, '/questions/withdraw')).toEqual([])
})

test('a question whose last request failed as the time ran out is not called still open', async ($, on) => {
	const w = world(on)
	w.questions.push({ dropsAfterMs: 589_000 }, { dropsAfterMs: 547_000 })
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	await w.clock.advance(589_000)
	expect(postsTo(w, '/questions').map(s => s.timeoutMs)).toEqual([590_000, 551_000])
	await w.clock.advance(547_000)
	// 4 s are left: too little to send it again.
	expect((await call).deny).toBe(heldDeny([BRANCH], 0, serverGone('HooksError: switchboard: $.http.fetch: socket closed'), {}))
	expect(questionPosts(w)).toHaveLength(2)
})

test('a server that answers 503 as the time runs out is the reason the bridge gives', async ($, on) => {
	const w = world(on)
	w.questions.push({ dropsAfterMs: 589_000 }, { dropsAfterMs: 545_000 }, { status: 503 })
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	await w.clock.advance(1_134_000)
	await w.clock.advance(2_000)
	expect(questionPosts(w)).toHaveLength(3)
	expect((await call).deny).toBe(heldDeny([BRANCH], 0, serverGone('it answered 503'), {}))
})

test('the 19 minutes are for all the questions of a call', async ($, on) => {
	const w = world(on)
	w.questions.push({ reply: 'develop', afterMs: 580_000 }, { reply: 'yes', afterMs: 555_001 })
	const call = askAway($, w, [BRANCH, PUSH, { ...PUSH, question: 'Tag it?' }])
	await w.clock.settle()
	await w.clock.advance(580_000)
	expect(postsTo(w, '/questions').map(s => s.timeoutMs)).toEqual([590_000, 560_000])
	await w.clock.advance(555_001)
	// 4,999 ms are left: too little to ask John anything.
	expect((await call).deny).toBe([
		'The call ran out of time before question 3 of 3.',
		'Answered so far: "Which branch?": develop; "Push now?": yes.',
		'Not asked yet: "Tag it?". Ask them in a new call.',
	].join(' '))
	expect(questionPosts(w)).toHaveLength(2)
})

test('any other status denies the call', async ($, on) => {
	const w = world(on)
	w.questions.push({ status: 429 })
	const ran = await askAway($, w, [BRANCH, PUSH])
	expect(ran.deny).toBe('Could not reach John\'s phone through switchboard: the server answered 429')
	expect(questionPosts(w)).toHaveLength(1)
})

test('an answer that is not the server\'s denies the call', async ($, on) => {
	const w = world(on)
	w.questions.push({ status: 200, text: '{}' })
	const ran = await askAway($, w, [BRANCH])
	expect(ran.deny).toBe('Could not reach John\'s phone through switchboard: the server answered without a reply: {}')
})

// A plugin above the mod that settles the call after 1 s: the mod's hook is abandoned,
// and its signal aborts, as when the turn is interrupted.
const interrupter: Plugin = {
	name: 'interrupter',
	tier: 'prepend',
	register: on => {
		on('tool.call', { tool: 'AskUserQuestion' }, ($, e, next) =>
			Promise.race([next(e), $.clock.sleep(1_000).then(() => ({ deny: 'interrupted' }))]))
	},
}

const withdrawals = (w: World): unknown[] => postsTo(w, '/questions/withdraw').map(s => [s.url, s.body])

test('an interrupted turn withdraws its question and does not ask the next', { plugins: [interrupter] }, async ($, on) => {
	const w = world(on)
	w.questions.push({ reply: 'develop' })
	const call = askAway($, w, [BRANCH, PUSH, { ...PUSH, question: 'Tag it?' }])
	await w.clock.settle()
	expect(withdrawals(w)).toEqual([])
	await w.clock.advance(1_000)
	expect((await call).deny).toBe('interrupted')
	await w.clock.advance(600_000)
	expect(questionPosts(w)).toHaveLength(2)
	expect(withdrawals(w)).toEqual([['http://127.0.0.1:9876/sessions/S1/questions/withdraw', { id: ids(w)[1] }]])
	expect(w.mcpCalls).toEqual([])
})

test('a turn interrupted between two requests withdraws the question and does not send it again', { plugins: [interrupter] }, async ($, on) => {
	const w = world(on)
	w.questions.push({ status: 503 })
	const call = askAway($, w, [BRANCH])
	await w.clock.settle()
	await w.clock.advance(1_000)
	await call
	await w.clock.advance(600_000)
	expect(questionPosts(w)).toHaveLength(1)
	expect(withdrawals(w)).toEqual([['http://127.0.0.1:9876/sessions/S1/questions/withdraw', { id: ids(w)[0] }]])
})

// The kit runs a hook's budget in real time and offers no way to use it up, so these call
// the bridge itself, over just enough of `$`, with a server that drops every request.
async function askWithBudget(ms: number, remaining: number[], replies: string[]): Promise<{ deny?: string; asked: string[]; pauses: number[] }> {
	const asked: string[] = []
	const pauses: number[] = []
	const engine = {
		session: { id: async () => 'S1', cwd: async () => 'C:/Work/X' },
		env: { get: async () => undefined },
		clock: { now: async () => 0, sleep: async (pause: number) => void pauses.push(pause) },
		http: {
			fetch: async (url: string, init: { body: string }) => {
				if (!url.endsWith('/questions')) return { status: 200, ok: true, headers: {}, text: '{}' }
				asked.push(JSON.parse(init.body).id)
				const reply = replies.shift()
				if (reply === undefined) throw new Error('connect ECONNREFUSED 127.0.0.1:9876')
				return { status: 200, ok: true, headers: {}, text: JSON.stringify({ reply }) }
			},
		},
	} as unknown as EngineInterface
	const hook = {
		signal: new AbortController().signal,
		get budget() { return { ms, remainingMs: remaining.shift() ?? 0 } },
	}
	const ran = await askFromPhone(engine, [BRANCH, PUSH, { ...PUSH, question: 'Tag it?' }], 'toolu_1', hook, 0)
	return { deny: ran.deny, asked, pauses }
}

test('with too little of the hook\'s budget left for another pause the bridge gives up', async () => {
	const { deny, asked, pauses } = await askWithBudget(40_000, [12_000, 10_000, 9_999, 40_000], ['develop'])
	expect(asked).toEqual(['toolu_1-0', 'toolu_1-1', 'toolu_1-1', 'toolu_1-1'])
	expect(pauses).toEqual([2_000, 2_000])
	expect(deny).toBe(heldDeny(
		[BRANCH, PUSH, { ...PUSH, question: 'Tag it?' }], 1, serverGone('Error: connect ECONNREFUSED 127.0.0.1:9876'), { 'Which branch?': 'develop' },
	))
})

test('a 10 s budget leaves room for pauses too', async () => {
	const { asked, pauses } = await askWithBudget(10_000, [10_000, 2_500, 2_499, 10_000], [])
	expect(asked).toHaveLength(3)
	expect(pauses).toEqual([2_000, 2_000])
})
