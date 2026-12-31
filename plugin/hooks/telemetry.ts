// The pure half of the session telemetry the mod reports: what goes in a
// report, and how a title is read out of a transcript.
// The calls themselves live in switchboard.ts, because the engine follows `$`
// only into functions declared in the hooks module.

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type Title = { name: string; source: 'custom-title' | 'ai-title' }

export type MeasureLike = {
	context: { tokens?: number; window: number; percent?: number }
	rateLimits: ReadonlyArray<{ kind: string; percentUsed: number; resetsAt?: string }>
	changed: readonly string[]
}

// How often a polling session looks for a new title: anything may rename it at any time.
export const TITLE_EVERY_MS = 10_000

// A wait is sent again this often, since the server forgets it when it takes the session for lost.
export const WAIT_REPEAT_MS = 60_000

export type StateLike = { status: string; waitingFor?: string }

// What the session waits for John at its terminal on, in the engine's word, or null
// while it does not wait. The engine calls a plan's approval a permission prompt too.
export function waitingWord(state: StateLike | undefined, isPlanOpen: boolean): string | null {
	if (state?.status !== 'waiting' || state.waitingFor === undefined) return null
	return isPlanOpen && state.waitingFor === 'permission prompt' ? 'plan approval' : state.waitingFor
}

// The telemetry body for one session.measure: the context when it moved, and
// the rate limits whenever an API response has arrived since they last went
// (`fresh`), moved or not, so the server can stamp the quota as confirmed. A
// measurement with no response behind it (before the first request, or after
// /clear) leaves them out: its figures may be hours old. The whole-number
// percent is left out; the server computes its own fraction.
export function measureReport(e: MeasureLike, fresh: boolean): Record<string, unknown> {
	const report: Record<string, unknown> = {}
	if (e.changed.includes('context')) {
		report.context = { ...(e.context.tokens === undefined ? {} : { tokens: e.context.tokens }), window: e.context.window }
	}
	if (fresh && e.rateLimits.length > 0) {
		report.rate_limits = e.rateLimits.map(r => ({
			kind: r.kind,
			percent_used: r.percentUsed,
			...(r.resetsAt === undefined ? {} : { resets_at: r.resetsAt }),
		}))
	}
	return report
}

// A numeric effort (a raw thinking budget) is reported as null: the server's
// label logic knows only the level names.
export function effortLevel(effort: string | number | undefined): string | null {
	return typeof effort === 'string' && (EFFORT_LEVELS as readonly string[]).includes(effort) ? effort : null
}

// What the desktop app writes as a custom title until it has named the session.
const PLACEHOLDER_TITLE = 'New session'

// The last title of each kind a transcript has shown so far.
export type TitlesSeen = { custom?: string; ai?: string }

// Those in the next part of a transcript, over those seen before it. Rows are found by
// string search, not by parsing every line, since a transcript can run to megabytes.
export function titlesIn(part: string, before: TitlesSeen): TitlesSeen {
	return {
		custom: lastRowField(part, 'custom-title', 'customTitle') ?? before.custom,
		ai: lastRowField(part, 'ai-title', 'aiTitle') ?? before.ai,
	}
}

// A custom title (a /rename, another plugin's hook, the desktop app's own) wins over
// Claude Code's generated one, whichever came last. The app's placeholder is no title.
export function bestTitle(seen: TitlesSeen): Title | undefined {
	if (seen.custom !== undefined) return { name: seen.custom, source: 'custom-title' }
	return seen.ai === undefined ? undefined : { name: seen.ai, source: 'ai-title' }
}

// The field of the last row of this type that parses, searching backwards so a
// half-written trailing row (Claude Code still appending) is skipped.
function lastRowField(transcript: string, type: string, field: string): string | undefined {
	const marker = `"type":"${type}"`
	let at = transcript.lastIndexOf(marker)
	while (at >= 0) {
		const start = transcript.lastIndexOf('\n', at) + 1
		const end = transcript.indexOf('\n', at)
		const value = rowField(transcript.slice(start, end < 0 ? undefined : end), type, field)
		if (value !== undefined) return value
		at = start === 0 ? -1 : transcript.lastIndexOf(marker, start - 1)
	}
	return undefined
}

function rowField(line: string, type: string, field: string): string | undefined {
	try {
		const row = JSON.parse(line) as Record<string, unknown>
		const value = row[field]
		if (row.type !== type || typeof value !== 'string' || value.trim() === '') return undefined
		return type === 'custom-title' && value.trim() === PLACEHOLDER_TITLE ? undefined : value.trim()
	} catch {
		return undefined
	}
}
