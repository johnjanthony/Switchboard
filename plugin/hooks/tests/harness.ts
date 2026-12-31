import type { ModelUsage, On, SessionLoadInput, SessionLoadResult, SessionPromptCache, SessionState, SessionUsage } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { mock } from 'claude-code/testing'

// A fake world beneath the switchboard mod for `claude plugin test`. Set its
// fields to shape what the "engine" answers; read them to see what the mod did.

export type Sent = {
	url: string
	method: string
	headers: Record<string, string>
	body: Record<string, unknown> | null
	timeoutMs: number | undefined
}

// What the server does with one held question: answer it, at once or later, or drop the connection.
export type Held = { reply: string; afterMs?: number } | { status: number; text?: string } | { dropsAfterMs: number }

export type ServerState = 'connected' | 'pending' | 'failed' | 'needs-auth' | 'disabled'

export type World = {
	clock: ReturnType<typeof mock.clock>
	sessionId: string
	// Set to make $.session.id() fail.
	sessionIdError: string | null
	// What $.session.cwd() answers: a WSL session's is a POSIX path.
	cwd: string
	// What $.session.root() answers: the folder a host's move or /cd took the session to.
	root: string
	surfaces: Array<'terminal' | 'desktop' | 'mobile' | 'vscode'>
	draft: string
	inbox: Array<Record<string, unknown>>
	inboxStatus: number
	inboxRaw: string | null
	fetchError: string | null
	hangFetch: boolean
	rejectSubmit: boolean
	checkDecision: 'allow' | 'ask' | 'deny'
	// Set to 'deny' to refuse a call, as a No at its dialog does.
	callDecision: 'allow' | 'deny'
	// Set to make every tool call come back as an error result (a rejected dialog does).
	toolError: string | null
	// What a tool call answers with, when not the plain 'ran'.
	toolResult: unknown
	// The ids the mod ended with TaskStop, and those the engine refuses to end.
	stoppedTasks: string[]
	taskStopErrors: string[]
	// The subagents $.agent.list() names. A subagent's turn.start and turn.complete, and
	// a TaskStop that works, keep it as the engine does.
	agents: Array<{ id: string; status: 'running' | 'idle' | 'completed' | 'killed' }>
	// Commands the mod ran itself. A clear raises session.load, as the engine's does.
	commandsRun: string[]
	// Raises session.load over the mod, set by startSession.
	load: ((e: SessionLoadInput) => Promise<SessionLoadResult>) | null
	// Set to refuse every swap, a clear's included: the session id stays.
	loadRefused: boolean
	// The status the server answers a /seen with. A test holding that answer back sets
	// seenGate and resolves it to let it come.
	seenStatus: number
	seenGate: Promise<void> | null
	// Runs while a clear is under way, before the session id changes.
	onClear: (() => Promise<void>) | null
	// The status and the reply the server answers a notice with.
	notifyStatus: number
	notifyReply: string
	// How long the server takes to answer a notice.
	notifyAfterMs: number
	// The status the server answers a successor's report with.
	succeedStatus: number
	// The status the server answers what the session last said with.
	lastWordsStatus: number
	// Set to make $.turn.abort reject.
	abortError: string | null
	// Set to make the mod's own $.mcp.call fail.
	mcpError: string | null
	// The engine's list of MCP servers (undefined: the host serves none), and an
	// error in its place.
	servers: Array<{ name: string; scope: string; state: ServerState }> | undefined
	serversError: string | null
	// Runs inside the next read of that list, which answers what it held before.
	onServersRead: (() => Promise<void>) | null
	// Whether the switchboard server answers a dial: a call to it while it is
	// `failed` connects it then, as the engine's redial does.
	isServerUp: boolean
	// A test holding a redial open sets mcpGate and resolves it to let the call finish.
	mcpGate: Promise<void> | null
	// What becomes of each held question in turn. Past the last one the server holds
	// the request, as it does while John has not replied.
	questions: Held[]
	sent: Sent[]
	prompts: Array<{ text: string; context: readonly string[] }>
	aborted: string[]
	logs: Array<{ text: string; to: string }>
	mcpCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }>
	toolInputs: Array<Record<string, unknown>>
	// The transcript's path, as $.session.info() gives it (undefined: the usual one for the session's id).
	transcript: string | undefined
	files: Record<string, string>
	// Folders $.fs.stat finds, by full path.
	folders: string[]
	// Symbolic links: a path and where it lands.
	links: Record<string, string>
	// Sizes $.fs.stat reports in place of a file's own (a file that changes after its stat).
	statSizes: Record<string, number>
	modFiles: Record<string, string>
	readError: string | null
	reads: string[]
	// The range of each byte read.
	readRanges: Array<{ offset?: number; length?: number }>
	sessionIdReads: number
	readGate: Promise<void> | null
	toolGate: Promise<void> | null
	// What the mod's $.tool.check queries asked.
	checks: Array<{ tool: string; input: unknown }>
	// What $.command.list() answers, and the skill names the model is shown
	// (null: the session has no skill listing).
	commands: Array<{ name: string; description: string }>
	skills: string[] | null
	// The status the server answers a commands post with.
	commandsStatus: number
	invalidated: string[]
	// What $.session.model() answers: the session's own model.
	model: string
	// Runs inside the next $.session.model() call, before it answers.
	onModelRead: (() => Promise<void>) | null
	// The status the server answers a telemetry post with, and a gate as seenGate.
	telemetryStatus: number
	telemetryGate: Promise<void> | null
	// The telemetry route alone accepts the connection and never answers.
	hangTelemetry: boolean
	// What $.session.info() says the session is doing (undefined: it says nothing), and an error in its place.
	state: SessionState | undefined
	infoError: string | null
	// The transcript's newest rows, as $.session.messages() reads them, and an error in their place.
	rows: Array<{ role: 'user' | 'assistant'; text: string }>
	rowsError: string | null
	// How many of `prompts` a turn has begun with (turnText).
	begun: number
	// Runs once, inside the next $.agent.list().
	onAgentsRead: (() => Promise<void>) | null
	// Set to make a tool call fail beneath the mod, as an aborted one does.
	toolThrows: string | null
	// The main conversation's prompt cache, as $.session.usage() gives it. A fork moves
	// its expiry, whether or not it found the cache.
	promptCache: SessionPromptCache | undefined
	cacheLifeMs: number
	// Set to make $.session.usage() fail.
	usageError: string | null
	// Whether the server lets sessions keep their caches warm.
	keepWarm: boolean
	// The prompts the mod forked the conversation with, what a fork costs (null: it reads
	// the whole cache), and how it fails: with an HTTP status, or without any text.
	forks: string[]
	forkUsage: ModelUsage | null
	forkError: number | 'empty-reply' | null
	// The model and effort of each request that reached the engine.
	requests: Array<{ model: string; effort: string | number | undefined; agentId?: string }>
}

// A session's usage whose breakdown lists these skills, the rest left empty.
function usage(skills: string[] | null, promptCache: SessionPromptCache | undefined): SessionUsage {
	const breakdown = {
		categories: [], totalTokens: 0, maxTokens: 1, rawMaxTokens: 1, autocompactSource: 'model-default' as const, percentage: 0,
		gridRows: [], model: 'm', memoryFiles: [], mcpTools: [], agents: [], isAutoCompactEnabled: false, apiUsage: null,
	}
	const listing = skills === null ? {} : {
		skills: {
			totalSkills: skills.length, includedSkills: skills.length, tokens: 0,
			skillFrontmatter: skills.map(name => ({ name, source: 'plugin' as const, tokens: 1 })),
		},
	}
	return { startedAt: 0, context: { window: 1, breakdown: { ...breakdown, ...listing } }, rateLimits: [], ...(promptCache === undefined ? {} : { promptCache }) }
}

// What the engine's session.load answers here.
export const LOADED = { skip: 'as the kit has it' } as const

export function world(on: On, env: Record<string, string> = {}): World {
	const w: World = {
		clock: mock.clock(on),
		sessionId: 'S1',
		sessionIdError: null,
		cwd: 'C:/Work/X',
		root: 'C:/Work/X',
		surfaces: [],
		draft: '',
		inbox: [],
		inboxStatus: 200,
		inboxRaw: null,
		fetchError: null,
		hangFetch: false,
		rejectSubmit: false,
		checkDecision: 'allow',
		callDecision: 'allow',
		toolError: null,
		toolResult: 'ran',
		stoppedTasks: [],
		taskStopErrors: [],
		agents: [],
		commandsRun: [],
		load: null,
		loadRefused: false,
		seenStatus: 200,
		seenGate: null,
		onClear: null,
		notifyStatus: 200,
		notifyReply: 'ok',
		notifyAfterMs: 0,
		succeedStatus: 200,
		lastWordsStatus: 200,
		abortError: null,
		mcpError: null,
		servers: [{ name: 'switchboard', scope: 'user', state: 'connected' }],
		serversError: null,
		onServersRead: null,
		isServerUp: true,
		mcpGate: null,
		questions: [],
		sent: [],
		prompts: [],
		aborted: [],
		logs: [],
		mcpCalls: [],
		toolInputs: [],
		transcript: undefined,
		files: {},
		folders: [],
		links: {},
		statSizes: {},
		modFiles: {},
		readError: null,
		reads: [],
		readRanges: [],
		sessionIdReads: 0,
		readGate: null,
		toolGate: null,
		checks: [],
		commands: [],
		skills: null,
		commandsStatus: 200,
		invalidated: [],
		model: 'claude-opus-5-6',
		onModelRead: null,
		telemetryStatus: 200,
		telemetryGate: null,
		hangTelemetry: false,
		promptCache: undefined,
		cacheLifeMs: 3_600_000,
		usageError: null,
		keepWarm: false,
		forks: [],
		forkUsage: null,
		forkError: null,
		requests: [],
		state: { status: 'idle' },
		infoError: null,
		rows: [],
		rowsError: null,
		begun: 0,
		onAgentsRead: null,
		toolThrows: null,
	}
	mock.env(on, env)
	on('session.id', () => {
		w.sessionIdReads += 1
		if (w.sessionIdError !== null) return { deny: w.sessionIdError }
		return { value: w.sessionId }
	})
	on('session.cwd', () => ({ value: w.cwd }))
	on('session.root', () => ({ value: w.root }))
	on('session.info', () => {
		if (w.infoError !== null) return { deny: w.infoError }
		return { value: { transcriptPath: w.transcript ?? `C:/Users/J/.claude/projects/C--Work-X/${w.sessionId}.jsonl`, ...(w.state === undefined ? {} : { state: w.state }) } }
	})
	on('session.messages', (_$, e) => {
		if (w.rowsError !== null) return { deny: w.rowsError }
		return { value: w.rows.slice(-(e.last ?? w.rows.length)).map(row => ({ ...row, toolUses: [] })) }
	})
	on('session.surfaces', () => ({ value: w.surfaces }))
	on('session.attach', (_$, e) => ({ clientId: e.clientId }))
	on('session.start', (_$, e) => ({ cwd: e.cwd }))
	on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
	// The kit takes `{ id }` from the engine alone, so this answers every swap with a
	// skip, and only the session id tells one that went through. Nor can a test reach
	// $.state, which the engine empties here.
	on('session.load', (_$, e) => {
		if (!w.loadRefused) w.sessionId = e.id ?? `S${Number(w.sessionId.slice(1)) + 1}`
		return LOADED
	})
	on('command.list', () => ({ value: w.commands.map(c => ({ ...c, source: 'plugin' as const })) }))
	on('command.describe', (_$, e) => ({ description: e.description, argumentHint: e.argumentHint, isHidden: e.isHidden }))
	on('ui.invalidate', (_$, e) => {
		w.invalidated.push(e.event)
		return { value: undefined }
	})
	on('session.model', async () => {
		await w.onModelRead?.()
		return { value: w.model }
	})
	on('session.usage', () => (w.usageError === null ? { value: usage(w.skills, w.promptCache) } : { deny: w.usageError }))
	on('model.fork', (_$, e) => {
		w.forks.push(e.prompt)
		const size = w.promptCache?.recacheTokens ?? 0
		if (w.promptCache !== undefined) w.promptCache = { ...w.promptCache, expiresAt: w.clock.now() + w.cacheLifeMs }
		if (typeof w.forkError === 'number') {
			return { value: { isAnswered: false as const, reason: 'api-error' as const, status: w.forkError, error: 'overloaded' as const, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
		}
		const cost = w.forkUsage ?? { input_tokens: 13, output_tokens: 4, cache_read_input_tokens: size, cache_creation_input_tokens: 4 }
		if (w.forkError === 'empty-reply') return { value: { isAnswered: false as const, reason: 'empty-reply' as const, usage: cost } }
		return { value: { isAnswered: true as const, text: 'OK', usage: cost } }
	})
	on('classic.SessionStart', () => ({}))
	on('classic.Stop', () => ({}))
	const setAgent = (id: string, status: World['agents'][number]['status']): void => {
		w.agents = [...w.agents.filter(a => a.id !== id), { id, status }]
	}
	on('turn.start', (_$, e) => {
		if (e.agentId !== undefined) setAgent(e.agentId, 'running')
		return { turnId: e.turnId }
	})
	on('turn.complete', (_$, e) => {
		if (e.agentId !== undefined) setAgent(e.agentId, e.reason === 'aborted' ? 'killed' : 'completed')
		return { text: e.answer }
	})
	on('agent.list', async () => {
		const run = w.onAgentsRead
		w.onAgentsRead = null
		await run?.()
		return {
			value: w.agents.map(a => ({
				...a, description: a.id, type: 'general-purpose', kind: 'local_agent' as const, label: a.id, startTime: 0, cwd: w.cwd,
				tokenCount: 0, tokenSamples: [], hasRow: true,
				taskStatus: a.status === 'idle' ? ('running' as const) : a.status,
			})),
		}
	})
	on('tool.call', async (_$, e) => {
		if (e.tool === 'TaskStop') {
			const id = String(e.task_id)
			if (w.taskStopErrors.includes(id)) return { result: `No task found with ID: ${id}`, isError: true as const }
			w.stoppedTasks.push(id)
			if (w.agents.some(a => a.id === id)) setAgent(id, 'killed')
			return { result: `Successfully stopped task: ${id}` }
		}
		w.toolInputs.push({ ...e })
		// A test holding a call open sets toolGate and resolves it to let the call finish.
		if (w.toolGate !== null) await w.toolGate
		if (w.toolThrows !== null) throw new Error(w.toolThrows)
		if (w.toolError !== null) return { result: w.toolError, isError: true as const }
		return { result: w.toolResult as string }
	})
	// The kit raises tool.check for each $.tool.call too, with the call's
	// tool_use_id. checkDecision answers only the mod's own query (no
	// tool_use_id), which predicts a dialog; callDecision answers the call itself.
	on('tool.check', (_$, e) => {
		if (e.tool_use_id !== undefined) return { decision: w.callDecision }
		w.checks.push({ tool: e.tool, input: e.input })
		return { decision: w.checkDecision }
	})
	on('prompt.read', () => ({ value: { text: w.draft, cursor: w.draft.length } }))
	on('prompt.submit', (_$, e) => {
		if (w.rejectSubmit) throw new Error('engine refused the prompt')
		w.prompts.push({ text: e.text, context: e.context ?? [] })
		return { text: e.text }
	})
	on('turn.abort', (_$, e) => {
		if (w.abortError !== null) return { deny: w.abortError }
		w.aborted.push(e.turnId)
		return { value: undefined }
	})
	on('ui.log', (_$, e) => {
		w.logs.push({ text: e.text, to: e.to })
		return { value: undefined }
	})
	on('state.get', { plugin: 'engine', key: 'servers' }, async () => {
		if (w.serversError !== null) return { deny: w.serversError }
		const value = w.servers
		const run = w.onServersRead
		w.onServersRead = null
		await run?.()
		return { value: { value, version: 1 } }
	})
	on('mcp.call', async (_$, e) => {
		w.mcpCalls.push({ server: e.server, tool: e.tool, args: e.args })
		if (w.mcpGate !== null) await w.mcpGate
		if (w.mcpError !== null) return { deny: w.mcpError }
		if (w.isServerUp) w.servers = w.servers?.map(s => (s.name === e.server && s.state === 'failed' ? { ...s, state: 'connected' } : s))
		const isConnected = w.servers?.some(s => s.name === e.server && s.state === 'connected') ?? false
		return { value: { content: [{ type: 'text', text: isConnected ? '' : `${e.server} is not connected` }], isError: !isConnected } }
	})
	on('http.fetch', (_$, e) => {
		// The mod sends only JSON text; a bytes body ({ base64 }) would be a bug.
		const body = typeof e.init?.body === 'string' ? (JSON.parse(e.init.body) as Record<string, unknown>) : null
		const timeoutMs = e.init?.timeoutMs
		w.sent.push({ url: e.url, method: e.init?.method ?? 'GET', headers: e.init?.headers ?? {}, body, timeoutMs })
		if (w.fetchError !== null) return { deny: w.fetchError }
		// A server that accepts the connection and never answers: only the call's own timeout ends it.
		const hang = (): Promise<{ deny: string }> => {
			if (timeoutMs === undefined) return new Promise<never>(() => {})
			return w.clock.sleep(timeoutMs).then(() => ({ deny: `no answer within ${timeoutMs} ms` }))
		}
		if (w.hangFetch) return hang()
		if (e.url.endsWith('/questions')) {
			const held = w.questions.shift()
			if (held === undefined) return hang()
			if ('dropsAfterMs' in held) return w.clock.sleep(held.dropsAfterMs).then(() => ({ deny: 'socket closed' }))
			if ('reply' in held) {
				const answer = { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ reply: held.reply }) } }
				return held.afterMs === undefined ? answer : w.clock.sleep(held.afterMs).then(() => answer)
			}
			return { value: { status: held.status, ok: held.status === 200, headers: {}, text: held.text ?? '{}' } }
		}
		if (e.url.endsWith('/notify')) {
			const text = JSON.stringify({ reply: w.notifyReply })
			const answer = { value: { status: w.notifyStatus, ok: w.notifyStatus === 200, headers: {}, text } }
			return w.notifyAfterMs === 0 ? answer : w.clock.sleep(w.notifyAfterMs).then(() => answer)
		}
		if (e.url.endsWith('/telemetry')) {
			if (w.hangTelemetry) return hang()
			const answer = { value: { status: w.telemetryStatus, ok: w.telemetryStatus === 200, headers: {}, text: '{}' } }
			return w.telemetryGate === null ? answer : w.telemetryGate.then(() => answer)
		}
		if (e.url.endsWith('/seen')) {
			const answer = { value: { status: w.seenStatus, ok: w.seenStatus === 200, headers: {}, text: '{}' } }
			return w.seenGate === null ? answer : w.seenGate.then(() => answer)
		}
		if (e.url.endsWith('/succeed')) return { value: { status: w.succeedStatus, ok: w.succeedStatus === 200, headers: {}, text: '{}' } }
		if (e.url.endsWith('/last_words')) return { value: { status: w.lastWordsStatus, ok: w.lastWordsStatus === 200, headers: {}, text: '{}' } }
		if (e.url.endsWith('/commands')) return { value: { status: w.commandsStatus, ok: w.commandsStatus === 200, headers: {}, text: '{}' } }
		if (!e.url.includes('/inbox')) return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
		const answer = { notices: [], stop: false, away: false, pending_ask: false, keep_warm: w.keepWarm, ...(w.inbox.shift() ?? {}) }
		const ok = w.inboxStatus >= 200 && w.inboxStatus < 300
		return { value: { status: w.inboxStatus, ok, headers: {}, text: w.inboxRaw ?? JSON.stringify(answer) } }
	})
	on('session.measure', (_$, e) => ({ changed: e.changed }))
	on('command.run', async (_$, e) => {
		w.commandsRun.push(e.command)
		if (e.command === 'clear') await w.onClear?.()
		if (e.command === 'clear') {
			if (w.load === null) throw new Error('a clear needs a session begun with startSession')
			await w.load({ messages: [] })
		}
		return { text: `ran ${e.command}` }
	})
	on('turn.step', async function* (_$, e) {
		w.requests.push({ model: e.model, effort: e.effort, ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
		return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
	})
	// The engine hands fs handlers native paths (backslashes on Windows); the
	// world keys files by the forward-slash paths the mod builds.
	// The kit, running on Windows, also puts a POSIX path on the current drive;
	// a WSL world (a POSIX cwd) keys by the POSIX path, as the engine on Linux leaves it.
	const slashed = (path: string): string => {
		const forward = path.replaceAll('\\', '/')
		return w.cwd.startsWith('/') ? forward.replace(/^[A-Za-z]:(?=\/)/, '') : forward
	}
	// The mod lists and reads its own hooks folder (under $.plugin.root, the
	// real plugin folder even in tests) for its fingerprint; modFiles answers
	// any path ending /hooks, so tests need not know the root.
	on('fs.list', (_$, e) => {
		if (slashed(e.path).endsWith('/hooks')) {
			return { value: Object.entries(w.modFiles).map(([name, text]) => ({ name, kind: 'file' as const, size: text.length, mtimeMs: 0, isLink: false })) }
		}
		return { value: [] }
	})
	on('fs.exists', (_$, e) => ({ value: slashed(e.path) in w.files }))
	on('fs.stat', (_$, e) => {
		const path = slashed(e.path)
		const real = w.links[path] ?? path
		const isLink = path in w.links
		const realPath = e.resolve ? real : undefined
		if (w.folders.includes(real)) return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink, realPath } }
		const text = w.files[real]
		if (text === undefined) return { deny: `ENOENT: no such file or directory, stat '${path}'` }
		return { value: { kind: 'file' as const, size: w.statSizes[real] ?? text.length, mtimeMs: 0, isLink, realPath } }
	})
	on('fs.read', (_$, e) => {
		const path = slashed(e.path)
		w.reads.push(path)
		const answer = () => {
			if (w.readError !== null) return { deny: w.readError }
			const name = path.slice(path.lastIndexOf('/') + 1)
			const mod = w.modFiles[name]
			if (e.as === 'bytes' && path.endsWith(`/hooks/${name}`) && mod !== undefined) return { value: { base64: btoa(mod) } }
			const text = w.files[w.links[path] ?? path]
			if (text === undefined) return { deny: `no such file: ${path}` }
			// Test files hold ASCII text, so a character stands for a byte.
			if (e.as === 'bytes') {
				w.readRanges.push({ offset: e.offset, length: e.length })
				const offset = e.offset ?? 0
				const bytes = text.slice(offset, e.length === undefined ? undefined : offset + e.length)
				// The engine refuses a read over 4 MiB.
				if (bytes.length > 4 * 1024 * 1024) return { deny: `${path} is over 4 MiB: read it by ranges` }
				return { value: { base64: btoa(bytes) } }
			}
			return { value: text }
		}
		// A gated read waits for the test to open the gate, holding a scan mid-read.
		return w.readGate === null ? answer() : w.readGate.then(answer)
	})
	return w
}

export function inboxPolls(w: World): Sent[] {
	return w.sent.filter(s => s.url.includes('/inbox'))
}

export function postsTo(w: World, path: string): Sent[] {
	return w.sent.filter(s => s.method === 'POST' && s.url.endsWith(path))
}

// The questions the mod asked John, a repeated request included.
export function questionPosts(w: World): Array<Record<string, unknown> | null> {
	return postsTo(w, '/questions').map(s => s.body)
}

// The notices the mod sent John, as their texts.
export function notices(w: World): unknown[] {
	return postsTo(w, '/notify').map(s => s.body?.message)
}

// How the switchboard server's connection stands from now on.
export function setLink(w: World, state: ServerState): void {
	w.servers = [{ name: 'switchboard', scope: 'user', state }]
}

// An interactive session, idle, with its poller started.
export async function startSession($: Engine, w: World): Promise<void> {
	w.load = e => $.session.load(e)
	await $.session.start({ cwd: 'C:/Work/X', surface: 'terminal', isInteractive: true })
	await w.clock.settle()
}

// One model request through the turn.step chain. The test engine leaves a
// stream's `result` undefined, so the stream is drained by hand.
export async function step(
	$: Engine,
	input: { model: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | number; agentId?: string },
): Promise<void> {
	const stream = $.turn.step({ turnId: 'T1', index: 0, messageCount: 1, ...input })
	let chunk = await stream.next()
	while (!chunk.done) chunk = await stream.next()
}

export async function runCommand($: Engine, command: string, args = ''): Promise<void> {
	await $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
}

// The text of the turn that starts next: that of the oldest prompt no turn has begun with,
// wrapped as the engine (2.1.358) hands over a plugin's, or some other prompt's.
export function turnText(w: World): string {
	const prompt = w.prompts[w.begun]
	if (prompt === undefined) return 'go'
	w.begun += 1
	return `The switchboard plugin sent a message:\n${prompt.text}\n\nThis is an automated turn in the user's place. Address the message above.`
}
