import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createAutoFiles } from './auto-files.js'

/** The two files beside a store folder of their own, as cerebro names them. */
async function scratch() {
	const folder = await mkdtemp(join(tmpdir(), 'pr-auto-'))
	const store = join(folder, 'findings-store')
	return { folder, path: name => `${store}-${name}.json`, files: createAutoFiles(async () => store) }
}

test('the files are read beside the store folder, and one that is not there is none', async () => {
	const { path, files } = await scratch()
	await writeFile(path('auto'), '{"a":1}')
	assert.deepEqual([await files.read('auto'), await files.read('usage')], ['{"a":1}', null])
})

test('the settings\' time moves when they are written, and is 0 with no file', async () => {
	const { path, files } = await scratch()
	assert.equal(await files.time(), 0)
	await writeFile(path('auto'), 'x')
	assert.equal(await files.time(), (await stat(path('auto'))).mtimeMs)
})

test('a write replaces the settings whole and leaves nothing beside them', async () => {
	const { folder, path, files } = await scratch()
	await files.write('one')
	await files.write('two')
	assert.equal(await readFile(path('auto'), 'utf8'), 'two')
	assert.deepEqual(await readdir(folder), ['findings-store-auto.json'])
})

test('a store that cannot name its folder is an error, and is asked again only after a minute', async () => {
	let asked = 0
	let now = 0
	const files = createAutoFiles(async () => { if (++asked === 1) throw new Error('no python'); return join(tmpdir(), 'nowhere', 'store') }, () => now)
	await assert.rejects(files.read('auto'), /no python/)
	now = 59_000
	await assert.rejects(files.time(), /no python/)
	assert.equal(asked, 1)
	now = 60_000
	assert.deepEqual([await files.read('auto'), asked], [null, 2])
})

test('a session\'s queue is read from the queues beside the store, by a plain id only', async () => {
	const { folder, files } = await scratch()
	await mkdir(join(folder, 'findings-store-review-queues'))
	await writeFile(join(folder, 'findings-store-review-queues', 'abc-1.json'), 'q')
	assert.deepEqual([await files.queue('abc-1'), await files.queue('abc-2'), await files.queue('../findings-store-auto')], ['q', null, null])
})
