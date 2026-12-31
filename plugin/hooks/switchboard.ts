import type { EngineInterface, FsStat, HttpResponse, NextBudget, Register, SessionLoadInput, SessionState, ToolCallResult } from 'claude-code'
import { atom, read, update } from 'claude-code'

import type { AskQuestion } from './ask'
import { heldDeny, heldReply, isTerminal, outOfTimeDeny, phoneQuestion, ranItsTime, retryPauseMs, serverGone, STILL_OPEN } from './ask'
import type { InFlight, SettledBody } from './approval'
import { inFlightCall, predictsDialog, REPORTED_TOOL, settledBody } from './approval'
import { offeredCommands, RESEND_MS } from './commands'
import type { InboxAnswer, StatusBody } from './client'
import { DEFAULT_BASE_URL, FETCH_TIMEOUT_MS, HOLD_MS, HOOK_LIMIT_MS, MIN_HOLD_MS, NOTIFY_TIMEOUT_MS, noticeRefusal, parseInboxBody, requestHeaders } from './client'
import type { DownState, LinkState } from './connection'
import { canAsk, linkState, mcpDownNotice, NOTICE_RETRY_MS, OWED_MS, REDIAL_MS, SERVER_NAME } from './connection'
import type { ControlRequest, Pick } from './control'
import { afterTurn, cleared, failedText, isActive, newPick } from './control'
import { absolutePosix, documentRoots, isInside, MAX_DOCUMENT_BYTES, notFileText, notFoundText, outsideText, READ_RANGE_BYTES, readRanges, readsInSession, selfAndParents, SEND_DOCUMENT_TOOL, tooLargeText, unreadableText } from './document'
import type { ModFile } from './fingerprint'
import { fromBase64, modFingerprint } from './fingerprint'
import type { Handoff } from './handoff'
import { acceptedHandoff, HAND_OFF_TOOL, HANDOFF_CANCELLED, handoffFailedText, successorPrompt } from './handoff'
import { backoffMs, POLL_MS } from './inbox'
import type { IdleSpell } from './keep-warm'
import { MAX_PINGS, PING_TEXT, pingOutcome, pingPlan } from './keep-warm'
import type { LastWords } from './last-words'
import { lastWordsReport } from './last-words'
import { isOwnCall, preToolState, reportsStatus } from './status'
import { abortedTaskId, STOP_NOTE, unstoppedText, wakeUpTaskId } from './stop'
import type { Title, TitlesSeen } from './telemetry'
import { bestTitle, effortLevel, measureReport, TITLE_EVERY_MS, titlesIn, WAIT_REPEAT_MS, waitingWord } from './telemetry'
import { askedJohn, AWAY_NOTE, carriesHisAnswer, failureText, isBlockingAsk, isHandedBack, isOwnSubmit, NOTE_AFTER_MS, overtakenText, turnEndPlan } from './turn-end'

const SWITCHBOARD_TOOL = /^mcp__switchboard__/

// The switchboard plugin's Claude Code mod: the session's link to the
// switchboard server. Every function that takes `$`, and every $.state atom,
// lives in this file, because the engine's load-time scan follows `$` and state
// references only within the hooks module; the pure logic sits beside it.

// -- session state (contract: types/index.d.ts) -------------------------------
// $.state survives a hot reload; module variables do not.

// Inbox notices received but not yet delivered to the model.
const held = atom({ plugin: 'switchboard', key: 'held' } as const, [] as string[])
// True from a main-loop turn's start (or the mod's own submit) to its turn.complete.
const busy = atom({ plugin: 'switchboard', key: 'busy' } as const, false)
// The running main-loop turn, for $.turn.abort.
const turnId = atom({ plugin: 'switchboard', key: 'turnId' } as const, null as string | null)
// Whether this session has already been told about a 401.
const warned401 = atom({ plugin: 'switchboard', key: 'warned401' } as const, false)
// Whether the running turn's prompt carried AWAY_NOTE, so that its closing words are for John.
const told = atom({ plugin: 'switchboard', key: 'told' } as const, false)
// Subagents a stop ended whose wake-up prompt has not come yet.
const stoppedAgents = atom({ plugin: 'switchboard', key: 'stoppedAgents' } as const, [] as string[])
// The session whose next prompt tells the agent that John stopped it.
const stopNote = atom({ plugin: 'switchboard', key: 'stopNote' } as const, null as string | null)
// The session id this process last saw a session.start for: a later start of the
// same id is a hot reload of the mod, not a new process.
const startedId = atom({ plugin: 'switchboard', key: 'startedId' } as const, null as string | null)
// The model and effort picked on the phone for this session (control.ts).
const pick = atom({ plugin: 'switchboard', key: 'pick' } as const, null as Pick | null)

// -- server client -----------------------------------------------------------

async function baseUrl($: EngineInterface): Promise<string> {
	return (await $.env.get('SWITCHBOARD_BASE_URL')) ?? DEFAULT_BASE_URL
}

async function headers($: EngineInterface, hasBody: boolean): Promise<Record<string, string>> {
	return requestHeaders(await $.env.get('SWITCHBOARD_TOKEN'), hasBody)
}

// A 401 means phone messages can never reach this session, so it is the one
// server failure written to the transcript, once per session.
async function noteUnauthorized($: EngineInterface, status: number): Promise<void> {
	if (status !== 401 || (await read($, warned401))) return
	await update($, warned401, () => true)
	$.ui.log('switchboard: the server refused this session (401). Set SWITCHBOARD_TOKEN to the server token; until then phone messages cannot reach this session.')
}

// An awaited $ call does not count against a hook's budget, so every server call
// carries its own timeout; the engine's default is 30 s.
async function postJson($: EngineInterface, path: string, body: Record<string, unknown>, timeoutMs = FETCH_TIMEOUT_MS): Promise<HttpResponse> {
	const res = await $.http.fetch(`${await baseUrl($)}${path}`, {
		method: 'POST',
		headers: await headers($, true),
		body: JSON.stringify(body),
		timeoutMs,
	})
	await noteUnauthorized($, res.status)
	return res
}

async function fetchInbox($: EngineInterface, sessionId: string): Promise<InboxAnswer> {
	const res = await $.http.fetch(`${await baseUrl($)}/sessions/${encodeURIComponent(sessionId)}/inbox`, {
		headers: await headers($, false),
		timeoutMs: FETCH_TIMEOUT_MS,
	})
	await noteUnauthorized($, res.status)
	if (!res.ok) throw new Error(`inbox answered ${res.status}`)
	return parseInboxBody(res.text)
}

// Fire-and-forget: a slow or absent server must never delay a tool call.
function postStatus($: EngineInterface, body: StatusBody): void {
	postJson($, '/agent_status', body).catch(error =>
		$.ui.log(`switchboard: status post failed: ${String(error)}`, { to: 'debug' }),
	)
}

// -- telemetry ---------------------------------------------------------------
// The session's context, rate limits, model, effort and title, reported to the
// server as they change. Kept per session id, so after a /clear (a new id with
// no session.start) the new session reports afresh.

// What the server was last told, so that only a change goes again.
type Sent = {
	model?: string
	effort?: string | null
	title?: Title
	context?: unknown
	// The session's folder the server last accepted.
	root?: string
	// The command list the server last accepted, as sent, and when.
	commands?: { key: string; at: number }
	// The server knows this session can take a phone pick, and which it is on.
	controlReported?: boolean
	// The number of running subagents the server last accepted.
	agentsReported?: number
	canClearReported?: boolean
	// The wait the server last accepted (null: none), and when.
	waiting?: { word: string | null; at: number }
}

type Telemetry = {
	sessionId: string
	sent: Sent
	// How far the transcript has been read for titles, and those seen in it.
	transcript: { path: string; offset: number; titles: TitlesSeen }
	// A look for a new title is under way: two would read the same part.
	isTitleSought: boolean
	// When the poller last looked for one.
	titleSoughtAt?: number
	// A model request has run since the rate limits were last sent, so the next
	// measurement's rate limits come from a fresh API response.
	freshLimits: boolean
	// The effort the session itself asked for on its last main-loop request.
	ownEffort?: string | null
}

let telemetry: Telemetry | undefined
let telemetryFailing = false
let titleFailing = false

async function telemetryFor($: EngineInterface): Promise<Telemetry> {
	const sessionId = await $.session.id()
	if (telemetry?.sessionId !== sessionId) {
		telemetry = { sessionId, sent: {}, transcript: { path: '', offset: 0, titles: {} }, isTitleSought: false, freshLimits: false }
		void reportFingerprint($, sessionId)
	}
	return telemetry
}

// Tells the server again what it was told of this session. A report still under way
// marks the record it began with, so it does not count as told here.
function reportAfresh($: EngineInterface, sessionId: string): void {
	const t = telemetry
	if (t?.sessionId !== sessionId) return
	const { model, effort, title, context } = t.sent
	const known = { model, effort, title, context }
	t.sent = known
	if (Object.values(known).some(value => value !== undefined)) postTelemetry($, sessionId, known)
	void reportFingerprint($, sessionId)
}

// Fire-and-forget like the status posts, with no retry: the next measurement
// carries fresh figures. A failing server is logged once per failure streak.
function postTelemetry($: EngineInterface, sessionId: string, report: Record<string, unknown>): void {
	if (Object.keys(report).length === 0) return
	const failed = (reason: string): void => {
		if (!telemetryFailing) $.ui.log(`switchboard: telemetry post failed: ${reason}`, { to: 'debug' })
		telemetryFailing = true
	}
	postJson($, `/sessions/${encodeURIComponent(sessionId)}/telemetry`, report).then(
		res => {
			if (res.ok) telemetryFailing = false
			else failed(`answered ${res.status}`)
		},
		error => failed(String(error)),
	)
}

// The mod's own top-level hooks/*.ts, read as bytes so the digest matches the
// server's over the repo copy whatever the files' encoding.
async function readModFiles($: EngineInterface): Promise<ModFile[]> {
	const dir = `${$.plugin.root}/hooks`
	const files: ModFile[] = []
	for (const entry of await $.fs.list(dir)) {
		if (entry.kind !== 'file' || !entry.name.endsWith('.ts')) continue
		const { base64 } = await $.fs.read(`${dir}/${entry.name}`, { as: 'bytes' })
		files.push({ name: entry.name, bytes: fromBase64(base64) })
	}
	return files
}

// Once per session id (telemetryFor), so a /clear's new id reports too, and again
// once the server knows of a swap (reportAfresh). The server compares it with the
// repo's plugin/hooks and flags an older mod.
async function reportFingerprint($: EngineInterface, sessionId: string): Promise<void> {
	try {
		const fingerprint = await modFingerprint(await readModFiles($))
		if (fingerprint !== undefined) postTelemetry($, sessionId, { mod_fingerprint: fingerprint })
	} catch (error) {
		$.ui.log(`switchboard: could not fingerprint the mod: ${String(error)}`, { to: 'debug' })
	}
}

// The desktop app starts a session in a spare folder of its own and then moves it to
// the project; /cd and a worktree move one too. The root, not the cwd: a shell cd is no
// move. Tried again at the next turn when the server did not take it.
async function reportRoot($: EngineInterface): Promise<void> {
	try {
		const { sessionId, sent } = await telemetryFor($)
		const root = await $.session.root()
		if (sent.root === root) return
		const res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/telemetry`, { cwd: root })
		if (!res.ok) throw new Error(`answered ${res.status}`)
		sent.root = root
	} catch (error) {
		$.ui.log(`switchboard: could not report the session's folder: ${String(error)}`, { to: 'debug' })
	}
}

function noteModel($: EngineInterface, t: Telemetry, model: string, effort: string | null): void {
	if (t.sent.model === model && t.sent.effort === effort) return
	t.sent.model = model
	t.sent.effort = effort
	postTelemetry($, t.sessionId, { model, effort })
}

// Reads what the session's transcript gained since the last look, whole rows only, in
// ranges, since $.fs.read refuses more than 4 MiB at once.
async function readTitles($: EngineInterface, t: Telemetry): Promise<void> {
	const path = (await $.session.info()).transcriptPath
	// None is kept, or the process has just moved on to another session.
	if (!path.includes(t.sessionId) || !(await $.fs.exists(path))) return
	const { size } = await $.fs.stat(path)
	if (path !== t.transcript.path || size < t.transcript.offset) t.transcript = { path, offset: 0, titles: {} }
	const seen = t.transcript
	while (seen.offset < size) {
		const length = Math.min(READ_RANGE_BYTES, size - seen.offset)
		const { base64 } = await $.fs.read(path, { as: 'bytes', offset: seen.offset, length })
		const bytes = fromBase64(base64)
		const rowsEnd = bytes.lastIndexOf(NEWLINE) + 1
		// The last row is still being written. One that fills a whole range is no title.
		if (rowsEnd === 0 && bytes.length < READ_RANGE_BYTES) return
		const taken = rowsEnd === 0 ? bytes.length : rowsEnd
		seen.titles = titlesIn(new TextDecoder().decode(bytes.subarray(0, taken)), seen.titles)
		seen.offset += taken
	}
}

const NEWLINE = 10

// Tells the server the session's title when it is not the one it last accepted. A
// session is renamed by more than /rename: a /clear carries the old title over and
// another plugin's hook may then set a new one, and the desktop app names a session
// late. The engine raises no event for any of them, so the poller looks too.
async function reportTitle($: EngineInterface): Promise<void> {
	const t = await telemetryFor($)
	if (t.isTitleSought) return
	t.isTitleSought = true
	try {
		await readTitles($, t)
		const title = bestTitle(t.transcript.titles)
		const { sent } = t
		if (title !== undefined && (sent.title?.source !== title.source || sent.title.name !== title.name)) {
			const res = await postJson($, `/sessions/${encodeURIComponent(t.sessionId)}/telemetry`, { title })
			if (!res.ok) throw new Error(`answered ${res.status}`)
			sent.title = title
		}
		titleFailing = false
	} catch (error) {
		if (!titleFailing) $.ui.log(`switchboard: could not report the session's title: ${String(error)}`, { to: 'debug' })
		titleFailing = true
	} finally {
		t.isTitleSought = false
	}
}

// From the poller, which does not wait for it: a long transcript is read in several steps.
async function followTitle($: EngineInterface, now: number): Promise<void> {
	const t = await telemetryFor($)
	if (t.titleSoughtAt !== undefined && now - t.titleSoughtAt < TITLE_EVERY_MS) return
	t.titleSoughtAt = now
	void reportTitle($)
}

// Argument hints by command, as the engine last described each one. The command
// list carries none.
const hints = new Map<string, string>()
let hintsAsked = false

// The commands the phone offers in its reply box, sent when the list differs
// from the one the server last accepted; a refused or failed post is retried
// after the next turn. With no skill listing there is nothing to say, and an
// empty list would wipe a good one.
async function reportCommands($: EngineInterface): Promise<void> {
	try {
		const { sessionId, sent } = await telemetryFor($)
		const { context } = await $.session.usage({ breakdown: 'summary' })
		const skills = context.breakdown?.skills
		if (skills === undefined) return
		// The engine describes each command once and caches it, and may have done so
		// before this module loaded (a reload); listing after this describes them again.
		if (!hintsAsked) $.ui.invalidate('command.describe')
		hintsAsked = true
		const listed = await $.command.list()
		const body = { commands: offeredCommands(listed, skills.skillFrontmatter.map(s => s.name), hints) }
		const key = JSON.stringify(body)
		const now = await $.clock.now()
		if (sent.commands?.key === key && now - sent.commands.at < RESEND_MS) return
		const res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/commands`, body)
		if (!res.ok) throw new Error(`answered ${res.status}`)
		sent.commands = { key, at: now }
		// The server may have started the record afresh; tell it about the pick again too.
		sent.controlReported = false
		sent.agentsReported = undefined
	} catch (error) {
		$.ui.log(`switchboard: could not report the slash commands: ${String(error)}`, { to: 'debug' })
	}
}

// -- another session in this process ------------------------------------------------
// A /clear, a /branch and a /resume put the process under another session id and raise
// no session.start, so the server is told where the new session runs.

// Whether this process is a terminal REPL. A module variable: a /clear resets $.state.
let isRepl = false
// The session the engine ended last, until it is bound again. The process keeps its id
// for a moment longer.
let endedId: string | null = null

// After every session.load. A /rewind keeps the id, and so does a refused swap. A
// /resume of the running session keeps it too, but the engine ends the session first.
async function followSwap($: EngineInterface, from: string, e: SessionLoadInput): Promise<void> {
	const to = await $.session.id()
	if (to === endedId) endedId = null
	const isReopened = e.id === to && e.messages === undefined
	if (to === from && !isReopened) return
	await update($, startedId, () => to)
	// The handoff reports its own clear (reportSuccessor). No swap waits for the server.
	if (!isSwitching) void reportSeen($, to, e.id !== undefined)
}

// The title and the commands follow, as at a session's start. So does all that was
// reported meanwhile: until this answer the server may have had a resumed session as
// ended, and it ignores what an ended one reports.
async function reportSeen($: EngineInterface, sessionId: string, resumed: boolean): Promise<void> {
	try {
		const body = { cwd: await $.session.cwd(), interactive: isRepl, resumed }
		// A late report would open a session again that has ended since.
		const isLeft = async (): Promise<boolean> => isSwitching || endedId === sessionId || (await $.session.id()) !== sessionId
		if (!(await postReport($, 'the new session', `/sessions/${encodeURIComponent(sessionId)}/seen`, body, isLeft))) return
	} catch (error) {
		$.ui.log(`switchboard: could not report the new session: ${String(error)}`, { to: 'debug' })
		return
	}
	reportAfresh($, sessionId)
	void reportTitle($)
	void reportCommands($)
}

const REPORT_ATTEMPTS = 30
const REPORT_PAUSE_MS = 2000
// Refusals another try does not change: a wrong token, and a server that knows no
// such route or session.
const FINAL_REFUSALS = [401, 404]

// Posts what the server must not miss until it takes it, since a service restart takes
// some seconds. Says whether it did. Failures in a row make one line in the debug log.
async function postReport(
	$: EngineInterface,
	what: string,
	path: string,
	body: Record<string, unknown>,
	isOver = async (): Promise<boolean> => false,
	timeoutMs = FETCH_TIMEOUT_MS,
): Promise<boolean> {
	let failure = ''
	for (let attempt = 1; ; attempt += 1) {
		let status = 0
		try {
			const res = await postJson($, path, body, timeoutMs)
			if (res.ok) {
				if (failure !== '') $.ui.log(`switchboard: reported ${what} on try ${attempt}, after: ${failure}`, { to: 'debug' })
				return true
			}
			status = res.status
			failure = `answered ${status}`
		} catch (error) {
			failure = String(error)
		}
		const isLast = attempt === REPORT_ATTEMPTS || FINAL_REFUSALS.includes(status)
		if (!isLast) await $.clock.sleep(REPORT_PAUSE_MS)
		if (isLast || (await isOver())) {
			$.ui.log(`switchboard: could not report ${what} (try ${attempt}): ${failure}`, { to: 'debug' })
			return false
		}
	}
}

// -- the phone's model and effort pick ------------------------------------------
// Applied to each main-loop request at turn.step. The server repeats a request
// at every poll until a report names its id.

function controlReport(id: string | null, p: Pick | null): Record<string, unknown> {
	return { control: { id, model: p?.model ?? null, effort: p?.effort ?? null } }
}

async function pickFor($: EngineInterface, sessionId: string): Promise<Pick | null> {
	const p = await read($, pick)
	if (p === null || p.sessionId === sessionId) return p
	// The session was cleared or switched: its pick ends, even if it is resumed here later.
	await replacePick($, p, null)
	return null
}

// Writes over `p` alone: a newer pick can land while a hook awaits, and the
// server, which has its confirmation, would not send it again.
async function replacePick($: EngineInterface, p: Pick, to: Pick | null): Promise<void> {
	await update($, pick, now => (now?.lastId === p.lastId && now.sessionId === p.sessionId ? to : now))
}

// The pick to put on this session's requests. A model switched at the desk since
// it was made, by command or by picker, wins and clears it.
async function activePick($: EngineInterface, sessionId: string): Promise<Pick | null> {
	const p = await pickFor($, sessionId)
	if (!isActive(p)) return null
	if ((await $.session.model()) === p.base) return p
	await dropPick($, p)
	return null
}

async function dropPick($: EngineInterface, p: Pick): Promise<void> {
	await replacePick($, p, cleared(p))
	// Told by the next poll, which repeats it until the server answers.
	;(await telemetryFor($)).sent.controlReported = false
	await showModel($, null)
}

// Reports what the next request will run on, so the phone's chip follows a pick
// at once. With the session's own effort not seen yet, the next request tells.
async function showModel($: EngineInterface, p: Pick | null): Promise<void> {
	const t = await telemetryFor($)
	const effort = p?.effort ?? t.ownEffort
	if (effort !== undefined) noteModel($, t, p?.fullModel ?? p?.model ?? (await $.session.model()), effort)
}

async function takeControl($: EngineInterface, request: ControlRequest): Promise<void> {
	const sessionId = await $.session.id()
	const current = await pickFor($, sessionId)
	if (current?.lastId === request.id) {
		postTelemetry($, sessionId, controlReport(request.id, current))
		return
	}
	const p = newPick(sessionId, request, await $.session.model())
	await update($, pick, () => p)
	postTelemetry($, sessionId, controlReport(request.id, p))
	await showModel($, p)
}

// From the poller, since only a polling session can receive a pick.
async function reportControl($: EngineInterface): Promise<void> {
	const { sessionId, sent } = await telemetryFor($)
	if (sent.controlReported) return
	const res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/telemetry`, controlReport(null, await pickFor($, sessionId)))
	sent.controlReported = res.ok
}

async function yieldToDesk($: EngineInterface): Promise<void> {
	// The next request may not find the cache of the last one.
	idleSpell = null
	const p = await pickFor($, await $.session.id())
	if (isActive(p)) await dropPick($, p)
}

async function judgePick($: EngineInterface, reason: string, answeredBy: string | undefined): Promise<void> {
	const p = await pickFor($, await $.session.id())
	if (!isActive(p)) return
	const after = afterTurn(p, reason, answeredBy)
	if (after === 'failed') {
		await dropPick($, p)
		void tellJohn($, failedText(p))
	} else if (after !== p) {
		await replacePick($, p, after)
		await showModel($, after)
	}
}

// -- inbox -------------------------------------------------------------------
// The 2 s inbox poll and the delivery rules: idle, held items become a prompt;
// busy, they ride the next main-loop tool result, a typed prompt, or the
// turn-end prompt. A stop ends what the session is running.

// The poller's own bookkeeping. Module variables on purpose: a hot reload
// starts a fresh module, and the old module's timer is dropped with it.
let pollerStarted = false
let isPolling = false
let failures = 0
let resumeAt = 0
let lastAway = false

// Once per module load, whichever hook gets here first: two timers would
// double every poll and every delivery.
function startPoller($: EngineInterface): void {
	if (pollerStarted) return
	pollerStarted = true
	isPolling = false
	failures = 0
	resumeAt = 0
	$.clock.every(POLL_MS, () => {
		void tick($)
	})
}

async function tick($: EngineInterface): Promise<void> {
	if (isPolling || isSwitching) return
	const now = await $.clock.now()
	if (now < resumeAt) return
	isPolling = true
	try {
		const answer = await fetchInbox($, await $.session.id())
		failures = 0
		resumeAt = 0
		await absorb($, answer)
		await reportControl($)
		await reportAgents($)
		await deliverIfIdle($)
		await watchConnection($, answer, now)
		if (answer.keep_warm) await keepWarm($, now)
		await followTitle($, now)
		await reportWaiting($, now)
		await sendLastWords($)
	} catch (error) {
		failures += 1
		resumeAt = now + backoffMs(failures)
		$.ui.log(`switchboard: inbox poll failed (${failures} in a row): ${String(error)}`, { to: 'debug' })
	} finally {
		isPolling = false
	}
}

async function holdNotices($: EngineInterface, notices: readonly string[]): Promise<void> {
	if (isSwitching) arrivedMeanwhile.push(...notices)
	else if (notices.length > 0) await update($, held, list => [...list, ...notices])
}

async function absorb($: EngineInterface, answer: InboxAnswer): Promise<void> {
	lastAway = answer.away
	await holdNotices($, answer.notices)
	if (answer.stop) await stopSession($)
	if (answer.control !== null) await takeControl($, answer.control)
}

// True from a stop's abort to the end of the turn it aborted, so a command the
// abort sent to the background is ended, and one Esc sent there at the desk is not.
let stopping = false
// A stop that found a prompt submitted and its turn not started yet: for that turn.
let stopDue = false

// Not busy any more, so a stop still due has lost the turn it was for.
async function setIdle($: EngineInterface): Promise<void> {
	stopDue = false
	await update($, busy, () => false)
}

// A stop applies only to what runs now: one that finds nothing running is
// dropped, so it can never end work John starts later.
async function stopSession($: EngineInterface): Promise<void> {
	// A stopped session stays quiet until John writes to it.
	owed = null
	const isBusy = await read($, busy)
	const running = isBusy ? await read($, turnId) : null
	if (isBusy && running === null) stopDue = true
	await endWork($, running)
}

// Ends the turn, if one is given, and the session's subagents.
async function endWork($: EngineInterface, running: string | null): Promise<void> {
	const ids = await workingAgents($)
	let isEnded = false
	// Before the abort: the aborted command's result and the agents' wake-ups can
	// arrive while this still awaits.
	await update($, stoppedAgents, list => [...list, ...ids])
	if (running !== null) {
		stopping = true
		try {
			await $.turn.abort({ turnId: running })
			isEnded = true
		} catch (error) {
			stopping = false
			$.ui.log(`switchboard: stop from phone did not apply: ${String(error)}`, { to: 'debug' })
		}
	}
	for (const id of ids) await endTask($, id)
	const stillWorking = ids.length === 0 ? [] : (await workingAgents($)).filter(id => ids.includes(id))
	// Their own reports are real ones, so they must still reach the agent.
	await update($, stoppedAgents, list => list.filter(id => !stillWorking.includes(id)))
	if (stillWorking.length > 0) void tellJohn($, unstoppedText(stillWorking.length))
	if (!isEnded && stillWorking.length === ids.length) return
	await leaveStopNote($)
	$.ui.log('Stopped from phone')
}

// The engine's own list, so it holds across a reload and a /clear. A workflow's
// agents are not on it, and a teammate waiting for a message is not working.
async function workingAgents($: EngineInterface): Promise<string[]> {
	try {
		return (await $.agent.list()).filter(agent => agent.status === 'running').map(agent => agent.id)
	} catch (error) {
		$.ui.log(`switchboard: could not list the session's agents: ${String(error)}`, { to: 'debug' })
		return []
	}
}

async function endTask($: EngineInterface, id: string): Promise<void> {
	try {
		const ended = await $.tool.call({ tool: 'TaskStop', task_id: id })
		if (ended.isError || ended.deny !== undefined) $.ui.log(`switchboard: could not stop task ${id}: ${ended.deny ?? JSON.stringify(ended.result)}`, { to: 'debug' })
	} catch (error) {
		$.ui.log(`switchboard: could not stop task ${id}: ${String(error)}`, { to: 'debug' })
	}
}

// From the poller, since only a polling session can receive a stop.
async function reportAgents($: EngineInterface): Promise<void> {
	const { sessionId, sent } = await telemetryFor($)
	const count = (await workingAgents($)).length
	const canHandOff = canClear
	if (sent.agentsReported === count && sent.canClearReported === canHandOff) return
	// What the phone may offer for this session: Stop, and Hand off.
	const res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/telemetry`, { background_agents: count, can_hand_off: canHandOff })
	if (!res.ok) return
	sent.agentsReported = count
	sent.canClearReported = canHandOff
}

// Whether the main loop's ExitPlanMode call is in flight, its approval dialog with it.
let isPlanOpen = false
let isStateUnread = false

async function sessionState($: EngineInterface): Promise<SessionState | undefined> {
	let state: SessionState | undefined
	let reason = 'the engine gave none'
	try {
		state = (await $.session.info()).state
	} catch (error) {
		reason = String(error)
	}
	if (state === undefined && !isStateUnread) $.ui.log(`switchboard: could not read the session's state: ${reason}`, { to: 'debug' })
	isStateUnread = state === undefined
	return state
}

// From the poller, last: a post that times out must hold up neither the delivery of
// phone messages nor the next poll. Read at each poll, with no hook on the state's
// changes, so a dialog that closes at once rarely shows.
async function reportWaiting($: EngineInterface, now: number): Promise<void> {
	const { sessionId, sent } = await telemetryFor($)
	const word = waitingWord(await sessionState($), isPlanOpen)
	const last = sent.waiting
	if (last !== undefined && last.word === word && (word === null || now - last.at < WAIT_REPEAT_MS)) return
	try {
		const res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/telemetry`, { waiting_for: word })
		if (res.ok) {
			sent.waiting = { word, at: now }
			telemetryFailing = false
		}
	} catch (error) {
		if (!telemetryFailing) $.ui.log(`switchboard: telemetry post failed: ${String(error)}`, { to: 'debug' })
		telemetryFailing = true
	}
}

async function leaveStopNote($: EngineInterface): Promise<void> {
	const sessionId = await $.session.id()
	await update($, stopNote, () => sessionId)
}

// The note for this session's next prompt, if a stop left one. A /clear drops it.
async function takeStopNote($: EngineInterface): Promise<string[]> {
	const sessionId = await $.session.id()
	let due: string | null = null
	await update($, stopNote, now => {
		due = now
		return null
	})
	return due === sessionId ? [STOP_NOTE] : []
}

// Words of John's reached the agent since its last turn ended.
let hasHisWords = false

// He may be waiting for an answer to them, and should hear it if the turn they went into dies.
function noteHisWords(): void {
	hasHisWords = true
	isFailureTold = false
}

async function takeHeld($: EngineInterface): Promise<string[]> {
	let taken: string[] = []
	await update($, held, list => {
		taken = list
		return []
	})
	if (taken.length > 0) noteHisWords()
	return taken
}

async function deliverIfIdle($: EngineInterface): Promise<void> {
	if (isSwitching || (await read($, busy))) return
	if ((await read($, held)).length === 0) return
	// At the desk John's half-typed prompt wins; the items ride on it when sent.
	if (!lastAway && (await $.prompt.read()).text.trim() !== '') return
	const items = await takeHeld($)
	if (items.length === 0) return
	await submitPrompt($, [...items, ...(lastAway ? [AWAY_NOTE] : [])].join('\n\n'), items)
}

// Starts the agent's next turn with `text`, which carries the held `items`. Busy
// first, so the next tick cannot submit the same session twice; a refused
// submit puts the items back for the next poll. Says whether the prompt went in.
async function submitPrompt($: EngineInterface, text: string, items: readonly string[]): Promise<boolean> {
	await update($, busy, () => true)
	const note = await takeStopNote($)
	try {
		const submitted = await $.prompt.submit({ text: [...note, text].join('\n\n') })
		if ('drop' in submitted) {
			await setIdle($)
			$.ui.log('switchboard: a hook dropped the phone-message prompt', { to: 'debug' })
			return false
		}
		return true
	} catch (error) {
		await update($, held, list => [...items, ...list])
		if (note.length > 0) await leaveStopNote($)
		await setIdle($)
		$.ui.log(`switchboard: could not submit a phone message: ${String(error)}`, { to: 'debug' })
		return false
	}
}

// -- the MCP connection -----------------------------------------------------------
// The engine retries a dropped server for some 15 s and then leaves it failed, though
// one call to it dials it again. Without the connection the agent has none of
// switchboard's tools, so AWAY_NOTE would ask the impossible of it. Module
// variables on purpose: an outage outlasts a /clear.

let isRedialling = false
let nextRedialAt = 0
// A turn that ended in away mode and whose agent has yet to be told how to end one: the
// poller does it, once the session is idle and has the tools to ask with.
let owed: { sessionId: string; endedAt: number; hasHisWords: boolean } | null = null
// John has been told of this outage.
let isOutageTold = false
let nextNoticeAt = 0

async function readLink($: EngineInterface): Promise<LinkState> {
	try {
		const link = linkState((await $.state.get({ plugin: 'engine', key: 'servers' })).value)
		if (link === 'connected') isOutageTold = false
		return link
	} catch (error) {
		$.ui.log(`switchboard: could not read the MCP servers' state: ${String(error)}`, { to: 'debug' })
		return 'unknown'
	}
}

// After a poll the server answered, so a redial has something to reach.
async function watchConnection($: EngineInterface, answer: InboxAnswer, now: number): Promise<void> {
	// Looked at before the state, which a redial that ends meanwhile has outdated.
	const wasDialling = isRedialling
	const link = await readLink($)
	const isDialling = (link === 'failed' && redial($, now)) || wasDialling
	await settleOwed($, answer, link, now, isDialling)
}

// Not awaited, since a dial can be slow. Says whether it began one.
function redial($: EngineInterface, now: number): boolean {
	if (isRedialling || now < nextRedialAt) return false
	isRedialling = true
	void dial($)
	return true
}

// Any call dials a failed server; the server refuses this one without doing anything.
// The pause counts from its end, so that slow dials leave polls without one, which
// can tell John.
async function dial($: EngineInterface): Promise<void> {
	try {
		await $.mcp.call(SERVER_NAME, 'lookup_conversation_ids', {})
	} catch (error) {
		$.ui.log(`switchboard: redial failed: ${String(error)}`, { to: 'debug' })
	} finally {
		nextRedialAt = (await $.clock.now()) + REDIAL_MS
		isRedialling = false
	}
}

async function settleOwed($: EngineInterface, answer: InboxAnswer, link: LinkState, now: number, isDialling: boolean): Promise<void> {
	const due = owed
	if (due === null) return
	// As at the turn's end.
	if (!answer.away || isHandedBack(answer, due.hasHisWords) || (await $.session.id()) !== due.sessionId) {
		owed = null
		return
	}
	// Submitted, and its turn not started yet: that turn's start cancels it.
	if (await read($, busy)) return
	if (canAsk(link)) {
		if (now < due.endedAt + NOTE_AFTER_MS) return
		owed = null
		await submitPrompt($, AWAY_NOTE, [])
		return
	}
	// In an outage John knows of, the check stays owed until the tools are back. A
	// redial under way may be about to bring them: after an outage of the whole
	// server, the first poll is already past the wait.
	if (isOutageTold || isDialling || now < Math.max(due.endedAt + OWED_MS, nextNoticeAt)) return
	if ((await tellOutage($, link)) && owed === due) owed = null
}

// Says whether the server took the notice.
async function tellOutage($: EngineInterface, link: DownState): Promise<boolean> {
	isOutageTold = await tellJohn($, mcpDownNotice(link))
	if (!isOutageTold) nextNoticeAt = (await $.clock.now()) + NOTICE_RETRY_MS
	return isOutageTold
}

// -- the prompt cache --------------------------------------------------------------
// A large session that sits idle is kept in the prompt cache for a while, so that John's
// next message reads the conversation instead of writing it again (keep-warm.ts). The
// server says whether it may: it knows the account's usage. Module variables on purpose: a
// reload does not know what the last request ran on, so it waits for the next turn.

// What the session's last main-loop request ran on; null for one on a phone pick, which a
// fork does not follow.
let requestModel: string | null = null
// Only between turns: a fork of a running turn tries to go on with its work.
let idleSpell: IdleSpell | null = null
let isPinging = false

function endSpell(spell: IdleSpell): void {
	if (idleSpell === spell) idleSpell = null
}

// From the poller, so only a session that John can reach is kept warm.
async function keepWarm($: EngineInterface, now: number): Promise<void> {
	const spell = idleSpell
	if (spell === null || isPinging || now < spell.lookAt) return
	try {
		const sessionId = await $.session.id()
		// On another model the ping, and the next message, would miss the cache.
		if (sessionId !== spell.sessionId || (await $.session.model()) !== spell.model || isActive(await pickFor($, sessionId))) return endSpell(spell)
		const plan = pingPlan((await $.session.usage()).promptCache, now)
		if (plan === 'over') return endSpell(spell)
		if ('lookAt' in plan) spell.lookAt = plan.lookAt
		// Not awaited: a reply can take longer than a poll. A turn may have begun meanwhile.
		else if (idleSpell === spell) void ping($, spell, plan.tokens)
	} catch (error) {
		coolDown($, spell, error)
	}
}

// Caught here, since a failed poll would hold up John's messages.
function coolDown($: EngineInterface, spell: IdleSpell, error: unknown): void {
	endSpell(spell)
	$.ui.log(`switchboard: could not keep the prompt cache warm: ${String(error)}`, { to: 'debug' })
}

async function ping($: EngineInterface, spell: IdleSpell, tokens: number): Promise<void> {
	isPinging = true
	spell.pings += 1
	const nth = spell.pings
	try {
		const done = pingOutcome(await $.model.fork({ prompt: PING_TEXT }))
		if (done.outcome !== 'warm' || nth === MAX_PINGS) endSpell(spell)
		// A tool it tried marked the session active, and no turn follows to clear that.
		if (done.outcome === 'empty-reply' && !(await read($, busy))) postStatus($, { session_id: spell.sessionId, cwd: await $.session.cwd(), event: 'Stop', state: 'clear' })
		await postReport($, 'a cache ping', `/sessions/${encodeURIComponent(spell.sessionId)}/telemetry`, { cache_ping: { nth, tokens, ...done } })
	} catch (error) {
		coolDown($, spell, error)
	} finally {
		isPinging = false
	}
}

// -- handoff -------------------------------------------------------------------
// John hands a session off from his phone: the agent ends with the hand_off tool,
// and once its turn is over the mod clears the session, which goes on under a new
// id, links that id to the same conversation, and submits the fresh session's
// first prompt. Module variables on purpose: a clear resets every $.state value.

// Whether this process is a terminal, the one place a clear was verified.
let canClear = false
// An accepted hand_off whose turn has not ended yet.
let handoff: Handoff | null = null
// From the end of that turn to the fresh session's first prompt. Nothing is polled
// or delivered meanwhile, so no phone message starts a turn ahead of that prompt.
let isSwitching = false
// Phone messages that still arrived meanwhile, kept out of $.state, which the clear resets.
let arrivedMeanwhile: string[] = []
// Prompts the old session still answered after its summary was written.
let lateTurns: string[] = []

async function switchOver($: EngineInterface, h: Handoff): Promise<void> {
	const from = await $.session.id()
	let isCleared = false
	let unlinked: string | null = null
	let messages: string[] = []
	try {
		// A poll under way may hold a message or a stop: let it land first.
		for (let waited = 0; isPolling && waited < 40; waited += 1) await $.clock.sleep(50)
		if (await isStoppedMeanwhile($, from)) {
			await endWork($, null)
			await leaveStopNote($)
			await backOut($, from, HANDOFF_CANCELLED)
			return
		}
		messages = await takeHeld($)
		await $.command.run({ command: 'clear' })
		const to = await $.session.id()
		if (to === from) throw new Error('the session was not cleared')
		isCleared = true
		await update($, busy, () => true)
		const isLinked = await reportSuccessor($, from, to)
		if (!isLinked) unlinked = to
		messages = [...messages, ...arrivedMeanwhile.splice(0)]
		if (!(await submitPrompt($, successorPrompt(h, { isAway: lastAway, isLinked, messages, lateTurns }), []))) throw new Error('its first prompt was refused')
	} catch (error) {
		arrivedMeanwhile.unshift(...messages)
		await backOut($, from, handoffFailedText(h, error instanceof Error ? error.message : String(error), isCleared))
	} finally {
		isSwitching = false
		if (unlinked !== null) void reportSeen($, unlinked, false)
		lateTurns = []
		await holdNotices($, arrivedMeanwhile.splice(0))
	}
}

// The last look at the inbox before the clear: a Stop pressed since the last poll,
// and the messages the fresh session should start with.
async function isStoppedMeanwhile($: EngineInterface, sessionId: string): Promise<boolean> {
	try {
		const answer = await fetchInbox($, sessionId)
		lastAway = answer.away
		await holdNotices($, answer.notices)
		if (answer.stop) return true
	} catch (error) {
		$.ui.log(`switchboard: handing off without a last look at the inbox: ${String(error)}`, { to: 'debug' })
	}
	return stopDue
}

async function backOut($: EngineInterface, sessionId: string, message: string): Promise<void> {
	postTelemetry($, sessionId, { handoff_cancelled: true })
	await setIdle($)
	await tellJohn($, message)
}

// False when the server has no conversation for the old session, or never answered.
function reportSuccessor($: EngineInterface, from: string, to: string): Promise<boolean> {
	return postReport($, 'the handoff', `/sessions/${encodeURIComponent(to)}/succeed`, { from })
}

async function withHeldContext($: EngineInterface, ran: ToolCallResult): Promise<ToolCallResult> {
	if ('deny' in ran && ran.deny !== undefined) return ran
	const items = await takeHeld($)
	if (items.length === 0) return ran
	return { ...ran, context: [...(ran.context ?? []), ...items] }
}

// -- approvals -------------------------------------------------------------------
// A permission dialog runs the plugin's PermissionRequest command hook
// (scripts/permission-request.sh), which the server holds until John answers on
// the phone. The dialog also answers at the terminal, and Claude Code does not
// stop the hook then, so the mod reports each decided call whose dialog the
// engine's own check predicted, and the server releases the hook. The org's
// security plugin skips a user mod's telemetry.log hook (2.1.328), so the
// tool_decision record is out of reach: an allowed call is seen at tool.run,
// which fires only once a call is allowed, and a refused one by its never
// getting there.

// Calls between tool.call and their result, by tool_use_id. A module variable:
// a hot reload drops it, and the server's turn-end backstop releases a
// main-loop approval it held, not a subagent's.
const inflight = new Map<string, InFlight>()

// Fire-and-forget like the status posts: if this report is lost, the turn-end
// backstop releases a main-loop hook, and a subagent's waits for session end.
function postSettled($: EngineInterface, sessionId: string, body: SettledBody): void {
	postJson($, `/sessions/${encodeURIComponent(sessionId)}/approvals/settled`, body).catch(error =>
		$.ui.log(`switchboard: approval report failed: ${String(error)}`, { to: 'debug' }),
	)
}

// Reports a decided call once its check has answered, if it predicted a dialog.
// The check runs beside the call, so a call with no dialog is never slowed by it.
// The post goes from a timer: a No at a dialog interrupts the turn, which aborts
// every $ call the tool.call hook makes after it (2.1.328), the report included.
function reportDecided($: EngineInterface, sessionId: string, toolUseId: string, call: InFlight): void {
	const body = settledBody(toolUseId, call)
	void call.asks.then(asks => {
		if (asks) $.clock.after(0, () => postSettled($, sessionId, body))
	})
}

// -- AskUserQuestion from the phone --------------------------------------------
// In away mode each question goes to John's phone, one after another, and his
// replies come back as the tool's answers. Each is a request the server holds until
// he replies. The server keeps the question when the request drops or it restarts,
// so asking again under the same id goes on with it. Over HTTP, not MCP: Claude Code
// moves the mod's MCP calls to the background after two minutes too.

type HeldQuestion = { id: string; question: string; suggestions: string[]; cwd: string }

// What the bridge reads of the hook's `next`; `budget` is fresh on each access.
type AskingHook = { readonly signal: AbortSignal; readonly budget: NextBudget }

// John's reply, or why the wait for it ended at `until` or before. Throws when the
// turn is interrupted, and on an answer that asking again would not change.
async function holdQuestion($: EngineInterface, sessionId: string, q: HeldQuestion, hook: AskingHook, until: number): Promise<{ reply: string } | { why: string }> {
	for (;;) {
		const sentAt = await $.clock.now()
		const holdMs = Math.min(HOLD_MS, until - sentAt)
		let res: HttpResponse | null = null
		let failure = 'it answered 503'
		try {
			res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/questions`, q, holdMs)
		} catch (error) {
			if (hook.signal.aborted) throw error
			failure = String(error)
		}
		if (res?.ok) return { reply: heldReply(res.text) }
		if (res !== null && res.status !== 503) throw new Error(`the server answered ${res.status}`)
		const lastedMs = (await $.clock.now()) - sentAt
		const pauseMs = retryPauseMs(lastedMs, () => hook.budget)
		if (pauseMs === null) return { why: serverGone(failure) }
		if (pauseMs > 0) await $.clock.sleep(pauseMs, { signal: hook.signal })
		if (until - (await $.clock.now()) < MIN_HOLD_MS) return { why: res === null && ranItsTime(lastedMs, holdMs) ? STILL_OPEN : serverGone(failure) }
	}
}

async function withdrawQuestion($: EngineInterface, sessionId: string, id: string): Promise<void> {
	try {
		const res = await postJson($, `/sessions/${encodeURIComponent(sessionId)}/questions/withdraw`, { id })
		if (!res.ok) throw new Error(`answered ${res.status}`)
	} catch (error) {
		$.ui.log(`switchboard: could not withdraw a question from John's phone: ${String(error)}`, { to: 'debug' })
	}
}

// Exported for its tests, which set the budget. `callId` tells this call's questions
// from any other's; `startedAt` is when the hook began to wait on `$` calls. A question
// it stops waiting for stays open on the server: it counts as the session's live ask,
// so the turn ends quietly, and the late answer comes as a phone message.
export async function askFromPhone(
	$: EngineInterface,
	questions: readonly AskQuestion[],
	callId: string,
	hook: AskingHook,
	startedAt: number,
): Promise<ToolCallResult> {
	const sessionId = await $.session.id()
	const cwd = await $.session.cwd()
	// As for an ask_human call: the session shows as waiting for John.
	postStatus($, { session_id: sessionId, cwd, event: 'PreToolUse', state: 'clear' })
	const until = startedAt + HOOK_LIMIT_MS
	const answers: Record<string, string> = {}
	for (const [index, q] of questions.entries()) {
		const held = { id: `${callId}-${index}`, question: phoneQuestion(q, index, questions.length), suggestions: q.options.map(option => option.label), cwd }
		let outcome: { reply: string } | { why: string }
		try {
			if (index > 0 && until - (await $.clock.now()) < MIN_HOLD_MS) return { deny: outOfTimeDeny(questions, index, answers) }
			outcome = await holdQuestion($, sessionId, held, hook, until)
		} catch (error) {
			if (!hook.signal.aborted) return { deny: `Could not reach John's phone through switchboard: ${error instanceof Error ? error.message : String(error)}` }
			// From a timer: an aborted turn aborts every `$` call this hook makes after it.
			$.clock.after(0, () => void withdrawQuestion($, sessionId, held.id))
			return { deny: 'The turn was interrupted while the question was on John\'s phone.' }
		}
		if ('why' in outcome) return { deny: heldDeny(questions, index, outcome.why, answers) }
		if (isTerminal(outcome.reply)) return { deny: `John's phone did not answer this question: ${outcome.reply}` }
		answers[q.question] = outcome.reply
	}
	return { result: { questions, answers } }
}

// Reads the inbox from inside a turn's tool call. A stop then runs from a timer: it
// aborts the turn the caller's hook runs in, and that hook's `$` calls with it.
async function readInboxInTurn($: EngineInterface): Promise<InboxAnswer> {
	const answer = await fetchInbox($, await $.session.id())
	if (answer.stop) $.clock.after(0, () => void stopSession($))
	await absorb($, { ...answer, stop: false })
	return answer
}

// undefined: run the dialog in the terminal as usual (at the desk, or away
// mode unreadable).
async function answerIfAway(
	$: EngineInterface,
	questions: readonly AskQuestion[],
	toolUseId: string | undefined,
	hook: AskingHook,
): Promise<ToolCallResult | undefined> {
	const startedAt = await $.clock.now()
	let away: boolean
	try {
		away = (await readInboxInTurn($)).away
	} catch (error) {
		$.ui.log(`switchboard: could not read away mode, so AskUserQuestion runs in the terminal: ${String(error)}`, { to: 'debug' })
		return undefined
	}
	if (!away) return undefined
	const waiting = await takeHeld($)
	if (waiting.length > 0) return { deny: overtakenText(waiting) }
	return askFromPhone($, questions, toolUseId ?? crypto.randomUUID(), hook, startedAt)
}

// -- send_document_human from WSL ----------------------------------------------
// The server cannot open a WSL session's files, so the session reads the file
// and the call carries its bytes; the server checks the name and size and
// uploads them. Answers the fields to add to the call, or a refusal.

// The folders a document may come from, links followed: the nearest one at or
// above the cwd that holds a .git (else the cwd), and the listed scratch folders.
async function documentFolders($: EngineInterface, cwd: string): Promise<string[]> {
	const root = (await $.fs.stat(cwd, { resolve: true })).realPath
	if (root === undefined) throw new Error(`${cwd} has no real path`)
	let repo = root
	for (const folder of selfAndParents(root)) {
		const isRepo = await $.fs.stat(absolutePosix(folder, '.git')).then(() => true, () => false)
		if (!isRepo) continue
		repo = folder
		break
	}
	const folders = [repo]
	for (const listed of documentRoots(await $.env.get('SWITCHBOARD_DOCUMENT_ROOTS'))) {
		const real = await $.fs.stat(listed, { resolve: true }).then(stat => stat.realPath, () => undefined)
		if (real === undefined) $.ui.log(`switchboard: scratch folder ${listed} not found, so nothing is sent from it`, { to: 'debug' })
		else folders.push(real)
	}
	return folders
}

async function documentFromSession($: EngineInterface, path: string, cwd: string): Promise<{ deny: string } | { fields: Record<string, string> }> {
	const target = absolutePosix(cwd, path)
	const root = absolutePosix(cwd, '.')
	const folders = await documentFolders($, root)
	let stat: FsStat
	try {
		stat = await $.fs.stat(target, { resolve: true })
	} catch {
		// Only a path inside the allowed folders learns that nothing is there.
		return { deny: [root, ...folders].some(folder => isInside(folder, target)) ? notFoundText(path) : outsideText(path) }
	}
	const real = stat.realPath
	if (real === undefined) return { deny: notFoundText(path) }
	// Judged where links lead, each side resolved the same way.
	if (!folders.some(folder => isInside(folder, real))) return { deny: outsideText(path) }
	if (stat.kind !== 'file') return { deny: notFileText(path) }
	if (stat.size > MAX_DOCUMENT_BYTES) return { deny: tooLargeText(stat.size) }
	let base64 = ''
	for (const range of readRanges(stat.size)) base64 += (await $.fs.read(real, { as: 'bytes', ...range })).base64
	return { fields: { content_base64: base64, content_path: real } }
}

// -- turn end ------------------------------------------------------------------
// The org's security plugin bypasses a user mod's classic.* hooks, so instead of
// blocking a stop this runs after the turn. The agent's next turn, if it gets one,
// comes from $.prompt.submit (never awaited here: it starts only after this hook returns).

type EndedTurn = { said: string; isTold: boolean; hasHisWords: boolean }

async function checkTurnEnd($: EngineInterface, turn: EndedTurn): Promise<void> {
	let answer: InboxAnswer | null = null
	try {
		answer = await fetchInbox($, await $.session.id())
		lastAway = answer.away
		await holdNotices($, answer.notices)
	} catch (error) {
		$.ui.log(`switchboard: turn-end check could not reach the server: ${String(error)}`, { to: 'debug' })
	}
	// John pressed Stop as the turn was ending: this request took it, or a poll did meanwhile.
	if (answer?.stop || stopDue) {
		await endWork($, null)
		await leaveStopNote($)
		await setIdle($)
		return
	}
	// A live blocking ask is the agent's handback (the harness backgrounds
	// ask_human calls past ~120s), so it ends the turn quietly.
	const isOver = answer === null ? !lastAway : !answer.away || isHandedBack(answer, turn.isTold || turn.hasHisWords)
	if (!isOver && (await endAwayTurn($, turn))) return
	await setIdle($)
	void deliverIfIdle($)
}

// An away-mode turn that ended without a live question. Says whether the agent's next
// turn starts.
async function endAwayTurn($: EngineInterface, turn: EndedTurn): Promise<boolean> {
	const items = await takeHeld($)
	const isAgentWorking = items.length === 0 && (await workingAgents($)).length > 0
	const plan = turnEndPlan({ held: items, isAgentWorking, ...turn, isPolling: pollerStarted })
	if ('submit' in plan) {
		void submitPrompt($, plan.submit, items)
		return true
	}
	if ('tell' in plan) void postNotice($, 'the closing words', plan.tell, plan.replies)
	if ('owe' in plan) await oweNote($, turn.hasHisWords)
	return false
}

// For the poller to settle.
async function oweNote($: EngineInterface, isHeDueAnAnswer: boolean): Promise<void> {
	const due = { sessionId: await $.session.id(), endedAt: await $.clock.now(), hasHisWords: isHeDueAnAnswer }
	// A poll may have taken a stop since the check began.
	if (!stopDue) owed = due
}

// A message for John that nothing repeats if it is lost: tried again while the service
// restarts, and not when the server took it and refused it. The id tells the server a
// second try from a second message, since a first one whose answer is late may have arrived.
async function postNotice($: EngineInterface, what: string, message: string, suggestions: readonly string[] = []): Promise<void> {
	const path = `/sessions/${encodeURIComponent(await $.session.id())}/notify`
	const body = { id: crypto.randomUUID(), message, cwd: await $.session.cwd(), format: 'markdown', ...(suggestions.length > 0 && { suggestions }) }
	await postReport($, what, path, body, undefined, NOTIFY_TIMEOUT_MS)
}

// John has heard that turns are failing, and nothing has worked or been said since.
let isFailureTold = false

// A turn that died tells nobody else, and what John had just said to it was not acted on.
async function tellFailure($: EngineInterface, refusal: Refusal): Promise<void> {
	if (!lastAway || !pollerStarted || isFailureTold) return
	isFailureTold = true
	void postNotice($, 'a turn that died', failureText(await whyDied($, refusal)))
}

type Refusal = { explanation: string | null } | undefined

async function whyDied($: EngineInterface, refusal: Refusal): Promise<string> {
	return refusal === undefined ? errorText($) : `it was refused. ${refusal.explanation ?? ''}`
}

// What the session last said, until the server has it or refuses it for good.
let unsentWords: { sessionId: string; words: LastWords } | null = null
let isSendingWords = false

async function noteLastWords($: EngineInterface, e: { reason: string; answer: string; refusal?: Refusal }, isTold: boolean): Promise<void> {
	const [sessionId, at] = [await $.session.id(), await $.clock.now()]
	const hasDied = e.reason !== 'answer' && e.reason !== 'aborted'
	const words = lastWordsReport(e.reason, e.answer, hasDied ? await whyDied($, e.reason === 'refusal' ? e.refusal : undefined) : '', at, isTold)
	if (words === null) return
	unsentWords = { sessionId, words }
	await sendLastWords($)
}

// At the turn's end, and with each answered poll until it has arrived.
async function sendLastWords($: EngineInterface): Promise<void> {
	const due = unsentWords
	if (due === null || isSendingWords) return
	isSendingWords = true
	try {
		const res = await postJson($, `/sessions/${encodeURIComponent(due.sessionId)}/last_words`, due.words)
		const isSettled = res.ok || res.status === 400 || FINAL_REFUSALS.includes(res.status)
		// A newer text may have come in meanwhile.
		if (isSettled && unsentWords === due) unsentWords = null
	} catch (error) {
		$.ui.log(`switchboard: could not report what the session said: ${String(error)}`, { to: 'debug' })
	} finally {
		isSendingWords = false
	}
}

// The engine writes an API error into the transcript as the agent's words, and gives
// turn.complete none.
async function errorText($: EngineInterface): Promise<string> {
	try {
		const rows = await $.session.messages({ last: 1 })
		const row = 'deny' in rows ? undefined : rows.at(-1)
		return row?.role === 'assistant' ? row.text : ''
	} catch (error) {
		$.ui.log(`switchboard: could not read why the turn died: ${String(error)}`, { to: 'debug' })
		return ''
	}
}

// Over HTTP, not MCP: a notice must get through when the MCP connection is what broke.
// Says whether the server took it.
async function tellJohn($: EngineInterface, message: string): Promise<boolean> {
	try {
		const path = `/sessions/${encodeURIComponent(await $.session.id())}/notify`
		const res = await postJson($, path, { message, cwd: await $.session.cwd() }, NOTIFY_TIMEOUT_MS)
		if (!res.ok) throw new Error(`answered ${res.status}`)
		const refusal = noticeRefusal(res.text)
		if (refusal !== null) $.ui.log(`switchboard: could not notify John: ${refusal}`, { to: 'debug' })
		return refusal === null
	} catch (error) {
		$.ui.log(`switchboard: could not notify John: ${String(error)}`, { to: 'debug' })
		return false
	}
}

// -- wiring ------------------------------------------------------------------

export const register: Register = on => {
	// session.start, not classic.SessionStart (which would carry `source`): the
	// org's security plugin bypasses a user mod's classic.* hooks. /clear raises
	// no session.start; session.load tells of it. A terminal polls from the start
	// and the desktop app's session once the app attaches; a -p run has neither
	// and never polls, since a notice popped into a run about to exit would be
	// lost. session.start also fires after a hot reload, when session.attach does
	// not, so a surface already attached starts the poller here too.
	on('session.start', async ($, e, next) => {
		try {
			// True only for the terminal REPL, the one surface where a
			// permission dialog was verified to draw at once and race the PermissionRequest
			// hook; a -p or SDK run, a desktop or VS Code session reports false.
			isRepl = e.isInteractive && e.surface === 'terminal'
			// The two surfaces where the clear was seen to work, with the app following it.
			canClear = isRepl || (await $.session.surfaces()).includes('desktop')
			// The event cannot tell a reload from a new process; $.state can, since it
			// survives a reload and a new process starts without it. The server keeps
			// a reloaded session's revive window open.
			const sessionId = await $.session.id()
			const reload = (await read($, startedId)) === sessionId
			if (!reload) await update($, startedId, () => sessionId)
			const res = await postJson($, '/session_start', { session_id: sessionId, cwd: e.cwd, interactive: isRepl, reload })
			if (res.ok && !reload) (await telemetryFor($)).sent.root = e.cwd
		} catch (error) {
			$.ui.log(`switchboard: session start post failed: ${String(error)}`, { to: 'debug' })
		}
		// A resumed session's transcript may already hold its title.
		void reportTitle($)
		void reportCommands($)
		if (e.isInteractive || (await $.session.surfaces()).length > 0) startPoller($)
		return next(e)
	})

	on('session.load', async ($, e, next) => {
		const from = await $.session.id()
		const loaded = await next(e)
		await followSwap($, from, e)
		return loaded
	}).catch(($, e, next) => {
		$.ui.log(`switchboard: could not follow a session swap: ${next.error.message ?? next.error.kind}`, { to: 'debug' })
		return next(e)
	})

	// The desktop app attaches as a surface after its session starts.
	on('session.attach', async ($, e, next) => {
		if (e.surface === 'desktop') canClear = true
		startPoller($)
		return next(e)
	})

	// A prompt John types while items are held carries them as context.
	on('prompt.submit', async ($, e, next) => {
		// An agent the stop ended would wake the session John just stopped.
		const task = e.origin.kind === 'task-notification' ? wakeUpTaskId(e.text) : null
		if (task !== null && (await read($, stoppedAgents)).includes(task)) {
			await update($, stoppedAgents, list => list.filter(id => id !== task))
			// Its last tool call marked the session active, and no turn follows to clear that.
			if (!(await read($, busy))) postStatus($, { session_id: await $.session.id(), cwd: await $.session.cwd(), event: 'Stop', state: 'clear' })
			return { drop: 'John stopped this agent' }
		}
		if (isSwitching && !isOwnSubmit(e.origin)) lateTurns.push(e.text)
		if (carriesHisAnswer(e.text)) noteHisWords()
		else if (e.origin.kind === 'composer') isFailureTold = false
		const items = [...(await takeStopNote($)), ...(await takeHeld($))]
		return items.length === 0 ? next(e) : next({ ...e, context: [...(e.context ?? []), ...items] })
	})

	on('tool.call', async ($, e, next) => {
		const { tool, tool_use_id: toolUseId, agentId, ...input } = e
		const sessionId = await $.session.id()
		const cwd = await $.session.cwd()
		// The mod's own calls (a stop's TaskStop, a redial) come through here too.
		// Their results go back to the mod, never the model, so they
		// take no held messages.
		const own = isOwnCall(next.origin)
		const reports = reportsStatus(tool, next.origin, (await read($, turnId)) !== null, agentId !== undefined)
		if (reports) postStatus($, { session_id: sessionId, cwd, event: 'PreToolUse', ...preToolState(tool, input as Record<string, unknown>) })
		let call = SWITCHBOARD_TOOL.test(tool) ? ({ ...e, cli_session_id: sessionId, cwd } as typeof e) : e
		let answered = e.tool === 'AskUserQuestion' ? await answerIfAway($, e.questions, toolUseId, next) : undefined
		if (agentId === undefined && !own && isBlockingAsk(tool, input as Record<string, unknown>)) {
			// Held messages ride a tool result, and this one comes only when John replies.
			await readInboxInTurn($).catch((error: unknown) => $.ui.log(`switchboard: asking without a look at the inbox: ${String(error)}`, { to: 'debug' }))
			const waiting = lastAway ? await takeHeld($) : []
			if (waiting.length > 0) answered = { result: overtakenText(waiting) }
		}
		const docPath = (input as Record<string, unknown>).path
		if (tool === SEND_DOCUMENT_TOOL && typeof docPath === 'string' && readsInSession(await $.env.get('WSL_DISTRO_NAME'), cwd)) {
			// A hook that throws is skipped whole, and the call would go out without its session id.
			const doc = await documentFromSession($, docPath, cwd).catch((error: unknown) => ({ deny: unreadableText(docPath, error) }))
			if ('deny' in doc) answered = doc
			else call = { ...call, ...doc.fields } as typeof e
		}
		let ran = answered
		if (ran === undefined) {
			let tracked: InFlight | undefined
			if (toolUseId !== undefined && REPORTED_TOOL.test(tool)) {
				const record = inFlightCall(call as unknown as Readonly<Record<string, unknown>>)
				const asks = $.tool.check({ tool, input: record.input }).then(predictsDialog, () => false)
				tracked = { ...record, asks, ran: false }
				inflight.set(toolUseId, tracked)
			}
			const isPlan = tool === 'ExitPlanMode' && agentId === undefined
			if (isPlan) isPlanOpen = true
			try {
				ran = await next(call)
			} finally {
				if (isPlan) isPlanOpen = false
				if (toolUseId !== undefined && tracked !== undefined) {
					inflight.delete(toolUseId)
					// Allowed calls were reported at tool.run; this one never got there.
					if (!tracked.ran) reportDecided($, sessionId, toolUseId, tracked)
				}
			}
		}
		// From a timer: an aborted turn aborts every `$` call this hook makes after it.
		const aborted = stopping && agentId === undefined ? abortedTaskId(ran) : null
		if (aborted !== null) $.clock.after(0, () => void endTask($, aborted))
		if (tool === HAND_OFF_TOOL && agentId === undefined && !own) handoff = acceptedHandoff(input as Record<string, unknown>, ran)
		if (agentId === undefined && !own && askedJohn(tool, input as Record<string, unknown>, ran)) noteHisWords()
		if (reports) postStatus($, { session_id: sessionId, cwd, event: 'PostToolUse', state: 'thinking' })
		// Main loop only: a subagent must never receive John's message. Nor an aborted
		// turn, whose results no model reads, nor one about to be cleared: it waits for
		// the next prompt.
		return agentId === undefined && !own && !stopping && !next.signal.aborted && handoff === null ? withHeldContext($, ran) : ran
	})

	// It fires for a subagent's run too, which is not the turn the session is
	// running and does not make the session busy.
	on('turn.start', async ($, e, next) => {
		if (e.agentId === undefined) {
			owed = null
			idleSpell = null
			await update($, busy, () => true)
			await update($, turnId, () => e.turnId)
			// From the turn's own text, in the engine's wrapping: another prompt may have
			// started ahead of the mod's.
			await update($, told, () => e.text.includes(AWAY_NOTE))
			if (stopDue) $.clock.after(0, () => void stopSession($))
			stopDue = false
			void reportRoot($)
		}
		postStatus($, { session_id: await $.session.id(), cwd: await $.session.cwd(), event: 'UserPromptSubmit', state: 'thinking' })
		return next(e)
	})

	// Main loop only. Busy stays set until the turn-end check decides, so a poll
	// cannot submit alongside it. An interrupted, refused or failed turn gets no
	// check (the Python Stop hook did not fire for those either); the poller
	// delivers anything held once it sees the session idle.
	on('turn.complete', async ($, e, next) => {
		if (e.agentId !== undefined) return next(e)
		stopping = false
		idleSpell = requestModel === null ? null : { sessionId: await $.session.id(), model: requestModel, pings: 0, lookAt: 0 }
		await update($, turnId, () => null)
		// For this turn alone, however it ends.
		const ended = { said: e.answer, isTold: await read($, told), hasHisWords }
		hasHisWords = false
		await judgePick($, e.reason, e.usage?.model)
		postStatus($, { session_id: await $.session.id(), cwd: await $.session.cwd(), event: 'Stop', state: 'clear' })
		// Claude Code writes the AI title after the first turn, and a -p run never polls.
		void reportTitle($)
		void reportCommands($)
		const due = handoff
		handoff = null
		if (due !== null && e.reason !== 'aborted') {
			// From a timer: the engine refuses a command run inside a hook the turn waits on.
			isSwitching = true
			$.clock.after(0, () => void switchOver($, due))
			return next(e)
		}
		// A turn that slipped in ahead of the clear: the switch goes on.
		if (isSwitching) return next(e)
		if (due !== null) {
			postTelemetry($, await $.session.id(), { handoff_cancelled: true })
			void tellJohn($, HANDOFF_CANCELLED)
		}
		if (pollerStarted) void noteLastWords($, e, ended.isTold)
		if (e.reason === 'answer') {
			isFailureTold = false
			await checkTurnEnd($, ended)
		} else {
			if (e.reason !== 'aborted') await tellFailure($, e.reason === 'refusal' ? e.refusal : undefined)
			await setIdle($)
		}
		return next(e)
	})

	// Awaited inside session.end's short bound: unlike a classic SessionEnd
	// hook, this POST lands before the process exits. The silence sweep is the
	// backstop for one that does not.
	on('session.end', async ($, e, next) => {
		endedId = e.sessionId
		try {
			await postJson($, '/session_end', { session_id: e.sessionId, reason: e.reason })
		} catch (error) {
			$.ui.log(`switchboard: session end post failed: ${String(error)}`, { to: 'debug' })
		}
		return next(e)
	})

	// After each main-thread turn, and when a rate-limit window moves a point.
	// It can fire before session.start; the server creates the record. The rate
	// limits go only when a model request has run since they last went: the
	// server takes every report carrying them as confirming the quota reading.
	on('session.measure', async ($, e, next) => {
		const t = await telemetryFor($)
		const report = measureReport(e, t.freshLimits)
		if ('rate_limits' in report) t.freshLimits = false
		if ('context' in report) t.sent.context = report.context
		postTelemetry($, t.sessionId, report)
		return next(e)
	})

	// Every chunk streams through untouched; only a phone pick changes the request
	// going down, and never a subagent's. Any step, a
	// subagent's included, means a fresh API response is coming, so the next
	// measurement's rate limits are current. Only the main thread's model and
	// effort are reported, since a subagent may run on another model.
	on('turn.step', async function* ($, e, next) {
		const t = await telemetryFor($)
		t.freshLimits = true
		if (e.agentId !== undefined) return yield* next(e)
		t.ownEffort = effortLevel(e.effort)
		let p = await activePick($, t.sessionId)
		// The engine is retrying on its fallback model: sending the pick again would undo that.
		if (p?.model != null && p.stepModel !== null && e.model !== p.stepModel) p = null
		noteModel($, t, p?.fullModel ?? p?.model ?? e.model, p?.effort ?? t.ownEffort)
		requestModel = p === null ? e.model : null
		if (p === null) return yield* next(e)
		if (p.stepModel === null) await replacePick($, p, { ...p, stepModel: e.model })
		return yield* next({ ...e, model: p.model ?? e.model, effort: p.effort ?? e.effort })
	})

	on('command.describe', async ($, e, next) => {
		const described = await next(e)
		if (described.argumentHint) hints.set(e.command, described.argumentHint)
		else hints.delete(e.command)
		return described
	})

	// A /rename has written its custom-title row by the time its command returns.
	on('command.run', { command: 'rename' }, async ($, e, next) => {
		const ran = await next(e)
		void reportTitle($)
		return ran
	})

	// The desk wins over the phone's pick. The engine does not say whether a picker
	// was cancelled or chose what the session already had, so running either command
	// is enough.
	on('command.run', { command: 'effort' }, async ($, e, next) => {
		const ran = await next(e)
		await yieldToDesk($)
		return ran
	})

	on('command.run', { command: 'model' }, async ($, e, next) => {
		const ran = await next(e)
		await yieldToDesk($)
		return ran
	})

	// Fires only once a call is allowed, by whoever answered its dialog. The
	// matcher leaves out the tools the server never holds. A hook here does not keep
	// a long MCP call in the foreground: one still moved to the background at 120 s
	// under a tool.run hook matching every tool (seen on 2.1.328).
	on('tool.run', { tool: REPORTED_TOOL }, async ($, e, next) => {
		const toolUseId = e.tool_use_id
		const tracked = toolUseId === undefined ? undefined : inflight.get(toolUseId)
		if (toolUseId !== undefined && tracked !== undefined && !tracked.ran) {
			tracked.ran = true
			reportDecided($, await $.session.id(), toolUseId, tracked)
		}
		return next(e)
	})
}
