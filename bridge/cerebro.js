// cerebro, as the bridge uses it: where its clone is, the findings pane's own list functions, and its command-line tools.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { build } from 'esbuild'

const REVIEW = 'hooks/mods/review'

/** What the bridge calls in cerebro, by module of hooks/mods/review: the whole surface a cerebro change can break. */
export const EXPORTS = {
	'queue-join': ['joinQueue', 'splitSections', 'withBotStanding', 'writeBacks'],
	queue: ['queueRows', 'groupRows', 'queueAction', 'findingsShown', 'claimedHidden'],
	'my-work': ['myWorkRows', 'groupMyWork', 'rowMove', 'ticketMove', 'memberTitle', 'needsPersonKeys', 'teammatesAtWork'],
	'round-state': ['rowRounds', 'roundKeyOf', 'openRoundKeys', 'roundKept', 'roundEnded', 'myWorkKey', 'isPrKey'],
	'list-watch': ['earlyReadDue'],
	dispatch: [
		'noteBeats', 'liveThere', 'stallOf', 'targetOf', 'handingOffFor', 'chatHold', 'workspaceRefusal', 'relayOf', 'relayLine', 'beatFresh', 'asksOf', 'isOver',
	],
	'triage-view': ['pressLine', 'relayShown', 'verdictLive', 'rowProblem', 'handoffShown'],
	resolvable: ['mergeAgrees', 'resolveKey'],
	notify: ['actionable', 'entered', 'notificationBody'],
	'session-arg': ['sessionRef'],
	tickets: ['ownTickets', 'readEntry', 'openPrs'],
}

/** The same for the usage page, in a bundle of its own: a change that breaks it leaves the lists and rounds as they are. */
export const AUTO_EXPORTS = {
	auto: ['DEFAULT_AUTO', 'QUIET_MS', 'parseAuto', 'autoText', 'withSwitch', 'withLevel', 'withRounds', 'withCushion', 'switchOn', 'reviewsOn', 'sendsOn', 'runnerOf', 'candidates', 'keptShared'],
	usage: ['CUSHION_MAX', 'parseUsage', 'neededOf', 'leftOf', 'floorEnd'],
	'auto-triage': ['TRIAGE_QUIET_MS', 'triageCandidates', 'roundsHold'],
	'team-box': ['teamLines', 'teamDetail'],
	queue: ['needsReview'],
	runner: ['parseRunner', 'rowState'],
	'ticket-review': ['rowRef', 'rowBare'],
	tickets: ['jiraFailures', 'ownTickets'],
}

/**
 * The same for what the triage page says of a round's state and offers on it, in a bundle of its own: a change that breaks
 * it leaves the rounds with their rows, replies and presses.
 */
export const ROUND_EXPORTS = {
	'way-out': ['wayOut', 'ownerIs'],
	'triage-view': ['stateLines', 'nextShown', 'phaseWords', 'threadFor', 'postedOf'],
	dispatch: ['envName'],
	links: ['ticketUrl', 'roundCommentUrl'],
	resolvable: ['prName'],
}

/** cerebro's clone: the override, else where Claude Code's marketplace list says it is. `read` returns a file's text. */
export function cerebroRoot(env, read) {
	if (env.SWITCHBOARD_CEREBRO_ROOT) return env.SWITCHBOARD_CEREBRO_ROOT
	const list = join(env.USERPROFILE ?? env.HOME ?? '', '.claude', 'plugins', 'known_marketplaces.json')
	let root
	try {
		root = JSON.parse(read(list)).rpg?.installLocation
	} catch { /* said below */ }
	if (typeof root === 'string' && root !== '') return root
	throw new Error(`cerebro was not found: ${list} names no rpg marketplace, and SWITCHBOARD_CEREBRO_ROOT is not set`)
}

/** Changes whenever any of the pane's source files does, a branch switch included. */
export async function fingerprint(root) {
	const folder = join(root, REVIEW)
	const names = (await readdir(folder)).filter(n => /\.tsx?$/.test(n)).sort()
	const hash = createHash('sha256')
	for (const name of names) hash.update(`${name}\0`).update(await readFile(join(folder, name))).update('\0')
	return hash.digest('hex').slice(0, 16)
}

/**
 * The pane's functions, bundled once into `cacheDir` for each state of its code, as `<name>-*.mjs`. Rejects with one line
 * when they cannot be loaded.
 */
export async function loadRules(root, cacheDir, { name = 'cerebro', exports = EXPORTS } = {}) {
	const print = await fingerprint(root)
	// Named by what is asked for too: a bundle holds only that, and one made for an older bridge would lack the rest.
	const asked = createHash('sha256').update(JSON.stringify(exports)).digest('hex').slice(0, 8)
	const file = join(cacheDir, `${name}-${print}-${asked}.mjs`)
	const bundled = await access(file).then(() => true, () => false)
	if (!bundled) {
		const lines = Object.entries(exports).map(([module, names]) => `export { ${names.join(', ')} } from './${REVIEW}/${module}'`)
		let result
		try {
			result = await build({
				stdin: { contents: lines.join('\n'), resolveDir: root, loader: 'ts' },
				bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
			})
		} catch (err) {
			throw new Error(err.errors?.[0]?.text ?? String(err.message).split('\n')[0])
		}
		await mkdir(cacheDir, { recursive: true })
		// Renamed into place, so a bridge killed here leaves no half-written bundle to load for ever.
		await writeFile(`${file}.tmp`, result.outputFiles[0].contents)
		await rename(`${file}.tmp`, file)
		const old = (await readdir(cacheDir)).filter(n => n.startsWith(`${name}-`) && n.endsWith('.mjs') && join(cacheDir, n) !== file)
		for (const one of old) await rm(join(cacheDir, one), { force: true })
	}
	const rules = await import(pathToFileURL(file).href)
	const missing = Object.values(exports).flat().filter(wanted => rules[wanted] === undefined)
	if (missing.length > 0) throw new Error(`cerebro no longer has ${missing.join(', ')}`)
	return { rules, fingerprint: print }
}

/** The environment a tool runs in: with no Claude session's id, which a store command would record as the one asking. */
function toolEnv() {
	const kept = Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('CLAUDE'))
	return { ...Object.fromEntries(kept), PYTHONIOENCODING: 'utf-8' }
}

/**
 * Runs one of cerebro's tools and answers `{ json }`, or `{ error, code }`: why there is none and the tool's exit code,
 * null when it did not exit by itself. `stdin` is the text it reads. Never rejects.
 */
export function runTool(root, tool, args, { timeoutMs = 60_000, stdin = '' } = {}) {
	return new Promise(resolve => {
		const child = spawn('python', [join(root, 'tools', tool), ...args], {
			windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: toolEnv(),
		})
		const out = []
		const err = []
		let late = false
		const timer = setTimeout(() => {
			late = true
			child.kill()
		}, timeoutMs)
		child.stdout.on('data', d => out.push(d))
		child.stderr.on('data', d => err.push(d))
		child.on('error', e => {
			clearTimeout(timer)
			resolve({ error: e.message, code: null })
		})
		// A tool may refuse and exit before it reads its input; its exit says what happened.
		child.stdin.on('error', () => {})
		child.stdin.end(stdin, 'utf8')
		child.on('close', code => {
			clearTimeout(timer)
			if (late) return resolve({ error: `timed out after ${timeoutMs / 1000} s`, code: null })
			if (code !== 0) {
				const lines = Buffer.concat(err).toString('utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l !== '')
				return resolve({ error: lines.at(-1) ?? `${tool} exited ${code}`, code })
			}
			try {
				resolve({ json: JSON.parse(Buffer.concat(out).toString('utf8')) })
			} catch {
				resolve({ error: `${tool} did not answer JSON`, code })
			}
		})
	})
}
