// The PR bridge: runs as the person, reads cerebro's pull request lists and hands them to the Switchboard service, which
// has neither their credentials nor their files. Started at logon by scripts/register-pr-bridge-task.ps1.

import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createBridge } from './bridge.js'
import { cerebroRoot, loadRules, runTool } from './cerebro.js'
import { readAll, readRounds } from './reads.js'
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
	const { stdout } = await promisify(execFile)('git', ['-C', at, 'rev-parse', '--short', 'HEAD'], { windowsHide: true })
	return { rules, fingerprint, commit: stdout.trim() }
}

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

const bridge = createBridge({
	load, folderTimes, getCommands, post, log, now: Date.now,
	readAll: (rules, rounds, now) => readAll(run, rules, rounds, now), readRounds: () => readRounds(run),
	state: { load: () => loadState(statePath, log), save: state => saveState(statePath, state) },
})

log(`started, pid ${process.pid}, service ${base}`)
for (;;) {
	await bridge.tick().catch(err => log(`a look failed: ${err.stack ?? err.message}`))
	await new Promise(resolve => setTimeout(resolve, TICK_MS))
}
