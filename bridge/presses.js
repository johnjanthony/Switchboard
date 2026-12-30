// Carries out one thing John asked for on the phone's triage screen, as the findings pane would: checked, recorded with
// cerebro's store tool from what the phone had drawn, then the work session told through a relay request.

import { mergeable } from './reads.js'
import { TOP_COMMENT, isOffer } from './round-words.js'
import { judgeRound, untoldOf, wayOf, withoutPaths } from './rounds.js'

const TRIAGE = 'triage-store-tool/triage_store_tool.py'
const TICKET = 'ticket-tool/ticket_tool.py'
// The environment the bridge runs in, as cerebro names it.
const HERE = 'WIN'
// The tools' exit codes.
const NOT_FOUND = 2
const BUSY = 3
const NOT_GRANTED = 4
const BUSY_RETRY_MS = 500
// What a tool leads its errors with.
const TOOL_NAME = /^(?:triage-store|ticket)-tool: /
// A press made offline must not land hours later; the rest keep the limit every phone command has.
const PRESS_TTL_S = 60
const TTL_S = 600
const PRESSES = new Set(['triage', 'approve', 'send', 'resolve'])
// The service takes no snapshot over 8 MB, and the earlier rounds go out in each one with everything else.
const EARLIER_MAX_BYTES = 4 * 1024 * 1024

/** What ends an action early, with how it ended, and the tool's exit code when it was a tool that ended it. */
class Stop extends Error {
	constructor(state, text, code = null) {
		super(text)
		this.state = state
		this.code = code
	}
}
const refuse = text => { throw new Stop('refused', text) }
const noLongerAsks = key => `The press on ${key} no longer waits on that yes, so nothing was sent.`

// What a value from the phone has to be before it may stand among a tool's arguments: never empty, never an option.
const isId = v => typeof v === 'string' && /^[^\s-][^\s]*$/.test(v)
const isKey = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*-\d+$/.test(v)
const isPr = v => typeof v === 'string' && /^[^\s/-][^\s/]*\/[^\s/]+\/\d+$/.test(v)
const isNumber = v => Number.isInteger(v)
const isText = v => typeof v === 'string' && v.trim() !== ''
const isPins = v => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(Number.isInteger)
const list = (v, is) => Array.isArray(v) && v.length > 0 && v.every(is)

const WANTS = {
	triage: a => list(a.prs, isPr) && (a.env == null || a.env === 'WIN' || a.env === 'WSL'),
	// Each names the round it was drawn on: a later round uses the same ids and revisions again, so no pin tells them apart.
	rule: a => isNumber(a.round) && isId(a.row) && isNumber(a.rev) && isId(a.verdict),
	answer: a => isNumber(a.round) && isId(a.question) && isText(a.text),
	recommended: a => isNumber(a.round) && list(a.questions, isId),
	ask: a => isNumber(a.round) && isId(a.row) && isNumber(a.rev) && isText(a.text),
	edit: a => isNumber(a.round) && isId(a.reply) && isNumber(a.rev) && (a.text === null || isText(a.text)),
	strike: a => isNumber(a.round) && isId(a.target),
	approve: a => isNumber(a.round) && isPins(a.pins), send: a => isNumber(a.round) && isPins(a.pins), resolve: a => isNumber(a.round) && isPins(a.pins),
	retry: a => isNumber(a.round) && isNumber(a.rev),
	drop: a => isNumber(a.round) && isNumber(a.rev),
	yes: a => isId(a.request_id), decline: a => isId(a.request_id),
	end_handoff: a => isNumber(a.round), earlier: a => isNumber(a.round),
}

/** Why something asked for at `issuedAt` must not be done now, or null. `press`: it is one that must not land late. */
export function ageProblem(issuedAt, press, nowMs) {
	const age = (nowMs - Date.parse(issuedAt)) / 1000
	if (press && age < -PRESS_TTL_S) return "Your phone's clock is ahead of your PC's by more than a minute, so nothing was done."
	if (age <= (press ? PRESS_TTL_S : TTL_S)) return null
	return `It was pressed ${Number.isNaN(age) ? 'at an unknown time' : `${Math.round(age)} s ago`}, so nothing was done. Press again.`
}

/** `text` as it may be posted: without where on this machine a file is, which the log keeps. */
function posted(text, d) {
	const said = withoutPaths(text)
	if (said !== text) d.log(`said in full: ${text}`)
	return said
}

/**
 * Carries out `command` (`{ id, action, args, issued_at }`) and answers `{ state, text }`: `done`, `refused` (nothing was
 * written, and why) or `failed`; `made`, the relay request it left, for the bridge to follow; `covered`, the round whose replies an
 * approval said may go by themselves; `untold`, what was recorded with its session not told, for Retry; and `earlier`, the
 * key's rounds before the one shown, for the bridge to hold (`{ key, round, rounds }`). Never rejects.
 *
 * `d`: `run(tool, args, options)`, answering `{ json }` or `{ error, code }`; `rules`, cerebro's functions; `rounds`,
 * `relay` and `seen`, as last read; `myWork`, your open pull requests; `woken` and `untold`, by key, the session last told
 * and what a session was not; `roundRules`, the triage page's own functions, or null; `now()`; `sleep(ms)`; `log(text)`.
 */
export async function carryOut(command, d) {
	try {
		const { action, args } = command
		if (WANTS[action] === undefined || !isKey(args?.key) || !WANTS[action](args)) return { state: 'failed', text: 'Your PC could not read what the phone asked for, so nothing was done.' }
		const late = ageProblem(command.issued_at, PRESSES.has(action), d.now())
		if (late !== null) return { state: 'refused', text: late }
		const result = await ACTIONS[action](args, helpers(d))
		return { state: 'done', ...result, text: posted(result.text, d) }
	} catch (err) {
		return { state: err instanceof Stop ? err.state : 'failed', text: posted(err.message, d), ...(err.covered === undefined ? {} : { covered: err.covered }), ...(err.untold === undefined ? {} : { untold: err.untold }) }
	}
}

/**
 * Sends replies an approval on the phone covered, with nobody pressing: the store takes it only while it finds nothing in
 * them the triage did not show. Answers `{ text }`, with `made` or `untold` as carryOut. Never rejects.
 */
export async function sendCovered(key, round, pins, d) {
	const h = helpers(d)
	try {
		await h.atRound(key, round)
		if (!(await h.press(key, round, 'send', pins, ['--by', 'auto']))) return { text: 'already sent' }
		const told = await h.wake(key, 'send pressed', 'Sent.', { manual: false, n: round, phase: 'sending' })
		return { ...told, text: posted(told.text, d) }
	} catch (err) {
		return { text: posted(err.message, d), ...(err.untold === undefined ? {} : { untold: err.untold }) }
	}
}

/** The store and the relay as the presses use them, over `d` (see carryOut). */
export function helpers(d) {
	const { rules } = d
	/** Runs a tool; a busy store is tried once more. A refusal or a failure ends the action with the tool's own words. */
	async function tool(name, args, options) {
		let answer = await d.run(name, [...args, '--format', 'json'], options)
		if (answer.code === BUSY) {
			await d.sleep(BUSY_RETRY_MS)
			answer = await d.run(name, [...args, '--format', 'json'], options)
		}
		return answer.error === undefined ? answer : { ...answer, error: answer.error.replace(TOOL_NAME, '') }
	}
	async function store(args, stdin) {
		const answer = await tool(TRIAGE, args, stdin === undefined ? undefined : { stdin })
		if (answer.error !== undefined) throw new Stop(answer.code === NOT_GRANTED ? 'refused' : 'failed', answer.error, answer.code)
		return answer.json
	}
	const show = key => store(['show', key])
	/**
	 * A write. When the tool gave no usable answer (it timed out, say) the write may have landed all the same: `landed`, asked
	 * of the round as it now stands, says whether it did, and the round is then the answer. Without it nobody can tell.
	 */
	async function write(args, { stdin, landed } = {}) {
		const answer = await tool(TRIAGE, args, stdin === undefined ? undefined : { stdin })
		if (answer.error === undefined) return answer.json
		if (answer.code !== null && answer.code !== 0) throw new Stop(answer.code === NOT_GRANTED ? 'refused' : 'failed', answer.error, answer.code)
		const unknown = `${answer.error}. It is not known whether it was recorded: look at the round before pressing again.`
		if (landed === undefined) throw new Stop('failed', unknown)
		const round = await show(args[1]).catch(() => { throw new Stop('failed', unknown) })
		if (!landed(round)) throw new Stop('failed', `${answer.error}, and nothing was recorded.`)
		return round
	}
	/** The round as it now stands, held to the one the phone had drawn, and to its revision when one is given. */
	async function atRound(key, n, rev) {
		const round = await show(key)
		if (round.round !== n) refuse(`${key} is on another round than the one you saw, so nothing was done.`)
		if (rev !== undefined && round.rev !== rev) refuse(`${key}'s round changed since you saw it, so nothing was done. Look again.`)
		return round
	}
	/** What a session was not told of on this round as it stands, or null. */
	const untoldOn = round => untoldOf(d.untold, round)
	/** The key's line in the listing read before this press, null with none. */
	const listedOf = key => (d.rounds ?? []).find(r => r.key === key && !('error' in r)) ?? null
	/**
	 * What `round`, just read, is judged by now that `relay` is the relay listing (judgeRound), with the ways out by the judge
	 * its screen is drawn by (`way`), null without the page's functions. Its line in the listing is made from the round itself,
	 * but for the one thing only that line says: whether its ticket is being handed off. `untold`: what the bridge will hold
	 * as not told once this press is over, where that is not what it holds now.
	 */
	function judged(round, relay, untold = d.untold) {
		const listed = { ...round, at_work: round.view.at_work === true, handing_off: listedOf(round.key)?.handing_off === true }
		const c = { listed, relay, seen: d.seen, nowMs: d.now(), woken: d.woken, untold }
		const found = judgeRound(rules, round, c)
		return { ...found, way: d.roundRules == null ? null : wayOf(d.roundRules, round, c, found) }
	}
	/** The relay listing to judge `round` by, read now; the one before this press on a failed round, of which no relayed press says anything. */
	const relayNow = async round => (round.phase === 'failed' ? d.relay : store(['relay-list']))
	/** The session recorded for a key, null with none. */
	async function recordOf(key) {
		const answer = await tool(TICKET, ['session', key])
		if (answer.error === undefined) return answer.json
		if (answer.code === NOT_FOUND) return null
		throw new Stop('failed', `The session working ${key} could not be read: ${answer.error}`)
	}
	/** Leaves a relay request, in answer to the one `r.expectId` names when it does, and answers what to say of it and what to follow. */
	async function put(key, r) {
		const target = r.target === null ? [] : ['--session', r.target.sessionId, '--cwd', r.target.cwd, ...(r.picked === true ? ['--picked'] : [])]
		const flags = [...(r.manual === false ? [] : ['--manual']), ...(r.mayResume ? ['--may-resume'] : []), ...(r.allowEdits == null ? [] : ['--allow-edits', r.allowEdits])]
		const answer = await tool(TRIAGE, [
			'relay-put', key, '--env', r.env, '--what', r.what, '--round', String(r.round), '--phase', r.phase, ...flags, ...target, ...r.prs.flatMap(pr => ['--pr', pr]),
			...(r.expectId === undefined ? [] : ['--expect-id', r.expectId]),
		])
		if (answer.code === NOT_GRANTED && r.expectId !== undefined) refuse(noLongerAsks(key))
		// Refused while a press for the other environment is being delivered.
		if (answer.code === NOT_GRANTED) throw new Error(`another press on ${key} is still being delivered`)
		if (answer.error !== undefined) throw new Error(answer.error)
		const { queued, request } = answer.json
		const line = rules.relayLine(request, d.relay !== null && rules.beatFresh(d.relay.beats, r.env, d.now(), d.seen), r.env)
		return {
			line, made: { key, id: (queued === true ? request.next : request)?.id ?? null, env: r.env, what: r.what, round: r.round, target: r.target },
		}
	}
	/** Ends an action whose record stands though nobody could be told of it. */
	const notTold = (untold, why, said = 'Recorded, but the session was not told') =>
		Object.assign(new Stop('failed', `${said}: ${why}. Retry tells it.`), { untold })
	/**
	 * Tells the session working `key` of a press already recorded, going by the round as it now stands. `said` leads the
	 * answer; `n`, the round pressed on, and `phase`, the one the press left it in where that is known. What fails here fails the telling only, and says the press stands.
	 */
	async function wake(key, what, said, { mayResume = false, manual = true, n, phase = null } = {}) {
		// With no phase while the round cannot be read: it is given the one the round is next seen in (bridge.js).
		const untold = { key, round: n, phase, what, env: null }
		try {
			const round = await show(key)
			untold.round = round.round
			untold.phase = round.phase
			const record = await recordOf(key)
			const target = rules.targetOf(round, record)
			if (rules.handingOffFor(round, record, target)) return { text: `${said} ${key} is being handed off: the new session acts on it once it has taken over.` }
			if (target === null) throw new Error('no session is working it')
			untold.env = target.env
			const { line, made } = await put(key, { env: target.env, what, round: round.round, phase: round.phase, manual, mayResume, target, prs: round.prs.map(p => p.pr) })
			return { text: `${said} ${line}`, made }
		} catch (err) {
			throw notTold(untold, err.message)
		}
	}
	/** Records one of the round's three presses; false when the round was already past it. */
	async function press(key, n, which, pins, flags = []) {
		const answer = await write(['press', key, which, '--pins-stdin', ...flags], {
			stdin: JSON.stringify(pins), landed: r => r.round === n && r.presses?.[which] != null,
		})
		return answer?.repeat !== true
	}
	/** What a press the round was already past says. */
	const already = (round, text) => ({ text: untoldOn(round) === null ? `${text}.` : `${text}, but its session was not told. Retry tells it.` })
	return { ...d, tool, store, write, show, atRound, untoldOn, listedOf, judged, relayNow, recordOf, put, wake, press, already, notTold }
}

const resume = args => ({ mayResume: args.may_resume === true })
const openQuestions = n => `${n} question${n === 1 ? ' is' : 's are'} still open.`

/** What follows an answer: the session goes on once no question is left. */
async function afterAnswer(key, n, said, h) {
	let open
	try {
		open = (await h.show(key)).view.open_questions.length
	} catch (err) {
		throw h.notTold({ key, round: n, phase: null, what: 'question answered', env: null }, err.message)
	}
	return open > 0 ? { text: `${said} ${openQuestions(open)}` } : h.wake(key, 'question answered', said, { n })
}

/** The relayed press `req` when it did not reach the session of `round` as it stands, else null: it is recorded already. */
const unheard = (round, req) => (req?.phase === round.phase && ['refused', 'failed'].includes(req.result?.outcome) ? req : null)

/**
 * The wake a Retry on `round` sends, by what it is judged by (`judged`); refused when the round offers none. Without the
 * page's functions the phone is offered no Retry, and one drawn before they were lost is judged by the bridge's own look.
 */
function retryWake(round, { way, req, stall }, h) {
	const { key } = round
	if (way !== null) return way.retry ?? refuse(`${key}'s round offers no retry: there is nothing to tell its session again.`)
	if (round.phase === 'failed') return 'retry'
	const untold = h.untoldOn(round)
	const missed = unheard(round, req)
	if (untold === null && missed === null && stall !== 'stalled') refuse(`${key}'s round is not stalled: there is nothing to retry.`)
	const open = round.view.open_questions.length
	if (untold?.what === 'question answered' && open > 0) refuse(`${openQuestions(open)} The session goes on once all are answered.`)
	return untold?.what ?? missed?.what ?? (round.phase === 'requested' ? 'triage requested' : round.phase === 'approved' ? 'triage approved' : 'retry')
}

/**
 * Drops the round a new triage left that no session was sent, `req` being its relayed press: `dropped`; `moved`, when it is
 * not that round any more, is gone or somebody took it up; or, when it could not be read or dropped, `kept`, once `log` was told why.
 */
export async function dropUnsent(req, h) {
	try {
		const r = await h.show(req.key)
		if (r.round !== req.round || r.phase !== 'requested' || r.owner !== null) return 'moved'
		await h.write(['drop', req.key, '--expect-round', String(r.round), '--expect-rev', String(r.rev)], { landed: now => now.phase === 'dropped' })
		return 'dropped'
	} catch (err) {
		// Refused: it changed since it was read.
		if (err.state === 'refused' || err.code === NOT_FOUND) return 'moved'
		h.log(`the round of ${req.key}'s triage, which was not sent, could not be dropped: ${err.message}`)
		return 'kept'
	}
}

/**
 * Where the round of the withdrawn press `req` stands now that the bridge will hold `untold` for it: `moved`, when it is gone
 * or went on without the press; else whether a Retry is offered on it, which it is not while that cannot be told.
 */
async function retryLeft(req, untold, relay, h) {
	try {
		const round = await h.show(req.key)
		if (round.round !== req.round || round.phase !== req.phase) return 'moved'
		const { way } = h.judged(round, relay, { ...h.untold, [round.key]: untold })
		return way !== null && way.retry !== null
	} catch (err) {
		if (err.code === NOT_FOUND) return 'moved'
		h.log(`the round of ${req.key}'s withdrawn press could not be judged: ${err.message}`)
		return false
	}
}

/** Whether each question of `ids` has its answer. */
const answered = ids => r => ids.every(id => r.questions.find(q => q.id === id)?.answer != null)

const ACTIONS = {
	async triage(args, h) {
		const { key, prs } = args
		const { rules } = h
		const listed = h.listedOf(key)
		const there = env => rules.liveThere(h.relay, env, h.now(), h.seen)
		// Only an older cerebro left such a round; which session holds it, and whether to end it, is asked at the desk.
		const held = rules.chatHold(listed, there(null)[HERE] ?? null, h.now(), HERE, there(HERE))
		if ('hold' in held) refuse(held.hold)
		if (held.dropFirst) refuse(`An older round in a session's chat still holds ${key}. Start its triage at your desk.`)
		const record = await h.recordOf(key)
		const target = rules.targetOf(null, record, 'triage')
		if (rules.handingOffFor(null, record, target)) refuse(`${key} is being handed off to a new session, so nothing was started. Press again once it has taken over.`)
		if (target === null && rules.isPrKey(key)) refuse('No session has worked this pull request. Start its triage at your desk.')
		// The phone names an environment only for a ticket it saw no session on.
		if (target !== null && args.env != null) refuse(`${key} has a session now, so no new one was started. Look at it again.`)
		const env = target?.env ?? args.env
		if (env == null) refuse(`No session has worked ${key}. Choose where to start one.`)
		// In the other environment the session that takes the request checks its own checkouts.
		if (env === HERE && !rules.isPrKey(key)) {
			const read = await h.tool(TICKET, ['workspaces', key])
			const branches = prs.map(pr => {
				const [project, repo, id] = pr.split('/')
				const mine = (h.myWork ?? []).find(p => p.project === project && p.repo === repo && String(p.id) === id)
				if (mine === undefined) refuse(`${pr} is not among your open pull requests as last read, so nothing was started. Refresh the list.`)
				return { project, repo, id: Number(id), from_branch: mine.from_branch ?? null }
			})
			const why = rules.workspaceRefusal(key, branches, read.json?.workspaces ?? null)
			if (why !== null) refuse(why)
		}
		const asked = await h.write(['request', key, ...prs.flatMap(pr => ['--pr', pr])], { landed: r => r.phase === 'requested' && r.owner === null })
		if (asked.repeat === true) refuse(`A round on ${key} is already under way (${asked.phase.replaceAll('-', ' ')}).`)
		try {
			const { line, made } = await h.put(key, { env, what: 'triage requested', round: asked.round, phase: 'requested', target, prs, ...resume(args) })
			return { text: `Triage requested. ${line}`, made }
		} catch (err) {
			throw h.notTold({ key, round: asked.round, phase: 'requested', what: 'triage requested', env }, err.message, 'The triage is requested, but no session was told')
		}
	},

	async rule({ key, round: n, row, rev, verdict }, h) {
		const round = await h.atRound(key, n)
		const drawn = round.rows.find(r => r.id === row)
		// Taking a ruling back is pinned to its round alone, so the row is held to what was drawn here.
		if (drawn === undefined || drawn.rev !== rev) refuse(`${row} changed since you saw it. It is shown as it now stands.`)
		const clears = round.phase !== 'replies-ready' && verdict === drawn.verdict
		// A clear counts as a change to the plan even with nothing to clear, and would refuse an Approve drawn before it.
		if (clears && round.rulings?.[row] === undefined) return { text: 'That is the verdict already.' }
		await h.write(['rule', key, row, '--expect-round', String(n), ...(clears ? ['--clear'] : ['--verdict', verdict, '--expect-rev', String(rev)])])
		return { text: 'Recorded.' }
	},

	async answer({ key, round, question, text }, h) {
		await h.write(['answer', key, question, '--stdin', '--expect-round', String(round)], { stdin: text, landed: answered([question]) })
		return afterAnswer(key, round, 'Answered.', h)
	},

	async recommended({ key, round, questions }, h) {
		await h.write(['answer', key, ...questions, '--recommended', '--expect-round', String(round)], { landed: answered(questions) })
		return afterAnswer(key, round, 'Answered as recommended.', h)
	},

	async ask({ key, round, row, rev, text }, h) {
		const landed = r => r.queries.some(q => q.row === row && q.text.trim() === text.trim())
		await h.write(['query', key, row, '--stdin', '--expect-round', String(round), '--expect-rev', String(rev)], { stdin: text, landed })
		return h.wake(key, 'asked about a row', 'Asked.', { n: round })
	},

	async edit({ key, round, reply, rev, text }, h) {
		await h.atRound(key, round)
		const isTop = reply === TOP_COMMENT
		const edit = ['edit', key, isTop ? '--top-comment' : reply, '--expect-round', String(round)]
		await (text === null ? h.write([...edit, '--clear']) : h.write([...edit, '--expect-rev', String(rev), '--stdin'], { stdin: text }))
		const what = isTop ? 'comment' : 'reply'
		return { text: text === null ? `The session's own ${what} will post.` : `Saved. Your words post in place of the ${what}.` }
	},

	async strike({ key, round, target, undo }, h) {
		await h.atRound(key, round)
		await h.write(['strike', key, target, '--expect-round', String(round), ...(undo === true ? ['--undo'] : [])])
		// A hold is struck; an approval the session asks to clear is kept.
		if (target.startsWith('hold:')) return { text: undo === true ? 'Put back.' : 'Struck.' }
		return { text: undo === true ? 'Its approval will be cleared.' : 'Its approval is kept.' }
	},

	async approve(args, h) {
		const { key, round, pins } = args
		const now = await h.atRound(key, round)
		let covers = args.covers_send === true
		if (covers) covers = (await h.tool(TRIAGE, ['respond-switch'])).json?.on === true
		if (!(await h.press(key, round, 'approve', pins, covers ? ['--covers-send'] : []))) return h.already(now, 'It was already approved')
		const covered = covers ? { covered: { key, round } } : {}
		try {
			const told = await h.wake(key, 'triage approved', 'Approved.', { ...resume(args), n: round })
			return { ...told, ...covered, text: args.covers_send === true && !covers ? `${told.text} The replies will wait for you to press Respond.` : told.text }
		} catch (err) {
			throw Object.assign(err, covered)
		}
	},

	async send(args, h) {
		const { key, round, pins } = args
		const now = await h.atRound(key, round)
		if (!(await h.press(key, round, 'send', pins))) return h.already(now, 'The replies were already sent')
		return h.wake(key, 'send pressed', 'Respond pressed.', { ...resume(args), n: round })
	},

	async resolve(args, h) {
		const { key, round, pins } = args
		const now = await h.atRound(key, round)
		// Looked at before the merge check, which the pull requests a first press merged would fail.
		if (['resolving', 'resolved'].includes(now.phase)) return h.already(now, 'It was already being resolved')
		if (isOffer(now)) refuse(`${key} is an offer to resolve with no triage behind it. Resolve it at your desk.`)
		const offered = now.report?.resolve
		if (offered?.offered !== true) refuse('Resolve waits: the report does not offer it.')
		const check = await mergeable(h.run, h.rules, offered.prs)
		if (!check.ok) refuse(`Resolve waits: ${check.why}`)
		if (!(await h.press(key, round, 'resolve', pins))) return h.already(now, 'It was already being resolved')
		return h.wake(key, 'resolve pressed', 'Merge & Resolve pressed.', { ...resume(args), n: round })
	},

	async retry(args, h) {
		const { key, rev } = args
		const round = await h.atRound(key, args.round, rev)
		const wakes = { ...resume(args), n: round.round }
		const judged = h.judged(round, await h.relayNow(round))
		const what = retryWake(round, judged, h)
		if (round.phase === 'failed') {
			await h.write(['retry', key, '--expect-round', String(round.round), '--expect-rev', String(rev)], { landed: r => r.phase !== 'failed' })
			return h.wake(key, what, 'Retried.', wakes)
		}
		// A triage meant for a new session has nobody to tell: a new one is asked for again, where it was. Not while one may
		// be on its way, since a second request would start a second session.
		if (round.phase === 'requested' && h.rules.targetOf(round, await h.recordOf(key)) === null) {
			const env = h.untoldOn(round)?.env ?? unheard(round, judged.req)?.env ?? null
			if (env === null) refuse(`Nobody took up the triage of ${key}. Drop it and start again.`)
			const { line, made } = await h.put(key, { env, what: 'triage requested', round: round.round, phase: round.phase, target: null, prs: round.prs.map(p => p.pr), ...resume(args) })
			return { text: `Told again. ${line}`, made }
		}
		return h.wake(key, what, 'Told again.', wakes)
	},

	async drop({ key, round, rev }, h) {
		const now = await h.atRound(key, round, rev)
		// Its session may have come back without writing anything, which its revision does not tell.
		const { way } = h.judged(now, await h.relayNow(now))
		if (way !== null && !way.drop) refuse(`${key}'s round changed since you saw it, so it was not dropped. Look again.`)
		await h.write(['drop', key, '--expect-round', String(round), '--expect-rev', String(rev)], { landed: r => r.phase === 'dropped' })
		return { text: 'The round was dropped.' }
	},

	async yes({ key, request_id }, h) {
		const req = h.rules.relayOf(await h.store(['relay-list']), key, HERE)
		if (req?.id !== request_id || req.result?.outcome !== 'needs-yes') refuse(noLongerAsks(key))
		const asks = h.rules.asksOf(req.result)
		const { line, made } = await h.put(key, {
			env: req.env, what: req.what, round: req.round, phase: req.phase, manual: req.manual, expectId: request_id, mayResume: req.may_resume || asks.includes('resume'),
			allowEdits: asks.includes('edits') ? req.result.edits_cwd ?? null : req.allow_edits, picked: req.picked, prs: req.pinned,
			target: req.target === null ? null : { sessionId: req.target.session_id, env: req.env, cwd: req.target.cwd },
		})
		return { text: line, made }
	},

	async decline({ key, request_id }, h) {
		const relay = await h.store(['relay-list'])
		const req = h.rules.relayOf(relay, key, HERE)
		if (req?.id !== request_id || req.result?.outcome !== 'needs-yes') refuse(`The press on ${key} no longer waits on a yes, so nothing was withdrawn.`)
		await h.write(['relay-clear', key, '--expect-id', request_id])
		// What was pressed stands in the round, but for a new triage, whose round nobody has begun.
		const dropped = req.what === 'triage requested' ? await dropUnsent(req, h) : 'kept'
		if (dropped === 'dropped') return { text: 'Not sent, and its round was dropped.' }
		const untold = { key, round: req.round, phase: req.phase, what: req.what, env: req.env }
		const left = dropped === 'moved' ? 'moved' : await retryLeft(req, untold, relay, h)
		if (left === 'moved') return { text: 'Not sent. Its round has moved on since, so it was left as it is.' }
		return { text: `Not sent. It stays recorded${left ? ': Retry sends it after all, or Drop ends the round.' : '.'}`, untold }
	},

	async end_handoff({ key, round: n }, h) {
		const round = await h.atRound(key, n)
		const { way } = h.judged(round, h.relay)
		const canEnd = way === null ? h.rules.isOver(round.phase) && round.handoff == null && h.listedOf(key)?.handing_off === true : way.endHandoff
		if (!canEnd) refuse(`${key} is not handed off between rounds any more, so nothing was ended.`)
		await h.write(['handoff', key, '--cancel'])
		return { text: `${key}'s handoff was ended.` }
	},

	async earlier({ key, round }, h) {
		const now = await h.atRound(key, round)
		const rounds = await h.store(['rounds', key, '--full', '--below', String(round)])
		if (!Array.isArray(rounds)) throw new Stop('failed', `The earlier rounds of ${key} could not be read.`)
		if (Buffer.byteLength(JSON.stringify(rounds)) > EARLIER_MAX_BYTES) throw new Stop('failed', `The earlier rounds of ${key} are too large to show here.`)
		// Under the key as the store has it, which is the one the round is drawn under.
		return { text: 'Shown.', earlier: { key: now.key, round, rounds } }
	},
}
