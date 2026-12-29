// What an agent is told in away mode about ending a turn: with each phone message, and
// by itself when a turn ends without a question.
export const AWAY_NOTE = [
	'John is away, on his phone, and sees nothing of this terminal.',
	'If you need a decision or an answer from him, call ask_human() now, with suggestions where they fit.',
	'If you need nothing from him, do not ask. Write him a short message that stands on its own: what is done, or what you are waiting for. He has seen nothing you wrote here, your last message included, so if it answered him, give the answer itself. The message goes to his phone quietly, and your turn ends.',
	'If he asked you nothing and knows all that already, reply with only: nothing new',
	'His reply, or your own background work, wakes you again. Only call set_away_mode(False) if John has explicitly told you he is back.',
].join('\n')

// How long after a turn's end the note waits. A report that came in during the turn
// starts its own within a second, and a note submitted before that would queue behind it.
export const NOTE_AFTER_MS = 1_000

// The agent's word for having nothing to tell him, however it dresses it.
export function isNothingNew(said: string): boolean {
	return /^\W*(nothing new)?\W*$/i.test(said)
}

export type TurnEnd = { submit: string } | { tell: string } | { quiet: true } | { owe: true }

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
	if (at.isTold) return isNothingNew(at.said) ? { quiet: true } : { tell: at.said }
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
