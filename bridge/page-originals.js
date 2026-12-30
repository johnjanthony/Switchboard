// For tests: functions of the triage page that it keeps to itself, so that what is repeated of them here can be held to them.

import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { build } from 'esbuild'

import { clone } from './real-rules.js'

const PAGE = './hooks/mods/review/triage-view'

/**
 * The functions `names` of the page, none of which it exports, by name; null with no clone here. One that is no longer
 * there rejects. What they draw comes as `{ type, props, children }`, so any strings do for the elements they are given.
 */
export async function pageOriginals(names) {
	if (clone === null) return null
	const opened = {
		name: 'opened',
		setup: b => b.onLoad({ filter: /[\\/]triage-view\.tsx$/ }, async ({ path }) => ({
			contents: `${await readFile(path, 'utf8')}\nexport { ${names.join(', ')} }\n`, loader: 'tsx',
		})),
	}
	const { outputFiles } = await build({
		stdin: { contents: `export { ${names.join(', ')} } from '${PAGE}'`, resolveDir: clone, loader: 'ts' },
		bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', plugins: [opened],
		tsconfigRaw: { compilerOptions: { jsx: 'react', jsxFactory: 'drawn' } },
		banner: { js: 'const drawn = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })' },
	})
	const file = join(await mkdtemp(join(tmpdir(), 'pr-page-')), 'page.mjs')
	await writeFile(file, outputFiles[0].contents)
	return import(pathToFileURL(file).href)
}
