// The model and effort John picks on his phone for this running session. The mod
// puts them on each request it sends (turn.step), so nothing is saved, no dialog
// opens, and the engine goes on believing the session's own model is in use.

import { EFFORT_LEVELS } from './telemetry'

export type Effort = (typeof EFFORT_LEVELS)[number]
export type ControlRequest = { id: string; model: string | null; effort: Effort | null }

// `lastId` is the request last answered, kept after the pick is cleared so a
// repeat of it is confirmed again, not applied again. `base` is the session's own
// model when the pick was made: a different one later means somebody at the desk
// switched. `stepModel` is what the engine named for the first request on the pick:
// another name later, with `base` unchanged, is its automatic fallback. `fullModel` is the id the picked alias turned out to be. `proven`: a
// turn on the pick ended well.
export type Pick = {
	sessionId: string
	lastId: string
	model: string | null
	effort: Effort | null
	base: string
	stepModel: string | null
	fullModel: string | null
	proven: boolean
}

export function parseControl(raw: unknown): ControlRequest | null {
	if (typeof raw !== 'object' || raw === null) return null
	const { id, model, effort } = raw as Record<string, unknown>
	if (typeof id !== 'string') return null
	const level = EFFORT_LEVELS.find(name => name === effort) ?? null
	return { id, model: typeof model === 'string' && model !== '' ? model : null, effort: level }
}

export function newPick(sessionId: string, request: ControlRequest, base: string): Pick {
	return { sessionId, lastId: request.id, model: request.model, effort: request.effort, base, stepModel: null, fullModel: null, proven: false }
}

export function isActive(pick: Pick | null): pick is Pick {
	return pick !== null && (pick.model !== null || pick.effort !== null)
}

export function cleared(pick: Pick): Pick {
	return { ...pick, model: null, effort: null, fullModel: null }
}

// What a turn's end says about the pick it ran on. A pick that fails on its first
// turn would fail on every later one, with nobody at the desk to undo it.
export function afterTurn(pick: Pick, reason: string, answeredBy: string | undefined): Pick | 'failed' {
	if (pick.stepModel === null || pick.proven) return pick
	if (reason === 'error') return 'failed'
	if (reason !== 'answer') return pick
	const fullModel = pick.model !== null && answeredBy?.includes(pick.model) ? answeredBy : null
	return { ...pick, proven: true, fullModel }
}

export function failedText(pick: Pick): string {
	const parts = [pick.model, pick.effort === null ? null : `${pick.effort} effort`].filter(part => part !== null)
	return `The first turn on ${parts.join(' at ')} ended in an error, so this session is back on its own model and effort.`
}
