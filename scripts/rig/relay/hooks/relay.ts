import type { EngineInterface, Register } from 'claude-code'

// The test rig's second plugin. For each file relay-<n> the case leaves in the
// session's folder, its own code calls a tool once, whether a turn runs or not, as
// another plugin's relay does in a real session. The call leaves relay-<n>.done.
let sent = 0

async function relay($: EngineInterface): Promise<void> {
	const folder = await $.session.cwd()
	if (!(await $.fs.exists(`${folder}/relay-${sent}`))) return
	const n = sent
	sent += 1
	await $.tool.call({ tool: 'Bash', command: `echo relayed > relay-${n}.done` })
}

export const register: Register = on => {
	on('session.start', async ($, e, next) => {
		const started = await next(e)
		$.clock.every(500, () => void relay($).catch((error: unknown) => $.ui.log(`relay: ${String(error)}`, { to: 'debug' })))
		return started
	})
}
