// Carries out one thing John asked for on the phone's triage screen, as the findings pane would: checked, recorded with
// cerebro's store tool from what the phone had drawn, then the work session told through a relay request.

import { mergeable } from './reads.js'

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

/** What ends an action early, with how it ended. */
class Stop extends Error {
	constructor(state, text) {
		super(text)
		this.state = state
	}
}
const refuse = text => { throw new Stop('refused', text) }

// What a value from the phone has to be before it may stand among a tool's arguments: never empty, never an option.
const isId = v => typeof v === 'string' && /^[^\s-][^\s]*$/.test(v)
const isKey = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*-\d+$/.test(v)
const isPr = v => typeof v === 'string' && /^[^\s/-][^\s/]*\/[^\s/]+\/\d+$/.test(v)
const isText = v => typeof v === 'string' && v.trim() !== ''
const isPins = v => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(Number.isInteger)
const list = (v, is) => Array.isArray(v) && v.length > 0 && v.every(is)

const WANTS = {
	triage: a => list(a.prs, isPr) && (a.env == null || a.env === 'WIN' || a.env === 'WSL'),
	rule: a => isId(a.row) && Number.isInteger(a.rev) && isId(a.verdict),
	answer: a => Number.isInteger(a.round) && isId(a.question) && isText(a.text),
	recommended: a => Number.isInteger(a.round) && list(a.questions, isId),
	ask: a => Number.isInteger(a.round) && isId(a.row) && Number.isInteger(a.rev) && isText(a.text),
	edit: a => isId(a.reply) && Number.isInteger(a.rev) && (a.text === null || isText(a.text)),
	strike: a => isId(a.target),
	approve: a => isPins(a.pins), send: a => isPins(a.pins), resolve: a => isPins(a.pins),
	retry: () => true,
	drop: a => Number.isInteger(a.round) && Number.isInteger(a.rev),
	yes: a => isId(a.request_id),
}

/**
 * Carries out `command` (`{ id, action, args, issued_at }`) and answers `{ state, text }`: `done`, `refused` (nothing was
 * written, and why) or `failed`; `made`, the relay request it left, for the bridge to follow; and `covered`, the round whose replies
 * an approval said may go by themselves, whether or not its session could be told. Never rejects.
 *
 * `d`: `run(tool, args, options)`, answering `{ json }` or `{ error, code }`; `rules`, cerebro's functions; `rounds`,
 * `relay` and `seen`, as last read; `myWork`, your open pull requests; `now()`; `sleep(ms)`.
 */
export async function carryOut(command, d) {
	try {
		const { action, args } = command
		if (WANTS[action] === undefined || !isKey(args?.key) || !WANTS[action](args)) return { state: 'failed', text: 'Your PC could not read what the phone asked for, so nothing was done.' }
		const age = (d.now() - Date.parse(command.issued_at)) / 1000
		if (!(age <= (PRESSES.has(action) ? PRESS_TTL_S : TTL_S))) {
			return { state: 'refused', text: `It was pressed ${Number.isNaN(age) ? 'at an unknown time' : `${Math.round(age)} s ago`}, so nothing was done. Press again.` }
		}
		return { state: 'done', ...await ACTIONS[action](args, helpers(d)) }
	} catch (err) {
		return { state: err instanceof Stop ? err.state : 'failed', text: err.message, ...(err.covered === undefined ? {} : { covered: err.covered }) }
	}
}

/**
 * Sends replies an approval on the phone covered, with nobody pressing: the store takes it only while it finds nothing in
 * them the triage did not show. Answers `{ text }`, and `made` when the session was told. Never rejects.
 */
export async function sendCovered(key, pins, d) {
	const h = helpers(d)
	try {
		if (await h.press(key, 'send', pins, ['--by', 'auto']) === null) return { text: 'already sent' }
		return await h.wake(key, 'send pressed', 'Sent.', { manual: false })
	} catch (err) {
		return { text: err.message }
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
		if (answer.error !== undefined) throw new Stop(answer.code === NOT_GRANTED ? 'refused' : 'failed', answer.error)
		return answer.json
	}
	const show = key => store(['show', key])
	/** The session recorded for a key, null with none. */
	async function recordOf(key) {
		const answer = await tool(TICKET, ['session', key])
		if (answer.error === undefined) return answer.json
		if (answer.code === NOT_FOUND) return null
		throw new Stop('failed', `The session working ${key} could not be read: ${answer.error}`)
	}
	/** Leaves a relay request, and answers what to say of it and what to follow. */
	async function put(key, r) {
		const target = r.target === null ? [] : ['--session', r.target.sessionId, '--cwd', r.target.cwd, ...(r.picked === true ? ['--picked'] : [])]
		const flags = [...(r.manual === false ? [] : ['--manual']), ...(r.mayResume ? ['--may-resume'] : []), ...(r.allowEdits == null ? [] : ['--allow-edits', r.allowEdits])]
		const answer = await tool(TRIAGE, [
			'relay-put', key, '--env', r.env, '--what', r.what, '--round', String(r.round), '--phase', r.phase, ...flags, ...target, ...r.prs.flatMap(pr => ['--pr', pr]),
		])
		if (answer.error !== undefined) throw new Error(answer.error)
		const { queued, request } = answer.json
		const line = rules.relayLine(request, d.relay !== null && rules.beatFresh(d.relay.beats, r.env, d.now(), d.seen), r.env)
		return {
			line, made: { key, id: (queued === true ? request.next : request)?.id ?? null, env: r.env, what: r.what, round: r.round, target: r.target },
		}
	}
	/**
	 * Tells the session working `key` of a press already recorded, going by the round as it now stands. `said` leads the
	 * answer. What fails here fails the telling only, and says the press stands.
	 */
	async function wake(key, what, said, { mayResume = false, manual = true } = {}) {
		try {
			const round = await show(key)
			const record = await recordOf(key)
			const target = rules.targetOf(round, record)
			if (rules.handingOffFor(round, record, target)) return { text: `${said} ${key} is being handed off: the new session acts on it once it has taken over.` }
			if (target === null) throw new Error('no session is working it')
			const { line, made } = await put(key, { env: target.env, what, round: round.round, phase: round.phase, manual, mayResume, target, prs: round.prs.map(p => p.pr) })
			return { text: `${said} ${line}`, made }
		} catch (err) {
			throw new Stop('failed', `Recorded, but the session was not told: ${err.message}. Retry tells it.`)
		}
	}
	/** Records one of the round's three presses; null when the round was already past it. */
	async function press(key, which, pins, flags = []) {
		const answer = await store(['press', key, which, '--pins-stdin', ...flags], JSON.stringify(pins))
		return answer?.repeat === true ? null : answer
	}
	return { ...d, tool, store, show, recordOf, put, wake, press }
}

const resume = args => ({ mayResume: args.may_resume === true })
const openQuestions = n => `${n} question${n === 1 ? ' is' : 's are'} still open.`

/** What follows an answer: the session goes on once no question is left. */
async function afterAnswer(key, said, h) {
	const open = (await h.show(key)).view.open_questions.length
	return open > 0 ? { text: `${said} ${openQuestions(open)}` } : h.wake(key, 'question answered', said)
}

const ACTIONS = {
	async triage(args, h) {
		const { key, prs } = args
		const { rules } = h
		const listed = (h.rounds ?? []).find(r => r.key === key && !('error' in r)) ?? null
		const there = env => rules.liveThere(h.relay, env, h.now(), h.seen)
		// Only an older cerebro left such a round; which session holds it, and whether to end it, is asked at the desk.
		const held = rules.chatHold(listed, there(null)[HERE] ?? null, h.now(), HERE, there(HERE))
		if ('hold' in held) refuse(held.hold)
		if (held.dropFirst) refuse(`An older round in a session's chat still holds ${key}. Start its triage at your desk.`)
		const record = await h.recordOf(key)
		const target = rules.targetOf(null, record, 'triage')
		if (rules.handingOffFor(null, record, target)) refuse(`${key} is being handed off to a new session, so nothing was started. Press again once it has taken over.`)
		if (target === null && rules.isPrKey(key)) refuse('No session has worked this pull request. Start its triage at your desk.')
		const env = target?.env ?? args.env
		if (env == null) refuse(`No session has worked ${key}. Choose where to start one.`)
		// In the other environment the session that takes the request checks its own checkouts.
		if (env === HERE && !rules.isPrKey(key)) {
			const read = await h.tool(TICKET, ['workspaces', key])
			const branches = prs.map(pr => {
				const [project, repo, id] = pr.split('/')
				const mine = (h.myWork ?? []).find(p => p.project === project && p.repo === repo && String(p.id) === id)
				return { project, repo, id: Number(id), from_branch: mine?.from_branch ?? null }
			})
			const why = rules.workspaceRefusal(key, branches, read.json?.workspaces ?? null)
			if (why !== null) refuse(why)
		}
		const asked = await h.store(['request', key, ...prs.flatMap(pr => ['--pr', pr])])
		if (asked.repeat === true) refuse(`A round on ${key} is already under way (${asked.phase.replaceAll('-', ' ')}).`)
		try {
			const { line, made } = await h.put(key, { env, what: 'triage requested', round: asked.round, phase: 'requested', target, prs, ...resume(args) })
			return { text: `Triage requested. ${line}`, made }
		} catch (err) {
			throw new Stop('failed', `The triage is requested, but no session was told: ${err.message}. Retry tells it.`)
		}
	},

	async rule({ key, row, rev, verdict }, h) {
		const round = await h.show(key)
		const drawn = round.rows.find(r => r.id === row)
		// Taking a ruling back is not pinned by the store, so the row is held to what was drawn here.
		if (drawn === undefined || drawn.rev !== rev) refuse(`${row} changed since you saw it. It is shown as it now stands.`)
		const clears = round.phase !== 'replies-ready' && verdict === drawn.verdict
		await h.store(['rule', key, row, ...(clears ? ['--clear'] : ['--verdict', verdict, '--expect-rev', String(rev)])])
		return { text: 'Recorded.' }
	},

	async answer({ key, round, question, text }, h) {
		await h.store(['answer', key, question, '--stdin', '--expect-round', String(round)], text)
		return afterAnswer(key, 'Answered.', h)
	},

	async recommended({ key, round, questions }, h) {
		await h.store(['answer', key, ...questions, '--recommended', '--expect-round', String(round)])
		return afterAnswer(key, 'Answered as recommended.', h)
	},

	async ask({ key, round, row, rev, text }, h) {
		await h.store(['query', key, row, '--stdin', '--expect-round', String(round), '--expect-rev', String(rev)], text)
		return h.wake(key, 'asked about a row', 'Asked.')
	},

	async edit({ key, reply, rev, text }, h) {
		await (text === null ? h.store(['edit', key, reply, '--clear']) : h.store(['edit', key, reply, '--expect-rev', String(rev), '--stdin'], text))
		return { text: text === null ? "The session's own reply will post." : 'Saved. Your words post in place of the reply.' }
	},

	async strike({ key, target, undo }, h) {
		await h.store(['strike', key, target, ...(undo === true ? ['--undo'] : [])])
		return { text: undo === true ? 'Put back.' : 'Struck.' }
	},

	async approve(args, h) {
		const { key, pins } = args
		let covers = args.covers_send === true
		if (covers) covers = (await h.tool(TRIAGE, ['respond-switch'])).json?.on === true
		if (await h.press(key, 'approve', pins, covers ? ['--covers-send'] : []) === null) return { text: 'It was already approved.' }
		const round = (h.rounds ?? []).find(r => r.key === key)?.round
		const covered = covers && round !== undefined ? { covered: { key, round } } : {}
		try {
			const told = await h.wake(key, 'triage approved', 'Approved.', resume(args))
			return { ...told, ...covered, text: args.covers_send === true && !covers ? `${told.text} The replies will wait for your Send.` : told.text }
		} catch (err) {
			throw Object.assign(err, covered)
		}
	},

	async send(args, h) {
		if (await h.press(args.key, 'send', args.pins) === null) return { text: 'The replies were already sent.' }
		return h.wake(args.key, 'send pressed', 'Send pressed.', resume(args))
	},

	async resolve(args, h) {
		const offered = (await h.show(args.key)).report?.resolve
		if (offered?.offered !== true) refuse('Resolve waits: the report does not offer it.')
		const check = await mergeable(h.run, h.rules, offered.prs)
		if (!check.ok) refuse(`Resolve waits: ${check.why}`)
		if (await h.press(args.key, 'resolve', args.pins) === null) return { text: 'It was already being resolved.' }
		return h.wake(args.key, 'resolve pressed', 'Resolve pressed.', resume(args))
	},

	async retry(args, h) {
		const { key } = args
		const round = await h.show(key)
		if (round.phase === 'failed') {
			await h.store(['retry', key])
			return h.wake(key, 'retry', 'Retried.', resume(args))
		}
		const held = h.rules.relayOf(await h.store(['relay-list']), key, HERE)
		// A press that did not reach its session is sent again as it was: it is recorded already.
		const unheard = held !== null && held.round === round.round && held.phase === round.phase && ['refused', 'failed'].includes(held.result?.outcome)
		if (!unheard && round.view.at_work !== true) refuse(`${key}'s round is not stalled: there is nothing to retry.`)
		// A triage meant for a new session has nobody to tell: a new one is asked for again, where it was.
		if (round.phase === 'requested' && h.rules.targetOf(round, await h.recordOf(key)) === null) {
			if (held === null) refuse(`Nobody took up the triage of ${key}. Drop it and start again.`)
			const { line, made } = await h.put(key, { env: held.env, what: 'triage requested', round: round.round, phase: round.phase, target: null, prs: round.prs.map(p => p.pr), ...resume(args) })
			return { text: `Told again. ${line}`, made }
		}
		const what = unheard ? held.what : round.phase === 'requested' ? 'triage requested' : round.phase === 'approved' ? 'triage approved' : 'retry'
		return h.wake(key, what, 'Told again.', resume(args))
	},

	async drop({ key, round, rev }, h) {
		await h.store(['drop', key, '--expect-round', String(round), '--expect-rev', String(rev)])
		return { text: 'The round was dropped.' }
	},

	async yes({ key, request_id }, h) {
		const req = h.rules.relayOf(await h.store(['relay-list']), key, HERE)
		if (req?.id !== request_id || req.result?.outcome !== 'needs-yes') refuse(`The press on ${key} no longer waits on that yes, so nothing was sent.`)
		const asks = h.rules.asksOf(req.result)
		const { line, made } = await h.put(key, {
			env: req.env, what: req.what, round: req.round, phase: req.phase, manual: req.manual, mayResume: req.may_resume || asks.includes('resume'),
			allowEdits: asks.includes('edits') ? req.result.edits_cwd ?? null : req.allow_edits, picked: req.picked, prs: req.pinned,
			target: req.target === null ? null : { sessionId: req.target.session_id, env: req.env, cwd: req.target.cwd },
		})
		return { text: line, made }
	},
}
