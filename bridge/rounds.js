// The respond rounds the phone shows: which ones, read whole from cerebro's store, and each as the phone draws it. What a
// press grants, whether it can be made, and what is said of a round's state are cerebro's answers, passed on.

import { phaseWords, pressUnder, titleParts } from './round-words.js'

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

function drawRow(rules, r, row) {
	const seen = r.view.rows.find(v => v.id === row.id)
	const noteOf = id => r.notes.find(n => n.query === id)?.text ?? null
	return {
		id: row.id, rev: row.rev, pr: row.pr, ask: row.ask, reviewer: row.reviewer ?? null, comment: row.comment ?? null,
		reasoning: row.reasoning ?? null, plan: row.plan ?? null, verdict: row.verdict, effective: seen?.effective ?? row.verdict,
		overruled: seen?.overruled === true, ruling_stale: seen?.ruling_stale === true, needs_verdict: seen?.needs_verdict === true, rulable: rules.verdictLive(r, row), gone: row.gone === true,
		defer: row.defer == null ? null : { ticket: row.defer.ticket ?? null, project: row.defer.project },
		queries: r.queries.filter(q => q.row === row.id).map(q => ({ id: q.id, text: q.text, note: noteOf(q.id) })),
		notes: r.notes.filter(n => n.row === row.id && n.query == null).map(n => n.text),
	}
}

function drawReply(r, t) {
	return {
		id: t.id, rev: t.rev, pr: t.pr, rows: t.rows ?? [], reply: t.reply, edit: t.edit?.text ?? null,
		edit_stale: r.view.threads.find(v => v.id === t.id)?.edit_stale === true,
		tasks: (t.tasks ?? []).map(({ task, action }) => ({ task, action })), commits: (t.commits ?? []).map(({ sha, subject }) => ({ sha, subject })),
		tests: t.tests ?? null,
	}
}

/**
 * The top-level comment as it posts: the person's edit while the store's view calls it current, else the session's words.
 * A store that keeps no edit of it has neither `edit` nor a view of it.
 */
function drawTopComment(r) {
	const top = r.batch?.top_comment ?? null
	if (top === null) return null
	const seen = r.view.top_comment
	const current = top.edit != null && seen?.edited === true && seen.edit_stale === false
	return { pr: top.pr, text: current ? top.edit.text : top.text }
}

/** The one press the round's phase waits for, as the store words and pins it; a resolve only once its merge check passed. */
function drawPress(rules, r, merges, respondOn) {
	const which = PRESS_OF[r.phase]
	if (which === undefined) return null
	if (which === 'resolve' && (r.view.labels.resolve == null || merges[rules.resolveKey(r.key, r.round, r.report_rev)]?.ok !== true)) return null
	const { ok, why } = r.view.can_press[which]
	return { which, label: r.view.labels[which] ?? null, ok, why: why ?? null, pins: r.view.pins[which], covers_send: which === 'approve' && respondOn, under: pressUnder(r, which, respondOn) }
}

/**
 * What the triage page says of round `r` and offers on it: `way`, `next` and `lines` as the phone gets them, `approve`,
 * whether the page draws that press, and `shown`, the relayed press's line (`relayed(way)`). These are the page's own
 * functions, bundled apart from the rest (`c.roundRules`): without them, or when one throws, the line says why and nothing
 * is offered. `s`: what drawRound found of the round's handoff, stall, relayed press and session, and its line in the list.
 */
function drawState(rules, r, c, s) {
	const page = c.roundRules
	try {
		if (page == null) throw new Error(c.roundError ?? 'its code is not loaded')
		const way = page.wayOut({
			round: r, handoff: s.handoff, unwoken: untoldOf(c.untold, r)?.what ?? null, stall: s.stall, relay: s.req, ...page.ownerIs(s.live), nowMs: c.nowMs,
		})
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
		const lines = [{ text: `The round's state could not be read: ${err.message}`, warn: true, dim: false, cut: false }]
		return { way: null, approve: true, shown: s.relayed(null), next: null, lines }
	}
}

/**
 * One round for the phone, from `answer` (`{ round }` or `{ error }`). `c`: `listed`, its line in the store's list;
 * `relay` and `seen`, the relay listing and its beats as first seen; `merges`, the merge checks by resolve key;
 * `respondOn`, whether an approval sends the replies too; `woken`, the session the bridge last woke for each key; `untold`,
 * what a session could not be told of, by key; `roundRules`, the triage page's own functions, or null with why
 * (`roundError`); `line`, what the lists hold of the round's key (`{ row, prs, atWork, triage }`), null while they are not
 * read; `listedPrs`, every pull request they hold, `{ project, repo, id, url }`.
 */
export function drawRound(rules, answer, c) {
	const { listed, relay, seen, nowMs } = c
	const r = answer.round ?? null
	const problem = answer.error ?? rules.rowProblem(r)
	const phase = r?.phase ?? listed.phase
	const head = {
		v: 2, key: listed.key, round: r?.round ?? listed.round, rev: r?.rev ?? 0, phase, phase_words: phaseWords(c.roundRules, phase),
		updated_at: r?.updated_at ?? listed.updated_at, problem,
	}
	if (problem !== null) {
		return {
			...head, title: [], lines: [], way: null, next: null, summary: null, prs: [], pushes: [], questions: [], rows: [], replies: [], resets: [], tickets: [], top_comment: null, report: null,
			press: null, presses: null, relay: null, session: null, receiver: true,
		}
	}
	const target = rules.targetOf(r, null) ?? c.woken[r.key] ?? null
	const { session, live, receiver } = sessionShown(rules, target, relay, seen, nowMs)
	const held = rules.relayOf(relay, r.key, HERE)
	const req = held !== null && held.round === r.round ? held : null
	const handoff = rules.handoffShown(r, listed)
	const there = rules.liveThere(relay, null, nowMs, seen)
	const stall = rules.stallOf(listed, there[HERE] ?? null, nowMs, HERE, c.woken[r.key] ?? null, rules.liveThere(relay, HERE, nowMs, seen))
	const fresh = req !== null && rules.beatFresh(relay.beats, req.env, nowMs, seen)
	// It leaves the words that point at a Retry out of the line while none is offered, as none is with the ways out unknown.
	const relayed = way => rules.relayShown(req, fresh, r, way ?? { retry: null })
	// The list goes by the listing, read before the round was: its line says nothing of a round that has moved on since.
	const line = c.line != null && listed.round === r.round && listed.phase === r.phase ? c.line : null
	const { way, approve, shown, next, lines } = drawState(rules, r, c, { handoff, stall, req, live, target, relayed, line })
	// Nothing on a round that is over takes the yes a press waits on.
	const yes = shown === null || rules.isOver(r.phase) ? null : shown.yes
	const press = drawPress(rules, r, c.merges, c.respondOn)
	return {
		...head, title: titleParts(c.roundRules, r, line?.row?.move ?? null), lines, way, next, summary: r.summary?.trim() ? r.summary : null,
		prs: r.prs.map(p => ({
			pr: p.pr, title: p.title ?? null, source: p.source_branch ?? null, target: p.target_branch ?? null, hold: p.hold === true,
			hold_struck: p.hold_struck === true, stop: p.stop ?? null, ahead: p.ahead ?? [],
		})),
		pushes: r.pushes.map(p => p.branch),
		questions: r.questions.map(q => ({ id: q.id, row: q.row ?? null, text: q.text, recommendation: q.recommendation ?? null, answer: q.answer ?? null })),
		rows: r.rows.map(row => drawRow(rules, r, row)),
		replies: (r.batch?.threads ?? []).map(t => drawReply(r, t)),
		resets: (r.batch?.resets ?? []).map(({ id, pr, reviewer, reason, struck }) => ({ id, pr, reviewer, reason: reason ?? null, struck: struck === true })),
		tickets: (r.batch?.tickets ?? []).map(({ id, action, project, summary, key }) => ({ id, action, project: project ?? null, summary: summary ?? null, key: key ?? null })),
		top_comment: drawTopComment(r),
		report: r.report == null ? null : { text: r.report.text, why_not: r.report.resolve?.offered === false ? r.report.resolve.why_not ?? [] : [] },
		press: press?.which === 'approve' && !approve ? null : press, presses: rules.pressLine(r),
		relay: shown === null ? null : { id: req.id ?? null, line: shown.line, yes, no: yes !== null, warn: shown.warn },
		session: session === null ? null : { id: target.sessionId, ...session }, receiver,
	}
}
