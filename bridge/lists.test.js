import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BOT, NOW, answer, queuePr, relay, round, session, workPr } from './fixtures.js'
import { buildLists } from './lists.js'
import { rules, skip } from './real-rules.js'

const opts = { skip }
const raw = (over = {}) => ({
	sessions: [], botSessions: [], live: answer(), bot: answer({ me: BOT }), jira: {}, merges: {},
	errors: { mine: null, bot: null, jira: null }, ...over,
})
const build = (over, rounds = []) => buildLists(rules, raw(over), { rounds, relay: relay(), error: null }, {}, NOW)
const offered = round('DM-7', 'sent', { resolve: { offered: true, prs: [{ pr: 'DM/rpdmx/7', target: 'next-gen' }], report_rev: 2 } })
const waiting = workPr(7, { waiting_on: 'reviewers', waiting_actor: 'Jo Doe' })

test('a triage that is ready is yours', opts, () => {
	const { lists, waiting: count } = build({ live: answer({ my_work: [workPr(7)] }) }, [round('DM-7', 'triage-ready')])
	assert.equal(lists.mine.length, 1)
	assert.match(lists.mine[0].status, /^triage ready/)
	assert.deepEqual([lists.mine[0].yours, lists.mine[0].round_key, count], [true, 'DM-7', 1])
})

test('a sent round can merge only once its check passed', opts, () => {
	const live = answer({ my_work: [waiting] })
	assert.match(build({ live, merges: { 'DM-7#1#2': { ok: true } } }, [offered]).lists.mine[0].status, /^can merge/)
	const held = build({ live, merges: { 'DM-7#1#2': { ok: false, why: 'x' } } }, [offered]).lists.mine[0]
	assert.match(held.status, /^waiting on reviewers/)
	assert.equal(held.yours, false)
})

test('a round at work is an activity and not yours', opts, () => {
	const [item] = build({ live: answer({ my_work: [workPr(7)] }) }, [round('DM-7', 'fixing', { at_work: true })]).lists.mine
	assert.deepEqual([item.status, item.tone, item.yours], ['fixing', 'activity', false])
})

test('a round whose Windows session has gone reads stalled, not at work', opts, () => {
	const owner = { session_id: 'gone', env: 'WIN', cwd: 'C:/x' }
	const dead = round('DM-7', 'fixing', { at_work: true, owner, updated_at: '2026-12-22T17:00:00Z' })
	const last = relay()
	last.live.WIN = [{ sessionId: 'gone', kind: 'interactive', status: 'busy', waitingFor: null, cwd: 'C:/x', id: null, name: 'x' }]
	const at = minutesAgo => buildLists(rules, raw({ live: answer({ my_work: [workPr(7)] }) }), { rounds: [dead], relay: last, error: null },
		{ WIN: { at: last.beats.WIN, seenAt: NOW - minutesAgo * 60_000 } }, NOW).lists.mine[0]
	assert.deepEqual([at(0).status, at(0).yours], ['fixing', false])
	assert.match(at(10).status, /^stalled/)
	assert.equal(at(10).yours, true)
})

test('a PR the review bot was taken off does not ask for a person', opts, () => {
	const needy = session(7, { needs_person: { why: 'x', at: '2026-12-22T17:00:00Z' } })
	const status = listed => build({
		live: answer({ my_work: [workPr(7, { review_bot_listed: listed })] }), botSessions: [needy], bot: answer({ me: BOT, open: [queuePr(7)] }),
	}).lists.mine[0].status
	assert.match(status(true), /bot needs a person/)
	assert.doesNotMatch(status(false), /bot needs a person/)
})

test('a PR of yours with no round shows its last move', opts, () => {
	const [item] = build({ live: answer({ my_work: [workPr(7)] }) }).lists.mine
	assert.deepEqual([item.kind, item.status, item.yours], ['pr', 'Ann Lee commented', true])
	assert.deepEqual(item.prs.map(p => [p.project, p.repo, p.id, p.at]), [['DM', 'rpdmx', 7, NOW - 30 * 60_000]])
})

test('two PRs of one ticket share a line', opts, () => {
	const back = workPr(8, { tickets: ['DM-7'], to_branch: 'release/10.1.3', title: 'DM-7 - Fix the reader' })
	const { lists, waiting: count } = build({ live: answer({ my_work: [workPr(7), back] }) }, [round('DM-7', 'triage-ready')])
	assert.equal(lists.mine.length, 1)
	assert.deepEqual([lists.mine[0].kind, lists.mine[0].key, lists.mine[0].prs.length, count], ['ticket', 'DM-7', 2, 1])
	assert.equal(lists.mine[0].prs[1].title, 'release/10.1.3 · backport')
})

test('a review you owe says so and waits on you', opts, () => {
	const { lists, moves, waiting: count } = build({ live: answer({ open: [queuePr(1)] }) })
	assert.deepEqual([lists.asked[0].status, lists.asked[0].yours, lists.asked[0].prs[0].author], ['Review', true, 'Ann Lee'])
	assert.deepEqual([moves.length, count], [1, 1])
})

test('each PR carries its verdict: the reviewer row its own, yours what the reviewers said', opts, () => {
	const bot = answer({ me: BOT, open: [queuePr(4, { my_status: 'APPROVED' }), queuePr(5, { my_status: 'NEEDS_WORK' }), queuePr(6)] })
	const my_work = [workPr(7, { approval_state: 'approved' }), workPr(8, { approval_state: 'needs_work' }), workPr(9)]
	const { lists } = build({ live: answer({ my_work }), bot })
	const verdicts = list => Object.fromEntries(list.flatMap(i => i.prs).map(p => [p.id, p.verdict]))
	assert.deepEqual(verdicts(lists.bot), { 4: 'approved', 5: 'needs_work', 6: null })
	assert.deepEqual(verdicts(lists.mine), { 7: 'approved', 8: 'needs_work', 9: null })
})

test('findings and tasks are spelled out', opts, () => {
	const { lists } = build({ live: answer({ open: [queuePr(1, { my_open_tasks: 2, touched: true })] }), sessions: [session(1)] })
	assert.match(lists.asked[0].status, /3 findings, 2 open tasks/)
	assert.doesNotMatch(lists.asked[0].status, /\d\/\d/)
})

test('a PR you reviewed unasked shows in the bot list, is announced, and is not counted as waiting on you', opts, () => {
	const pr = queuePr(20, { role: 'other', reviewer: false, author_moved: true, author_at: NOW })
	const { lists, moves, waiting: count } = build({
		live: answer({ open: [pr, queuePr(1)] }), sessions: [session(20)], bot: answer({ me: BOT, open: [queuePr(20)] }),
	})
	assert.deepEqual([lists.asked.map(i => i.prs[0].id), lists.bot.map(i => i.prs[0].id)], [[1], [20]])
	assert.deepEqual(moves.map(m => m.key).sort(), ['review:DM/rpdmx/1', 'review:DM/rpdmx/20'])
	assert.equal(count, 1)
})

test('drafts and claimed rows are counted, not listed', opts, () => {
	const live = answer({ open: [queuePr(1, { draft: true }), queuePr(2, { claimed_by: ['Bo Ray'] }), queuePr(3)], my_work: [workPr(7, { draft: true })] })
	const { lists, hidden } = build({ live })
	assert.deepEqual(lists.asked.map(i => i.prs[0].id), [3])
	assert.deepEqual([hidden.asked, hidden.mine, lists.mine.length], [2, 1, 0])
})

test('each list also comes whole, hidden rows in the place the pane gives them', opts, () => {
	const live = answer({
		open: [queuePr(1, { draft: true, activity_at: NOW - 90 * 60_000 }), queuePr(3)], my_work: [workPr(7, { draft: true }), workPr(8)],
	})
	const bot = answer({ me: BOT, open: [queuePr(4, { draft: true }), queuePr(5)] })
	const { lists, all, hidden, waiting: count } = build({ live, bot })
	const ids = list => list.flatMap(i => i.prs.map(p => p.id)).sort()
	assert.deepEqual([ids(lists.asked), ids(lists.mine), ids(lists.bot)], [[3], [8], [5]])
	assert.deepEqual([ids(all.asked), ids(all.mine), ids(all.bot)], [[1, 3], [7, 8], [4, 5]])
	assert.match(all.asked.find(i => i.prs[0].id === 1).status, /draft/)
	assert.match(all.mine.find(i => i.prs[0].id === 7).status, /^draft/)
	assert.deepEqual([hidden, count], [{ mine: 1, asked: 1, bot: 1 }, 2])
})

test('a list that hides nothing is not sent twice, nor one that was not read', opts, () => {
	assert.deepEqual(build({ live: answer({ open: [queuePr(1)] }) }).all, { mine: null, asked: null, bot: null })
	const unread = build({ live: null, bot: null, errors: { mine: 'x', bot: 'x', jira: null } })
	assert.deepEqual(unread.all, { mine: null, asked: null, bot: null })
})

test('a ticket whose other PR is a draft is one line once it is shown', opts, () => {
	const my_work = [workPr(7), workPr(8, { tickets: ['DM-7'], draft: true })]
	const { lists, all } = build({ live: answer({ my_work }) })
	assert.deepEqual([lists.mine[0].kind, all.mine.length, all.mine[0].kind], ['pr', 1, 'ticket'])
})

test('a draft whose round is open is listed', opts, () => {
	const { lists } = build({ live: answer({ my_work: [workPr(7, { draft: true })] }) }, [round('DM-7', 'triage-ready')])
	assert.equal(lists.mine.length, 1)
})

test('a session whose PR merged draws no row', opts, () => {
	const live = answer({ closed: [{ project: 'DM', repo: 'rpdmx', id: 2, state: 'MERGED', title: 't', author: 'a' }] })
	assert.deepEqual(build({ live, sessions: [session(2)] }).lists.asked, [])
})

test('a failed bot read gives a null bot list and a full asked list', opts, () => {
	const { lists, moves } = build({ live: answer({ open: [queuePr(1)] }), bot: null, errors: { mine: null, bot: 'x', jira: null } })
	assert.deepEqual([lists.bot, lists.asked.length, moves.length], [null, 1, 1])
})

test('a failed read of your queue gives two null lists, no moves and the bot still', opts, () => {
	const { lists, moves } = build({ live: null, bot: answer({ me: BOT, open: [queuePr(4)] }), errors: { mine: 'x', bot: null, jira: null } })
	assert.deepEqual([lists.mine, lists.asked, lists.bot.length, moves], [null, null, 1, null])
})

test('a PR waiting on the bot first is not yours yet', opts, () => {
	const { lists, moves, waiting: count } = build({ live: answer({ open: [queuePr(1)] }), bot: answer({ me: BOT, open: [queuePr(1)] }) })
	assert.match(lists.asked[0].status, /bot first/)
	assert.deepEqual([lists.asked[0].yours, moves, count], [false, [], 0])
})

test('a pull request with an open round is no move', opts, () => {
	const live = answer({ my_work: [workPr(7)] })
	assert.equal(build({ live }).moves.length, 1)
	assert.equal(build({ live }, [round('DM-7', 'triaging', { at_work: true })]).moves.length, 0)
})

test('rounds that could not be read leave the list without them', opts, () => {
	const built = buildLists(rules, raw({ live: answer({ my_work: [workPr(7)] }) }), { rounds: null, relay: null, error: 'locked' }, {}, NOW)
	assert.equal(built.lists.mine[0].status, 'Ann Lee commented')
})

test('a title with quotes, emoji and < is unchanged', opts, () => {
	const title = 'Fix "a" <b> & 🚀 café'
	const { lists } = build({ live: answer({ open: [queuePr(1, { title, ticket: null, tickets: [] })] }) })
	assert.equal(lists.asked[0].prs[0].title, title)
})

const triaged = (over, rounds) => build({ records: {}, ...over }, rounds).lists.mine
const record = (over = {}) => ({ record: { key: 'DM-7', session_id: 'owner-1', cwd: '/home/jo/work/x', env: 'WSL', at: 'x', handing_off: null, ...over } })

test('a ticket\'s triage takes its hidden pull requests too, and names its session', opts, () => {
	const my_work = [workPr(7), workPr(8, { tickets: ['DM-7'], draft: true }), workPr(9)]
	const [item] = triaged({ live: answer({ my_work }), records: { 'DM-7': record() } }).filter(i => i.round_key === 'DM-7')
	assert.deepEqual(item.triage, { key: 'DM-7', prs: ['DM/rpdmx/7', 'DM/rpdmx/8'], target: { env: 'WSL', name: 'x', running: true }, receiver: true, offer: [], why: null })
	assert.equal(item.round_open, false)
})

test('a ticket no session has worked offers the environments a cerebro session is open in', opts, () => {
	const live = answer({ my_work: [workPr(7)] })
	assert.deepEqual(triaged({ live, records: { 'DM-7': null } })[0].triage.offer, ['WIN', 'WSL'])
	const quiet = buildLists(rules, raw({ live, records: { 'DM-7': null } }), { rounds: [], relay: relay(), error: null },
		{ WIN: { at: relay().beats.WIN, seenAt: NOW - 600_000 } }, NOW).lists.mine[0].triage
	assert.deepEqual([quiet.offer, quiet.why], [['WSL'], null])
})

test('a pull request with no ticket and no session says why its triage cannot start here', opts, () => {
	const live = answer({ my_work: [workPr(7, { tickets: [], title: 'No ticket', from_branch: 'x' })] })
	const [item] = triaged({ live, records: { 'DM-rpdmx-7': null } })
	assert.deepEqual([item.triage.key, item.triage.offer, item.triage.why], ['DM-rpdmx-7', [], 'No session has worked this pull request. Start its triage at your desk.'])
})

test('a session record that could not be read says so', opts, () => {
	const [item] = triaged({ live: answer({ my_work: [workPr(7)] }), records: { 'DM-7': { error: 'locked' } } })
	assert.deepEqual([item.triage.target, item.triage.offer, item.triage.why], [null, [], 'Its session could not be read: locked'])
})

test('only a row the pane would start a triage on offers one, and one with a round opens it', opts, () => {
	const live = answer({ my_work: [workPr(7), workPr(8, { waiting_on: 'reviewers' })] })
	const items = triaged({ live, records: { 'DM-7': record() } }, [round('DM-7', 'triage-ready')])
	assert.deepEqual(items.map(i => [i.round_key, i.triage, i.round_open]).sort(), [['DM-7', null, true], ['DM-8', null, false]])
	assert.equal(build({ live: answer({ open: [queuePr(1)] }) }).lists.asked[0].triage, null)
})

test('a requested round the bridge woke a busy session for is starting, not stalled', opts, () => {
	const busy = relay()
	busy.live.WSL[0].status = 'busy'
	const rounds = [round('DM-7', 'requested', { owner: null, at_work: true, updated_at: '2026-12-22T17:50:00Z' })]
	const at = woken => buildLists(rules, raw({ live: answer({ my_work: [workPr(7)] }) }), { rounds, relay: busy, error: null }, {}, NOW, woken).lists.mine[0].status
	assert.match(at({}), /not picked up/)
	assert.match(at({ 'DM-7': { sessionId: 'owner-1', env: 'WSL' } }), /^starting/)
})

test('a round the phone does not get cannot be opened', opts, () => {
	const live = answer({ my_work: [workPr(7)] })
	const open = r => build({ live, records: { 'DM-7': record() } }, [r]).lists.mine[0].round_open
	assert.deepEqual([open(round('DM-7', 'dropped')), open(round('DM-7', 'sent', { updated_at: '2026-12-10T00:00:00Z' })), open(round('DM-7', 'sent')), open({ key: 'DM-7', error: 'bad file' })], [false, false, true, false])
})

test('a session that was not read is not taken for none', opts, () => {
	const [item] = triaged({ live: answer({ my_work: [workPr(7)] }), records: {} })
	assert.deepEqual([item.triage.offer, item.triage.why], [[], 'Its session has not been read yet. Refresh the list.'])
})

test('a pull request whose round ended stays listed until a read made after that', opts, () => {
	// The row still holds the draft the round kept it in: the round lifts it as it ends.
	const ended = [round('DM-7', 'sent', { updated_at: '2026-12-22T17:58:00Z' })]
	const at = started => build({ live: answer({ my_work: [workPr(7, { draft: true })] }), startedAt: started }, ended)
	assert.deepEqual([at(NOW - 5 * 60_000).lists.mine.length, at(NOW - 5 * 60_000).hidden.mine], [1, 0])
	assert.deepEqual([at(NOW).lists.mine.length, at(NOW).hidden.mine], [0, 1])
})

test('each key\'s line is handed out with what it draws, its pull requests and who is at work on them', opts, () => {
	const my_work = [workPr(7), workPr(8, { tickets: ['DM-7'] }), workPr(9)]
	const { roundLines, lists } = build({ live: answer({ my_work }) })
	const line = roundLines.get('DM-7')
	assert.deepEqual([line.row.press, line.prs.map(p => p.id), line.atWork instanceof Map], ['triage', [7, 8], true])
	assert.deepEqual(roundLines.get('DM-9').prs, [my_work[2]])
	assert.equal(roundLines.has('DM-1'), false)
	assert.deepEqual([...roundLines.keys()].sort(), lists.mine.map(i => i.round_key).sort())
})

test('a key\'s line holds the pull requests the list hides, and none is known while your queue is unread', opts, () => {
	const my_work = [workPr(7), workPr(8, { tickets: ['DM-7'], draft: true }), workPr(9, { draft: true })]
	const { roundLines } = build({ live: answer({ my_work }) })
	assert.deepEqual([roundLines.get('DM-7').prs.map(p => p.id), roundLines.get('DM-9').prs.map(p => p.id)], [[7, 8], [9]])
	assert.equal(build({ live: null }).roundLines.size, 0)
})

test('a round whose session was not told of a press says so on its line, in the phase it was made in', opts, () => {
	const at = (phase, untold) => {
		const { lists, roundLines } = buildLists(rules, raw({ live: answer({ my_work: [workPr(7)] }) }), { rounds: [round('DM-7', phase)], relay: relay(), error: null }, {}, NOW, {}, untold)
		return [lists.mine[0].status, lists.mine[0].yours, roundLines.get('DM-7').row.move]
	}
	const untold = { 'DM-7': { round: 1, phase: 'approved', what: 'triage approved', env: 'WSL' } }
	assert.deepEqual(at('approved', untold), ['session not reached', true, 'session not reached'])
	assert.doesNotMatch(at('approved', { 'DM-7': { ...untold['DM-7'], round: 0 } })[0], /not reached/)
	assert.doesNotMatch(at('fixing', untold)[0], /not reached/)
	assert.doesNotMatch(at('approved', {})[0], /not reached/)
})

test('why a line\'s session could not be read is said without where on this machine it was', opts, () => {
	const records = { 'DM-7': { error: 'could not read /home/jo/store/a.json: denied' } }
	const [item] = build({ live: answer({ my_work: [workPr(7)] }), records }).lists.mine
	assert.equal(item.triage.why, 'Its session could not be read: could not read a.json: denied')
})
