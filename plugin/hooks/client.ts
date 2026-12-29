// The pure half of talking to the switchboard server: addresses, headers and
// the inbox answer's shape. The calls themselves live in switchboard.ts, because
// the engine follows `$` only into functions declared in the hooks module.

import type { ControlRequest } from './control'
import { parseControl } from './control'

export const DEFAULT_BASE_URL = 'http://127.0.0.1:9876'

// A server that accepts the connection and never answers (or a WSL route that
// drops packets) must not stall a turn end or freeze the poller.
export const FETCH_TIMEOUT_MS = 1_500

// The server writes a notice to Firebase and sends its push before it answers.
export const NOTIFY_TIMEOUT_MS = 15_000

// The server holds a question until John replies; ten minutes is the engine's limit
// for one request, so a longer wait takes several.
export const HOLD_MS = 590_000

// How long one call waits for John, all its questions together. The engine allows a
// tool.call hook 20 minutes of `$` calls in all, which next.budget does not show; past
// that it skips the hook, and the dialog opens in the terminal.
export const HOOK_LIMIT_MS = 19 * 60_000
// With less than this left a question is not sent.
export const MIN_HOLD_MS = 5_000

export type InboxAnswer = { notices: string[]; stop: boolean; away: boolean; pending_ask: boolean; round_waits: boolean; control: ControlRequest | null; keep_warm: boolean }

export type StatusBody = { session_id: string; state: string; event: string; cwd?: string; detail?: string }

// Base URL and token come from the variables the Python hooks read, so WSL
// sessions keep working behind the server's Bearer gate.
export function requestHeaders(token: string | undefined, hasBody: boolean): Record<string, string> {
	return {
		...(hasBody ? { 'Content-Type': 'application/json' } : {}),
		...(token ? { Authorization: `Bearer ${token}` } : {}),
	}
}

// Throws on a body that is not a JSON object (an HTML error page from a proxy),
// so the caller treats it as a failed poll.
export function parseInboxBody(text: string): InboxAnswer {
	const data: unknown = JSON.parse(text)
	if (typeof data !== 'object' || data === null) throw new Error('inbox answered a non-object')
	const raw = data as Record<string, unknown>
	const notices = Array.isArray(raw.notices) ? raw.notices.filter((n): n is string => typeof n === 'string') : []
	return { notices, stop: raw.stop === true, away: raw.away === true, pending_ask: raw.pending_ask === true, round_waits: raw.round_waits === true, control: parseControl(raw.control), keep_warm: raw.keep_warm === true }
}

// A notice sent while John is at his desk answers with an ERROR: line, and was
// delivered all the same.
const DELIVERED_AT_DESK = 'ERROR: John is at his desk (notification delivered to phone anyway)'

// The server's reason for not delivering a notice, or null when it did. Throws on
// a body with no reply.
export function noticeRefusal(text: string): string | null {
	const reply = (JSON.parse(text) as { reply?: unknown } | null)?.reply
	if (typeof reply !== 'string') throw new Error(`notify answered without a reply: ${text}`)
	return reply.startsWith('ERROR:') && !reply.startsWith(DELIVERED_AT_DESK) ? reply : null
}
