// What the bridge remembers across its own restarts: the keys of what was already waiting on the person.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** The stored keys; null when there are none yet or the file cannot be used, which makes this a first run: it announces nothing. */
export async function loadState(path, log = () => {}) {
	let text
	try {
		text = await readFile(path, 'utf8')
	} catch {
		return null
	}
	try {
		const state = JSON.parse(text)
		if (state.v === 1 && Array.isArray(state.keys)) return state.keys
	} catch { /* said below */ }
	log(`the state file ${path} could not be used, so nothing is announced on this run's first read`)
	return null
}

/** Written beside the file and renamed over it, so a reader never finds half of one. */
export async function saveState(path, keys) {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(`${path}.tmp`, JSON.stringify({ v: 1, keys }))
	await rename(`${path}.tmp`, path)
}
