// Every read of one cycle, through cerebro's command-line tools. Each fails alone: a list whose read failed is null, with
// why in `errors`, and the others are whole. Nothing here writes to a store, a cache or Bitbucket.

const FINDINGS = 'findings-store-tool/findings_store_tool.py'
const BITBUCKET = 'bitbucket-tool/bitbucket_tool.py'
const JIRA = 'jira-tool/jira_tool.py'
const TRIAGE = 'triage-store-tool/triage_store_tool.py'
const TICKET = 'ticket-tool/ticket_tool.py'

// The exit code cerebro's tools give for something that is not there.
const NOT_FOUND = 2

const idOf = p => `${p.project}/${p.repo}/${p.id}`

/** The `--check` arguments that make a queue read cover the open PRs of stored sessions, each once. */
function checks(sessions) {
	const open = sessions.filter(s => s.error === undefined && s.pr != null && !['MERGED', 'DECLINED'].includes(s.pr.state))
	return [...new Set(open.map(s => idOf(s.pr)))].flatMap(id => ['--check', id])
}

/**
 * One cycle: your queue and your own PRs (`live`), the review bot's (`bot`), the sessions behind both, what Jira lists
 * for the tickets, the work session recorded for each ticket that waits on you (`records`), and whether each round that
 * offers resolve could merge. `rounds`: the newest round of each ticket, or
 * null. `run(tool, args, options)` answers `{ json }` or `{ error }`.
 */
export async function readAll(run, rules, rounds, nowMs) {
	const errors = { mine: null, bot: null, jira: null }
	const yours = async () => {
		const stored = await run(FINDINGS, ['sessions', '--format', 'json'])
		if (stored.error !== undefined) return { sessions: null, live: null, error: stored.error }
		const read = await run(BITBUCKET, ['review-queue', '--format', 'json', ...checks(stored.json)], { timeoutMs: 60_000 })
		if (read.error !== undefined) return { sessions: stored.json, live: null, error: read.error }
		return { sessions: stored.json, live: read.json, error: null }
	}
	const bots = async () => {
		const stored = await run(FINDINGS, ['sessions', '--as-bot', '--format', 'json'])
		if (stored.error !== undefined) return { sessions: null, bot: null, error: stored.error }
		const read = await run(FINDINGS, ['bot-queue', ...checks(stored.json.filter(s => s.mine === true))], { timeoutMs: 90_000 })
		return read.error !== undefined ? { sessions: stored.json, bot: null, error: read.error } : { sessions: stored.json, bot: read.json, error: null }
	}
	const [mine, bot] = await Promise.all([yours(), bots()])
	errors.mine = mine.error
	errors.bot = bot.error
	let { live } = mine
	let jira = {}
	let merges = {}
	let records = {}
	if (live !== null) {
		const work = live.my_work ?? []
		const [tickets, checked, sessions] = await Promise.all([readTickets(run, rules, live, nowMs), readMerges(run, rules, offeredRounds(rounds, work)), readRecords(run, rules, work)])
		live = tickets.live
		jira = tickets.jira
		errors.jira = tickets.error
		merges = checked
		records = sessions
	}
	return { sessions: mine.sessions, botSessions: bot.sessions, live, bot: bot.bot, jira, merges, records, errors }
}

/**
 * The session recorded for each key a triage could start on: `{ record }`, null with none, or `{ error }`. A pull request
 * can be drawn under any of its tickets, by which of the others are shown.
 */
async function readRecords(run, rules, work) {
	const keys = [...new Set(work.filter(p => p.waiting_on === 'me').flatMap(p => [...(p.tickets ?? []), rules.roundKeyOf(p, work)]))]
	return Object.fromEntries(await Promise.all(keys.map(async key => {
		const read = await run(TICKET, ['session', key, '--format', 'json'])
		if (read.error === undefined) return [key, { record: read.json }]
		return [key, read.code === NOT_FOUND ? null : { error: read.error }]
	})))
}

/** What Jira lists for the tickets of `live`, and `live` with the open PRs among them it had not mentioned. */
async function readTickets(run, rules, live, nowMs) {
	const keys = [...new Set(live.open.filter(p => p.role !== 'author').flatMap(p => rules.ownTickets(p)))]
	if (keys.length === 0) return { live, jira: {}, error: null }
	const read = await run(JIRA, ['dev-prs', ...keys, '--format', 'json'], { timeoutMs: 30_000 })
	if (read.error !== undefined) return { live, jira: {}, error: read.error }
	const jira = Object.fromEntries(keys.map(k => [k, { at: nowMs, answer: rules.readEntry(read.json.tickets?.[k]) }]))
	const failed = Object.values(jira).find(e => 'error' in e.answer)
	const error = failed?.answer.error ?? null
	const known = new Set([live.open, live.closed, live.missing, live.errors].flatMap(l => (l ?? []).map(idOf)))
	const wanted = new Set(Object.values(jira).flatMap(e => rules.openPrs(e.answer).map(idOf)).filter(id => !known.has(id)))
	if (wanted.size === 0) return { live, jira, error }
	const more = await run(BITBUCKET, ['review-queue', '--format', 'json', ...[...wanted].flatMap(id => ['--check', id])], { timeoutMs: 60_000 })
	if (more.error !== undefined) return { live, jira, error: error ?? more.error }
	const add = list => [...(live[list] ?? []), ...(more.json[list] ?? []).filter(p => wanted.has(idOf(p)))]
	return { live: { ...live, open: add('open'), closed: add('closed'), missing: add('missing'), errors: add('errors') }, jira, error }
}

/** The sent rounds that offer resolve, every pull request of which is open and yours. */
export function offeredRounds(rounds, myWork) {
	const open = new Set(myWork.map(idOf))
	return (rounds ?? []).filter(r => r.phase === 'sent' && r.resolve?.offered === true && r.resolve.prs.every(p => open.has(p.pr)))
}

/** Whether each of the rounds given (offeredRounds) could merge now, by cerebro's resolve key. */
export async function readMerges(run, rules, offered) {
	const checked = await Promise.all(offered.map(async r => [rules.resolveKey(r.key, r.round, r.resolve.report_rev), await mergeable(run, rules, r.resolve.prs)]))
	return Object.fromEntries(checked)
}

/** Whether every pull request of a resolve could merge now: `{ ok }`, or `{ ok: false, why }` for the first that could not. */
export async function mergeable(run, rules, prs) {
	if (prs.length === 0) return { ok: false, why: 'the report names no PR' }
	for (const { pr, target } of prs) {
		const [project, repo, id] = pr.split('/')
		const read = await run(BITBUCKET, ['merge-check', `${project}/${repo}`, id, '--format', 'json'])
		const why = read.error ?? rules.mergeAgrees(pr, read.json, target)
		if (why !== null) return { ok: false, why }
	}
	return { ok: true }
}

/** The newest round of each ticket and the relay's state, both from local files; null, with why, when either fails. */
export async function readRounds(run) {
	const [rounds, relay] = await Promise.all([run(TRIAGE, ['list', '--format', 'json']), run(TRIAGE, ['relay-list', '--format', 'json'])])
	const error = rounds.error ?? relay.error ?? null
	return error !== null ? { rounds: null, relay: null, error } : { rounds: rounds.json, relay: relay.json, error: null }
}
