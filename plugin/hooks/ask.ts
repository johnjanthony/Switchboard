import type { NextBudget } from 'claude-code'

// In away mode AskUserQuestion would render only in the terminal John is not
// watching, so each question goes to his phone instead. This file holds the
// wording and the reading of replies; the calls themselves live in switchboard.ts,
// because the engine follows `$` only within the hooks module.

export type AskOption = { label: string; description?: string }
export type AskQuestion = { question: string; header: string; options: readonly AskOption[]; multiSelect: boolean }

export function phoneQuestion(q: AskQuestion, index: number, total: number): string {
	const numbered = total > 1 ? `(${index + 1} of ${total}) ` : ''
	const lines = [`${numbered}${q.header}: ${q.question}`]
	for (const option of q.options) {
		if (option.description) lines.push(`- ${option.label}: ${option.description}`)
	}
	if (q.multiSelect) lines.push('Pick one or more, comma-separated.')
	return lines.join('\n')
}

// The text the server answers a held question with. Throws on any other body.
export function heldReply(body: string): string {
	const reply = (JSON.parse(body) as { reply?: unknown } | null)?.reply
	if (typeof reply !== 'string') throw new Error(`the server answered without a reply: ${body}`)
	return reply
}

// A request that failed this soon is sent again only after a pause.
const QUICK_FAILURE_MS = 5_000
const RETRY_PAUSE_MS = 2_000
// What a hook keeps of its budget, to answer after its last pause: less in an engine
// build whose whole budget is 10 s.
const RESERVE_MS = 10_000

// How long to wait before a request that failed after `lastedMs` is sent again, or
// null to give up: a hook pays for its pauses from its budget, not for held requests.
export function retryPauseMs(lastedMs: number, budget: () => NextBudget): number | null {
	if (lastedMs >= QUICK_FAILURE_MS) return 0
	const { ms, remainingMs } = budget()
	return remainingMs < Math.min(RESERVE_MS, ms / 4) ? null : RETRY_PAUSE_MS
}

// A timer can fire a few ms ahead of the clock.
const EARLY_MS = 100

// Whether a failed request had simply been held for as long as it was sent for. The
// server was there all along then; any other failure says that it may not be.
export function ranItsTime(lastedMs: number, holdMs: number): boolean {
	return lastedMs >= holdMs - EARLY_MS
}

// Why the bridge stopped waiting for a question that is out.
export const STILL_OPEN = 'It is still open on his phone, but this call cannot wait for him any longer.'
export function serverGone(reason: string): string {
	return `It may still be on his phone, but the switchboard server is not answering (${reason}).`
}

function answeredText(answers: Readonly<Record<string, string>>): string[] {
	const answered = Object.entries(answers).map(([question, reply]) => `"${question}": ${reply}`)
	return answered.length > 0 ? [`Answered so far: ${answered.join('; ')}.`] : []
}

function unaskedText(unasked: readonly AskQuestion[], how: string): string[] {
	return unasked.length > 0 ? [`Not asked yet: ${unasked.map(q => `"${q.question}"`).join('; ')}. ${how}`] : []
}

// What the model is told when the bridge stops waiting for a question that is out:
// how the answer will come, what was answered already, and what was never asked.
export function heldDeny(questions: readonly AskQuestion[], index: number, why: string, answers: Readonly<Record<string, string>>): string {
	return [
		`John has not answered question ${index + 1} of ${questions.length} ("${questions[index]?.question ?? ''}") yet. ${why}`,
		'If he answers, his reply arrives as a message: do not ask it again before then, and end your turn if there is nothing else to do.',
		...answeredText(answers),
		...unaskedText(questions.slice(index + 1), 'Ask them with ask_human once his reply arrives.'),
	].join(' ')
}

// The same when the time ran out between two questions: none is out.
export function outOfTimeDeny(questions: readonly AskQuestion[], index: number, answers: Readonly<Record<string, string>>): string {
	return [
		`The call ran out of time before question ${index + 1} of ${questions.length}.`,
		...answeredText(answers),
		...unaskedText(questions.slice(index), 'Ask them in a new call.'),
	].join(' ')
}

// ask_human answers a terminal state with a JSON envelope ({"status": ...}) and
// a refusal with text starting "ERROR:"; anything else is John's reply.
export function isTerminal(reply: string): boolean {
	return reply.startsWith('{"status":') || reply.startsWith('ERROR:')
}
