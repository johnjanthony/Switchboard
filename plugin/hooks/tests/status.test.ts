import { describe, expect, test } from 'claude-code/testing'

import { buildDetail, isOwnCall, preToolState, reportsStatus } from '../status'

describe('preToolState', () => {
	test('ask_human reports clear', () => {
		expect(preToolState('mcp__switchboard__ask_human', {})).toEqual({ state: 'clear' })
	})

	test('message_and_await_agent reports waiting', () => {
		expect(preToolState('mcp__switchboard__message_and_await_agent', {})).toEqual({ state: 'waiting' })
	})

	test('another tool reports tool:<name> with its detail', () => {
		expect(preToolState('Bash', { command: 'git status' })).toEqual({ state: 'tool:Bash', detail: 'git status' })
	})

	test('a tool with no detail carries no detail key', () => {
		expect(preToolState('TodoWrite', { todos: [] })).toEqual({ state: 'tool:TodoWrite' })
	})
})

describe('buildDetail', () => {
	test('file tools report the file name only', () => {
		expect(buildDetail('Edit', { file_path: 'C:\\Work\\Switchboard\\server\\main.py' })).toBe('main.py')
	})

	test('WebFetch reports the host', () => {
		expect(buildDetail('WebFetch', { url: 'https://code.claude.com/docs/en/plugins' })).toBe('code.claude.com')
	})

	test('an unparsable URL is reported as given', () => {
		expect(buildDetail('WebFetch', { url: 'not a url' })).toBe('not a url')
	})

	test('Glob and Grep report the pattern', () => {
		expect(buildDetail('Grep', { pattern: 'queue_notice' })).toBe('queue_notice')
	})

	test('details are capped at 200 characters', () => {
		expect(buildDetail('Bash', { command: 'x'.repeat(250) })).toHaveLength(200)
	})

	test('an empty field gives no detail', () => {
		expect(buildDetail('Bash', { command: '' })).toBeUndefined()
	})
})

describe('isOwnCall', () => {
	test('a tool call this mod raised itself', () => {
		expect(isOwnCall({ plugin: 'switchboard', tier: 'user' })).toBe(true)
	})

	test('the model, or another plugin', () => {
		expect(isOwnCall({ plugin: 'engine', tier: 'core' })).toBe(false)
		expect(isOwnCall({ plugin: 'cerebro', tier: 'user' })).toBe(false)
	})
})

describe('reportsStatus', () => {
	test('every call of the model or another plugin', () => {
		expect(reportsStatus('Bash', false, true)).toBe(true)
		expect(reportsStatus('mcp__switchboard__ask_human', false, false)).toBe(true)
	})

	test("this mod's TaskStop only while a turn runs, its redial never", () => {
		expect(reportsStatus('TaskStop', true, true)).toBe(true)
		expect(reportsStatus('TaskStop', true, false)).toBe(false)
		expect(reportsStatus('mcp__switchboard__lookup_conversation_ids', true, true)).toBe(false)
	})
})
