// For tests: the triage page's own functions, the ones it keeps to itself too, so that what is repeated of them here can be
// held to them. The bridge itself calls none of these, so one that goes breaks a test and never a round.

import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { build } from 'esbuild'

import { clone } from './real-rules.js'

const PAGE = './hooks/mods/review/triage-view'

/**
 * The functions `names` of the page by name, whether it exports them or not; null with no clone here. One that is no longer
 * there rejects, naming it. What they draw comes as `{ type, props, children }`, so any strings do for the elements they are given.
 */
export async function pageOriginals(names) {
	if (clone === null) return null
	// Under names of their own, since a second export of a function the page exports already would not build.
	const opened = {
		name: 'opened',
		setup: b => b.onLoad({ filter: /[\\/]triage-view\.tsx$/ }, async ({ path }) => ({
			contents: `${await readFile(path, 'utf8')}\nexport { ${names.map(n => `${n} as original_${n}`).join(', ')} }\n`, loader: 'tsx',
		})),
	}
	const { outputFiles } = await build({
		stdin: { contents: `export { ${names.map(n => `original_${n} as ${n}`).join(', ')} } from '${PAGE}'`, resolveDir: clone, loader: 'ts' },
		bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', plugins: [opened],
		tsconfigRaw: { compilerOptions: { jsx: 'react', jsxFactory: 'drawn' } },
		banner: { js: 'const drawn = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })' },
	})
	const file = join(await mkdtemp(join(tmpdir(), 'pr-page-')), 'page.mjs')
	await writeFile(file, outputFiles[0].contents)
	const page = await import(pathToFileURL(file).href)
	const missing = names.filter(n => page[n] === undefined)
	if (missing.length > 0) throw new Error(`the page no longer has ${missing.join(', ')}`)
	return page
}
