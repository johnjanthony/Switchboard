// Carries out a change John made on the phone's usage page, in the file every findings pane reads. What a change does to the
// settings is cerebro's function. The file has no lock, so each change is looked at again and made once more if a pane wrote
// over it.

import { parseSettings } from './auto.js'
import { ageProblem } from './presses.js'

/** The actions of the usage page that change something. */
export const AUTO_ACTIONS = new Set(['auto_switch', 'auto_limit', 'auto_resume'])

// Longer than a pane's own read to rename of the file (a few hundred ms), so one racing the change has landed by then.
const SETTLE_MS = 1000
const TIMES = 2

const SWITCHES = { review: 'Review', send: 'Send', triage: 'Triage', replies: 'Respond' }
const WINDOWS = { five_hour: '5-hour', seven_day: '7-day' }
const SETS = { review: 'reviews', triage: 'triage' }
const PAIRS = { reviews: 'Review and Send', triage: 'Triage and Respond' }
const named = (names, v) => typeof v === 'string' && Object.hasOwn(names, v)

/**
 * What a command asks: `apply(settings)`, cerebro's change; `held(settings)`, whether the settings now have it; and `text`,
 * what was done. Null when it is not one this page makes. `first`: the settings as they were before anything was written.
 */
function changeOf(auto, { action, args }, first) {
	// In the running session's own name and at its last beat, so that it goes on running the mode and is not taken for
	// livelier than it is; with nobody running it, the next open pane takes it.
	const as = s => [s.runner?.claudeSession ?? null, s.runner?.beatAt ?? 0]
	if (action === 'auto_switch' && named(SWITCHES, args?.which) && typeof args.on === 'boolean') {
		const { which, on } = args
		return { apply: s => auto.withSwitch(s, which, on, ...as(s)), held: s => auto.switchOn(s, which) === on, text: `${SWITCHES[which]} is ${on ? 'on' : 'off'}.` }
	}
	if (action === 'auto_limit' && named(SETS, args?.set) && named(WINDOWS, args.window) && Number.isInteger(args.cushion) && Math.abs(args.cushion) <= auto.CUSHION_MAX) {
		const { set, window, cushion } = args
		const now = s => (set === 'triage' ? s.triageLimits : s).cushions[window]
		return { apply: s => auto.withCushion(s, window, cushion - now(s), set), held: s => now(s) === cushion, text: `The ${WINDOWS[window]} limit for ${SETS[set]} is saved.` }
	}
	if (action === 'auto_resume' && named(PAIRS, args?.which)) {
		const field = args.which === 'reviews' ? 'stopped' : 'roundsStopped'
		return {
			apply: s => (args.which === 'reviews' ? auto.withLevel(s, s.level, ...as(s)) : auto.withRounds(s, ...as(s))),
			// A later stop is news of its own, not this change lost.
			held: s => s[field] === null || s[field].at !== first[field]?.at, text: `${PAIRS[args.which]} go on.`,
		}
	}
	return null
}

/**
 * Carries out `command` and answers `{ state, text }`: `done`, `refused` (nothing was written) or `failed`. Never rejects.
 * `d`: `auto`, cerebro's functions, null when they did not load; `files` (auto-files.js); `now()`; `sleep(ms)`.
 */
export async function changeAuto(command, d) {
	const failed = text => ({ state: 'failed', text })
	try {
		if (d.auto === null) return failed("cerebro's code for this page could not be read, so nothing was changed.")
		const late = ageProblem(command.issued_at, true, d.now())
		if (late !== null) return { state: 'refused', text: late }
		const read = async () => {
			const settings = parseSettings(d.auto, await d.files.read('auto'))
			if (settings === null) throw new Error("The auto mode's settings are not ones cerebro can read, so nothing was changed.")
			return settings
		}
		let settings = await read()
		const change = changeOf(d.auto, command, settings)
		if (change === null) return failed('Your PC could not read what the phone asked for, so nothing was done.')
		for (let time = 0; time < TIMES && !change.held(settings); time++) {
			await d.files.write(d.auto.autoText(change.apply(settings)))
			await d.sleep(SETTLE_MS)
			settings = await read()
		}
		return change.held(settings) ? { state: 'done', text: change.text } : failed('The change did not hold: a findings pane wrote over it twice. Try again.')
	} catch (err) {
		return failed(err.message)
	}
}
