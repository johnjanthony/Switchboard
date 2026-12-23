// What follows a press after its relay request is left: a delivered request is cleared, the round of a triage nobody
// could take is dropped, and replies an approval on the phone covered are sent, as the pane does for its own presses.

import { helpers, sendCovered } from './presses.js'

// The environment the bridge runs in, as cerebro names it.
const HERE = 'WIN'

/**
 * One look, after the rounds and the relay were read. `made`: the bridge's own requests; `approved`: the rounds approved on
 * the phone whose replies may go by themselves, by `<key>#<round>`, each with the batch `left` for the person. Answers both
 * as they now stand; `refused`, why each refused triage was and its round, by key; `untold`, what was sent
 * with its session not told; and `wrote`, whether a round may have changed, so what
 * was read of it is old. `d` as for carryOut, and `log(text)`.
 */
export async function follow({ read, relay, made, approved }, d) {
	const h = helpers(d)
	const kept = []
	const refused = {}
	const untold = []
	let wrote = false
	for (const m of made) {
		const req = d.rules.relayOf(relay, m.key, HERE)
		if (req !== null && req.id !== m.id && req.next?.id === m.id) kept.push(m)
		// Cleared by a pane, or replaced by a later press: nothing is left of it to follow.
		if (req === null || req.id !== m.id) continue
		const outcome = req.result?.outcome
		if (outcome === 'delivered') {
			// Pinned to the press that was read: one made since keeps the request.
			const cleared = await h.tool('triage-store-tool/triage_store_tool.py', ['relay-clear', m.key, '--expect-id', m.id])
			if (cleared.error !== undefined) kept.push(m)
			continue
		}
		if (outcome === 'refused' && req.what === 'triage requested' && m.settled !== true) {
			refused[m.key] = { text: req.result.text, round: req.round }
			wrote = true
			kept.push({ ...m, settled: await dropRefused(req, h, d) })
			continue
		}
		kept.push(m)
	}
	const waiting = {}
	for (const [at, { left }] of Object.entries(approved)) {
		const key = at.slice(0, at.lastIndexOf('#'))
		const answer = read[key]
		const r = answer?.round
		// Unread this time: it may be there still.
		if (answer?.error !== undefined) waiting[at] = { left }
		if (r === undefined || `${key}#${r.round}` !== at || d.rules.isOver(r.phase)) continue
		const batch = r.batch_at ?? ''
		if (r.phase !== 'replies-ready' || left === batch) {
			waiting[at] = { left }
			continue
		}
		// Looked at once. Whatever comes of it, what is still there is the person's until the session writes it again.
		waiting[at] = { left: batch }
		const why = await holds(r, h)
		if (why !== null) {
			d.log(`${key}'s replies wait for a press: ${why}`)
			continue
		}
		wrote = true
		const sent = await sendCovered(key, r.round, r.view.pins.send, d)
		d.log(`${key}'s replies: ${sent.text}`)
		if (sent.made !== undefined) kept.push(sent.made)
		if (sent.untold !== undefined) untold.push(sent.untold)
	}
	return { made: kept, approved: waiting, refused, untold, wrote }
}

/** Why replies the approval covered do not go by themselves now; null when they may. */
async function holds(r, h) {
	const { can_press, auto_sendable, auto_send_reasons = [] } = r.view
	if (!auto_sendable) return auto_send_reasons.join('; ') || 'the store says no'
	if (!can_press.send.ok) return can_press.send.why ?? 'the store says no'
	return (await h.tool('triage-store-tool/triage_store_tool.py', ['respond-switch'])).json?.on === true ? null : 'Respond is off'
}

/** Drops the round a refused triage left behind, unless somebody took it up meanwhile; whether that is settled. */
async function dropRefused(req, h, d) {
	try {
		const r = await h.show(req.key)
		if (r.round !== req.round || r.phase !== 'requested' || r.owner !== null) return true
		await h.store(['drop', req.key, '--expect-round', String(r.round), '--expect-rev', String(r.rev)])
		return true
	} catch (err) {
		// Refused: it moved on. Anything else is tried again at the next look.
		if (err.state !== 'refused') d.log(`the round of ${req.key}'s refused triage could not be dropped: ${err.message}`)
		return err.state === 'refused'
	}
}
