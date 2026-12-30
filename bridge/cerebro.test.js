import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { AUTO_EXPORTS, EXPORTS, ROUND_EXPORTS, cerebroRoot, fingerprint, loadRules, runTool } from './cerebro.js'

const temp = () => mkdtemp(join(tmpdir(), 'pr-bridge-'))

/** A folder shaped like a cerebro clone whose every export answers its own name. */
async function stubClone(change = {}) {
	const root = await temp()
	const review = join(root, 'hooks', 'mods', 'review')
	await mkdir(review, { recursive: true })
	for (const module of new Set([...Object.keys(EXPORTS), ...Object.keys(change)])) {
		const text = change[module] ?? EXPORTS[module].map(n => `export const ${n} = (): string => '${n}'`).join('\n')
		await writeFile(join(review, `${module}.ts`), text)
	}
	return root
}

async function stubTool(body) {
	const root = await temp()
	await mkdir(join(root, 'tools'))
	await writeFile(join(root, 'tools', 'tool.py'), body)
	return root
}

const marketplaces = JSON.stringify({ rpg: { installLocation: 'C:\\Work\\cerebro' } })

test('the override wins over the marketplace list', () => {
	const env = { SWITCHBOARD_CEREBRO_ROOT: 'D:/elsewhere', USERPROFILE: 'C:/Users/x' }
	assert.equal(cerebroRoot(env, () => marketplaces), 'D:/elsewhere')
})

test('the marketplace list names the clone', () => {
	const read = path => {
		assert.match(path.replaceAll('\\', '/'), /C:\/Users\/x\/\.claude\/plugins\/known_marketplaces\.json$/)
		return marketplaces
	}
	assert.equal(cerebroRoot({ USERPROFILE: 'C:/Users/x' }, read), 'C:\\Work\\cerebro')
})

test('no clone anywhere names both places', () => {
	const missing = () => { throw new Error('ENOENT') }
	assert.throws(() => cerebroRoot({ USERPROFILE: 'C:/Users/x' }, missing), /cerebro was not found.*known_marketplaces\.json.*SWITCHBOARD_CEREBRO_ROOT/s)
	assert.throws(() => cerebroRoot({ USERPROFILE: 'C:/Users/x' }, () => '{}'), /cerebro was not found/)
})

test('a changed file changes the fingerprint and loads the new code', async () => {
	const root = await stubClone()
	const cache = await temp()
	const first = await loadRules(root, cache)
	assert.equal(first.rules.joinQueue(), 'joinQueue')
	const names = EXPORTS['queue-join']
	await writeFile(join(root, 'hooks/mods/review/queue-join.ts'), names.map(n => `export const ${n} = () => 'new ${n}'`).join('\n'))
	const second = await loadRules(root, cache)
	assert.notEqual(second.fingerprint, first.fingerprint)
	assert.equal(second.fingerprint, await fingerprint(root))
	assert.equal(second.rules.joinQueue(), 'new joinQueue')
})

test('only the newest bundle is kept', async () => {
	const root = await stubClone()
	const cache = await temp()
	await writeFile(join(cache, 'state.json'), '{}')
	await loadRules(root, cache)
	await writeFile(join(root, 'hooks/mods/review/extra.ts'), 'export const x = 1')
	const { fingerprint: now } = await loadRules(root, cache)
	const kept = (await readdir(cache)).sort()
	assert.equal(kept.length, 2)
	assert.ok(kept[0].startsWith(`cerebro-${now}-`) && kept[1] === 'state.json', kept.join(' '))
})

test('a missing export rejects naming it', async () => {
	const kept = EXPORTS['round-state'].filter(n => n !== 'rowRounds')
	const root = await stubClone({ 'round-state': kept.map(n => `export const ${n} = () => 1`).join('\n') })
	await assert.rejects(loadRules(root, await temp()), /rowRounds/)
})

test('code that does not parse rejects with one line', async () => {
	const root = await stubClone({ queue: 'export const queueRows = (' })
	await assert.rejects(loadRules(root, await temp()), err => {
		assert.doesNotMatch(err.message, /\n/)
		return true
	})
})

let clone = null
try {
	clone = cerebroRoot(process.env, path => readFileSync(path, 'utf8'))
} catch { /* no cerebro on this machine */ }

test('the real clone loads every export', { skip: clone === null && 'no cerebro clone here' }, async () => {
	const { rules } = await loadRules(clone, await temp())
	for (const name of Object.values(EXPORTS).flat()) assert.equal(typeof rules[name], 'function', name)
})

test('runTool answers the JSON a tool prints, non-ASCII intact', async () => {
	const root = await stubTool('import json, sys\nsys.stdout.buffer.write(json.dumps({"args": sys.argv[1:], "t": "caf\\u00e9 \\u2713 <b>"}, ensure_ascii=False).encode("utf-8"))\n')
	assert.deepEqual(await runTool(root, 'tool.py', ['a', '--b']), { json: { args: ['a', '--b'], t: 'café ✓ <b>' } })
})

test('runTool returns the last stderr line on a failure', async () => {
	const root = await stubTool('import sys\nsys.stderr.write("Traceback\\n  File\\nValueError: no token\\n\\n")\nsys.exit(3)\n')
	assert.deepEqual(await runTool(root, 'tool.py', []), { error: 'ValueError: no token', code: 3 })
})

test('runTool says so when a tool prints something else', async () => {
	const root = await stubTool('print("hello")\n')
	assert.deepEqual(await runTool(root, 'tool.py', []), { error: 'tool.py did not answer JSON', code: 0 })
})

test('runTool gives up after its timeout', async () => {
	const root = await stubTool('import time\ntime.sleep(30)\n')
	assert.deepEqual(await runTool(root, 'tool.py', [], { timeoutMs: 1000 }), { error: 'timed out after 1 s', code: null })
})

test('standard input reaches the tool as UTF-8, and a tool given none reads an empty one', async () => {
	const root = await stubTool('import json, sys\nd = sys.stdin.buffer.read()\nprint(json.dumps({"n": len(d), "t": d.decode("utf-8")}))\n')
	const text = 'café $(x) "q" 🚀\n<b>'
	assert.deepEqual(await runTool(root, 'tool.py', [], { stdin: text }), { json: { n: Buffer.byteLength(text), t: text } })
	assert.deepEqual(await runTool(root, 'tool.py', []), { json: { n: 0, t: '' } })
})

test('a tool never sees the Claude session the bridge may have been started from', async () => {
	const root = await stubTool('import json, os\nprint(json.dumps(sorted(k for k in os.environ if k.startswith("CLAUDE"))))\n')
	const before = process.env.CLAUDE_CODE_SESSION_ID
	process.env.CLAUDE_CODE_SESSION_ID = 'someone'
	try {
		assert.deepEqual(await runTool(root, 'tool.py', []), { json: [] })
	} finally {
		if (before === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
		else process.env.CLAUDE_CODE_SESSION_ID = before
	}
})

test('a tool that ends without reading its input is judged by its exit', async () => {
	const root = await stubTool('import sys\nsys.stderr.write("refused\\n")\nsys.exit(4)\n')
	assert.deepEqual(await runTool(root, 'tool.py', [], { stdin: 'x'.repeat(200_000) }), { error: 'refused', code: 4 })
})

test('a bundle made when the bridge asked for less is not used again', async () => {
	const root = await stubClone()
	const cache = await temp()
	// As a bridge from before some export was wanted left it, under the name it gave the same cerebro code.
	await writeFile(join(cache, `cerebro-${await fingerprint(root)}.mjs`), 'export const joinQueue = () => 1')
	const { rules } = await loadRules(root, cache)
	assert.equal(rules.rowRounds(), 'rowRounds')
	assert.equal((await readdir(cache)).length, 1)
})

test('the usage page has a bundle of its own, constants included, beside the lists\'', async () => {
	const root = await stubClone(Object.fromEntries(Object.entries(AUTO_EXPORTS).map(([m, names]) => [m, [...new Set([...names, ...(EXPORTS[m] ?? [])])].map(n => `export const ${n} = ${n === 'QUIET_MS' ? 5 : `() => '${n}'`}`).join('\n')])))
	const cache = await temp()
	await loadRules(root, cache)
	const { rules } = await loadRules(root, cache, { name: 'auto', exports: AUTO_EXPORTS })
	assert.deepEqual([rules.QUIET_MS, rules.withSwitch()], [5, 'withSwitch'])
	assert.deepEqual((await readdir(cache)).map(n => n.split('-')[0]).sort(), ['auto', 'cerebro'])
})

test('a function only the usage page needs is no reason for the lists not to load', async () => {
	const root = await stubClone()
	const { rules } = await loadRules(root, await temp())
	assert.equal(rules.joinQueue(), 'joinQueue')
	await assert.rejects(loadRules(root, await temp(), { name: 'auto', exports: AUTO_EXPORTS }))
})

test('the real clone loads every export of the usage page', { skip: clone === null && 'no cerebro clone here' }, async () => {
	const { rules } = await loadRules(clone, await temp(), { name: 'auto', exports: AUTO_EXPORTS })
	for (const name of Object.values(AUTO_EXPORTS).flat()) assert.notEqual(rules[name], undefined, name)
})

test('the real clone loads every export of the round', { skip: clone === null && 'no clone here' }, async () => {
	const { rules } = await loadRules(clone, await temp(), { name: 'round', exports: ROUND_EXPORTS })
	for (const name of Object.values(ROUND_EXPORTS).flat()) assert.notEqual(rules[name], undefined, name)
})

test('the round\'s bundle asks for nothing the bridge does not call', () => {
	const code = ['rounds.js', 'round-words.js', 'presses.js', 'bridge.js'].map(n => readFileSync(join(import.meta.dirname, n), 'utf8')).join('\n')
	for (const name of Object.values(ROUND_EXPORTS).flat()) assert.match(code, new RegExp(`\\b(page|roundRules)\\.${name}\\(`), name)
})
