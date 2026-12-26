// The session's MCP connection to switchboard, without which its agent has none of
// switchboard's tools: how it stands, and what John is told when it stays away.

export const SERVER_NAME = 'switchboard'

// A dial that did not help is not repeated sooner.
export const REDIAL_MS = 30_000

// How long after a turn's end the tools may stay away before John is told. The
// engine's own retries take up to 17 s.
export const OWED_MS = 60_000

// The wait after a notice that the server did not take.
export const NOTICE_RETRY_MS = 30_000

type Server = { name: string; state: 'connected' | 'pending' | 'failed' | 'needs-auth' | 'disabled' }

// `unknown`: the host lists no servers, or the list could not be read. `absent`: this
// session has no switchboard server, and so nothing to redial.
export type LinkState = Server['state'] | 'unknown' | 'absent'
export type DownState = Exclude<LinkState, 'connected' | 'unknown'>

export function linkState(servers: readonly Server[] | undefined): LinkState {
	if (servers === undefined) return 'unknown'
	return servers.find(server => server.name === SERVER_NAME)?.state ?? 'absent'
}

// Unknown counts as connected, so a host that says nothing keeps its turn-end check.
export function canAsk(state: LinkState): state is Exclude<LinkState, DownState> {
	return state === 'connected' || state === 'unknown'
}

const IN_WORDS: Readonly<Record<DownState, string>> = {
	failed: 'the connection failed',
	disabled: 'the server is turned off',
	'needs-auth': 'it needs a sign-in',
	pending: 'still connecting',
	absent: 'the server is not set up in this session',
}

// A newer engine may name a state this table does not have.
export function mcpDownNotice(state: DownState): string {
	return `This session's agent cannot reach switchboard's tools (${IN_WORDS[state] ?? state}), so it cannot ask you anything. It is idle; reply here to give it its next instruction.`
}
