// The findings pane's own two files, which every Claude session of the person shares: the auto mode's settings and the
// usage readings. They stand beside the findings store's folder, named after it.

import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'

// On Windows a rename landing over a file refuses a read or another rename of it for a moment.
const TRIES = 5
const RETRY_MS = 50

async function retried(work) {
	for (let left = TRIES - 1; ; left--) {
		try {
			return await work()
		} catch (err) {
			if (err.code === 'ENOENT' || left === 0) throw err
			await new Promise(resolve => setTimeout(resolve, RETRY_MS))
		}
	}
}

/** `storeFolder()` answers the findings store's folder; it is asked once, and again only after it failed. */
export function createAutoFiles(storeFolder) {
	let asked = null
	async function path(name) {
		asked ??= storeFolder().catch(err => {
			asked = null
			throw err
		})
		return `${(await asked).replace(/[\\/]+$/, '')}-${name}.json`
	}
	const orNone = (work, none) => work.catch(err => {
		if (err.code === 'ENOENT') return none
		throw err
	})
	return {
		/** The text of the settings (`auto`) or the readings (`usage`); null with no such file. */
		read: async name => {
			const file = await path(name)
			return orNone(retried(() => readFile(file, 'utf8')), null)
		},
		/** When the settings were last written; 0 with no file. */
		time: async () => orNone(stat(await path('auto')).then(s => s.mtimeMs), 0),
		/** Writes the settings whole: beside the file and renamed over it, so a pane never reads half of them. */
		write: async text => {
			const file = await path('auto')
			const temp = `${file}.pr-bridge.tmp`
			await writeFile(temp, text)
			try {
				await retried(() => rename(temp, file))
			} catch (err) {
				await rm(temp, { force: true })
				throw err
			}
		},
	}
}
