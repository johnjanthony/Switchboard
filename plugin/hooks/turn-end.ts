// What an agent is told in away mode about ending a turn: with each phone message, and
// by itself when a turn ends without a question.
export const AWAY_NOTE = [
	'John is away, on his phone, and sees nothing of this terminal.',
	'If you need a decision or an answer from him, call ask_human() now, with suggestions where they fit.',
	'If you need nothing from him, do not ask. Write him a short message that stands on its own: what is done, or what you are waiting for. He has seen nothing you wrote here, your last message included, so if it answered him, give the answer itself. The message goes to his phone quietly, and your turn ends.',
	'If you propose a next step that he can accept as it stands, say so in the message, and end it with one line of the replies he could send you, the one you recommend first, like this:',
	'Reply buttons: Merge it | Run the full suite first',
	'Each becomes a button on his phone. At most four, each 64 characters or fewer, in his words to you, and never an "OK" or a "No": no reply already means no. With a plain report, leave the line out. If you cannot go on without his answer, that is a question: ask it with ask_human().',
	'If he asked you nothing and knows all that already, reply with only: nothing new',
	'His reply, or your own background work, wakes you again. Only call set_away_mode(False) if John has explicitly told you he is back.',
].join('\n')

// How long after a turn's end the note waits. A report that came in during the turn
// starts its own within a second, and a note submitted before that would queue behind it.
export const NOTE_AFTER_MS = 1_000

// The agent's word for having nothing to tell him, however it dresses it, or no word at
// all. A letter of any script says something, and so does a lone emoji (\p{So}).
export function isNothingNew(said: string): boolean {
	return /^[^\p{L}\p{N}]*nothing new[^\p{L}\p{N}]*$/iu.test(said) || !/[\p{L}\p{N}\p{So}]/u.test(said)
}

// The server keeps to the same limits (server/gateway/handlers.py).
export const MAX_REPLIES = 4
export const MAX_REPLY_CHARS = 64

// Behind a list or quote mark, in bold or code marks, in any case.
const MARKER = /^[\s>*_`+-]*reply buttons[\s*_`]*:[*_`]*(.*)$/i
const DRESSING = /^[\s"'`*_\u201c\u201d\u2018\u2019]+|[\s"'`*_\u201c\u201d\u2018\u2019]+$/g

// A label as a button shows it. One that also holds such a mark inside keeps them all:
// they belong to its words, as in: Run "npm test"
function plainLabel(label: string): string {
	const plain = label.replace(DRESSING, '')
	const marks = (label.match(DRESSING) ?? []).join('').replace(/\s/g, '')
	return [...marks].some(mark => plain.includes(mark)) ? label.trim() : plain
}

// Whether a label offers a reply, and does not say that there is none, as in: (none)
function isLabel(label: string): boolean {
	const words = label.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()
	return !/^[\p{P}\s]*$/u.test(label) && words !== 'none' && words !== 'n/a'
}

// The replies an agent offers John on the last line of its closing message, and the message
// without that line. A label that can be no button leaves the line in the text: whatever the
// agent wrote for him reaches him.
export function offeredReplies(said: string): { text: string; replies: string[] } {
	const lines = said.trimEnd().split(/\r?\n/)
	const line = MARKER.exec(lines.pop() ?? '')?.[1]
	if (line === undefined) return { text: said, replies: [] }
	const labels = line.split('|').map(plainLabel).filter(isLabel)
	const distinct = labels.filter((label, i) => labels.findIndex(other => other.toLowerCase() === label.toLowerCase()) === i)
	const replies = distinct.filter(label => label.length <= MAX_REPLY_CHARS).slice(0, MAX_REPLIES)
	return { text: replies.length === distinct.length ? lines.join('\n').trimEnd() : said, replies }
}

export type TurnEnd = { submit: string } | { tell: string; replies: string[] } | { quiet: true } | { owe: true }

export type TurnEndFacts = {
	// Phone messages received and not yet delivered.
	held: readonly string[]
	// A subagent of the session is running: its report wakes the session.
	isAgentWorking: boolean
	// The turn's prompt carried AWAY_NOTE, so its closing words are written for John.
	isTold: boolean
	// Words of John's reached the agent during the turn, so he may be waiting for an answer.
	hasHisWords: boolean
	said: string
	// False for a `claude -p` run: no message of John's could reach it.
	isPolling: boolean
}

// How an away-mode turn with no live question ends: with his messages as the agent's
// next prompt, with its closing words on John's phone, silently, or owed its note.
export function turnEndPlan(at: TurnEndFacts): TurnEnd {
	if (at.held.length > 0) return { submit: [...at.held, AWAY_NOTE].join('\n\n') }
	if (!at.isPolling) return { quiet: true }
	if (at.isTold) {
		const { text, replies } = offeredReplies(at.said)
		return isNothingNew(text) ? { quiet: true } : { tell: text, replies }
	}
	if (at.isAgentWorking && !at.hasHisWords) return { quiet: true }
	return { owe: true }
}

// Whether a turn may end on what the server holds open for the session: a live question,
// or a respond round that waits on John's press. The round is no answer to words of his.
export function isHandedBack(answer: { pending_ask: boolean; round_waits: boolean }, isHeDueAnAnswer: boolean): boolean {
	return answer.pending_ask && !(answer.round_waits && isHeDueAnAnswer)
}

// The notice about a turn that died: on an API error, an expired login, or refused.
export function failureText(why: string): string {
	return `This session stopped before it could finish: ${why.trim() || 'the engine gave no reason'}\n\nIf you had just written to it, it may not have acted on that. Reply here to try again.`
}

// The prompt that brings John's answer to a question Claude Code had moved to the background.
export function carriesHisAnswer(text: string): boolean {
	return /\(switchboard\/ask_human\) completed/.test(text)
}

// A prompt this mod submitted. The engine shows the mod's own submits to its
// prompt.submit hook only when they had to queue, the test kit always.
export function isOwnSubmit(origin: { kind: string; name?: string } | undefined): boolean {
	return origin !== undefined && origin.kind === 'plugin' && origin.name === 'switchboard'
}

// The answer to a question John's own message overtook.
export function overtakenText(messages: readonly string[]): string {
	return ['[Your question was not sent: John wrote first. Act on this, then ask again if you still need to]', ...messages].join('\n\n')
}

// A blocking question, which holds the turn until John replies.
export function isBlockingAsk(tool: string, input: Readonly<Record<string, unknown>>): boolean {
	return tool === 'mcp__switchboard__ask_human' && input.background !== true
}

// A question that reached John and ran: a blocking ask_human, or AskUserQuestion. A
// rejected dialog comes back as isError, not deny. A background ask brings no answer yet.
export function askedJohn(tool: string, input: Readonly<Record<string, unknown>>, ran: { deny?: string; isError?: boolean }): boolean {
	if (ran.deny !== undefined || ran.isError === true) return false
	return tool === 'AskUserQuestion' || isBlockingAsk(tool, input)
}
