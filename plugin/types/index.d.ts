// The switchboard mod's $.state contract: every value it keeps for the session,
// declared once so `claude plugin validate` holds the mod to it.
declare module 'claude-code' {
	interface PluginState {
		switchboard: { held: string[]; busy: boolean; turnId: string | null; warned401: boolean; redirects: number; agents: string[]; stoppedAgents: string[]; stopNote: string | null; startedId: string | null; pick: { sessionId: string; lastId: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null; base: string; stepModel: string | null; fullModel: string | null; proven: boolean } | null }
	}
}
