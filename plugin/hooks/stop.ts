// A stop John presses on his phone or in Operator: what the agent is told, and
// what the engine's own words say about the tasks it ends.

export const STOP_NOTE =
	'John pressed Stop. It ended your turn, your background agents and the command you were running: that command is not running any more, whatever its result says about the background. Do not resume or restart that work unless he asks. Only commands you had started in the background yourself are still running.'

// To John, when the engine would not end some of what he stopped.
export function unstoppedText(count: number): string {
	return `Stop could not end ${count === 1 ? '1 background agent, which is' : `${count} background agents, which are`} still working.`
}

// An aborted turn does not end its running shell command: the engine moves it to
// the background, and its end would wake the agent. The id of that task, or null
// for any other result, one the agent backgrounded itself included.
export function abortedTaskId(ran: unknown): string | null {
	const result = (ran as { result?: unknown } | null | undefined)?.result
	if (typeof result !== 'object' || result === null) return null
	const { backgroundTaskId, backgroundedByTurnAbort } = result as Record<string, unknown>
	return backgroundedByTurnAbort === true && typeof backgroundTaskId === 'string' ? backgroundTaskId : null
}

// The task a task-notification prompt reports on.
export function wakeUpTaskId(text: string): string | null {
	return /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1] ?? null
}
