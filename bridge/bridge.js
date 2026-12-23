// The bridge's loop: when to read, what to keep when a read fails, what to post to the Switchboard service, and what is new
// enough to announce. Everything outside itself comes in through `d`, so the tests run it over a fake world.

import { buildLists } from './lists.js'

export const READ_EVERY_MS = 5 * 60_000
// How long to wait before sending again what the service answered but did not take (Firebase unreachable, say).
const RESEND_AFTER_MS = 30_000

/**
 * `d`: `load()` cerebro's code as it is on disk now; `readAll(rules, rounds, now)` and `readRounds()`, one cycle's reads;
 * `folderTimes()`, which changes when a round or a relayed press does; `getCommands()`, null while the service is not
 * answering; `post(snapshot)`, whether it was taken; `state`, the announced keys across restarts; `now()`; `log(text)`.
 */
export function createBridge(d) {
	let code = null // cerebro's code as last loaded
	let codeError = null
	let raw = null // the last good answer of each read
	let rounds = { rounds: null, relay: null, error: null }
	let readAt = { mine: null, bot: null }
	let seen = {}
	let built = { lists: { mine: null, asked: null, bot: null }, hidden: { mine: 0, asked: 0, bot: 0 }, waiting: 0 }
	let keys // what was waiting when last announced; undefined until loaded, null on a first run
	let times = null
	let lastReadStart = null
	let reading = null
	let wanted = false
	let pending = null // a snapshot the service has not taken yet, and the keys to store once it has
	let last = null
	let refusedAt = null
	let instance = null
	let down = false

	/** Makes the snapshot from what is held now. `fresh`: it follows a read, so what newly waits may be announced. */
	function publish(fresh) {
		// A post still waiting may hold an announcement nobody has heard: a later snapshot carries it on.
		let announce = pending?.snapshot.announce ?? null
		let next = pending?.keys ?? null
		if (code !== null && raw !== null) {
			try {
				const { rules } = code
				const lists = buildLists(rules, raw, rounds, seen, d.now())
				built = lists
				seen = lists.seen
				if (fresh && lists.moves !== null) {
					const found = rules.entered(keys === null ? null : { keys }, lists.moves, raw.live)
					next = found.keys
					announce = found.moves.length > 0 ? rules.notificationBody(found.moves) : null
				}
			} catch (err) {
				codeError = err.message
				d.log(`cerebro's code could not make the lists: ${err.stack ?? err.message}`)
			}
		}
		last = {
			v: 1, cerebro: { commit: code?.commit ?? null, fingerprint: code?.fingerprint ?? null },
			read_at: readAt,
			errors: { cerebro: codeError, mine: raw?.errors.mine ?? null, bot: raw?.errors.bot ?? null, jira: raw?.errors.jira ?? null, rounds: rounds.error },
			lists: built.lists, hidden: built.hidden, waiting: built.waiting, announce,
		}
		pending = { snapshot: last, keys: next }
	}

	async function send() {
		if (pending === null || (refusedAt !== null && d.now() - refusedAt < RESEND_AFTER_MS)) return
		const sent = pending
		refusedAt = (await d.post(sent.snapshot)) ? null : d.now()
		if (refusedAt !== null) return
		if (sent.keys !== null) {
			keys = sent.keys
			await d.state.save(keys)
		}
		if (pending === sent) pending = null
	}

	/** A failed read keeps what the last good one of the same kind answered, so its list stays, marked with the error. */
	function keep(now, at) {
		const mine = now.errors.mine === null
		const bot = now.errors.bot === null
		const from = (ok, field) => (ok ? now[field] : raw?.[field] ?? null)
		const jiraLost = now.errors.jira !== null && Object.keys(now.jira).length === 0
		raw = {
			sessions: from(mine, 'sessions'), live: from(mine, 'live'), merges: from(mine, 'merges') ?? {},
			jira: (mine && !jiraLost ? now.jira : raw?.jira) ?? {},
			botSessions: from(bot, 'botSessions'), bot: from(bot, 'bot'), errors: now.errors,
		}
		readAt = { mine: mine ? at : readAt.mine, bot: bot ? at : readAt.bot }
	}

	function takeRounds(read) {
		rounds = read.error === null ? read : { ...rounds, error: read.error }
	}

	async function read() {
		const before = JSON.stringify(raw?.errors ?? null)
		try {
			code = await d.load()
			codeError = null
		} catch (err) {
			if (codeError !== err.message) d.log(`cerebro's code did not load: ${err.message}`)
			codeError = err.message
			publish(false)
			return
		}
		takeRounds(await d.readRounds())
		keep(await d.readAll(code.rules, rounds.rounds, d.now()), new Date(d.now()).toISOString())
		if (JSON.stringify(raw.errors) !== before) d.log(`read: ${JSON.stringify(raw.errors)}`)
		publish(true)
	}

	/** One look, every two seconds: the phone's requests, a read when one is due, a round that changed, and what is unsent. */
	async function tick() {
		if (keys === undefined) keys = await d.state.load()
		const asked = await d.getCommands()
		if (asked === null) {
			if (!down) d.log('the Switchboard service is not answering')
			down = true
		} else {
			if (down) {
				d.log('the Switchboard service answers again')
				refusedAt = null
			}
			down = false
			// Another process answers than last time: it holds no lists yet, and heard any announcement before it stopped.
			if (instance !== null && asked.instance !== instance && last !== null && pending === null) {
				pending = { snapshot: { ...last, announce: null }, keys: null }
			}
			instance = asked.instance
			// A read already out answers a request made while it runs.
			if (reading === null && asked.commands.some(c => c.action === 'refresh')) wanted = true
		}
		const now = d.now()
		if (reading === null && (wanted || lastReadStart === null || now - lastReadStart >= READ_EVERY_MS)) {
			wanted = false
			lastReadStart = now
			times = await d.folderTimes()
			reading = read()
				.catch(err => d.log(`a read failed: ${err.stack ?? err.message}`))
				.then(send)
				.catch(err => d.log(`the lists could not be sent: ${err.message}`))
				.finally(() => { reading = null })
			return
		}
		const changed = await d.folderTimes()
		if (changed !== times && reading === null) {
			times = changed
			takeRounds(await d.readRounds())
			publish(false)
		}
		if (!down && reading === null) await send()
	}

	return { tick, settled: () => reading ?? Promise.resolve() }
}
