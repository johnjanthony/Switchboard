// The bridge's loop: when to read, what to keep when a read fails, what to post to the Switchboard service, what is new
// enough to announce, and the phone's presses, one at a time. Everything outside itself comes in through `d`, so the tests
// run it over a fake world.

import { createHash } from 'node:crypto'

import { drawAuto, noAuto } from './auto.js'
import { AUTO_ACTIONS } from './auto-write.js'
import { roundEvents } from './events.js'
import { buildLists } from './lists.js'
import { offeredRounds } from './reads.js'
import { drawRound, heldSessions, untoldOf, wantedRounds, withoutPaths } from './rounds.js'

export const READ_EVERY_MS = 5 * 60_000
// How long to wait before sending again what the service answered but did not take (Firebase unreachable, say).
const RESEND_AFTER_MS = 30_000
// How often rounds at work or unread, and presses on their way, are looked at though no folder changed: a stall writes nothing.
const LOOK_EVERY_MS = 30_000
// How long a key's earlier rounds go out with its round after the phone asked for them: they are posted whole each time.
const EARLIER_KEPT_MS = 30 * 60_000

// What the phone asks for that changes nothing.
const REFRESHES = new Set(['refresh', 'auto_refresh'])

// The phases whose round says whether an approval sends the replies too: on its press, or in what comes next.
const SAYS_RESPOND = new Set(['triage-ready', 'approved', 'fixing', 'replies-ready'])

/** Each error of `errors` as it is posted: without where on this machine a file is. */
const withoutWhere = errors => Object.fromEntries(Object.entries(errors).map(([of, why]) => [of, why === null ? null : withoutPaths(why)]))

const without = (map, key) => Object.fromEntries(Object.entries(map).filter(([k]) => k !== key))

/**
 * `d`: `load()` cerebro's code as it is on disk now, the usage page's part of it (`auto`) null when it did not load, with why
 * (`autoError`), and likewise its part for what a round's screen says (`round`, `roundError`); `readLocal(auto)` and
 * `readShared(before)`, what the usage page shows (auto.js); `changeAuto(command, auto)`, a
 * change made on it (auto-write.js); `settingsTime()`, which changes
 * when the auto mode's settings do; `readAll(rules, rounds, now)` and `readRounds()`, one cycle's reads;
 * `readWhole(wanted)`, those rounds whole; `readMerges(rules, offered)`; `respondOn()`; `folderTimes()`, which changes when a
 * round or a relayed press does; `getCommands()`, null while the service is not answering; `post(snapshot)` and
 * `postResult(id, result)`, whether it was taken; `carryOut(command, context)` and `follow(input, context)` (presses.js,
 * follow.js); `state`, what is remembered across restarts (state.js); `now()`; `log(text)`.
 */
export function createBridge(d) {
	let code = null // cerebro's code as last loaded
	let codeError = null
	let raw = null // the last good answer of each read
	let rounds = { rounds: null, relay: null, error: null }
	let readAt = { mine: null, bot: null }
	let seen = {}
	// The lists as last made, with the time of the read each came from.
	let built = { lists: { mine: null, asked: null, bot: null }, all: { mine: null, asked: null, bot: null }, hidden: { mine: 0, asked: 0, bot: 0 }, waiting: 0, readAt }
	let roundLines = null // what your own list holds of each round key, for its round (lists.js); null until it is made here
	let keys = null // what was waiting when last announced; null on a first run
	let keysAt = 0
	let loaded = false
	let times = null
	let lastReadStart = null
	let reading = null
	let asksRead = false
	let endedAt = null // when a round was last seen to have ended, which changes its pull requests on Bitbucket
	let pending = null // a snapshot the service has not taken yet, and the keys to store once it has
	let last = null
	let refusedAt = null
	let instance = null
	let down = false
	let saveError = null
	// The rounds the phone gets, as listed and whole; null until they have been read once.
	let wanted = null
	let whole = {}
	let respondOn = false
	let lastLook = 0
	let heard = null // the round events already said; null on a first run
	let made = []
	let approved = {}
	let woken = {}
	let refused = {}
	let untold = {}
	// The earlier rounds the phone asked for, by key, with the round they were asked on and when: of the last key asked for
	// alone, since they are posted whole. Never saved.
	let earlier = {}
	let local = null // the auto mode's settings and the usage readings, as last read
	let shared = null // the team, as last read
	let settingsAt = null
	let teaming = null
	let paging = Promise.resolve()
	let results = [] // what the service has not taken yet of the presses' outcomes
	let presses = Promise.resolve()
	let turn = Promise.resolve()
	let loading = null
	let sending = null
	let telling = null
	let saving = Promise.resolve()

	/** The folders' times, or the ones last seen when they cannot be looked at: the next read says what is wrong. */
	const folders = () => d.folderTimes().catch(() => times)

	/** `made` with the lists this run has not read yet, after a restart, filled from the ones made before it. */
	function withLast(made) {
		const lists = { ...made.lists }
		const all = { ...made.all }
		const hidden = { ...made.hidden }
		for (const name of ['mine', 'asked', 'bot']) {
			if (lists[name] === null && built.lists[name] !== null) {
				lists[name] = built.lists[name]
				all[name] = built.all[name]
				hidden[name] = built.hidden[name]
			}
		}
		return {
			lists, all, hidden, waiting: raw.live === null ? built.waiting : made.waiting,
			readAt: { mine: readAt.mine ?? built.readAt.mine, bot: readAt.bot ?? built.readAt.bot },
		}
	}

	/** Runs `work` once what was given here before it is done: looks at the rounds never overlap. */
	function inTurn(work) {
		const run = turn.then(work)
		turn = run.catch(() => {})
		return run
	}

	/** cerebro's code as it is on disk now; two askers share one load. */
	function loadCode() {
		loading ??= d.load().finally(() => { loading = null })
		return loading
	}

	/** What a press and its follow-up are judged by. */
	const context = () => ({ rules: code.rules, rounds: rounds.rounds, relay: rounds.relay, seen, myWork: raw?.live?.my_work ?? [], woken, untold, roundRules: code.round ?? null })

	/** Saves the state, one write at a time, each as things stand when its turn comes: two at once would share a file. */
	function persist() {
		saving = saving.then(saveOnce)
		return saving
	}

	async function saveOnce() {
		// What was announced is known here whether or not the file takes it; only a restart would announce it again.
		try {
			await d.state.save({ keys, at: keysAt, shown: built, events: heard, made, approved, woken, refused, untold })
			saveError = null
		} catch (err) {
			if (saveError !== err.message) d.log(`the state could not be saved: ${err.message}`)
			saveError = err.message
		}
	}

	/** The pull requests the lists were made from that have an address, for those of what a round names. */
	const listedPrs = () => [...(raw?.live?.my_work ?? []), ...(raw?.live?.open ?? []), ...(raw?.bot?.open ?? [])]
		.filter(p => p.url != null).map(({ project, repo, id, url }) => ({ project, repo, id, url }))

	/**
	 * The rounds as the phone draws them, and what they newly need of the person; null rounds until they were read once.
	 * `mine`: your own list as it is sent, hidden rows included, whose lines hold the triage each round's next one is.
	 */
	function drawRounds(mine) {
		if (code === null || wanted === null) return { drawn: null, events: [], heard, held: null }
		const { rules } = code
		// Asked for on one round of a key: over with it, with the key, or in time.
		const isKept = ([key, e]) => d.now() - e.at < EARLIER_KEPT_MS && wanted.some(r => r.key === key && r.round === e.round)
		earlier = Object.fromEntries(Object.entries(earlier).filter(isKept))
		const c = {
			relay: rounds.relay, seen, nowMs: d.now(), merges: raw?.merges ?? {}, respondOn, woken, untold,
			roundRules: code.round ?? null, roundError: code.roundError ?? null, listedPrs: listedPrs(),
		}
		const keyPrsOf = key => (roundLines?.get(key)?.prs ?? []).map(p => rules.myWorkKey(p))
		const lineOf = key => {
			const held = roundLines?.get(key)
			// One the listing cannot read has a line that says that, and the round may have been read whole all the same.
			const unlisted = rounds.rounds?.some(r => r.key === key && 'error' in r) === true
			return held === undefined || unlisted ? null : { ...held, triage: mine?.find(i => i.round_key === key)?.triage ?? null }
		}
		const drawn = Object.fromEntries(wanted.map(listed => {
			const answer = whole[listed.key] ?? { error: 'it was not read' }
			try {
				return [listed.key, drawRound(rules, answer, { ...c, listed, line: lineOf(listed.key), keyPrs: keyPrsOf(listed.key), earlier: earlier[listed.key] })]
			} catch (err) {
				d.log(`${listed.key}'s round could not be drawn: ${err.stack ?? err.message}`)
				return [listed.key, drawRound(rules, { error: err.message }, { ...c, listed, line: null })]
			}
		}))
		return { drawn, held: heldSessions(rules, whole), ...roundEvents(rules, { drawn, read: whole, relay: c.relay, seen, made, approved, nowMs: c.nowMs }, heard) }
	}

	/**
	 * Reads the rounds and the relay, follows up the presses made here, and makes the snapshot. `fresh`: it follows a read of
	 * the lists. `quiet`: a snapshot that says nothing new is not sent.
	 */
	async function look({ fresh = false, quiet = false } = {}) {
		lastLook = d.now()
		// As they stood before the listing was read: a press that lands from here on is not in it, and is left alone.
		const before = { made, approved, woken, untold }
		const read = await d.readRounds()
		takeRounds(read)
		if (read.error === null && code !== null) {
			const { rules } = code
			const work = raw?.live?.my_work ?? null
			seen = rules.noteBeats(seen, read.relay.beats, d.now())
			// A round this listing could not read was there a moment ago, and is there still.
			const unreadable = new Set(read.rounds.filter(r => 'error' in r).map(r => r.key))
			const kept = () => (wanted ?? []).filter(r => unreadable.has(r.key))
			const want = [...wantedRounds(rules, read.rounds, work, d.now()), ...kept()]
			whole = await d.readWhole(want)
			wanted = want
			if (want.some(r => SAYS_RESPOND.has(r.phase))) respondOn = await d.respondOn()
			// A round sent since the last read of the lists has no merge check yet.
			const unchecked = work === null ? [] : offeredRounds(read.rounds, work).filter(r => raw.merges[rules.resolveKey(r.key, r.round, r.resolve.report_rev)] === undefined)
			if (unchecked.length > 0) {
				const checked = await d.readMerges(rules, unchecked)
				raw = { ...raw, merges: { ...raw.merges, ...checked } }
			}
			if (await followUp(read, want, before)) {
				// Read again: what was read before the follow-up would show, and announce, a round as it no longer stands.
				const after = await d.readRounds()
				if (after.error === null) {
					takeRounds(after)
					const still = [...wantedRounds(rules, after.rounds, work, d.now()), ...kept()]
					whole = await d.readWhole(still)
					wanted = still
				}
			}
		}
		publish(fresh, quiet)
	}

	const holdUntold = ({ key, round, phase = null, what, env }) => { untold = { ...untold, [key]: { round, phase, what, env } } }

	/**
	 * Follows up the presses made here, `before` as they stood when `read` was; whether that may have changed a round. What a
	 * press has added since is kept as it is.
	 */
	async function followUp(read, want, before) {
		const was = JSON.stringify([made, approved, woken, refused, untold])
		const left = await d.follow({ read: whole, relay: read.relay, made: before.made, approved: before.approved }, context())
		made = [...left.made, ...made.filter(m => !before.made.includes(m))]
		approved = { ...left.approved, ...Object.fromEntries(Object.entries(approved).filter(([at]) => !(at in before.approved))) }
		refused = { ...refused, ...left.refused }
		// Once a round has an owner, that is who works it.
		const added = (map, key, old) => map[key] !== old[key]
		woken = Object.fromEntries(Object.entries(woken).filter(([key]) => added(woken, key, before.woken) || want.some(r => r.key === key && r.owner == null)))
		// It is about one phase of one round: over once the round goes on. One made while the round could not be read, or kept
		// from before the phase was, takes the phase the round is in now. A listing that cannot read the round settles neither:
		// `want` then has its line from an earlier look, which may be from before the press.
		const unread = key => read.rounds.some(r => r.key === key && 'error' in r)
		untold = Object.fromEntries(Object.entries(untold).flatMap(([key, u]) => {
			if (added(untold, key, before.untold) || unread(key)) return [[key, u]]
			const r = want.find(w => w.key === key && untoldOf(untold, w) !== null)
			return r === undefined ? [] : [[key, { ...u, phase: r.phase }]]
		}))
		for (const one of left.untold ?? []) holdUntold(one)
		// A later round, started anywhere, is the answer to it.
		refused = Object.fromEntries(Object.entries(refused).filter(([key, f]) => !read.rounds.some(r => r.key === key && r.round > f.round)))
		if (JSON.stringify([made, approved, woken, refused, untold]) !== was) await persist()
		return left.wrote === true
	}

	/** Why the last triage asked for here was refused, on the line that offers another. */
	const withRefusals = items => items?.map(i => (i.triage == null ? i : { ...i, triage: { ...i.triage, last: refused[i.triage.key]?.text ?? null } })) ?? null

	/** The usage page from what is held now; null before its first read. */
	function drawPage() {
		if (code === null) return codeError === null ? null : noAuto(codeError)
		if (code.auto == null) return noAuto(code.autoError ?? 'cerebro has no code for this page')
		if (local === null) return null
		try {
			return drawAuto(code.auto, code.rules, { local, shared }, raw, rounds, seen, d.now(), woken)
		} catch (err) {
			d.log(`the usage page could not be drawn: ${err.stack ?? err.message}`)
			return noAuto(err.message)
		}
	}

	async function readSettings() {
		settingsAt = await d.settingsTime().catch(() => null)
		if (code?.auto != null) local = await d.readLocal(code.auto)
		// Whether an Approve covers the send is one of these settings, and is said on the round.
		if (wanted?.some(r => SAYS_RESPOND.has(r.phase))) respondOn = await d.respondOn()
	}

	/** Sends the page as it now stands. Before the first read of the lists nothing goes: the first snapshot carries it. */
	async function tellPage() {
		if (last === null) return
		await inTurn(() => publish(false, true))
		await send()
		// The send under way may have been an earlier snapshot's.
		if (pending !== null) await send()
	}

	/** Reads the team, which can take a while, and shows it when it lands; a second asker shares the read under way. */
	function readTeam() {
		teaming ??= d.readShared(shared)
			.then(async read => {
				shared = read
				await tellPage()
			})
			.catch(err => d.log(`the team could not be read: ${err.stack ?? err.message}`))
			.finally(() => { teaming = null })
		return teaming
	}

	/** Makes the snapshot from what is held now. `fresh`: it follows a read, so what newly waits may be announced. */
	function publish(fresh, quiet = false) {
		// A post still waiting may hold an announcement nobody has heard: a later snapshot carries it on.
		let announce = pending?.snapshot.announce ?? null
		let announceId = pending?.snapshot.announce_id ?? null
		let next = pending?.keys ?? null
		if (code !== null && raw !== null) {
			try {
				const { rules } = code
				const made = buildLists(rules, raw, rounds, seen, d.now(), woken, untold)
				built = withLast(made)
				roundLines = made.roundLines
				seen = made.seen
				if (fresh && made.moves !== null) {
					const found = rules.entered(keys === null ? null : { keys }, made.moves, raw.live)
					next = found.keys
					announce = found.moves.length > 0 ? rules.notificationBody(found.moves) : null
					// The same until the service takes it, so one it took but could not say so in time is not pushed twice.
					announceId = announce === null ? null
						: createHash('sha256').update(JSON.stringify([keysAt, found.moves.map(m => m.key).sort()])).digest('hex').slice(0, 16)
				}
			} catch (err) {
				codeError = err.message
				d.log(`cerebro's code could not make the lists: ${err.stack ?? err.message}`)
			}
		}
		const mine = withRefusals(built.lists.mine)
		const allMine = withRefusals(built.all.mine)
		const now = drawRounds(allMine ?? mine)
		const snapshot = {
			v: 1, cerebro: { commit: code?.commit ?? null, fingerprint: code?.fingerprint ?? null },
			read_at: built.readAt,
			errors: withoutWhere({ cerebro: codeError, mine: raw?.errors.mine ?? null, bot: raw?.errors.bot ?? null, jira: raw?.errors.jira ?? null, rounds: rounds.error }),
			lists: { ...built.lists, mine }, all: { ...built.all, mine: allMine },
			hidden: built.hidden, waiting: built.waiting, announce, announce_id: announceId, rounds: now.drawn, events: now.events, held_sessions: now.held,
			auto: drawPage(),
		}
		if (quiet && pending === null && JSON.stringify(snapshot) === JSON.stringify(last)) return
		last = snapshot
		pending = { snapshot, keys: next, heard: now.heard }
	}

	/** Sends what waits; a second caller shares the send under way, and the next look sends what came after it. */
	function send() {
		sending ??= sendOnce().finally(() => { sending = null })
		return sending
	}

	async function sendOnce() {
		if (pending === null || (refusedAt !== null && d.now() - refusedAt < RESEND_AFTER_MS)) return
		const sent = pending
		refusedAt = (await d.post(sent.snapshot)) ? null : d.now()
		if (refusedAt !== null) return
		if (pending === sent) pending = null
		if (sent.keys !== null) {
			keys = sent.keys
			keysAt = d.now()
		}
		heard = sent.heard
		await persist()
	}

	/** Hands over what became of the presses, each until the service has it; a second caller shares the round under way. */
	function sendResults() {
		telling ??= tellResults().finally(() => { telling = null })
		return telling
	}

	async function tellResults() {
		for (const result of [...results]) {
			if (await d.postResult(result.id, { state: result.state, text: result.text })) results = results.filter(r => r !== result)
		}
	}

	/** Makes one change from the usage page, and shows the settings as they stand after it. */
	async function change(command) {
		code ??= await loadCode().catch(() => null)
		const result = await d.changeAuto(command, code?.auto ?? null)
		d.log(`${command.action} ${JSON.stringify(command.args)}: ${result.state}: ${result.text}`)
		// The page first, so that the answer does not find the phone still showing the settings from before: once it is among
		// the results, any look may send it.
		await readSettings()
		await tellPage()
		results.push({ id: command.id, state: result.state, text: result.text })
		await sendResults()
	}

	/** Carries out one thing the phone asked for, and shows the round as it stands after it. */
	async function press(command) {
		let result
		try {
			code ??= await loadCode()
		} catch (err) {
			result = { state: 'failed', text: `cerebro's code could not be read, so nothing was done: ${err.message}` }
		}
		if (result === undefined) {
			// Read now: the last look may be minutes old, and says nothing of the sessions open since.
			const read = await d.readRounds()
			takeRounds(read)
			if (read.error === null) seen = code.rules.noteBeats(seen, read.relay.beats, d.now())
			result = await d.carryOut(command, context())
		}
		d.log(`${command.action} ${command.args?.key ?? ''}: ${result.state}: ${result.text}`)
		const { made: request, covered } = result
		if (result.untold !== undefined) holdUntold(result.untold)
		if (result.earlier !== undefined) earlier = { [result.earlier.key]: { round: result.earlier.round, rounds: result.earlier.rounds, at: d.now() } }
		if (request !== undefined) {
			// Whatever this session was not told of before, it now looks at its round.
			untold = without(untold, request.key)
			made = [...made, request]
			if (request.target !== null) woken = { ...woken, [request.key]: { sessionId: request.target.sessionId, env: request.target.env } }
			if (request.what === 'triage requested') refused = without(refused, request.key)
		}
		if (covered !== undefined) approved = { ...approved, [`${covered.key}#${covered.round}`]: { left: null } }
		// Whole in the log above.
		results.push({ id: command.id, state: result.state, text: withoutPaths(result.text) })
		await persist()
		await sendResults()
		if (code === null) return
		await inTurn(() => look({ quiet: true }))
		await send()
	}

	/** A failed read keeps what the last good one of the same kind answered, so its list stays, marked with the error. */
	function keep(now, at, startedAt) {
		const mine = now.errors.mine === null
		const bot = now.errors.bot === null
		const from = (ok, field) => (ok ? now[field] : raw?.[field] ?? null)
		const jiraLost = now.errors.jira !== null && Object.keys(now.jira).length === 0
		raw = {
			startedAt: mine ? startedAt : raw?.startedAt ?? null, sessions: from(mine, 'sessions'), live: from(mine, 'live'), merges: from(mine, 'merges') ?? {}, records: from(mine, 'records') ?? {},
			jira: (mine && !jiraLost ? now.jira : raw?.jira) ?? {}, jiraLost,
			botSessions: from(bot, 'botSessions'), bot: from(bot, 'bot'), errors: now.errors,
		}
		readAt = { mine: mine ? at : readAt.mine, bot: bot ? at : readAt.bot }
	}

	/** Takes a listing of the rounds. One that ended since the last has the lists read sooner than their time. */
	function takeRounds(read) {
		if (read.error === null && code !== null && code.rules.roundEnded(rounds.rounds, read.rounds)) endedAt = d.now()
		rounds = read.error === null ? read : { ...rounds, error: read.error }
	}

	async function read() {
		const before = JSON.stringify(raw?.errors ?? null)
		try {
			code = await loadCode()
			codeError = null
		} catch (err) {
			if (codeError !== err.message) d.log(`cerebro's code did not load: ${err.message}`)
			codeError = err.message
			publish(false)
			return
		}
		await readSettings()
		takeRounds(await d.readRounds())
		// From here on Bitbucket is asked: a round that ended before is in the answers.
		const startedAt = lastReadStart = d.now()
		const answers = await d.readAll(code.rules, rounds.rounds, d.now()).catch(err => {
			d.log(`a read failed: ${err.stack ?? err.message}`)
			return { errors: { mine: err.message, bot: err.message, jira: null }, jira: {} }
		})
		keep(answers, new Date(d.now()).toISOString(), startedAt)
		if (JSON.stringify(raw.errors) !== before) d.log(`read: ${JSON.stringify(raw.errors)}`)
		await inTurn(() => look({ fresh: true }))
	}

	/** The usage page's own refresh: the settings first, then the team. */
	async function refreshPage() {
		await readSettings()
		await tellPage()
		await readTeam()
	}

	/** One look, every two seconds: the phone's requests, a read when one is due, rounds that changed, and what is unsent. */
	async function tick() {
		if (!loaded) {
			loaded = true
			const state = await d.state.load()
			keys = state?.keys ?? null
			keysAt = state?.at ?? 0
			if (state?.shown) built = { ...built, ...state.shown }
			heard = state?.events ?? null
			made = state?.made ?? []
			approved = state?.approved ?? {}
			woken = state?.woken ?? {}
			refused = state?.refused ?? {}
			untold = state?.untold ?? {}
		}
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
				pending = { snapshot: { ...last, announce: null, announce_id: null, events: [] }, keys: null, heard }
			}
			instance = asked.instance
			// A read already out answers a request made while it runs.
			if (reading === null && asked.commands.some(c => c.action === 'refresh')) asksRead = true
			if (asked.commands.some(c => c.action === 'auto_refresh')) paging = refreshPage().catch(err => d.log(`the usage page could not be read: ${err.stack ?? err.message}`))
			for (const command of asked.commands.filter(c => !REFRESHES.has(c.action))) {
				presses = presses.then(() => (AUTO_ACTIONS.has(command.action) ? change(command) : press(command))).catch(err => d.log(`a press failed: ${err.stack ?? err.message}`))
			}
		}
		const now = d.now()
		const early = code !== null && code.rules.earlyReadDue(endedAt, lastReadStart, reading !== null)
		if (reading === null && (asksRead || early || lastReadStart === null || now - lastReadStart >= READ_EVERY_MS)) {
			asksRead = false
			lastReadStart = now
			times = await folders()
			void readTeam()
			reading = read()
				.catch(err => d.log(`a read failed: ${err.stack ?? err.message}`))
				.then(send)
				.catch(err => d.log(`the lists could not be sent: ${err.message}`))
				.finally(() => { reading = null })
			return
		}
		const changed = await folders()
		const working = made.length > 0 || (wanted ?? []).some(r => r.at_work) || Object.values(whole).some(a => a.error !== undefined)
		if (changed !== times || (working && now - lastLook >= LOOK_EVERY_MS)) {
			times = changed
			await inTurn(() => look({ quiet: true }))
		}
		const settingsNow = await d.settingsTime().catch(() => settingsAt)
		if (settingsNow !== settingsAt) {
			await readSettings()
			await tellPage()
		}
		if (down) return
		await sendResults()
		await send()
	}

	/** Once nothing is under way, for the tests. */
	async function settled() {
		await reading
		await paging
		await teaming
		await presses
		await turn
		await sending
	}

	return { tick, settled }
}
