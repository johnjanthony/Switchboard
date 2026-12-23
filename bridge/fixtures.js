// Records shaped as cerebro's tools answer them, every value invented. Each builder takes what a test changes.

export const NOW = Date.parse('2026-12-22T18:00:00Z')
const ago = minutes => NOW - minutes * 60_000
export const ME = { name: 'jdoe', display_name: 'Jo Doe', email: 'jdoe@example.com' }
export const BOT = { name: 'cerebro-review-bot', display_name: 'cerebro-review-bot', email: 'bot@example.com' }

/** One PR of a review-queue answer's `open`. */
export const queuePr = (id, over = {}) => ({
	project: 'DM', repo: 'rpdmx', id, url: `https://example.com/${id}`, title: `DM-${id} - Page the browser`,
	author: 'Ann Lee', author_name: 'alee', bot_author: false, draft: false, reviewer: true, my_status: null, touched: false,
	claimed_by: [], author_moved: false, author_at: ago(60), mine_at: null, pushed_at: ago(60), listed_at: ago(90), verdict_at: null,
	author_automation: false, my_open_tasks: 0, disputes: [], my_open_tasks_undisputed: 0, activity_at: ago(60), head: 'a'.repeat(40),
	from_branch: `feature/DM-${id}`, to_branch: 'next-gen', ticket: `DM-${id}`, tickets: [`DM-${id}`], role: 'reviewer', diff_lines: 120,
	...over,
})

/** One PR of `my_work`. */
export const workPr = (id, over = {}) => ({
	project: 'DM', repo: 'rpdmx', id, title: `DM-${id} - Fix the reader`, author: 'Jo Doe', url: `https://example.com/${id}`,
	waiting_since: ago(30), waiting_seconds: 1800, waiting_event: 'comment', waiting_verdict: null, approval_state: 'none', draft: false,
	waiting_actor: 'Ann Lee', in_flight: false, my_last_move: ago(90), my_last_move_event: 'commit', reviewers: [], others_engaged: true,
	waiting_task: false, waiting_verdict_cleared: false, waiting_on: 'me', conflicted: false, comment_owed: true, comment_owed_first: null,
	comment_owed_last: null, tickets: [`DM-${id}`], to_branch: 'next-gen', from_branch: `bugfix/DM-${id}`, review_bot_listed: true,
	gated: false, held: false, task_blocked: false, ...over,
})

export const answer = (over = {}) => ({
	me: ME, generated_at: NOW, open: [], closed: [], missing: [], errors: [], size_errors: [], merge_errors: [], my_work: [], ...over,
})

/** One stored findings session, reviewed by you. */
export const session = (id, over = {}) => ({
	session: `DM-rpdmx-${id}`, file: 'x', changed_at: '2026-12-22T17:00:00Z', version: 3,
	pr: { project: 'DM', repo: 'rpdmx', id, url: null, state: 'OPEN', title: `DM-${id}`, author: 'Ann Lee', missing_since: null },
	role: 'reviewer', head: 'a'.repeat(40), reviewed_at: '2026-12-22T17:00:00Z', round_ended_at: '2026-12-22T17:10:00Z', round_confirmed: true,
	verdict: { current: null, reviewer: null, suggested: 'NEEDS_WORK', dropped_since: null }, findings: 3, postable: 2, posted: 0,
	sending: null, reviewing: null, runner: null, sending_by_others: [], sent_at: null, recapped: null, pending_skips: 0, task_changes: 0,
	ticket: null, needs_person: null, send_stopped: null, send_stopped_by_others: [], send_ended_at: null, disputable_threads: [],
	replies_due: 0, closes_due: 0, store: 'shared', mine: true, others_ran: false, ...over,
})

/** The newest round of a ticket, as triage-store-tool's `list` gives it. */
export const round = (key, phase, over = {}) => ({
	key, round: 1, phase, mode: 'pane', owner: { session_id: 'owner-1', env: 'WSL', cwd: '/home/jo/work/x' },
	created_at: '2026-12-22T17:30:00Z', updated_at: '2026-12-22T17:59:00Z', rows: 3, open_questions: 0, at_work: false,
	handoff: false, handing_off: false, chat_presses: [], resolve: null, ...over,
})

export const relay = () => ({
	requests: [], beats: { WIN: '2026-12-22T17:59:50Z', WSL: '2026-12-22T17:59:50Z' },
	live: { WIN: [], WSL: [{ sessionId: 'owner-1', kind: 'interactive', status: 'idle', waitingFor: null, cwd: '/home/jo/work/x', id: null, name: 'x' }] },
})

/** One whole round as `show` answers it, a triage waiting on the person unless `over` says otherwise. */
export const whole = (key, phase = 'triage-ready', over = {}) => ({
	version: 1, key, round: 1, rev: 7, mode: 'pane', phase, created_at: '2026-12-22T17:30:00Z', updated_at: '2026-12-22T17:59:00Z',
	owner: { session_id: 'owner-1', env: 'WSL', cwd: '/home/jo/work/x' }, handoff: null, failure: null,
	prs: [{
		pr: 'DM/rpdmx/7', title: 'DM-7 - Fix the reader', url: 'https://example.com/7', source_branch: 'bugfix/DM-7', target_branch: 'next-gen',
		checkout: '/home/jo/work/x', hold: true, hold_struck: false, stop: null, ahead: [{ sha: 'a1b2c3d', subject: 'earlier' }],
	}],
	pushes: [{ pr: 'DM/rpdmx/7', branch: 'bugfix/DM-7' }], cherry_picks: [],
	rows: [{
		id: 'T1', rev: 2, pr: 'DM/rpdmx/7', thread: 20214, task: 20215, reviewer: 'alee', bot: false, ask: 'null check before the cast',
		comment: 'Can this be null?', verdict: 'fix', reasoning: 'It can.', plan: 'Check first.', defer: null, rereview: null, twin: null, gone: false,
	}],
	plan_rev: 3, rulings: {}, questions: [], queries: [], notes: [], batch: null, presses: { triage: { by: 'person', at: '2026-12-22T17:30:00Z' } },
	report: null, report_rev: 0,
	view: {
		rows: [{ id: 'T1', effective: 'fix', overruled: false, ruling_stale: false, needs_verdict: false }], threads: [], open_questions: [], open_queries: [],
		pins: { approve: { T1: 2, '@plan': 3 }, send: { '@plan': 3 }, resolve: { '@report': 0 } },
		labels: { approve: 'APPROVED: 1 fix, pushes 1 branch', send: null, resolve: null },
		can_press: { approve: { ok: true }, send: { ok: false, why: 'no reply batch yet' }, resolve: { ok: false, why: 'no report yet' } },
		auto_sendable: false, auto_send_reasons: ['no reply batch yet'], at_work: false, earlier: [],
	},
	...over,
})

/** A relay request made by the bridge, as `relay-list` gives it. */
export const request = (key, over = {}) => ({
	key, id: 'req-1', env: 'WSL', what: 'triage approved', manual: true, may_resume: false, allow_edits: null,
	target: { session_id: 'owner-1', cwd: '/home/jo/work/x' }, picked: false, pinned: ['DM/rpdmx/7'], round: 1, phase: 'approved',
	requested_at: '2026-12-22T17:59:30Z', requested_by: { session_id: null, env: 'WIN' }, claimed: null, next: null, result: null,
	passed: [], passes: {}, pass_why: null, passed_at: null, ...over,
})
