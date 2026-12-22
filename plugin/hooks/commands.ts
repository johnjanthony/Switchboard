// The slash commands the phone offers in its reply box. A reply reaches the
// agent as text, so only what the agent can run itself is worth offering.

export type OfferedCommand = { name: string; description: string; argument_hint?: string }

export const MAX_DESCRIPTION = 120
export const MAX_HINT = 200

// Skills the agent is shown but told never to start unless the user typed the line.
const TYPED_ONLY = ['ship', 'steward']

// `listed` is the engine's command list, `runnable` the names in the skill
// listing the model is shown; neither alone has both the descriptions and the
// skills the agent can run. `hints` holds the argument hints by command name.
export function offeredCommands(
	listed: ReadonlyArray<{ name: string; description: string }>,
	runnable: readonly string[],
	hints: ReadonlyMap<string, string> = new Map(),
): OfferedCommand[] {
	const names = new Set(runnable.filter(name => !TYPED_ONLY.includes(name)))
	return listed
		.filter(c => names.delete(c.name))
		.map(c => {
			const hint = shortened(hints.get(c.name) ?? '', MAX_HINT)
			return { name: c.name, description: shortened(c.description, MAX_DESCRIPTION), ...(hint === '' ? {} : { argument_hint: hint }) }
		})
		.sort((a, b) => (a.name < b.name ? -1 : 1))
}

function shortened(text: string, max: number): string {
	const line = text.replace(/\s+/g, ' ').trim()
	return line.length <= max ? line : `${line.slice(0, max - 3).trimEnd()}...`
}
