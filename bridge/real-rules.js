// For tests: the code of the cerebro clone on this machine, for the lists and for the usage page, or null with none.

import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AUTO_EXPORTS, ROUND_EXPORTS, cerebroRoot, loadRules } from './cerebro.js'

let root = null
try {
	root = cerebroRoot(process.env, path => readFileSync(path, 'utf8'))
} catch { /* no cerebro here */ }

export const clone = root
export const skip = root === null && 'no cerebro clone here'
const load = async options => (root === null ? null : (await loadRules(root, await mkdtemp(join(tmpdir(), 'pr-rules-')), options)).rules)
export const rules = await load()
export const autoRules = await load({ name: 'auto', exports: AUTO_EXPORTS })
export const roundRules = await load({ name: 'round', exports: ROUND_EXPORTS })
