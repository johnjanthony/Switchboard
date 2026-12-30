// The usage page: when the person's next automatic review or triage would start and what holds it, their switches and
// limits, and the team's availability. What each limit needs, when it frees, and what may start are cerebro's functions
// (`auto`, the page's own bundle; `rules`, the lists'); which rows go into them is repeated here from the pane's own look
// (source.ts autoLook, register.tsx autoTriageLook), since that code cannot be called from outside it.

import { joinRows } from './lists.js'
import { withoutPaths } from './rounds.js'

const FINDINGS = 'findings-store-tool/findings_store_tool.py'
// The environment the bridge runs in, as cerebro names it.
const HERE = 'WIN'
const WINDOWS = ['five_hour', 'seven_day']
const PLACES = { WIN: 'on Windows', WSL: 'in WSL' }
const PLATFORM_ENVS = { win32: 'WIN', linux: 'WSL' }

const next = (kind, over = {}) => ({ kind, at: null, window: null, text: null, ...over })

/**
 * The files on this machine (auto-files.js): the auto mode's settings, null when they cannot be used, with why in `error`;
 * the usage readings, none when they cannot; and the review `queue` of the session that runs the mode, null with none. No
 * settings file is the mode as it is until somebody sets it.
 */
export async function readLocal(auto, files, nowMs) {
	const [text, usage] = await Promise.all([
		files.read('auto').then(value => ({ value }), err => ({ error: err.message })),
		files.read('usage').catch(() => null),
	])
	const readings = usage === null ? [] : auto.parseUsage(usage).readings
	const at = new Date(nowMs).toISOString()
	if (text.error !== undefined) return { settings: null, readings, queue: null, error: text.error, at }
	const settings = parseSettings(auto, text.value)
	const runner = settings?.runner?.claudeSession ?? null
	const queued = runner === null ? null : await files.queue(runner).catch(() => null)
	return { settings, readings, queue: queued === null ? null : auto.parseRunner(queued), error: settings === null ? "What the auto mode's settings file holds is not settings cerebro can read." : null, at }
}

/** The settings a file's text holds, the defaults for no file (null); null for text that holds none, which cerebro answers with the defaults themselves. */
export function parseSettings(auto, text) {
	if (text === null) return auto.DEFAULT_AUTO
	const settings = auto.parseAuto(text)
	return settings === auto.DEFAULT_AUTO ? null : settings
}

/** What comes from the shared store: whether it is in use here, and everybody's auto mode as last published. A read that fails keeps what `before` held. */
export async function readShared(run, before, nowMs) {
	const [dir, people] = await Promise.all([
		run(FINDINGS, ['dir', '--format', 'json'], { timeoutMs: 30_000 }), run(FINDINGS, ['people', '--format', 'json'], { timeoutMs: 60_000 }),
	])
	const rows = people.json?.people
	const good = Array.isArray(rows)
	return {
		sharing: dir.error === undefined ? sharingOf(dir.json) : before?.sharing ?? null,
		people: good ? rows : before?.people ?? [],
		error: good ? null : people.error ?? 'findings-store-tool answered no people list',
		at: good ? new Date(nowMs).toISOString() : before?.at ?? null,
	}
}

/** Whether reviews are kept in the shared store here, and of which projects, as the pane reads the same answer. */
function sharingOf(dir) {
	const projects = dir.shared_projects ?? []
	if (!dir.shared) return { on: false, projects }
	return dir.shared_ready === false ? { on: false, projects, notReady: { reason: dir.shared_reason ?? null } } : { on: true, projects }
}

// As old as cerebro lets a status get before it takes its pane for closed.
const STATUS_LIVE_MS = 15 * 60_000

/** The person's own row of the team, whose state is their pane's; null with none, or one kept from a read too long ago to say what their pane does now. */
function ownRow(shared, nowMs) {
	if (shared === null || (shared.error !== null && !(nowMs - Date.parse(shared.at) <= STATUS_LIVE_MS))) return null
	return shared.people.find(p => p.mine === true) ?? null
}

/** Whether a pane of the person's is open: one published lately, or beats as the session that runs the mode; null when nothing can say. */
function paneOpen(auto, settings, shared, own, nowMs) {
	if (settings !== null && auto.runnerOf(settings, null, nowMs) !== 'free') return true
	if (own !== null) return own.state !== 'not_running'
	return shared !== null && shared.error === null && shared.sharing?.on === true ? false : null
}

/** The environment of the pane that runs the mode, or would: its session's own where the relay lists it, else that of the only one open; null when unknown. */
function paneEnv(settings, own, relay) {
	const id = settings.runner?.claudeSession
	const listed = Object.entries(relay?.live ?? {}).find(([, live]) => live?.some(s => s.sessionId === id))
	if (listed !== undefined) return listed[0]
	const envs = new Set((own?.machines ?? []).map(m => PLATFORM_ENVS[m.platform]))
	return own !== null && own.state !== 'not_running' && envs.size === 1 ? [...envs][0] ?? null : null
}

const RELOAD = 'The pane has to be reloaded first (/reload-plugins).'

/** What the open pane says holds its reviews, other than a limit; null when nothing does. */
function paneHold(own) {
	switch (own?.state) {
		case 'busy': return 'A review is running.'
		case 'asking': return 'A question waits on your reply.'
		case 'unshared': return UNSHARED
		case 'elsewhere': return 'The session that runs it has its pane closed.'
		case 'stopped': return own.sends_held == null ? null : RELOAD
		default: return null
	}
}
const UNSHARED = 'Reviews start only with the shared findings store, which is not set up on your PC.'

/** The limit that holds what `limits` guards, until when; null when none does. */
function limitHold(auto, readings, limits, nowMs) {
	const end = auto.floorEnd(readings, limits, nowMs)
	if (end === null) return null
	const text = end.until !== null ? null : end.read ? 'That window has no reset time yet.' : 'No session has reported a reading of that window yet.'
	return next('floor', { at: end.until, window: end.window, text })
}

/** The first of now and `times` at which `startable(at)` is true; null when it never is. */
function firstTime(times, nowMs, startable) {
	const later = [...new Set(times.filter(t => t > nowMs))].sort((a, b) => a - b)
	return [nowMs, ...later].find(startable) ?? null
}
const atTime = (at, nowMs) => (at <= nowMs ? next('ready') : next('quiet', { at }))

function reviewsNext(auto, rules, c) {
	const { settings, own, sharing, raw, nowMs, queue } = c
	if (settings.level !== 'off' && settings.stopped !== null) return next('stopped', { text: settings.stopped.why })
	if (!auto.reviewsOn(settings.level)) return next('off')
	const held = paneHold(own) ?? (sharing !== null && !sharing.on ? UNSHARED : null)
	if (held !== null) return next('held', { text: held })
	const limit = limitHold(auto, c.readings, settings, nowMs)
	if (limit !== null) return limit
	const unread = queueUnread(raw)
	if (unread !== null) return unread
	if (sharing === null) return next('unknown', { text: 'The shared findings store has not been read yet.' })
	// Yours unless the review bot is listed too, whose review it then is; and the bot's while Send is on. needsReview leaves out your own among those.
	const yours = rules.withBotStanding(c.joined, c.botRows).filter(r => r.botStanding === undefined)
	// The pane takes the bot's only from an answer of its own last read.
	const botsLost = auto.sendsOn(settings.level) && raw.errors.bot !== null
	const bots = auto.sendsOn(settings.level) && !botsLost ? c.botRows : []
	const rows = [...yours, ...bots]
	const runner = settings.runner?.claudeSession ?? null
	const eligible = at => auto.candidates(rows, r => auto.needsReview(r, () => false, at, runner) && auto.keptShared(r, sharing), at)
	// In the running session's queue already: one that failed there stays, and is not started again until its Retry.
	const queued = r => queue !== null && auto.rowState({ file: queue, foreign: [] }, auto.rowRef(r), auto.rowBare(r)).kind !== 'none'
	const noJira = jiraHeld(auto, raw)
	const times = rows.map(r => r.activityAt + auto.QUIET_MS)
	const at = firstTime(times, nowMs, t => eligible(t).some(r => !queued(r) && !noJira(r)))
	if (at !== null) return atTime(at, nowMs)
	const left = eligible(Math.max(nowMs, ...times.filter(Number.isFinite)))
	if (left.some(r => !queued(r))) return next('blocked', { text: 'Jira could not read the ticket of what waits.' })
	if (left.length > 0) return next('blocked', { text: 'A review of what waits failed, and starts again only with its Retry in the pane.' })
	return botsLost ? next('unknown', { text: `The review bot's pull requests could not be read: ${raw.errors.bot}` }) : next('nothing')
}

/** What to say when the person's own queue has not been read, or not lately: the pane starts nothing by a read that failed. Null when it was. */
function queueUnread(raw) {
	if (raw === null || (raw.live === null && raw.errors.mine === null)) return next('unknown', { text: 'Your pull requests have not been read yet.' })
	return raw.errors.mine === null ? null : next('unknown', { text: `Your pull requests could not be read: ${raw.errors.mine}` })
}

/**
 * Whether Jira could not be read for a ticket the row's PR carries itself: the pane starts no review of it until it can.
 * `raw.jiraLost`: Jira answered for none of the tickets asked about, which are the ones of the PRs that are not yours.
 */
function jiraHeld(auto, raw) {
	const failed = raw.jiraLost === true ? new Set(raw.live.open.filter(p => p.role !== 'author').flatMap(p => auto.ownTickets(p))) : auto.jiraFailures(raw.jira ?? {})
	const id = p => `${p.project}/${p.repo}/${p.id}`
	const tickets = new Map([...raw.live.open, ...(raw.bot?.open ?? [])].map(p => [id(p), auto.ownTickets(p)]))
	return r => (tickets.get(id(r.pr)) ?? []).some(k => failed.has(k))
}

function triageNext(auto, rules, c) {
	const { settings, own, raw, relay, seen, nowMs } = c
	if ((settings.triage || settings.replies) && settings.roundsStopped !== null) return next('stopped', { text: settings.roundsStopped.why })
	if (!settings.triage) return next('off')
	if (own?.state === 'stopped' && own.sends_held != null) return next('held', { text: RELOAD })
	const listed = c.rounds
	// Asked for as another environment's, so sessions listed by a beat long gone count as none, not as still running.
	const everywhere = rules.liveThere(relay, null, nowMs, seen)
	const running = everywhere[HERE] ?? null
	const there = rules.liveThere(relay, HERE, nowMs, seen)
	if (listed !== null) {
		const going = auto.roundsHold(listed, r => rules.stallOf(r, running, nowMs, HERE, c.woken[r.key] ?? null, there), nowMs)
		if ('holds' in going) return next('held', { text: 'A round is already at work, and one triage runs at a time.' })
	}
	const limit = limitHold(auto, c.readings, settings.triageLimits, nowMs)
	if (limit !== null) return limit
	const unread = queueUnread(raw)
	if (unread !== null) return unread
	if (listed === null) return next('unknown', { text: 'The rounds have not been read yet.' })
	const work = raw.live.my_work ?? []
	const rows = rules.myWorkRows(work, false, rules.roundKept(work, listed, running, nowMs, HERE, there))
	const open = rules.openRoundKeys(listed, running, nowMs, HERE, there)
	const atWork = rules.teammatesAtWork(raw.sessions, raw.live.me?.name ?? null, nowMs, c.botRows)
	const candidates = at => auto.triageCandidates({ rows, rounds: listed, open, atWork, nowMs: at })
	const env = c.env
	const why = ({ key }) => {
		const read = raw.records?.[key]
		if (read === undefined || read?.error !== undefined) return 'The session of what waits could not be read.'
		if (read === null || read.record == null) return 'No session has worked the ticket that waits.'
		const { session_id: id, env: at, handing_off: handing } = read.record
		if (env !== null && at !== env) return `The ticket that waits was worked ${PLACES[at] ?? at}, and your pane is ${PLACES[env] ?? env}.`
		if (handing != null) return 'The ticket that waits is being handed to a new session.'
		return (everywhere[at] ?? []).find(s => s.sessionId === id)?.status === 'busy' ? "The ticket's session is busy." : null
	}
	const times = rows.map(p => p.waiting_since + auto.TRIAGE_QUIET_MS)
	const at = firstTime(times, nowMs, t => candidates(t).some(k => why(k) === null))
	if (at !== null) return atTime(at, nowMs)
	const [first] = candidates(Math.max(nowMs, ...times.filter(Number.isFinite)))
	return first === undefined ? next('nothing') : next('blocked', { text: why(first) })
}

/** The page while cerebro's code for it cannot be used: `why`, and nothing else. */
export const noAuto = why => ({ v: 1, read_at: null, errors: { settings: null, cerebro: withoutPaths(why) }, pane_open: null, team: null, reviews: null, triage: null })

/** What each window needs by one set of limits, and whether less than that is left, or nobody knows. */
function limitsOf(auto, readings, limits, nowMs) {
	return WINDOWS.map(window => {
		const needs = auto.neededOf(readings, window, limits, nowMs)
		const left = auto.leftOf(readings, window, nowMs)
		return { window, needs, cushion: limits.cushions[window], under: needs === null || left === null || left < needs }
	})
}

/** The others' rows in the Team box's words, each with what an open row shows. Without master's version, nobody is marked behind it. */
function teamOf(auto, shared, nowMs) {
	const rows = shared.people.filter(p => p.mine !== true)
	const off = shared.sharing !== null && !shared.sharing.on
	const view = off ? { kind: 'off', reason: shared.sharing.notReady?.reason ?? null } : { kind: 'rows', rows, at: nowMs, error: shared.error }
	const said = auto.teamLines(view, nowMs)
	return { ...said, rows: said.rows.map((r, i) => ({ ...r, detail: auto.teamDetail(rows[i], nowMs) })) }
}

/**
 * The page's data. `local` and `shared`: readLocal's and readShared's answers, `shared` null before the first; `raw`: the last reads of the lists, null
 * before the first; `roundsRead`, `seen` and `woken` as buildLists takes them. `reviews` and `triage` are null while the
 * settings cannot be read. A `next` is one `kind`: `stopped` (`text`: why), `off`, `held` (`text`), `floor` (a usage
 * limit: `window`, and `at` when it frees, or `text`, why nobody can say), `ready`, `quiet` (`at`: when the first of what
 * waits may start), `blocked` (something waits; `text`: why it cannot start), `nothing`, or `unknown` (`text`).
 */
export function drawAuto(auto, rules, { local, shared }, raw, roundsRead, seen, nowMs, woken) {
	const { settings, readings } = local
	const own = ownRow(shared, nowMs)
	const errors = { settings: local.error, cerebro: null }
	const base = { v: 1, read_at: local.at, errors, pane_open: paneOpen(auto, settings, shared, own, nowMs), team: shared === null ? null : teamOf(auto, shared, nowMs) }
	if (settings === null) return { ...base, reviews: null, triage: null }
	const { joined, botRows } = raw === null ? { joined: [], botRows: [] } : joinRows(rules, raw)
	const c = {
		settings, readings, own, queue: local.queue, sharing: shared?.sharing ?? null, raw, joined, botRows, rounds: roundsRead.rounds, relay: roundsRead.relay, seen, nowMs, woken,
		env: paneEnv(settings, own, roundsRead.relay),
	}
	const is = which => auto.switchOn(settings, which)
	const stopOf = (on, stop) => ({ stopped: on ? stop?.why ?? null : null, stopped_at: on ? stop?.at ?? null : null })
	return {
		...base,
		reviews: {
			on: { review: is('review'), send: is('send') }, ...stopOf(settings.level !== 'off', settings.stopped),
			limits: limitsOf(auto, readings, settings, nowMs), next: reviewsNext(auto, rules, c),
		},
		triage: {
			on: { triage: is('triage'), replies: is('replies') }, ...stopOf(settings.triage || settings.replies, settings.roundsStopped),
			limits: limitsOf(auto, readings, settings.triageLimits, nowMs), next: triageNext(auto, rules, c),
		},
	}
}
