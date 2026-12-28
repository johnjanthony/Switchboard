// A session John handed off: what the agent's hand_off call said, and what the
// fresh session in the same window is told. The fresh session knows nothing else.

export const HAND_OFF_TOOL = 'mcp__switchboard__hand_off'

export const HANDOFF_CANCELLED = 'The handoff was cancelled when the turn was stopped. This is still the same session.'

export type Handoff = { sender: string; summary: string; nextPrompt: string; approved: boolean; conversationId: string }

function parsed(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text)
		return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
	} catch {
		return null
	}
}

// The handoff a hand_off call made, or null when the server refused it or it did not run.
export function acceptedHandoff(input: Readonly<Record<string, unknown>>, ran: unknown): Handoff | null {
	const { result, text, isError } = (ran ?? {}) as { result?: unknown; text?: unknown; isError?: unknown }
	if (isError === true) return null
	// An MCP reply comes as {"result": "<the tool's own JSON>"}.
	for (const raw of [text, result]) {
		if (typeof raw !== 'string') continue
		const outer = parsed(raw)
		const reply = typeof outer?.result === 'string' ? parsed(outer.result) : outer
		if (reply?.status !== 'ok' || typeof reply.conversation_id !== 'string') continue
		return {
			sender: String(input.sender),
			summary: String(input.summary),
			nextPrompt: String(input.next_prompt),
			approved: input.approved === true,
			conversationId: reply.conversation_id,
		}
	}
	return null
}

// A ticket's next prompt opens with cerebro's take line, which ends the handoff John asked for: it makes the fresh
// session the ticket's, and until it runs the round is nobody's.
const TAKE_LINE = /^\s*\/\S*handoff-ticket take\s/

// Never starts with the next prompt itself: the engine refuses a submitted text
// that starts with a slash, and a ticket's take line does.
export function successorPrompt(h: Handoff, at: { isAway: boolean; isLinked: boolean; messages: readonly string[]; lateTurns: readonly string[] }): string {
	const tell = at.isAway ? 'with notify_human' : 'here'
	const ask = at.isAway ? 'with ask_human' : 'here'
	const go = h.approved
		? `John has already approved this. Tell him ${tell}, in one line, that you have taken over, then carry on.`
		: TAKE_LINE.test(h.nextPrompt)
			? `Run the take line first, as it stands: it ends the handoff John asked for and makes you the ticket's session. John has not approved anything beyond it: read what you need, but change nothing more, tell him in one line that you have taken over, and ask him ${ask} whether to go ahead.`
			: `John has not approved this yet. Read what you need, but change nothing: tell him in one line that you have taken over, and ask him ${ask} whether to go ahead.`
	const thread = `You are in the same switchboard conversation, under the same name: pass sender "${h.sender}" to the switchboard tools.`
	return [
		'You are taking over from an earlier session in this window, which John asked to hand off. All you know of it is written here.',
		at.isLinked ? thread : `${thread} Call join_conversation with ref "${h.conversationId}" first, since the server could not link you to it.`,
		`Its summary:\n\n${h.summary}`,
		...(at.lateTurns.length > 0 ? [`After writing that summary, the old session also got and answered this, which the summary leaves out:\n\n${at.lateTurns.join('\n\n')}`] : []),
		`What to do first:\n\n${h.nextPrompt}`,
		go,
		...(at.messages.length > 0 ? [`John wrote this while you were being set up. Act on it first:\n\n${at.messages.join('\n\n')}`] : []),
	].join('\n\n')
}

export function handoffFailedText(h: Handoff, why: string, isCleared: boolean): string {
	const what = isCleared
		? `The session was cleared for the handoff, but the fresh one did not start (${why}). To start it, send it`
		: `The handoff did not work (${why}), so this is still the same session. To start a fresh one yourself, give it`
	return `${what} the summary above and this:\n\n${h.nextPrompt}`
}
