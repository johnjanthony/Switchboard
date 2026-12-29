// Keeping a large idle session's prompt cache alive. Claude Code's cache lasts an hour
// from the last request; past it, the next message writes the whole conversation again,
// at 40 times the price of reading it (Opus 5.6). $.model.fork sends the last request
// once more with a line after it: a read, which starts the hour again. The calls
// themselves live in switchboard.ts.

import type { ModelForkResult, SessionPromptCache } from 'claude-code'

// Short, and firm about tools: a fork may try some, each refused, and every try is
// another request. It names no effort: another level than the session's could miss the cache.
export const PING_TEXT = 'This is an automatic keep-alive. Use no tools and do not think it over: reply with OK and nothing else.'

// Below this a cold return costs too little to be worth the pings nobody returns to.
export const MIN_TOKENS = 200_000
// In one idle spell. With one five minutes before each expiry, the session stays warm
// for almost three hours after its last message.
export const MAX_PINGS = 2
export const LEAD_MS = 5 * 60_000
// A ping that arrives too late pays for the whole conversation itself.
export const MIN_LEFT_MS = 30_000

// From the end of a main-loop turn to the start of the next one. `model` is what its
// last request ran on.
export type IdleSpell = { sessionId: string; model: string; pings: number; lookAt: number }

export type PingReport = { outcome: string; read: number; written: number }

// Ping now, look again later, or nothing more to do for this spell.
export function pingPlan(cache: SessionPromptCache | undefined, now: number): { tokens: number } | { lookAt: number } | 'over' {
	if (cache?.expiresAt === undefined || !cache.isWarm || cache.ttl !== '1h') return 'over'
	const tokens = cache.recacheTokens ?? 0
	const leftMs = cache.expiresAt - now
	if (tokens < MIN_TOKENS || leftMs < MIN_LEFT_MS) return 'over'
	return leftMs > LEAD_MS ? { lookAt: cache.expiresAt - LEAD_MS } : { tokens }
}

// Judged by what it read: the engine moves its own expiry time after a miss too.
export function pingOutcome(reply: ModelForkResult): PingReport {
	const usage = 'usage' in reply ? reply.usage : undefined
	const read = usage?.cache_read_input_tokens ?? 0
	const written = usage?.cache_creation_input_tokens ?? 0
	if (reply.isAnswered) return { outcome: read > written ? 'warm' : 'missed', read, written }
	return { outcome: 'status' in reply ? `${reply.reason} ${reply.status}` : reply.reason, read, written }
}
