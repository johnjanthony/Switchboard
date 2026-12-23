import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BOT, NOW, answer, queuePr, relay, round, session, workPr } from './fixtures.js'
import { rules, skip } from './real-rules.js'
import { readAll, readRounds } from './reads.js'

const opts = { skip }

/** A `run` answering by subcommand; a value may be a function of the arguments. Records every call. */
function fakeRun(answers) {
	const calls = []
	const run = async (tool, args) => {
		calls.push([tool.split('/').at(-1), ...args])
		const key = args[0] === 'sessions' && args.includes('--as-bot') ? 'bot-sessions' : args[0]
		const a = typeof answers[key] === 'function' ? answers[key](args) : answers[key]
		return a?.error !== undefined && Object.keys(a).length === 1 ? a : { json: structuredClone(a) }
	}
	return { run, calls }
}

const base = () => ({
	sessions: [], 'bot-sessions': [], 'review-queue': answer(), 'bot-queue': answer({ me: BOT }),
	'dev-prs': { tickets: {} }, 'merge-check': {},
})
const offered = round('DM-7', 'sent', { resolve: { offered: true, prs: [{ pr: 'DM/rpdmx/7', target: 'next-gen' }], report_rev: 2 } })

test('only the allowed commands run', opts, async () => {
	const { run, calls } = fakeRun({
		...base(), 'review-queue': answer({ open: [queuePr(1)], my_work: [workPr(7)] }),
		'merge-check': { state: 'OPEN', draft: false, can_merge: true, conflicted: false, vetoes: [], to_branch: 'next-gen', gated: false, needs_work_unanswered: [], mine: true },
	})
	await readAll(run, rules, [offered], NOW)
	assert.deepEqual([...new Set(calls.map(c => c[1]))].sort(), ['bot-queue', 'dev-prs', 'merge-check', 'review-queue', 'session', 'sessions'])
})

test('stored sessions are asked about, but not ones whose PR is over or unreadable', opts, async () => {
	const over = session(3, { pr: { ...session(3).pr, state: 'MERGED' } })
	const { run, calls } = fakeRun({
		...base(), sessions: [session(2), over, { session: 'x', error: 'unreadable' }],
		'bot-sessions': [session(4), session(5, { mine: false })],
	})
	await readAll(run, rules, [], NOW)
	assert.deepEqual(calls.find(c => c[1] === 'review-queue').slice(2), ['--format', 'json', '--check', 'DM/rpdmx/2'])
	assert.deepEqual(calls.find(c => c[1] === 'bot-queue').slice(2), ['--check', 'DM/rpdmx/4'])
})

test('a failed bot read leaves the rest', opts, async () => {
	const { run } = fakeRun({ ...base(), 'bot-queue': { error: 'az login needed' } })
	const raw = await readAll(run, rules, [], NOW)
	assert.equal(raw.bot, null)
	assert.deepEqual(raw.errors, { mine: null, bot: 'az login needed', jira: null })
	assert.equal(raw.live.me.name, 'jdoe')
})

test('a failed read of your queue leaves the bot', opts, async () => {
	const { run } = fakeRun({ ...base(), 'review-queue': { error: 'timed out after 60 s' } })
	const raw = await readAll(run, rules, [], NOW)
	assert.equal(raw.live, null)
	assert.equal(raw.errors.mine, 'timed out after 60 s')
	assert.equal(raw.bot.me.name, 'cerebro-review-bot')
})

test('sessions that cannot be listed fail their own list only', opts, async () => {
	const { run } = fakeRun({ ...base(), sessions: { error: 'no store' } })
	const raw = await readAll(run, rules, [], NOW)
	assert.deepEqual([raw.live, raw.errors.mine], [null, 'no store'])
	assert.notEqual(raw.bot, null)
})

test('no ticket means no Jira call', opts, async () => {
	const { run, calls } = fakeRun({ ...base(), 'review-queue': answer({ open: [queuePr(1, { role: 'author' })] }) })
	await readAll(run, rules, [], NOW)
	assert.equal(calls.some(c => c[1] === 'dev-prs'), false)
})

test('a sibling Jira names is read and merged', opts, async () => {
	const sibling = queuePr(9, { repo: 'client', role: 'other', reviewer: false, ticket: 'DM-1', tickets: ['DM-1'] })
	const named = { project: 'DM', repo: 'client', id: 9, state: 'OPEN', from_branch: 'x', to_branch: 'y', url: '', title: 't' }
	const { run, calls } = fakeRun({
		...base(),
		'review-queue': args => answer({ open: args.includes('DM/client/9') ? [queuePr(1), sibling] : [queuePr(1)] }),
		'dev-prs': { tickets: { 'DM-1': { prs: [named], dropped: [] } } },
	})
	const raw = await readAll(run, rules, [], NOW)
	assert.deepEqual(raw.live.open.map(p => `${p.repo}#${p.id}`), ['rpdmx#1', 'client#9'])
	assert.equal(raw.jira['DM-1'].at, NOW)
	assert.equal(calls.filter(c => c[1] === 'review-queue').length, 2)
})

test('a failed Jira read is said and groups nothing', opts, async () => {
	const { run } = fakeRun({ ...base(), 'review-queue': answer({ open: [queuePr(1)] }), 'dev-prs': { error: 'token expired' } })
	const raw = await readAll(run, rules, [], NOW)
	assert.equal(raw.errors.jira, 'token expired')
	assert.equal(raw.live.open.length, 1)
})

test('a merge check runs only for a sent round that offers resolve on your open PRs', opts, async () => {
	const check = { state: 'OPEN', draft: false, can_merge: false, conflicted: true, vetoes: [], to_branch: 'next-gen', gated: false, needs_work_unanswered: [], mine: true }
	const elsewhere = { ...offered, key: 'DM-8', resolve: { ...offered.resolve, prs: [{ pr: 'DM/rpdmx/8', target: 'next-gen' }] } }
	const { run, calls } = fakeRun({ ...base(), 'review-queue': answer({ my_work: [workPr(7), workPr(6)] }), 'merge-check': check })
	const raw = await readAll(run, rules, [offered, elsewhere, round('DM-6', 'triage-ready'), { key: 'DM-5', error: 'bad file' }], NOW)
	assert.deepEqual(calls.filter(c => c[1] === 'merge-check'), [['bitbucket_tool.py', 'merge-check', 'DM/rpdmx', '7', '--format', 'json']])
	assert.deepEqual(raw.merges, { 'DM-7#1#2': { ok: false, why: 'DM/rpdmx #7 has conflicts' } })
})

test('the rounds and the relay are read together, each failure said', opts, async () => {
	const { run } = fakeRun({ list: [round('DM-7', 'sent')], 'relay-list': relay() })
	const read = await readRounds(run)
	assert.deepEqual([read.rounds.length, read.error], [1, null])
	const bad = await readRounds(fakeRun({ list: { error: 'locked' }, 'relay-list': relay() }).run)
	assert.deepEqual(bad, { rounds: null, relay: null, error: 'locked' })
})

test('the session of each ticket that waits on you is read, none and a failure told apart', opts, async () => {
	const my_work = [workPr(7), workPr(8), workPr(9), workPr(6, { waiting_on: 'reviewers' })]
	const { run, calls } = fakeRun({ ...base(), 'review-queue': answer({ my_work }) })
	const records = { 'DM-7': { json: { key: 'DM-7', session_id: 's' } }, 'DM-8': { error: 'no session recorded', code: 2 }, 'DM-9': { error: 'locked', code: 3 } }
	const asked = []
	const raw = await readAll(async (tool, args, options) => {
		if (args[0] !== 'session') return run(tool, args, options)
		asked.push(args[1])
		return records[args[1]]
	}, rules, [], NOW)
	assert.deepEqual(asked.sort(), ['DM-7', 'DM-8', 'DM-9'])
	assert.deepEqual(raw.records, { 'DM-7': { record: { key: 'DM-7', session_id: 's' } }, 'DM-8': null, 'DM-9': { error: 'locked' } })
	assert.ok(calls.length > 0)
})

test('the session is read for every ticket a pull request could be drawn under', opts, async () => {
	const my_work = [workPr(7, { tickets: ['DM-1', 'DM-2'] }), workPr(8, { tickets: ['DM-2'], draft: true, waiting_on: 'reviewers' })]
	const { run, calls } = fakeRun({ ...base(), 'review-queue': answer({ my_work }), session: { key: 'x' } })
	await readAll(run, rules, [], NOW)
	const asked = calls.filter(c => c[1] === 'session').map(c => c[2])
	assert.ok(asked.includes('DM-1') && asked.includes('DM-2'), asked.join(' '))
})
