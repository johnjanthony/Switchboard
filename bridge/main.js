// The PR bridge: runs as the person, reads cerebro's pull request lists and respond rounds for the Switchboard service, which
// has neither their credentials nor their files, and carries out what the phone asks of a round. Started at logon by
// scripts/register-pr-bridge-task.ps1.

import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { readLocal, readShared } from './auto.js'
import { createAutoFiles } from './auto-files.js'
import { changeAuto } from './auto-write.js'
import { createBridge } from './bridge.js'
import { AUTO_EXPORTS, ROUND_EXPORTS, cerebroRoot, loadRules, runTool } from './cerebro.js'
import { follow } from './follow.js'
import { carryOut } from './presses.js'
import { readAll, readMerges, readRounds } from './reads.js'
import { createRoundReader } from './rounds.js'
import { loadState, saveState } from './state.js'

const TICK_MS = 2000
const POLL_TIMEOUT_MS = 5000
// The service writes to Firebase and pushes before it answers, which can take a while on a bad line.
const POST_TIMEOUT_MS = 30_000
const LOG_MAX_BYTES = 5 * 1024 * 1024

const base = (process.env.SWITCHBOARD_BASE_URL ?? 'http://127.0.0.1:9876').replace(/\/+$/, '')
const home = join(process.env.LOCALAPPDATA ?? homedir(), 'Switchboard', 'pr-bridge')
const statePath = join(home, 'state.json')
const logPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'logs', 'pr-bridge.log')

function log(text) {
	const entry = `${new Date().toISOString()} ${text}\n`
	process.stdout.write(entry)
	try {
		mkdirSync(dirname(logPath), { recursive: true })
		if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) renameSync(logPath, `${logPath}.1`)
		appendFileSync(logPath, entry)
	} catch { /* the log is no reason to stop */ }
}

// Asked for on each use, so a clone moved or a marketplace added is found without a restart.
const root = () => cerebroRoot(process.env, path => readFileSync(path, 'utf8'))
const run = (tool, args, options) => runTool(root(), tool, args, options)

async function load() {
	const at = root()
	const { rules, fingerprint } = await loadRules(at, home)
	// Each alone, so that what only the usage page or a round's state needs cannot take the lists down.
	const page = await loadRules(at, home, { name: 'auto', exports: AUTO_EXPORTS }).catch(err => ({ rules: null, error: err.message }))
	const round = await loadRules(at, home, { name: 'round', exports: ROUND_EXPORTS }).catch(err => ({ rules: null, error: err.message }))
	const { stdout } = await promisify(execFile)('git', ['-C', at, 'rev-parse', '--short', 'HEAD'], { windowsHide: true })
	return {
		rules, fingerprint, commit: stdout.trim(), auto: page.rules, autoError: page.error ?? null, round: round.rules, roundError: round.error ?? null,
	}
}

const autoFiles = createAutoFiles(async () => {
	const { json, error } = await run('findings-store-tool/findings_store_tool.py', ['dir', '--format', 'json'])
	if (typeof json?.dir !== 'string' || json.dir === '') throw new Error(error ?? 'the findings store cannot name its folder')
	return json.dir
})

let store = null
/** The times of the two folders every round and relay write touches; a folder that is not there yet reads as none. */
async function folderTimes() {
	if (store === null) {
		const answer = await runTool(root(), 'triage-store-tool/triage_store_tool.py', ['dir', '--format', 'json'])
		store = answer.json?.dir ?? null
		if (store === null) return ''
	}
	const time = name => stat(join(store, name)).then(s => s.mtimeMs, () => 0)
	return (await Promise.all([time('rounds'), time('relay')])).join(' ')
}

async function getCommands() {
	try {
		const answer = await fetch(`${base}/pr/commands`, { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) })
		return answer.ok ? await answer.json() : null
	} catch {
		return null
	}
}

let refusal = null
async function post(snapshot) {
	try {
		const answer = await fetch(`${base}/pr/snapshot`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(snapshot), signal: AbortSignal.timeout(POST_TIMEOUT_MS),
		})
		const said = answer.ok ? null : `the service refused the lists: ${answer.status} ${(await answer.text()).slice(0, 200)}`
		// Sent again every tick until it is taken, so the same refusal is written once.
		if (said !== null && said !== refusal) log(said)
		refusal = said
		return answer.ok
	} catch {
		return false
	}
}

/** Whether the service took it, or no longer knows the press: one that restarted meanwhile has nobody to tell. */
async function postResult(id, result) {
	try {
		const answer = await fetch(`${base}/pr/commands/${encodeURIComponent(id)}/result`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(result), signal: AbortSignal.timeout(POST_TIMEOUT_MS),
		})
		if (!answer.ok && answer.status !== 404) log(`the service refused a result: ${answer.status}`)
		return answer.ok || answer.status === 404
	} catch {
		return false
	}
}

const reader = createRoundReader(run)
const respondOn = async () => (await run('triage-store-tool/triage_store_tool.py', ['respond-switch', '--format', 'json'])).json?.on === true
// What a press and its follow-up work through.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const hands = context => ({ ...context, run, now: Date.now, sleep, log })

const bridge = createBridge({
	load, folderTimes, getCommands, post, postResult, log, now: Date.now,
	readAll: (rules, rounds, now) => readAll(run, rules, rounds, now), readRounds: () => readRounds(run),
	readLocal: auto => readLocal(auto, autoFiles, Date.now()), readShared: before => readShared(run, before, Date.now()), settingsTime: autoFiles.time,
	changeAuto: (command, auto) => changeAuto(command, { auto, files: autoFiles, now: Date.now, sleep }),
	readWhole: reader.read, readMerges: (rules, offered) => readMerges(run, rules, offered), respondOn,
	carryOut: (command, context) => carryOut(command, hands(context)), follow: (input, context) => follow(input, hands(context)),
	state: { load: () => loadState(statePath, log), save: state => saveState(statePath, state) },
})

log(`started, pid ${process.pid}, service ${base}`)
for (;;) {
	await bridge.tick().catch(err => log(`a look failed: ${err.stack ?? err.message}`))
	await new Promise(resolve => setTimeout(resolve, TICK_MS))
}
