// The slash commands the phone offers in its reply box. A reply reaches the
// agent as text, so only what the agent can run itself is worth offering.

export type OfferedCommand = { name: string; description: string }

export const MAX_DESCRIPTION = 120

// Skills the agent is shown but told never to start unless the user typed the line.
const TYPED_ONLY = ['ship', 'steward']

// `listed` is the engine's command list, `runnable` the names in the skill
// listing the model is shown; neither alone has both the descriptions and the
// skills the agent can run.
export function offeredCommands(listed: ReadonlyArray<{ name: string; description: string }>, runnable: readonly string[]): OfferedCommand[] {
	const names = new Set(runnable.filter(name => !TYPED_ONLY.includes(name)))
	return listed
		.filter(c => names.delete(c.name))
		.map(c => ({ name: c.name, description: shortened(c.description) }))
		.sort((a, b) => (a.name < b.name ? -1 : 1))
}

function shortened(description: string): string {
	const line = description.replace(/\s+/g, ' ').trim()
	return line.length <= MAX_DESCRIPTION ? line : `${line.slice(0, MAX_DESCRIPTION - 3).trimEnd()}...`
}
