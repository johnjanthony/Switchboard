// What the triage page words in code of its own that nothing outside it can call: its title, and the lines under a press.
// Repeated here, so a change to those words there is made here too.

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

/**
 * Where round `r` stands, as the title says it after the key: what its line in the list leads with (`move`, null for
 * nothing), else its phase, then its rows and its open questions. A move that is the question gives its place to their count.
 */
export function titleParts(roundRules, r, move) {
	const open = r.view.open_questions.length
	const rows = r.rows.length > 0 ? [counted(r.rows.length, 'row')] : []
	const asks = open > 0 ? [counted(open, 'question')] : []
	if (open > 0 && move?.startsWith('question')) return [...asks, ...rows]
	const isOffer = r.mode === 'offer' && r.phase === 'sent'
	return [move ?? (isOffer ? 'resolve' : phaseWords(roundRules, r.phase)), ...rows, ...asks]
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
