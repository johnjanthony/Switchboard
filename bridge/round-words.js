// What the triage page words in code of its own that nothing outside it can call: its title, the lines under a press, and
// what it says of a pull request, a row, a reply and an earlier round. Repeated here, so a change to those words there is
// made here too: the tests hold each to the page's own. `roundRules`: the page's functions that can be called, or null.

const counted = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** A phase as the page names it; by its stored name while the page's code (`roundRules`) is not there, or fails on it. */
export function phaseWords(roundRules, phase) {
	if (roundRules != null) {
		try {
			return roundRules.phaseWords(phase)
		} catch { /* its stored name says the same, less well: no reason to lose the round */ }
	}
	return phase.replaceAll('-', ' ')
}

/** Whether round `r` is an offer to resolve that waits: it holds no triage, only the offer. */
export const isOffer = r => r.mode === 'offer' && r.phase === 'sent'

/**
 * Where round `r` stands, as the title says it after the key: what its line in the list leads with (`move`, null for
 * nothing), else its phase, then its rows and its open questions. A move that is the question gives its place to their count.
 */
export function titleParts(roundRules, r, move) {
	const open = r.view.open_questions.length
	const rows = r.rows.length > 0 ? [counted(r.rows.length, 'row')] : []
	const asks = open > 0 ? [counted(open, 'question')] : []
	if (open > 0 && move?.startsWith('question')) return [...asks, ...rows]
	return [move ?? (isOffer(r) ? 'resolve' : phaseWords(roundRules, r.phase)), ...rows, ...asks]
}

/**
 * Why replies whose approval covered their send wait for a press all the same, in the store's words, each said once; null
 * when it did not cover it, or nothing but an open question is in the way, which is said as one to answer.
 */
function leftWhy(r) {
	if (r.presses?.approve?.covers_send !== true) return null
	const { auto_sendable, auto_send_reasons, can_press: { send }, open_questions } = r.view
	const asked = new Set(open_questions.map(q => `question ${q} is open`))
	const said = [...(auto_sendable ? [] : auto_send_reasons ?? []), ...(send.ok || send.why == null ? [] : [send.why])]
	const why = new Set(said.filter(x => !asked.has(x)))
	return why.size > 0 ? [...why].join('; ') : null
}

/**
 * The lines under the press `which` of round `r`, in order, as `{ text, warn }`: what it grants, then why it waits.
 * `respondOn`: an approval sends the replies too, and replies that wait were left by that switch.
 */
export function pressUnder(r, which, respondOn) {
	const label = (r.view.labels[which] ?? '').replace(/^(?:APPROVED|SEND|RESOLVE):?\s*/, '').trim()
	const grants = [label, which === 'approve' && respondOn ? 'sends the replies' : ''].filter(x => x !== '').join(', ')
	const check = r.view.can_press[which]
	const reason = check.ok ? null : check.why ?? null
	const isQuestion = reason?.startsWith('question ') === true
	const open = r.view.open_questions.length
	const left = which === 'send' ? leftWhy(r) : null
	const warnings = [
		!check.ok && (open > 0 || isQuestion) ? `answer ${counted(Math.max(1, open), 'question')} first` : null,
		// What it was left for holds the refusal too.
		left === null && !isQuestion ? reason : null,
		left === null ? null : `${respondOn ? 'Respond left this for you' : 'Waits for your press'}: ${left}`,
	]
	return [...(grants === '' ? [] : [{ text: grants, warn: false }]), ...warnings.filter(w => w !== null).map(text => ({ text, warn: true }))]
}

/** Why the round does nothing on pull request `pr`, null where it works; no warning where that is because nothing is owed. */
export function prStop(r, pr) {
	const stop = r.prs.find(p => p.pr === pr)?.stop
	if (stop == null) return null
	return /^nothing owed\b/.test(stop) ? { text: stop, warn: false } : { text: `stopped: ${stop}`, warn: true }
}

/** Pull request `pr`'s details, a line each: its hold in draft, then what an approval pushes to it and picks onto it. */
export function prDetails(r, pr) {
	const p = r.prs.find(x => x.pr === pr)
	const held = p !== undefined && p.stop == null && p.hold === true
	return [
		...(held ? [`hold in draft until the replies post${p.hold_struck === true ? ' (struck)' : ''}`] : []),
		...r.pushes.filter(x => x.pr === pr).map(x => `push ${x.branch}`),
		...(r.cherry_picks ?? []).filter(x => x.onto_pr === pr).map(x => `cherry-pick ${x.row} onto ${x.branch}`),
	]
}

// By the verdicts the page knows, which is also how one it does not know is told.
const REASONING_TITLES = {
	fix: 'Fix reasoning', refuted: 'Refuted reasoning', 'push-back': 'Push back reasoning', defer: 'Deferred reasoning', ask: 'Ask reasoning',
	'no-reply': 'No reply reasoning',
}
const isKnown = verdict => Object.hasOwn(REASONING_TITLES, verdict)
const REREVIEWS = { likely: 're-review', 'after-fix': 're-review TBD' }

/** What the reasoning of a row is titled, by the session's own verdict. */
export const reasoningTitle = verdict => (isKnown(verdict) ? REASONING_TITLES[verdict] : 'Reasoning')

/** What the store and the page name the top-level comment by, where a reply goes by its thread's id. */
export const TOP_COMMENT = '@top-comment'

/**
 * A text the person may edit, a thread's reply or the top-level comment by `id`, as it posts: `own`, the session's words at
 * `rev`; `whose` words post, by the store's view: `current` for the person's edit, `stale` once the session rewrote its own,
 * else `none`; and `text`, those words. Null when round `r` holds none. A store that keeps no edit of the comment gives
 * neither its `rev` nor a view of it.
 */
export function postedAs(r, id) {
	const isTop = id === TOP_COMMENT
	const item = isTop ? r.batch?.top_comment : r.batch?.threads?.find(t => t.id === id)
	if (item == null) return null
	const own = isTop ? item.text : item.reply
	const seen = isTop ? r.view.top_comment : r.view.threads?.find(v => v.id === id)
	const whose = item.edit == null || seen?.edited !== true ? 'none' : seen.edit_stale === false ? 'current' : 'stale'
	return { rev: item.rev ?? 0, own, whose, text: whose === 'current' ? item.edit.text : own }
}

/** What posts on a row while the replies wait: a reply, the person's edit of it, or none; null in any other phase. */
function replyNote(r, row, roundRules) {
	if (r.phase !== 'replies-ready' || r.batch == null) return null
	const thread = roundRules.threadFor(r, row.id)
	return thread === null ? 'no reply' : postedAs(r, thread.id).whose === 'current' ? 'your edit' : 'reply'
}

/**
 * What a row says after its request, a note each; none without `roundRules`. `view`: the row as the store sees it. The
 * page's warning mark before two of them is left out: the phone colours the line.
 */
export function rowSaid(r, row, view, roundRules) {
	if (roundRules == null) return []
	const effective = view?.effective ?? row.verdict
	const { defer } = row
	return [
		replyNote(r, row, roundRules),
		isKnown(effective) ? null : `verdict: ${effective}`,
		view?.overruled ? 'your ruling' : null,
		view?.ruling_stale ? 'stale' : null,
		r.phase === 'replies-ready' && !row.gone && view?.needs_verdict === true ? 'needs a verdict' : null,
		effective === 'defer' && defer != null ? defer.ticket ?? `new in ${defer.project} · ${defer.priority ?? 'default'}` : null,
		row.rereview == null ? null : REREVIEWS[row.rereview] ?? `re-review: ${row.rereview}`,
		row.bot && isKnown(effective) && effective !== 'fix' && effective !== 'no-reply' ? 'left open for the bot' : null,
		row.twin == null ? null : `also ${row.twin}`,
		row.gone ? 'gone' : null,
	].filter(note => note !== null)
}

/** Where a row's comment is; null when the round does not say. */
export function rowLocation(row) {
	if (row.path === undefined) return null
	if (row.path === null) return 'Comment on the whole PR'
	return row.line == null ? `${row.path} (whole file)` : `${row.path}:${row.line}${row.orphaned === true ? ' (line changed since)' : ''}`
}

/** A pull request by name; as the store spells it without `roundRules`. */
const named = (roundRules, pr) => (roundRules == null ? pr : roundRules.prName(pr))

/** What goes with a reply, a line each: its tasks, commits and tests; none without `roundRules`. */
export function threadFacts(thread, roundRules) {
	if (roundRules == null) return []
	return [
		...(thread.tasks ?? []).map(t => (t.action === 'resolve' ? `resolves task ${t.task}` : `leaves task ${t.task} open`)),
		...(thread.commits ?? []).map(c => `${c.sha} ${c.subject} (${named(roundRules, c.pr)})`),
		...(thread.tests == null || thread.tests === '' ? [] : [`Tests: ${thread.tests}`]),
	]
}

/** An approval the session asks to clear. */
export function resetLine(x, roundRules) {
	const why = x.reason == null || x.reason === '' ? '' : ` - ${x.reason}`
	return `${x.reviewer}'s approval on ${named(roundRules, x.pr)}${why}${x.struck ? ' (kept)' : ''}`
}

/** A ticket the session would file or label, and the rows its thread answers, else that thread's pull request. */
export function ticketLine(r, x, roundRules) {
	const thread = x.thread == null ? undefined : (r.batch?.threads ?? []).find(t => t.id === x.thread)
	const rows = (thread?.rows ?? []).filter(id => r.rows.some(row => row.id === id))
	const answers = thread === undefined ? '' : rows.length > 0 ? ` (answers ${rows.join(', ')})` : ` (on ${named(roundRules, thread.pr)})`
	if (x.action === 'label') return `labels ${x.key ?? x.summary ?? x.id}${answers}`
	const kind = [x.type, x.priority].filter(v => v != null).join(', ')
	return `files a ${x.project == null ? '' : `${x.project} `}ticket${kind === '' ? '' : ` (${kind})`}: ${x.summary ?? ''}${answers}`
}

const STARTED = { chat: 'started in chat', pane: 'started from the pane', offer: 'offered with no triage' }

/** An earlier round's label: its number, its phase, the day it was last written and how it began. */
export function pastLabel(roundRules, x) {
	const day = typeof x.updated_at === 'string' ? x.updated_at.slice(0, 10) : ''
	return [`Round ${x.round}`, phaseWords(roundRules, x.phase), day, STARTED[x.mode] ?? ''].filter(w => w !== '').join(' · ')
}
