// What the rounds newly need of the person, each said once.

import { withoutPaths } from './rounds.js'

// The environment the bridge runs in, as cerebro names it.
const HERE = 'WIN'

/**
 * `{ events: [{ id, key, text }], heard }`: what is new against `heard`, the ids already said (null on a first run, which
 * says nothing), and the ids to hold next time. An id is held while its round or request is there, so something that
 * comes back after a failed read or check is not said again.
 *
 * `c`: `drawn`, the rounds as the phone gets them, and `read`, as the store gave them; `relay` and `seen`; `made`, the
 * bridge's own relay requests; `approved`, the approvals that cover the send; `nowMs`.
 */
export function roundEvents(rules, c, heard) {
	const before = new Set(heard ?? [])
	const found = []
	// Held without being said: the round waits on the same thing for another reason, which is said instead.
	const quiet = []
	const rounds = new Set()
	for (const [key, d] of Object.entries(c.drawn)) {
		const at = `${key}#${d.round}`
		rounds.add(at)
		const r = c.read[key]?.round
		if (d.problem !== null || r === undefined) continue
		const say = (id, text) => found.push({ id, key, text: `${key}: ${text}` })
		const open = r.view.open_questions
		for (const q of open) say(`question:${at}#${q}`, 'a question about the triage')
		const waits = open.length > 0 ? id => quiet.push(id) : say
		if (r.phase === 'triage-ready') {
			// An answer the session still has to apply holds Approve back, for minutes maybe: the triage is ready once it is
			// there. Where it is there as soon as the last question is answered, the person answering it knows.
			const held = !r.view.can_press.approve.ok
			if (open.length > 0) quiet.push(`asked:${at}`)
			else if (held && before.has(`asked:${at}`)) quiet.push(`applying:${at}`)
			else if (before.has(`asked:${at}`) && !before.has(`applying:${at}`)) quiet.push(`triage:${at}`)
			else say(`triage:${at}`, 'the triage is ready')
		}
		if (r.phase === 'replies-ready') {
			const batch = r.batch_at ?? ''
			const goes = c.approved[at] !== undefined && c.approved[at].left !== batch
			if (!goes) waits(`send:${at}#${batch}`, 'the replies wait for you to respond')
		}
		if (d.press?.which === 'resolve') say(`resolve:${at}#${r.report_rev}`, 'ready to resolve')
		if (r.phase === 'failed') say(`failed:${at}#${r.failure?.at ?? ''}`, `the round failed: ${r.failure?.step ?? 'unknown'}`)
	}
	const requests = new Set()
	for (const { key, id } of c.made) {
		const req = rules.relayOf(c.relay, key, HERE)
		if (req === null || req.id !== id) continue
		requests.add(id)
		const outcome = req.result?.outcome
		if (outcome === undefined || outcome === 'delivered') continue
		const fresh = rules.beatFresh(c.relay.beats, req.env, c.nowMs, c.seen)
		found.push({ id: `relay:${id}#${outcome}`, key, text: `${key}: ${withoutPaths(rules.relayLine(req, fresh, req.env))}` })
	}
	const there = id => {
		const [, kind, about] = /^(\w+):(.*)$/.exec(id) ?? []
		return kind === 'relay' ? requests.has(about.split('#')[0]) : rounds.has(about?.split('#').slice(0, 2).join('#'))
	}
	const kept = [...before].filter(there)
	return {
		events: heard === null ? [] : found.filter(e => !before.has(e.id)),
		heard: [...new Set([...kept, ...found.map(e => e.id), ...quiet])],
	}
}
