// The three lists as the findings pane draws them, from one cycle's reads. Which rows show, their order, their words and
// whose move it is are all cerebro's functions (`rules`); this only arranges their answers for the phone.

import { sessionShown, untoldOf, wantedRounds, withoutPaths } from './rounds.js'

// The round glyphs that mean the round waits on the person.
const YOURS = new Set(['triage', 'yours', 'send', 'retry', 'resolve'])
const ACTIONS = { review: 'Review', 're-review': 'Re-review', finish: 'Finish' }
// The environment the bridge runs in, as cerebro names it.
const HERE = 'WIN'
const ENVS = ['WIN', 'WSL']

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`

/** The pane's `3/2` (findings over your open tasks) in words, since the phone has no column heading to explain it. */
function spelled(text) {
	return text.replace(/(^| )(–|\d+)\/(\d+)(?= |$)/, (_, lead, findings, tasks) => {
		const parts = [findings === '–' ? '' : plural(Number(findings), 'finding'), Number(tasks) > 0 ? plural(Number(tasks), 'open task') : '']
		return lead + parts.filter(p => p !== '').join(', ')
	})
}

const line = (p, over) => ({ project: p.project, repo: p.repo, id: p.id, title: '', author: null, verdict: null, status: '', tone: null, at: null, ...over })
/** `approved`, `needs_work` or null, from either spelling cerebro's tools use. */
const verdictOf = v => (['approved', 'needs_work'].includes(v?.toLowerCase()) ? v.toLowerCase() : null)

/** The stored sessions a list is made from: not hidden, nor one the pane would clear on this answer. */
function kept(rules, sessions, live, forBot) {
	const gone = new Set(rules.writeBacks(sessions, live, { forBot }).filter(w => ['clear', 'hide', 'archive'].includes(w.command)).map(w => w.session))
	return sessions.filter(s => s.hidden !== true && !gone.has(rules.sessionRef(s)))
}

// One waiting for the review bot first offers its action, but is not the person's to take yet.
const waitsOnYou = (rules, r) => rules.queueAction(r) !== null && r.botFirst !== true

/** The rows behind the lists: yours from your own queue (`joined`), and the review bot's (`botRows`). Each is empty while its queue is not read. */
export function joinRows(rules, raw) {
	const me = raw.live?.me
	const botRows = raw.bot === null ? [] : rules.joinQueue(kept(rules, raw.botSessions ?? [], raw.bot, true), raw.bot, raw.jira,
		{ forBot: { person: me?.name ?? null, personDisplay: me?.display_name ?? null } })
	const joined = raw.live === null ? [] : rules.joinQueue(kept(rules, raw.sessions ?? [], raw.live, false), raw.live, raw.jira)
	return { joined, botRows }
}

/** A review list's lines from its rows, with the ones the pane hides until Show when `whole`. */
function reviewItems(rules, rows, nowMs, whole = false) {
	const drawn = r => {
		const action = rules.queueAction(r)
		const shown = rules.findingsShown(r, null, 99)
		return {
			status: [action === null ? '' : ACTIONS[action], spelled(shown.text)].filter(t => t !== '').join(' · '),
			tone: shown.color === 'warning' ? 'warn' : shown.dim === true ? 'dim' : null,
			yours: waitsOnYou(rules, r),
		}
	}
	return rules.groupRows(rules.queueRows(rows, whole, nowMs)).map(item => {
		const members = item.kind === 'pr' ? [item.row] : item.rows
		const shown = members.map(drawn)
		const prs = members.map((r, i) => line(r.pr, { title: r.title ?? '', author: r.author, verdict: verdictOf(r.verdict), status: shown[i].status, tone: shown[i].tone, at: r.activityAt }))
		const own = item.kind === 'pr' ? shown[0] : { status: `${members.length} PRs`, tone: null }
		return { kind: item.kind, key: item.key ?? null, status: own.status, tone: own.tone, yours: shown.some(s => s.yours), round_key: null, round_open: false, triage: null, prs }
	})
}

/**
 * What starting a triage on `key` would take: the pull requests drawn, then your others on the ticket, which the round
 * answers too; the session that would work it, or with none the environments one can be started in; and why it cannot be
 * started from here. `record`: the session read for the key (readAll's `records`).
 */
function triageOf(rules, key, drawn, work, record, relay, seen, nowMs) {
	const id = p => `${p.project}/${p.repo}/${p.id}`
	const byTicket = !rules.isPrKey(key)
	const prs = [...new Set([...drawn, ...(byTicket ? work.filter(p => (p.tickets ?? []).includes(key)) : [])].map(id))]
	const known = record?.record ?? null
	const { session, receiver } = sessionShown(rules, rules.targetOf(null, known, 'triage'), relay, seen, nowMs)
	const failed = record?.error !== undefined
	const unread = record === undefined
	const offer = known === null && !failed && !unread && byTicket && relay !== null ? ENVS.filter(env => rules.beatFresh(relay.beats, env, nowMs, seen)) : []
	const why = unread ? 'Its session has not been read yet. Refresh the list.'
		: failed ? `Its session could not be read: ${withoutPaths(record.error)}`
		: known !== null || offer.length > 0 ? null
		: byTicket ? 'No session has worked this ticket, and no cerebro session is open on your PC to start one.'
		: 'No session has worked this pull request. Start its triage at your desk.'
	return { key, prs, target: session, receiver, offer, why }
}

/**
 * Your own PRs' lines, each with where its round stands; `all`: with your drafts, parked PRs and those with no reviewers.
 * `roundLines`: what each round key's line was made from, hidden rows included, for the round drawn whole (drawRound).
 */
function ownItems(rules, raw, botRows, roundsRead, seen, nowMs, woken, untold) {
	const work = raw.live.my_work ?? []
	const { rounds, relay } = roundsRead
	// Asked for as another environment's, so sessions listed by a beat long gone count as none, not as still running.
	const running = rules.liveThere(relay, null, nowMs, seen)[HERE] ?? null
	const there = rules.liveThere(relay, HERE, nowMs, seen)
	const open = rules.openRoundKeys(rounds, running, nowMs, HERE, there)
	const atWork = rules.teammatesAtWork(raw.sessions, raw.live.me?.name ?? null, nowMs, botRows)
	const needsPerson = rules.needsPersonKeys(botRows)
	const move = (p, drawn) => rules.rowMove(drawn, p, atWork.get(rules.myWorkKey(p)) ?? null, p.review_bot_listed !== false && needsPerson.has(rules.myWorkKey(p)))
	// Only what the phone is given can be opened there; the pane reads any round when asked.
	const sent = new Set(wantedRounds(rules, rounds, work, nowMs).map(r => r.key))
	const unwoken = new Set((rounds ?? []).filter(r => !('error' in r) && untoldOf(untold, r) !== null).map(r => r.key))
	const itemsOf = rows => {
		const byKey = rules.rowRounds(rows, rounds, running, nowMs, HERE, { there, relay, seen, resolvable: raw.merges, woken, unwoken })
		const lines = new Map()
		const items = rules.groupMyWork(rows, open).map(item => {
			const members = item.kind === 'pr' ? [{ row: item.row, title: item.row.title }] : item.members.map(m => ({ row: m.row, title: rules.memberTitle(m) }))
			const key = item.key ?? rules.roundKeyOf(item.row, rows, open)
			const drawn = byKey.get(key) ?? null
			lines.set(key, { row: byKey.get(key), prs: members.map(m => m.row), atWork })
			const shown = members.map(m => move(m.row, item.kind === 'pr' ? drawn : null))
			const own = item.kind === 'pr' ? shown[0] : rules.ticketMove(drawn, members.length)
			return {
				kind: item.kind, key: item.key ?? null, status: own.text, tone: own.tone,
				yours: drawn === null ? members.some(m => m.row.waiting_on === 'me') : YOURS.has(drawn.glyph),
				round_key: key, round_open: sent.has(key) && (drawn?.press === 'open' || drawn?.title === 'open'),
				triage: drawn?.press === 'triage' ? triageOf(rules, key, members.map(m => m.row), work, raw.records?.[key], relay, seen, nowMs) : null,
				prs: members.map((m, i) => line(m.row, { title: m.title, verdict: verdictOf(m.row.approval_state), status: shown[i].text, tone: shown[i].tone, at: m.row.waiting_since })),
			}
		})
		return { items, lines }
	}
	const rows = rules.myWorkRows(work, false, rules.roundKept(work, rounds, running, nowMs, HERE, there, raw.startedAt ?? null))
	const hidden = work.length - rows.length
	const shown = itemsOf(rows)
	const all = hidden === 0 ? null : itemsOf(rules.myWorkRows(work, true))
	return { items: shown.items, all: all?.items ?? null, hidden, open, roundLines: (all ?? shown).lines }
}

/**
 * The lists for the phone, how many rows each hides, each list with those rows in it (`all`, null when it hides none), how many things wait on the person, and what the pane would announce
 * (`moves`, null while your own queue could not be read), and `roundLines` (ownItems), which is not for the phone. A list whose read failed is null. `seen`: the relay beats as
 * this bridge first saw them, handed back for the next call. `raw.startedAt`: when the read of your queue began. `woken`: the session the bridge last woke for each round key.
 * `untold`: what a session could not be told of, by round key.
 */
export function buildLists(rules, raw, roundsRead, seen, nowMs, woken = {}, untold = {}) {
	const beats = roundsRead.relay === null ? seen : rules.noteBeats(seen, roundsRead.relay.beats, nowMs)
	const { joined, botRows } = joinRows(rules, raw)
	const sections = rules.splitSections(joined, botRows)
	const lists = { mine: null, asked: null, bot: null }
	const hidden = { mine: 0, asked: 0, bot: 0 }
	const all = { mine: null, asked: null, bot: null }
	const review = name => {
		lists[name] = reviewItems(rules, sections[name], nowMs)
		hidden[name] = rules.claimedHidden(sections[name], { file: null, foreign: [] }, nowMs)
		if (hidden[name] > 0) all[name] = reviewItems(rules, sections[name], nowMs, true)
	}
	if (raw.bot !== null) review('bot')
	if (raw.live === null) return { lists, all, hidden, waiting: 0, moves: null, seen: beats, roundLines: new Map() }
	review('asked')
	const own = ownItems(rules, raw, botRows, roundsRead, beats, nowMs, woken, untold)
	lists.mine = own.items
	hidden.mine = own.hidden
	all.mine = own.all
	const work = raw.live.my_work ?? []
	const underWay = new Set(work.filter(p => own.open.has(rules.roundKeyOf(p, work, own.open))).map(p => `mine:${rules.myWorkKey(p)}`))
	const moves = rules.actionable(rules.withBotStanding(joined, botRows), raw.live).filter(m => !underWay.has(m.key))
	// What the lists mark as yours, as the pane's own titles count it: a PR reviewed unasked is announced but not counted.
	const asked = rules.queueRows(sections.asked, false, nowMs).filter(r => waitsOnYou(rules, r)).length
	const waiting = asked + lists.mine.filter(i => i.yours).length
	return { lists, all, hidden, waiting, moves, seen: beats, roundLines: own.roundLines }
}
