import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import { askedJohn, AWAY_NOTE, carriesHisAnswer, failureText, isHandedBack, isNothingNew, isOwnSubmit, offeredReplies, turnEndPlan } from '../turn-end'
import { inboxPolls, postsTo, startSession, turnText, world } from './harness'

const R = AWAY_NOTE

describe('turnEndPlan (an away-mode turn end with no live question)', () => {
	const AT = { held: [], isAgentWorking: false, isTold: false, hasHisWords: false, said: 'The build is done.', isPolling: true }

	test('an agent not told yet is owed the note', () => {
		expect(turnEndPlan(AT)).toEqual({ owe: true })
	})

	test('told, its closing words go to John', () => {
		expect(turnEndPlan({ ...AT, isTold: true })).toEqual({ tell: 'The build is done.', replies: [] })
	})

	test('told, and with closing words in another script, they go to him', () => {
		expect(turnEndPlan({ ...AT, isTold: true, said: 'Готово.' })).toEqual({ tell: 'Готово.', replies: [] })
	})

	test('told and with nothing new, silence', () => {
		expect(turnEndPlan({ ...AT, isTold: true, said: 'nothing new' })).toEqual({ quiet: true })
	})

	test('while a subagent works, silence, unless the agent was told, or words of his reached it', () => {
		expect(turnEndPlan({ ...AT, isAgentWorking: true })).toEqual({ quiet: true })
		expect(turnEndPlan({ ...AT, isAgentWorking: true, isTold: true })).toEqual({ tell: 'The build is done.', replies: [] })
		expect(turnEndPlan({ ...AT, isAgentWorking: true, isTold: true, said: 'nothing new' })).toEqual({ quiet: true })
		expect(turnEndPlan({ ...AT, isAgentWorking: true, hasHisWords: true })).toEqual({ owe: true })
	})

	test('messages of his go first, with the note, whatever else holds', () => {
		for (const over of [{}, { isAgentWorking: true }, { isTold: true }, { isPolling: false }]) {
			expect(turnEndPlan({ ...AT, held: ['a', 'b'], ...over })).toEqual({ submit: `a\n\nb\n\n${R}` })
		}
	})

	test('told, the replies it offers go with its words, and a line alone sends nothing', () => {
		const told = { ...AT, isTold: true }
		expect(turnEndPlan({ ...told, said: 'Not merged.\nReply buttons: Merge it' })).toEqual({ tell: 'Not merged.', replies: ['Merge it'] })
		expect(turnEndPlan({ ...told, said: 'Reply buttons: Merge it' })).toEqual({ quiet: true })
		expect(turnEndPlan({ ...told, said: 'Nothing new.\nReply buttons: Merge it' })).toEqual({ quiet: true })
		expect(turnEndPlan({ ...AT, said: 'Not merged.\nReply buttons: Merge it' })).toEqual({ owe: true })
		expect(turnEndPlan({ ...told, said: 'Merged.\nReply buttons: none' })).toEqual({ tell: 'Merged.', replies: [] })
		expect(turnEndPlan({ ...told, said: 'Reply buttons: none' })).toEqual({ quiet: true })
	})

	test('a run that does not poll ends silently', () => {
		expect(turnEndPlan({ ...AT, isPolling: false })).toEqual({ quiet: true })
	})
})

test('an open question ends the turn; a round that waits on his press does not, once he is due an answer', () => {
	expect(isHandedBack({ pending_ask: true, round_waits: false }, true)).toBe(true)
	expect(isHandedBack({ pending_ask: true, round_waits: true }, false)).toBe(true)
	expect(isHandedBack({ pending_ask: true, round_waits: true }, true)).toBe(false)
	expect(isHandedBack({ pending_ask: false, round_waits: false }, false)).toBe(false)
})

describe('askedJohn', () => {
	test('a blocking ask_human or an AskUserQuestion that ran', () => {
		expect(askedJohn('mcp__switchboard__ask_human', { question: 'ok?' }, { isError: undefined })).toBe(true)
		expect(askedJohn('AskUserQuestion', { questions: [] }, {})).toBe(true)
	})

	test('a rejected, refused or background ask does not count', () => {
		expect(askedJohn('mcp__switchboard__ask_human', { question: 'ok?' }, { isError: true })).toBe(false)
		expect(askedJohn('mcp__switchboard__ask_human', { question: 'ok?' }, { deny: 'no' })).toBe(false)
		expect(askedJohn('mcp__switchboard__ask_human', { question: 'ok?', background: true }, {})).toBe(false)
		expect(askedJohn('AskUserQuestion', { questions: [] }, { deny: "John's phone did not answer" })).toBe(false)
		expect(askedJohn('mcp__switchboard__notify_human', { message: 'hi' }, {})).toBe(false)
	})
})

test('nothing new, however the agent dresses it, and nothing that says more', () => {
	expect(['nothing new', 'Nothing new.', '**Nothing new**', '', ' \n'].filter(said => !isNothingNew(said))).toEqual([])
	expect(['Nothing new on the build, but two tests fail.', 'No.', 'nothing new\nThe PR is open.'].filter(isNothingNew)).toEqual([])
})

test('words in any script, and a lone emoji, are something new', () => {
	expect(['Готово.', '完了しました。', 'é', '👍', '❤️', '**✅**'].filter(isNothingNew)).toEqual([])
	expect(['`nothing new`', '> _nothing new_', '👍 Nothing new.', '...', '---', '```', '“”'].filter(said => !isNothingNew(said))).toEqual([])
})

describe('offeredReplies', () => {
	const none = (said: string) => expect(offeredReplies(said)).toEqual({ text: said, replies: [] })
	const labels = (line: string) => offeredReplies(`x\nReply buttons: ${line}`).replies

	test('a last line of replies comes off the text', () => {
		expect(offeredReplies('Not merged yet.\n\nReply buttons: Merge it | Leave the branch')).toEqual({ text: 'Not merged yet.', replies: ['Merge it', 'Leave the branch'] })
		expect(offeredReplies('Done.\nReply buttons: Yes, push and pull\n\n')).toEqual({ text: 'Done.', replies: ['Yes, push and pull'] })
		expect(offeredReplies('Done.\r\nReply buttons: Merge it | Leave it\r\n')).toEqual({ text: 'Done.', replies: ['Merge it', 'Leave it'] })
	})

	test('however the agent dresses it', () => {
		for (const line of [
			'**Reply buttons:** `Merge it` | "Leave it"', '**Reply buttons**: Merge it | Leave it', '**Reply buttons: Merge it | Leave it**',
			'- reply buttons: Merge it | Leave it', '> Reply Buttons: *Merge it* | _Leave it_', '`Reply buttons: Merge it | Leave it`',
			'Reply buttons: \u201cMerge it\u201d | \u2018Leave it\u2019',
		]) {
			expect(offeredReplies(`Done.\n${line}`)).toEqual({ text: 'Done.', replies: ['Merge it', 'Leave it'] })
		}
	})

	test('a label keeps the marks that belong to its words', () => {
		expect(labels('Run "npm test" | Merge into `develop`')).toEqual(['Run "npm test"', 'Merge into `develop`'])
		expect(labels(`"Don't push yet" | **Run test_all**`)).toEqual(["Don't push yet", 'Run test_all'])
		expect(labels('`develop` first | Both')).toEqual(['`develop` first', 'Both'])
	})

	test('an empty label and a repeated one go without a word', () => {
		expect(offeredReplies(`Done.\nReply buttons: ok | OK | | ${'y'.repeat(64)} | b | c`)).toEqual({ text: 'Done.', replies: ['ok', 'y'.repeat(64), 'b', 'c'] })
	})

	test('a label that can be no button leaves the line in the text, beside the buttons there are', () => {
		const long = `Done.\n\nReply buttons: ${'x'.repeat(65)} | Leave it`
		expect(offeredReplies(long)).toEqual({ text: long, replies: ['Leave it'] })
		const five = 'Done.\nReply buttons: a | b | c | d | e'
		expect(offeredReplies(five)).toEqual({ text: five, replies: ['a', 'b', 'c', 'd'] })
	})

	test('an emoji alone is a label, and punctuation alone is none', () => {
		expect(offeredReplies('Done.\nReply buttons: \u{1f44d} | Leave it')).toEqual({ text: 'Done.', replies: ['\u{1f44d}', 'Leave it'] })
		expect(labels('\u2764\ufe0f')).toEqual(['\u2764\ufe0f'])
		for (const mark of ['-', '...', '\u2026', '\u2013', '( )']) {
			expect(offeredReplies(`Done.\nReply buttons: Merge it | ${mark}`)).toEqual({ text: 'Done.', replies: ['Merge it'] })
		}
	})

	test('a line that says there are none comes off, and offers nothing', () => {
		for (const labels of ['', ' none', ' None.', ' (none)', ' [N/A]', ' n/a', ' -', ' **none**', ' none | -', ' | ']) {
			expect(offeredReplies(`Done.\nReply buttons:${labels}`)).toEqual({ text: 'Done.', replies: [] })
		}
		expect(labels('none | Merge it')).toEqual(['Merge it'])
		expect(labels('None of them | \u5408\u5e76 | 2')).toEqual(['None of them', '\u5408\u5e76', '2'])
	})

	test('what is no offer stays in the text', () => {
		none('Replies: 3 posted, 1 deferred')
		none('Reply buttons: Merge it\nThat is all.')
		none('I added the Reply buttons: they work.')
		none(`Done.\nReply buttons: ${'x'.repeat(65)}`)
		none('Done.\nReply buttons:\n- Merge it\n- Leave it')
	})

	test('the line alone leaves no text', () => {
		expect(offeredReplies('Reply buttons: Merge it')).toEqual({ text: '', replies: ['Merge it'] })
	})
})

test('the prompt that brings his answer to a question moved to the background', () => {
	expect(carriesHisAnswer('<summary>MCP task k7vs75amk (switchboard/ask_human) completed.</summary>')).toBe(true)
	expect(carriesHisAnswer('<summary>Agent "review" completed</summary>')).toBe(false)
})

describe('isOwnSubmit', () => {
	test('a prompt this mod submitted, note or phone message', () => {
		expect(isOwnSubmit({ kind: 'plugin', name: 'switchboard' })).toBe(true)
	})

	test('anything else is new input', () => {
		expect(isOwnSubmit({ kind: 'composer' })).toBe(false)
		expect(isOwnSubmit({ kind: 'plugin', name: 'cerebro' })).toBe(false)
		expect(isOwnSubmit({ kind: 'task-notification' })).toBe(false)
		expect(isOwnSubmit(undefined)).toBe(false)
	})
})

test('the note says where he is, how to ask, and that he saw nothing', () => {
	for (const part of ['sees nothing of this terminal', 'call ask_human() now', 'He has seen nothing you wrote here, your last message included', 'If he asked you nothing and knows all that already', 'reply with only: nothing new', 'Only call set_away_mode(False) if John has explicitly told you he is back.']) expect(R).toContain(part)
})

test('the note says when to offer replies, and how', () => {
	for (const part of ['that he can accept as it stands', 'the one you recommend first', '\nReply buttons: Merge it | Run the full suite first\n', 'At most four, each 64 characters or fewer', 'With a plain report, leave the line out', 'that is a question: ask it with ask_human()', 'never an "OK" or a "No"']) expect(R).toContain(part)
})

const DONE = { answer: '', durationMs: 1, isAborted: false, reason: 'answer' as const }

async function runTurn($: Engine, id: string, done: Record<string, unknown> = {}, text = 'go'): Promise<void> {
	await $.turn.start({ text, turnId: id })
	await $.turn.complete({ ...DONE, turnId: id, ...done })
}

test('at the desk the turn ends quietly', async ($, on) => {
	const w = world(on)
	await runTurn($, 'T1')
	await w.clock.settle()
	expect(w.prompts).toEqual([])
})

const HI = 'John (from phone): wait'

// One away-mode turn that starts with the oldest waiting prompt and ends with `said`,
// and the poll that follows it. `inbox`: what both find.
async function awayTurn($: Engine, w: ReturnType<typeof world>, id: string, said = '', inbox: Record<string, unknown> = {}): Promise<void> {
	w.inbox.push({ away: true, ...inbox }, { away: true, ...inbox, notices: [] })
	await runTurn($, id, { answer: said }, turnText(w))
	await w.clock.advance(2000)
}

const texts = (w: ReturnType<typeof world>) => w.prompts.map(p => p.text)
const noticeIds = (w: ReturnType<typeof world>) => postsTo(w, '/notify').map(s => s.body?.id)
const noticePosts = (w: ReturnType<typeof world>) => postsTo(w, '/notify').map(s => {
	const { id, ...rest } = s.body ?? {}
	expect(typeof id).toBe('string')
	return [s.url.split('/sessions/')[1], rest]
})
const told = (message: string) => ['S1/notify', { message, cwd: 'C:/Work/X', format: 'markdown' }]

test('away with no live question, the agent is told how to end, and its next words go to John', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'A long report for the terminal.')
	expect(w.prompts).toEqual([{ text: R, context: [] }])
	expect(noticePosts(w)).toEqual([])
	await awayTurn($, w, 'T2', 'The build is done.')
	expect(noticePosts(w)).toEqual([told('The build is done.')])
	expect(texts(w)).toEqual([R])
	await awayTurn($, w, 'T3', 'More work, from a wake-up.')
	expect(texts(w)).toEqual([R, R])
	expect(noticePosts(w)).toHaveLength(1)
})

test('the replies go with the closing words, and the line does not', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'Prose.\nReply buttons: x')
	await awayTurn($, w, 'T2', 'Not merged yet.\nReply buttons: Merge it | Leave it')
	expect(noticePosts(w)).toEqual([['S1/notify', { message: 'Not merged yet.', cwd: 'C:/Work/X', format: 'markdown', suggestions: ['Merge it', 'Leave it'] }]])
	// Only a turn that carried the note was asked for such a line.
	expect(postsTo(w, '/last_words').map(s => s.body?.text)).toEqual(['Prose.\nReply buttons: x', 'Not merged yet.'])
})

test('nothing new sends John nothing', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x')
	await awayTurn($, w, 'T2', 'Nothing new.')
	expect(noticePosts(w)).toEqual([])
	expect(texts(w)).toEqual([R])
})

test('away with a live question, the turn ends quietly', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x', { pending_ask: true })
	expect(texts(w)).toEqual([])
	expect(noticePosts(w)).toEqual([])
})

test('a phone message carries the note, and the answer to it goes straight to John', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inbox.push({ away: true, notices: [HI] })
	await w.clock.advance(2000)
	expect(texts(w)).toEqual([`${HI}\n\n${R}`])
	await awayTurn($, w, 'T1', 'Waiting, as you asked.')
	expect(noticePosts(w)).toEqual([told('Waiting, as you asked.')])
	expect(texts(w)).toHaveLength(1)
})

test('messages waiting at the turn end go in with the note', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x', { notices: [HI] })
	expect(texts(w)).toEqual([`${HI}\n\n${R}`])
	expect(noticePosts(w)).toEqual([])
})

test('while a subagent works the turn ends silently, and the turn its report starts gets the note', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: 'look', turnId: 'T-A', agentId: 'A1' })
	await awayTurn($, w, 'T1', 'Waiting for the agent.')
	expect([texts(w), noticePosts(w)]).toEqual([[], []])
	await $.turn.complete({ ...DONE, turnId: 'T-A', agentId: 'A1' })
	await awayTurn($, w, 'T2', 'It found two bugs.')
	expect(texts(w)).toEqual([R])
})

test('a message of his is answered while subagents work, and while a round waits on his press', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: 'look', turnId: 'T-A', agentId: 'A1' })
	w.inbox.push({ away: true, notices: [HI] })
	await w.clock.advance(2000)
	await awayTurn($, w, 'T1', 'One of two agents is done.')
	await $.turn.complete({ ...DONE, turnId: 'T-A', agentId: 'A1' })
	const onPress = { pending_ask: true, round_waits: true }
	w.inbox.push({ away: true, notices: [HI], ...onPress })
	await w.clock.advance(2000)
	await awayTurn($, w, 'T2', 'F3 is deferred to CER-9.', onPress)
	await awayTurn($, w, 'T3', 'For the terminal.', onPress)
	expect(noticePosts(w)).toEqual([told('One of two agents is done.'), told('F3 is deferred to CER-9.')])
	expect(texts(w)).toEqual([`${HI}\n\n${R}`, `${HI}\n\n${R}`])
})

test('words of his that came during a turn, or as a late answer, are answered while a subagent works', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: 'look', turnId: 'T-A', agentId: 'A1' })
	const ANSWER = '<summary>MCP task k7 (switchboard/ask_human) completed.</summary>'
	const ways: Array<[string, () => Promise<unknown>]> = [
		['a tool result brings his message', async () => {
			w.inbox.push({ away: true, notices: [HI] })
			await w.clock.advance(2000)
			await $.tool.call({ tool: 'Read', file_path: 'x' })
		}],
		['his message overtakes a question', async () => {
			w.inbox.push({ away: true, notices: [HI] })
			await $.tool.call({ tool: 'mcp__switchboard__ask_human', sender: 'Claude', question: 'ok?' })
		}],
		['he answers a question at once', () => $.tool.call({ tool: 'mcp__switchboard__ask_human', sender: 'Claude', question: 'ok?' })],
		['a late answer comes into the turn', () => $.prompt.submit({ text: ANSWER, wait: false, turnId: 'T', origin: { kind: 'task-notification' } })],
	]
	for (const [way, come] of ways) {
		w.prompts = []
		w.begun = 0
		await $.turn.start({ text: 'go', turnId: 'T' })
		await come()
		w.prompts = []
		w.inbox = [{ away: true }, { away: true }]
		await $.turn.complete({ ...DONE, answer: 'In words, for the terminal.', turnId: 'T' })
		await w.clock.advance(2000)
		expect([way, texts(w)]).toEqual([way, [R]])
		await awayTurn($, w, 'T2', `Two of three are done: ${way}.`)
		expect(noticePosts(w).at(-1)).toEqual(told(`Two of three are done: ${way}.`))
	}
	// A prompt he typed before he left is no such word: the agent waits without one.
	w.prompts = []
	w.begun = 0
	await $.prompt.submit({ text: 'start two agents', wait: false, origin: { kind: 'composer' } })
	await awayTurn($, w, 'T3', 'Started.')
	expect(texts(w)).toEqual(['start two agents'])
	expect(noticePosts(w)).toHaveLength(ways.length)
})

test('words of his that came during a turn are answered while a round waits on his press', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	const onPress = { away: true, pending_ask: true, round_waits: true }
	await $.turn.start({ text: 'go', turnId: 'T1' })
	w.inbox.push({ ...onPress, notices: [HI] })
	await w.clock.advance(2000)
	await $.tool.call({ tool: 'Read', file_path: 'x' })
	w.inbox.push(onPress, onPress)
	await $.turn.complete({ ...DONE, answer: 'F3 is deferred.', turnId: 'T1' })
	await w.clock.advance(2000)
	expect(texts(w)).toEqual([R])
	await awayTurn($, w, 'T2', 'F3 is deferred to CER-9.', onPress)
	expect(noticePosts(w)).toEqual([told('F3 is deferred to CER-9.')])
	await awayTurn($, w, 'T3', 'For the terminal.', onPress)
	expect(texts(w)).toEqual([R])
})

test('a report that waited behind the turn comes first, and the note once after it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await w.clock.advance(1500)
	w.inbox.push({ away: true })
	await runTurn($, 'T1', { answer: 'A long essay.' })
	// A poll in the moment before the report's turn starts gives no note.
	w.inbox.push({ away: true })
	await w.clock.advance(500)
	expect(inboxPolls(w)).toHaveLength(2)
	expect(texts(w)).toEqual([])
	await awayTurn($, w, 'T2', 'The command printed FERRY-9.')
	expect(texts(w)).toEqual([R])
	expect(noticePosts(w)).toEqual([])
})

test('a report that starts ahead of a waiting note says nothing to John, and brings no second note', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x')
	expect(texts(w)).toEqual([R])
	w.inbox.push({ away: true })
	await runTurn($, 'T2', { answer: 'For the terminal: it found two bugs.' }, '<task-notification>a report</task-notification>')
	await w.clock.settle()
	expect(noticePosts(w)).toEqual([])
	await awayTurn($, w, 'T3', 'Two bugs found.')
	expect(noticePosts(w)).toEqual([told('Two bugs found.')])
	expect(texts(w)).toEqual([R])
})

test('a prompt from elsewhere starts afresh, one delivered into the running turn does not', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x')
	await awayTurn($, w, 'T1b', 'nothing new')
	await $.prompt.submit({ text: 'carry on', wait: false, origin: { kind: 'composer' } })
	w.inbox.push({ away: true, pending_ask: true })
	await runTurn($, 'T2', { answer: 'y' }, turnText(w))
	expect(texts(w)).toEqual([R, 'carry on'])
	await awayTurn($, w, 'T2b', 'z')
	expect(texts(w)).toEqual([R, 'carry on', R])
	await $.turn.start({ text: turnText(w), turnId: 'T3' })
	await $.prompt.submit({ text: 'a report', wait: false, turnId: 'T3', origin: { kind: 'task-notification' } })
	w.inbox.push({ away: true })
	await $.turn.complete({ ...DONE, answer: 'Both are done.', turnId: 'T3' })
	await w.clock.settle()
	expect(noticePosts(w)).toEqual([told('Both are done.')])
})

test('what the agent was told holds for that turn alone, away mode off or a live question in between', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	for (const between of [{ away: false }, { away: true, pending_ask: true }]) {
		await awayTurn($, w, 'T1', 'x')
		w.inbox.push(between)
		await runTurn($, 'T2', { answer: 'For the terminal.' }, turnText(w))
		await w.clock.settle()
		await awayTurn($, w, 'T3', 'Still for the terminal.')
		await awayTurn($, w, 'T4', 'nothing new')
	}
	expect(noticePosts(w)).toEqual([])
	expect(texts(w)).toEqual([R, R, R, R])
})

test('nor does it outlast a turn that died, for a report that waited behind it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x')
	await $.turn.start({ text: turnText(w), turnId: 'T2' })
	await $.prompt.submit({ text: 'a report', wait: false, turnId: 'T2', origin: { kind: 'task-notification' } })
	await $.turn.complete({ ...DONE, reason: 'aborted', isAborted: true, turnId: 'T2' })
	await awayTurn($, w, 'T3', 'For the terminal.')
	expect(noticePosts(w)).toEqual([])
	expect(texts(w)).toEqual([R, 'a report', R])
})

test('closing words go again while the service is away, and not once it has refused them', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await awayTurn($, w, 'T1', 'x')
	w.notifyStatus = 503
	w.inbox.push({ away: true })
	await runTurn($, 'T2', { answer: 'The build is done.' }, turnText(w))
	await w.clock.settle()
	expect(noticePosts(w)).toHaveLength(1)
	w.notifyStatus = 200
	w.notifyReply = 'ERROR: rate limited'
	await w.clock.advance(2000)
	expect(noticePosts(w)).toHaveLength(2)
	await w.clock.advance(60_000)
	expect(noticePosts(w)).toHaveLength(2)
	// By its id the server knows the second for the first again.
	expect(noticeIds(w)[1]).toBe(noticeIds(w)[0])
})

const API_ERROR = { role: 'assistant' as const, text: 'API Error: 529 Overloaded' }
const deaths = (w: ReturnType<typeof world>) => noticePosts(w).map(p => (p[1] as { message: string }).message)

async function die($: Engine, w: ReturnType<typeof world>, id: string, done: Record<string, unknown> = { reason: 'error' }): Promise<void> {
	await runTurn($, id, done)
	await w.clock.settle()
}

test('a turn that dies while John is away tells him why, once in a row of them', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inbox.push({ away: true })
	await w.clock.advance(2000)
	w.rows = [{ role: 'user', text: 'go' }, API_ERROR]
	await die($, w, 'T1')
	await die($, w, 'T2')
	expect(noticePosts(w)).toEqual([told(failureText(API_ERROR.text))])
	expect(texts(w)).toEqual([])
	await awayTurn($, w, 'T3', 'x', { pending_ask: true })
	await die($, w, 'T4')
	expect(deaths(w)).toHaveLength(2)
})

test('he hears it again when the turn that died had his words in it', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.rows = [API_ERROR]
	w.inbox.push({ away: true })
	await w.clock.advance(2000)
	await die($, w, 'T1')
	w.inbox.push({ away: true, notices: [HI] })
	await w.clock.advance(2000)
	await die($, w, 'T2')
	expect(deaths(w)).toHaveLength(2)
	await $.prompt.submit({ text: '<summary>MCP task k7 (switchboard/ask_human) completed.</summary>', wait: false, origin: { kind: 'task-notification' } })
	await die($, w, 'T3')
	expect(deaths(w)).toHaveLength(3)
	await die($, w, 'T4')
	expect(deaths(w)).toHaveLength(3)
	// So it is for words that came while the turn ran.
	await $.turn.start({ text: 'a schedule', turnId: 'T5' })
	w.inbox.push({ away: true, notices: [HI] })
	await w.clock.advance(2000)
	await $.tool.call({ tool: 'Read', file_path: 'x' })
	await $.turn.complete({ ...DONE, reason: 'error', turnId: 'T5' })
	await w.clock.settle()
	expect(deaths(w)).toHaveLength(4)
	await $.turn.start({ text: 'a schedule', turnId: 'T6' })
	w.inbox.push({ away: true })
	await $.tool.call({ tool: 'mcp__switchboard__ask_human', sender: 'Claude', question: 'ok?' })
	await $.turn.complete({ ...DONE, reason: 'error', turnId: 'T6' })
	await w.clock.settle()
	expect(deaths(w)).toHaveLength(5)
})

test('a refused turn gives the refusal, and one whose reason cannot be read says so', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.inbox.push({ away: true })
	await w.clock.advance(2000)
	await die($, w, 'T1', { reason: 'refusal', refusal: { category: null, explanation: 'Not something I can help with.' } })
	await awayTurn($, w, 'T2', 'x', { pending_ask: true })
	w.rowsError = 'gone'
	await die($, w, 'T3')
	expect(deaths(w)).toEqual([failureText('it was refused. Not something I can help with.'), failureText('')])
})

test('at the desk, and after Esc, a turn that ends early tells nobody', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.rows = [API_ERROR]
	await die($, w, 'T1')
	w.inbox.push({ away: true })
	await w.clock.advance(2000)
	await die($, w, 'T2', { reason: 'aborted', isAborted: true })
	expect(noticePosts(w)).toEqual([])
})

test('every request carries its own timeout, a notice the longer one', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	for (const id of ['T1', 'T2']) await awayTurn($, w, id, 'x')
	await w.clock.advance(2000)
	await $.session.end({ reason: 'prompt_input_exit', sessionId: 'S1', resume: { id: 'S1' } })
	const routes = w.sent.map(s => [s.url.split('/').at(-1), s.timeoutMs])
	for (const route of ['session_start', 'inbox', 'agent_status', 'telemetry', 'notify', 'session_end']) {
		expect(routes.map(r => r[0])).toContain(route)
	}
	expect(routes.filter(r => r[1] !== (r[0] === 'notify' ? 15_000 : 1_500))).toEqual([])
})

test('at the desk, messages waiting at turn end are delivered on their own', async ($, on) => {
	const w = world(on)
	w.inbox.push({ notices: ['John (from phone): wait'] })
	await runTurn($, 'T1')
	await w.clock.settle()
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): wait'])
})

test('held messages are delivered at turn end even with the server down', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	await $.turn.start({ text: '', turnId: 'T1' })
	w.inbox.push({ notices: ['John (from phone): held'] })
	await w.clock.advance(2000)
	w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
	await $.turn.complete({ ...DONE, turnId: 'T1' })
	await w.clock.settle()
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): held'])
})

test('an interrupted turn gets no note and no turn-end check', async ($, on) => {
	const w = world(on)
	w.inbox.push({ away: true })
	await runTurn($, 'T1', { isAborted: true, reason: 'aborted' })
	await w.clock.settle()
	expect(w.prompts).toEqual([])
	expect(inboxPolls(w)).toEqual([])
})

test('a refused note puts the messages back for the next poll', async ($, on) => {
	const w = world(on)
	await startSession($, w)
	w.rejectSubmit = true
	w.inbox.push({ away: true, notices: ['John (from phone): wait'] })
	await runTurn($, 'T1')
	await w.clock.settle()
	expect(w.prompts).toEqual([])
	expect(w.logs.some(l => l.to === 'debug' && l.text.includes('could not submit'))).toBe(true)
	w.rejectSubmit = false
	await w.clock.advance(2000)
	expect(w.prompts.map(p => p.text)).toEqual(['John (from phone): wait'])
})

test('a server that never answers does not hold up the turn end', async ($, on) => {
	const w = world(on)
	w.hangFetch = true
	await $.turn.start({ text: 'go', turnId: 'T1' })
	const ended = $.turn.complete({ ...DONE, turnId: 'T1' })
	await w.clock.advance(1500)
	await ended
	expect(w.prompts).toEqual([])
	expect(w.logs.some(l => l.to === 'debug' && l.text.includes('no answer within 1500 ms'))).toBe(true)
})

test('the turn end posts clear', async ($, on) => {
	const w = world(on)
	await runTurn($, 'T1')
	await w.clock.settle()
	const bodies = postsTo(w, '/agent_status').map(s => s.body)
	expect(bodies[bodies.length - 1]).toEqual({ session_id: 'S1', cwd: 'C:/Work/X', event: 'Stop', state: 'clear' })
})

test('session end posts the session and the reason', async ($, on) => {
	const w = world(on)
	await $.session.end({ reason: 'prompt_input_exit', sessionId: 'S1', resume: { id: 'S1' } })
	expect(postsTo(w, '/session_end').map(s => s.body)).toEqual([{ session_id: 'S1', reason: 'prompt_input_exit' }])
})

test('session end with the server down still ends', async ($, on) => {
	const w = world(on)
	w.fetchError = 'connect ECONNREFUSED 127.0.0.1:9876'
	expect(await $.session.end({ reason: 'other', sessionId: 'S1', resume: { id: 'S1' } })).toEqual({ sessionId: 'S1' })
})
