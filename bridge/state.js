// What the bridge remembers across its own restarts: `keys`, what was already waiting on the person; `at`, when that was
// last announced or found unchanged; `shown`, the last lists it made, for a start that cannot read.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** The stored state; null when there is none yet or the file cannot be used, which makes this a first run: it announces nothing. */
export async function loadState(path, log = () => {}) {
	let text
	try {
		text = await readFile(path, 'utf8')
	} catch {
		return null
	}
	try {
		const { v, keys, at, shown } = JSON.parse(text)
		if (v === 1 && (keys === null || Array.isArray(keys))) return { keys, at, shown }
	} catch { /* said below */ }
	log(`the state file ${path} could not be used, so nothing is announced on this run's first read`)
	return null
}

/** Written beside the file and renamed over it, so a reader never finds half of one. */
export async function saveState(path, state) {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(`${path}.tmp`, JSON.stringify({ v: 1, ...state }))
	await rename(`${path}.tmp`, path)
}
