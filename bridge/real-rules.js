// For tests: the list code of the cerebro clone on this machine, or null with none.

import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cerebroRoot, loadRules } from './cerebro.js'

let root = null
try {
	root = cerebroRoot(process.env, path => readFileSync(path, 'utf8'))
} catch { /* no cerebro here */ }

export const clone = root
export const skip = root === null && 'no cerebro clone here'
export const rules = root === null ? null : (await loadRules(root, await mkdtemp(join(tmpdir(), 'pr-rules-')))).rules
