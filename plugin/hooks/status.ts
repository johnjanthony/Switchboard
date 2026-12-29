import type { Origin } from 'claude-code'

// The agent-status mapping, ported from the former Python agent-status hook: the state
// and one-line detail the phone shows while a session works.

const CLEAR_TOOLS = new Set(['mcp__switchboard__ask_human'])
const WAITING_TOOLS = new Set(['mcp__switchboard__message_and_await_agent'])
const FILE_TOOLS = new Set(['Edit', 'Write', 'Read', 'NotebookEdit'])
const DETAIL_CAP = 200

export type ToolState = { state: string; detail?: string }

// A tool call this mod raised itself (its TaskStop), which the engine runs
// through the mod's own tool.call hook like the model's.
export function isOwnCall(origin: Origin): boolean {
	return origin.plugin === 'switchboard'
}

// Whether a call shows on the phone as what the session is doing. The model's
// always does, in a subagent too. This mod's own shows only while a turn runs, so
// that it posts nothing over the turn's clear; its redial never does, since it is
// not the agent's work and can outlast the turn. Another plugin's own call (a relay
// message sent from an idle session) shows while a turn runs, or in a subagent's
// loop, which works on while the main loop is idle: outside both, no turn end
// would follow to clear it, and the session would read as working until its next turn.
export function reportsStatus(tool: string, origin: Origin, hasTurn: boolean, isInAgent: boolean): boolean {
	if (origin.plugin === 'engine') return true
	if (isOwnCall(origin)) return hasTurn && !tool.startsWith('mcp__switchboard__')
	return hasTurn || isInAgent
}

function text(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key]
	return typeof value === 'string' && value !== '' ? value : undefined
}

export function buildDetail(tool: string, input: Record<string, unknown>): string | undefined {
	if (tool === 'Bash') return text(input, 'command')?.slice(0, DETAIL_CAP)
	if (FILE_TOOLS.has(tool)) {
		const path = text(input, 'file_path')
		if (path === undefined) return undefined
		return (path.replace(/\\/g, '/').split('/').pop() ?? path).slice(0, DETAIL_CAP)
	}
	if (tool === 'WebFetch') {
		const url = text(input, 'url')
		if (url === undefined) return undefined
		try {
			return (new URL(url).host || url).slice(0, DETAIL_CAP)
		} catch {
			return url.slice(0, DETAIL_CAP)
		}
	}
	if (tool === 'Glob' || tool === 'Grep') return text(input, 'pattern')?.slice(0, DETAIL_CAP)
	return undefined
}

export function preToolState(tool: string, input: Record<string, unknown>): ToolState {
	if (CLEAR_TOOLS.has(tool)) return { state: 'clear' }
	if (WAITING_TOOLS.has(tool)) return { state: 'waiting' }
	const detail = buildDetail(tool, input)
	return detail === undefined ? { state: `tool:${tool}` } : { state: `tool:${tool}`, detail }
}
