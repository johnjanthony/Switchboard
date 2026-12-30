// The respond rounds the phone shows: which ones, read whole from cerebro's store, and each as the phone draws it. What a
// press grants, whether it can be made, and what is said of a round's state are cerebro's answers, passed on.

import {
	TOP_COMMENT, isOffer, pastLabel, phaseWords, postedAs, prDetails, pressUnder, prStop, reasoningTitle, resetLine, rowLocation, rowSaid, threadFacts, ticketLine, titleParts,
} from './round-words.js'

const TRIAGE = 'triage-store-tool/triage_store_tool.py'
// The environment the bridge runs in, as cerebro names it.
const HERE = 'WIN'
const HOUR_MS = 3_600_000
const SENT_KEPT_MS = 7 * 24 * HOUR_MS
const RESOLVED_KEPT_MS = 24 * HOUR_MS
// The press each phase waits for.
const PRESS_OF = { 'triage-ready': 'approve', 'replies-ready': 'send', sent: 'resolve' }

/**
 * What the session of round `r` (whole or as listed) was not told of, from `untold`, by key; null when it was told of all.
 * It counts only in the phase it was made in: a round that moved on has a session on it. One with no phase yet counts in any.
 */
export function untoldOf(untold, r) {
	const u = untold?.[r.key]
	return u !== undefined && u.round === r.round && (u.phase == null || u.phase === r.phase) ? u : null
}

const folderName = path => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

/**
 * The rounds the phone gets, of the newest of each key: one that is not over, a sent one of the last week while a pull
 * request of it is open (`myWork`, null while unread), and one resolved in the last day, so its end can be read.
 */
export function wantedRounds(rules, rounds, myWork, nowMs) {
	const open = r => myWork === null || myWork.some(p => rules.roundKeyOf(p, myWork, new Set([r.key])) === r.key || (p.tickets ?? []).includes(r.key))
	return (rounds ?? []).filter(r => {
		if ('error' in r) return false
		const age = nowMs - Date.parse(r.updated_at)
		if (r.phase === 'sent') return age <= SENT_KEPT_MS && open(r)
		if (r.phase === 'resolved') return age <= RESOLVED_KEPT_MS
		return !rules.isOver(r.phase)
	})
}

// The phases a session works in of its own accord. In every other open one its next move is a press: one still to come, or
// one already made that is on its way to it.
const AT_WORK = new Set(['requested', 'triaging', 'fixing'])

/**
 * The sessions whose round goes on with a press of the person's, from the rounds as read whole (`{ round }` or `{ error }`
 * by key): they may end a turn without asking anything, since the round is their question.
 */
export function heldSessions(rules, whole) {
	const waits = r => {
		if (r.owner == null || r.handoff != null) return false
		if (r.phase === 'sent') return r.report?.resolve?.offered === true
		return !rules.isOver(r.phase) && (!AT_WORK.has(r.phase) || r.view.open_questions.length > 0)
	}
	return [...new Set(Object.values(whole).filter(a => a.round !== undefined && waits(a.round)).map(a => a.round.owner.session_id))]
}

/** Reads whole rounds, each again only when it changed. `run(tool, args)` answers `{ json }` or `{ error }`. */
export function createRoundReader(run, now = Date.now) {
	let held = {}
	/** `{ [key]: { round } | { error } }` for the rounds listed. */
	async function read(listed) {
		const next = {}
		await Promise.all(listed.map(async l => {
			const before = held[l.key]
			if (before !== undefined && before.stamp === `${l.round} ${l.updated_at}` && before.settled) {
				next[l.key] = before
				return
			}
			const startedAt = now()
			const answer = await run(TRIAGE, ['show', l.key, '--format', 'json'])
			if (answer.error !== undefined) {
				next[l.key] = { answer: { error: answer.error }, settled: false }
				return
			}
			const { round, updated_at } = answer.json
			// The store stamps whole seconds, so a write just after this read could carry the same one.
			next[l.key] = { answer: { round: answer.json }, stamp: `${round} ${updated_at}`, settled: startedAt - Date.parse(updated_at) >= 2000 }
		}))
		held = next
		return Object.fromEntries(Object.entries(next).map(([key, h]) => [key, h.answer]))
	}
	return { read }
}

/**
 * The session `target` names, as the phone shows it, and whether a cerebro session is open there to pass a press on.
 * `running` is null when none is: nobody there can tell. `live`: the session as listed running, null when it is not.
 */
export function sessionShown(rules, target, relay, seen, nowMs) {
	if (target === null) return { session: null, live: null, receiver: true }
	const receiver = relay !== null && rules.beatFresh(relay.beats, target.env, nowMs, seen)
	const there = rules.liveThere(relay, null, nowMs, seen)[target.env] ?? null
	const live = there?.find(s => s.sessionId === target.sessionId) ?? null
	return { session: { env: target.env, name: live?.name ?? folderName(target.cwd ?? ''), running: receiver && there !== null ? live !== null : null }, live, receiver }
}

/**
 * The addresses a posted round holds, made here and nowhere else: its ticket's, and each row's comment's among the pull
 * requests the lists hold (`c.listedPrs`). Null for one that has none, and without the page's functions (`page`).
 */
const addresses = (rules, page, c) => ({
	ticket: key => (page === null || rules.isPrKey(key) ? null : page.ticketUrl(key)),
	comment: row => (page === null ? null : page.roundCommentUrl(row, c.listedPrs ?? [])),
})

/** Where a row's comment is, and its address `url`. One whose place the round does not say can still be opened. */
function drawLocation(page, row, url) {
	if (page === null) return null
	const text = rowLocation(row) ?? (url === null ? null : 'Open the comment')
	return text === null ? null : { text, url }
}

function drawRow(rules, page, r, row, url) {
	const seen = r.view.rows.find(v => v.id === row.id)
	const noteOf = id => r.notes.find(n => n.query === id)?.text ?? null
	return {
		id: row.id, rev: row.rev, pr: row.pr, ask: row.ask, reviewer: row.reviewer ?? null, comment: row.comment ?? null,
		reasoning: row.reasoning ?? null, plan: row.plan ?? null, verdict: row.verdict, effective: seen?.effective ?? row.verdict,
		overruled: seen?.overruled === true, ruling_stale: seen?.ruling_stale === true, needs_verdict: seen?.needs_verdict === true, rulable: rules.verdictLive(r, row), gone: row.gone === true,
		defer: row.defer == null ? null : { ticket: row.defer.ticket ?? null, project: row.defer.project },
		queries: r.queries.filter(q => q.row === row.id).map(q => ({ id: q.id, text: q.text, note: noteOf(q.id) })),
		notes: r.notes.filter(n => n.row === row.id && n.query == null).map(n => n.text),
		said: rowSaid(r, row, seen, page), kind: row.task == null ? 'comment' : 'task', location: drawLocation(page, row, url), reasoning_title: reasoningTitle(row.verdict),
	}
}

function drawReply(page, r, t, led) {
	return {
		id: t.id, rev: t.rev, pr: t.pr, rows: t.rows ?? [], reply: t.reply, edit: t.edit?.text ?? null, edit_stale: r.view.threads?.find(v => v.id === t.id)?.edit_stale === true,
		whose: postedAs(r, t.id).whose, facts: threadFacts(t, page), led,
	}
}

function drawTopComment(r) {
	const posted = postedAs(r, TOP_COMMENT)
	return posted === null ? null : { id: TOP_COMMENT, pr: r.batch.top_comment.pr, ...posted }
}

// A folder and what parts it from the next. A name may hold a space only where the path is known to go on: after a drive or
// a `\\host`, unless what stands before the space reads as a file's name (`a.json is ...`), and within quotes.
const FOLDERS = String.raw`(?:[^\\/:*?"'<>|\s]+[\\/]+)+`
const SPACED_FOLDERS = String.raw`(?:(?![^\\/]*\.\w+\s)[^\\/:*?"'<>|\r\n]+[\\/]+)+`
// Two of a server's own addresses, which its errors name: no folder of this machine starts at the root with these.
const ROOT = String.raw`(?:~\/|\/+(?!projects\/|rest\/))`
const PATHS = new RegExp([
	String.raw`(\b(?!file:)[A-Za-z][\w+.-]+:\/\/[^\s"'<>]*)`, // a web address, which is kept whole
	String.raw`(?:\b[A-Za-z]:[\\/]+|\\{2,})${SPACED_FOLDERS}`,
	String.raw`(?<=["'])${ROOT}${SPACED_FOLDERS}`,
	String.raw`(?<![\w./\\~-])${ROOT}${FOLDERS}`,
].join('|'), 'g')

/** What a tool or the relay said, without where on this machine a file is: each path cut to its file name. */
export const withoutPaths = text => text.replace(PATHS, (_path, address) => address ?? '')

const drawSummary = r => (r.summary?.trim() ? r.summary : null)
const drawReport = r => (r.report == null ? null : { text: r.report.text, why_not: r.report.resolve?.offered === false ? r.report.resolve.why_not ?? [] : [] })

/**
 * What round `r` holds, the one shown or an earlier one: its pull requests, rows and replies, and what goes out with them.
 * `page`: the triage page's own functions; with null, what needs them is left out or drawn as the store has it.
 */
function drawHeld(rules, page, r, c) {
	const address = addresses(rules, page, c)
	const threads = r.batch?.threads ?? []
	// Without the page's code, a reply that names a row of the round counts as led to.
	const led = page === null ? new Set(threads.filter(t => r.rows.some(row => t.rows?.includes(row.id))).map(t => t.id))
		: new Set(r.rows.map(row => page.threadFor(r, row.id)?.id))
	// As on the page: what goes out with the replies shows while it waits, goes out or has gone, and not on a round that
	// failed or went on without it. A row's own reply shows with the row whatever the phase.
	const isOut = r.phase === 'replies-ready' || r.phase === 'sending' || rules.isOver(r.phase)
	const batch = isOut ? r.batch : null
	return {
		prs: r.prs.map(p => {
			const stop = prStop(r, p.pr)
			return {
				pr: p.pr, title: p.title ?? null, source: p.source_branch ?? null, target: p.target_branch ?? null, hold: p.hold === true,
				hold_struck: p.hold_struck === true, stop: stop?.text ?? null, stop_warn: stop?.warn === true, details: prDetails(r, p.pr), ahead: p.ahead ?? [],
			}
		}),
		rows: r.rows.map(row => drawRow(rules, page, r, row, address.comment(row))),
		replies: threads.filter(t => isOut || led.has(t.id)).map(t => drawReply(page, r, t, led.has(t.id))),
		resets: (batch?.resets ?? []).map(x => ({
			id: x.id, pr: x.pr, reviewer: x.reviewer, reason: x.reason ?? null, struck: x.struck === true, line: resetLine(x, page),
		})),
		tickets: (batch?.tickets ?? []).map(x => ({
			id: x.id, action: x.action, project: x.project ?? null, summary: x.summary ?? null, key: x.key ?? null, line: ticketLine(r, x, page),
		})),
		top_comment: isOut ? drawTopComment(r) : null,
	}
}

/** What stands around the round shown: its ticket's address, and the pull requests on its key (`c.keyPrs`) it does not hold. */
function drawAround(rules, page, r, c) {
	const own = new Set([...r.prs, ...r.rows].map(x => x.pr))
	const also = page === null ? [] : (c.keyPrs ?? []).filter(pr => !own.has(pr)).map(pr => page.prName(pr))
	return { ticket_url: addresses(rules, page, c).ticket(r.key), also }
}

/** The address of `key`'s ticket for a round that cannot be drawn; null when that cannot be told either. */
function ticketAlone(rules, c, key) {
	try {
		return addresses(rules, c.roundRules ?? null, c).ticket(key)
	} catch {
		return null
	}
}

const NOTHING_HELD = { prs: [], rows: [], replies: [], resets: [], tickets: [], top_comment: null }

/**
 * An earlier round of the key, only to be read: `past`, whole or as `{ round, error }`. What it cannot be drawn for is its
 * own `problem`, never one of the round it is drawn under. `c`: as for drawRound.
 */
export function drawPast(rules, roundRules, past, c) {
	let label = `Round ${past.round}`
	const none = why => ({ round: past.round, label, presses: null, summary: null, problem: why, ...NOTHING_HELD, report: null })
	if ('error' in past) return none(`It could not be read: ${withoutPaths(past.error)}`)
	try {
		label = pastLabel(roundRules, past)
		const presses = rules.pressLine(past)
		const problem = Array.isArray(past.view?.rows) ? rules.rowProblem(past) : 'This round came with no view, so its rows cannot be drawn.'
		if (problem !== null) return { ...none(problem), presses }
		const held = drawHeld(rules, roundRules ?? null, past, c)
		const rows = held.rows.map(row => ({ ...row, rulable: false }))
		return { round: past.round, label, presses, summary: drawSummary(past), problem, ...held, rows, report: drawReport(past) }
	} catch (err) {
		return none(`It could not be drawn: ${err.message}`)
	}
}

/** The earlier rounds, newest first; null until they were asked for under this round (`c.earlier`). */
function drawEarlier(rules, r, c) {
	if (c.earlier?.round !== r.round) return null
	return [...c.earlier.rounds].sort((a, b) => b.round - a.round).map(x => drawPast(rules, c.roundRules, x, c))
}

// The page asks more of an offer than is checked here: an approval of each latest commit, no comment unanswered, and the same
// pull requests as were offered. A merge cannot be undone, so an offer has no press on the phone, and says so.
const OFFER_LINE = { text: 'This is an offer to resolve with no triage behind it: resolve it at your desk.', warn: false, dim: false, cut: false }

/**
 * The one press the round's phase waits for, as the store words and pins it; a resolve only once its merge check passed, and
 * none on an offer.
 */
function drawPress(rules, r, merges, respondOn) {
	const which = PRESS_OF[r.phase]
	if (which === undefined) return null
	if (which === 'resolve' && isOffer(r)) return null
	if (which === 'resolve' && (r.view.labels.resolve == null || merges[rules.resolveKey(r.key, r.round, r.report_rev)]?.ok !== true)) return null
	const { ok, why } = r.view.can_press[which]
	return { which, label: r.view.labels[which] ?? null, ok, why: why ?? null, pins: r.view.pins[which], covers_send: which === 'approve' && respondOn, under: pressUnder(r, which, respondOn) }
}

/**
 * What round `r` is judged by: the session working it (`target`, `session`, `receiver` and `live` as sessionShown gives
 * them), the press relayed for it (`req`), its handoff, and whether it stalled. `c`: `listed`, `relay`, `seen`, `nowMs` and
 * `woken`, as for drawRound.
 */
export function judgeRound(rules, r, c) {
	const { listed, relay, seen, nowMs } = c
	const woken = c.woken?.[r.key] ?? null
	const target = rules.targetOf(r, null) ?? woken
	const held = rules.relayOf(relay, r.key, HERE)
	const running = rules.liveThere(relay, null, nowMs, seen)[HERE] ?? null
	return {
		target, ...sessionShown(rules, target, relay, seen, nowMs), req: held !== null && held.round === r.round ? held : null,
		handoff: rules.handoffShown(r, listed), stall: rules.stallOf(listed, running, nowMs, HERE, woken, rules.liveThere(relay, HERE, nowMs, seen)),
	}
}

/**
 * The ways out of round `r`, by the page's own rule (`page`, its functions) from what judgeRound found (`s`). The one judge
 * for what the phone is offered and for what a press on it is taken as, so that the two cannot disagree. `c`: as judgeRound's,
 * with `untold`.
 */
export const wayOf = (page, r, c, s) => page.wayOut({
	round: r, handoff: s.handoff, unwoken: untoldOf(c.untold, r)?.what ?? null, stall: s.stall, relay: s.req, ...page.ownerIs(s.live), nowMs: c.nowMs,
})

/** A state line for what went wrong here. */
const trouble = text => ({ text: withoutPaths(text), warn: true, dim: false, cut: false })

/**
 * What the round shown holds (drawHeld) and what stands around it (drawAround), guarded apart from its state (drawState),
 * so that neither costs it the other. When a call into the page's functions throws it is all drawn plain, and `problems`
 * holds the line that says why; without them it is drawn plain too, which the state's own line says.
 */
function drawContent(rules, r, c) {
	const page = c.roundRules ?? null
	const drawn = by => ({ ...drawHeld(rules, by, r, c), ...drawAround(rules, by, r, c) })
	try {
		return { content: drawn(page), problems: [] }
	} catch (err) {
		// What threw may have nothing to do with the page's functions: then this throws too, and the round cannot be drawn.
		return { content: drawn(null), problems: [trouble(`Some of this round could not be drawn: ${err.message}`)] }
	}
}

/**
 * What the triage page says of round `r` and offers on it: `way`, `next` and `lines` as the phone gets them, `approve`,
 * whether the page draws that press, and `shown`, the relayed press's line (`relayed(way)`). These are the page's own
 * functions, bundled apart from the rest (`c.roundRules`): without them, or when one throws, the line says why and nothing
 * is offered. `s`: what judgeRound found, with `relayed` and the round's `line` in the list.
 */
function drawState(rules, r, c, s) {
	const page = c.roundRules
	try {
		if (page == null) throw new Error(c.roundError ?? 'its code is not loaded')
		const way = wayOf(page, r, c, s)
		const shown = s.relayed(way)
		const { row, prs, atWork, triage } = s.line ?? {}
		const next = s.line === null ? null : page.nextShown(row, prs, c.listed, c.nowMs, atWork)
		const offersResolve = r.phase === 'sent' && r.report?.resolve?.offered === true
		const where = s.target === null ? null : page.envName(s.target.env)
		const neverReported = s.target !== null && c.relay !== null && c.relay.beats[s.target.env] == null
		const lines = page.stateLines({
			key: r.key, round: r, error: null, move: row?.move ?? null, canGo: s.target !== null, coversSend: c.respondOn, way, handoff: s.handoff,
			unjudged: neverReported ? { read: 'unheard', where } : null,
			// The page names the session's folder by its whole path, which stays on this machine.
			owner: s.live === null ? null : { ...s.live, cwd: folderName(s.live.cwd ?? '') }, ownerWhere: where,
			// A check still missing here is one nobody is making: those that can be made were awaited before the draw.
			relay: shown, resolvable: offersResolve ? c.merges[rules.resolveKey(r.key, r.round, r.report_rev)] ?? null : null, next,
		})
		return {
			way: { retry: way.retry !== null, drop: way.drop, end_handoff: way.endHandoff }, approve: way.approve, shown,
			next: next === null || next === 'starting' ? next : { busy: next.busy, triage: triage ?? null },
			lines: lines.map(l => ({ text: l.text, warn: l.warn === true, dim: l.dim === true, cut: l.canCut === true })),
		}
	} catch (err) {
		return { way: null, approve: true, shown: s.relayed(null), next: null, lines: [trouble(`The round's state could not be read: ${err.message}`)] }
	}
}

/**
 * One round for the phone, from `answer` (`{ round }` or `{ error }`). `c`: `listed`, its line in the store's list;
 * `relay` and `seen`, the relay listing and its beats as first seen; `merges`, the merge checks by resolve key;
 * `respondOn`, whether an approval sends the replies too; `woken`, the session the bridge last woke for each key; `untold`,
 * what a session could not be told of, by key; `roundRules`, the triage page's own functions, or null with why
 * (`roundError`); `line`, what the lists hold of the round's key (`{ row, prs, atWork, triage }`), null while they are not
 * read; `listedPrs`, the pull requests they hold that have an address, `{ project, repo, id, url }`; `keyPrs`, yours on the
 * round's key; `earlier`, the key's earlier rounds once asked for (`{ round, rounds }`, the round they were read under).
 */
export function drawRound(rules, answer, c) {
	const { listed, relay, seen, nowMs } = c
	const r = answer.round ?? null
	const problem = answer.error === undefined ? rules.rowProblem(r) : withoutPaths(answer.error)
	const phase = r?.phase ?? listed.phase
	const head = {
		v: 2, key: listed.key, round: r?.round ?? listed.round, rev: r?.rev ?? 0, phase, phase_words: phaseWords(c.roundRules, phase),
		updated_at: r?.updated_at ?? listed.updated_at, problem,
	}
	if (problem !== null) {
		return {
			...head, title: [], lines: [], way: null, next: null, ticket_url: ticketAlone(rules, c, listed.key), also: [], earlier_count: 0, earlier: null, summary: null, pushes: [], questions: [], ...NOTHING_HELD, report: null,
			press: null, presses: null, relay: null, session: null, receiver: true,
		}
	}
	const judged = judgeRound(rules, r, c)
	const { target, session, receiver, req } = judged
	const fresh = req !== null && rules.beatFresh(relay.beats, req.env, nowMs, seen)
	// It leaves the words that point at a Retry out of the line while none is offered, as none is with the ways out unknown.
	const relayed = way => {
		const said = rules.relayShown(req, fresh, r, way ?? { retry: null })
		return said === null ? null : { ...said, line: withoutPaths(said.line) }
	}
	// The list goes by the listing, read before the round was: its line says nothing of a round that has moved on since.
	const line = c.line != null && listed.round === r.round && listed.phase === r.phase ? c.line : null
	const { way, approve, shown, next, lines } = drawState(rules, r, c, { ...judged, relayed, line })
	const { content, problems } = drawContent(rules, r, c)
	// Nothing on a round that is over takes the yes a press waits on.
	const yes = shown === null || rules.isOver(r.phase) ? null : shown.yes
	const press = drawPress(rules, r, c.merges, c.respondOn)
	const offer = isOffer(r) && r.report?.resolve?.offered === true ? [OFFER_LINE] : []
	return {
		...head, title: titleParts(c.roundRules, r, line?.row?.move ?? null), lines: [...lines, ...offer, ...problems], way, next,
		earlier_count: Array.isArray(r.view.earlier) ? r.view.earlier.length : 0, earlier: drawEarlier(rules, r, c), summary: drawSummary(r),
		pushes: r.pushes.map(p => p.branch),
		questions: r.questions.map(q => ({ id: q.id, row: q.row ?? null, text: q.text, recommendation: q.recommendation ?? null, answer: q.answer ?? null })),
		...content, report: drawReport(r),
		press: press?.which === 'approve' && !approve ? null : press, presses: rules.pressLine(r),
		relay: shown === null ? null : { id: req.id ?? null, line: shown.line, yes, no: yes !== null, warn: shown.warn },
		session: session === null ? null : { id: target.sessionId, ...session }, receiver,
	}
}
