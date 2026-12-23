import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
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

test('a store that cannot name its folder is an error, asked again the next time', async () => {
	let asked = 0
	const files = createAutoFiles(async () => { if (++asked === 1) throw new Error('no python'); return join(tmpdir(), 'nowhere', 'store') })
	await assert.rejects(files.read('auto'), /no python/)
	assert.equal(await files.read('auto'), null)
})
