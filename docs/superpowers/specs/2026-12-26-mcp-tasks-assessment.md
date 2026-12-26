# MCP tasks for `ask_human` (assessment)

**Date:** 2026-12-26
**Status:** an assessment, not a design. Nothing here is decided or built.
**Backlog:** T-316, the `mcp` 2.x upgrade this would stand on.
**Read at:** Claude Code 2.1.358, `mcp` 1.27.0 installed (2.4.1 is current on PyPI), Switchboard `7efe4b5`.
**Came from:** the 2026-12-26 review of Switchboard against the current Claude Code docs.

## Verdict

MCP tasks are the protocol's own answer to what a blocking `ask_human` is: a call whose result may be hours away. On paper they fit well, because a pending question already has a stable, persisted id that could serve as the task's id.

They are out of reach today, twice over. The server would have to speak protocol revision 2026-07-28, which takes the 2.x SDK (T-316), and that SDK does not implement the tasks extension yet. Past those two walls the gain is smaller than it looks: `background=true` asks, parked pendings and inbox notices already do at the application level most of what a task would do, without depending on a protocol revision or on a feature Anthropic switches on per kind of session.

Look again when T-316 is done. One live probe (below) then decides it.

## What an MCP task is

A server answers `tools/call` with a task handle in place of a result:

```json
{ "resultType": "task", "taskId": "...", "status": "working", "createdAt": "...", "lastUpdatedAt": "...", "ttlMs": null, "pollIntervalMs": 10000 }
```

What Claude Code then does, from its MCP docs page:

- **The tool call returns to the model at once.** "Claude's tool call returns once the server accepts the job, so Claude keeps working." The footer counts the task and `/tasks` lists it.
- **It polls `tasks/get`** at the server's `pollIntervalMs`, clamped to 250-30000 ms, 2000 ms when absent. `tasks/result`, `tasks/list` and task notifications are not used, so the outcome has to be in the `tasks/get` answer.
- **On `completed` it gives Claude the normal tool result.** `failed` and `cancelled` give Claude the error message or the status message.
- **It survives what a held request does not.** A reconnect, a `/clear`, and an exit followed by `claude --resume` all pick the task up again, as long as the server still knows the id. An id the server does not know is asked about for up to five minutes before the outcome is reported as unknown.
- **No time limit once accepted.** The idle timeout and the wall-clock limit apply only until the server answers with the task, which it must start doing inside the per-request timer (60 s by default).
- **Stopping it** in `/tasks`, or Claude stopping it, sends `tasks/cancel`. Exiting the session sends nothing.

## What a call needs to become one

- **The connection is on revision 2026-07-28.** Claude Code's MCP runtime (the only one from 2.1.323) asks each HTTP server for it and uses it where offered. On such a connection every request carries the client's capabilities, and a call that may become a task carries `io.modelcontextprotocol/tasks` among them. Answering with a task when it is absent fails the call.
- **Anthropic has tasks on for that kind of session.** Terminal sessions from 2.1.304, or 2.1.317 where feature flags are not fetched. The desktop app and VS Code need 2.1.331 and fetched feature flags.
- **The call comes from the main conversation,** or from a subagent of it in an interactive terminal session (2.1.331, feature flags fetched), which then waits for the result.
- **The session is interactive.** A `claude -p` run gets tasks only with stream-json input and `CLAUDE_AUTO_BACKGROUND_TASKS=1`.

Every other caller has to be answered the ordinary way, so the blocking path cannot go.

## How it would map onto `ask_human`

| Task | Switchboard today |
| - | - |
| `taskId` | the question's `request_id`, already written to `pending_questions` and rebuilt by hydration |
| `status: working` | a live or parked pending |
| `status: completed` with the result | John's reply, as the tool returns it now |
| `status: cancelled` or `failed` | the terminal sentinels (force-end, expiry, a superseded question) |
| `tasks/cancel` | `terminate_pending`, which a client's `notifications/cancelled` reaches today |
| `statusMessage` | free for something like "on John's phone since 14:02" |

The handler would be short, as the `background=true` branch is: write the pending, return the handle. No future is held and no request stays open.

## What it would buy

- **A restart stops being special.** Today the held request dies with the process, hydration rebuilds the question as parked, and the answer reaches the agent as a notice through the inbox. With a task, Claude Code keeps asking about the id while the service comes back, and the answer arrives as the tool's own result.
- **Less machinery around a long-held request,** for the callers that get tasks: the 60 s progress keepalive (`server/main.py:701`), the stop flag raised at `handle_exit` so that a stop parks a question where an Esc cancels it (`server/main.py:1092`), and the shielded-cancel handling that produced T-172 and the narrow races in T-292.
- **One behaviour for every wait.** Today an answer inside 120 s returns inline, and a later one comes back as a background task's result. Those are two paths through the turn-end check and the AskUserQuestion bridge.
- **The question shows in `/tasks`,** with a status line, at the desk.

## What it would cost

- **The inline answer goes.** Every ask would end the turn and wake the session later. See the measurement below: a little under half of answered asks return inline today.
- **Two paths stay.** `-p` runs, subagents outside a terminal session, and any session Anthropic has not switched tasks on for still need the blocking path, with all of its machinery.
- **It repeats what is built.** A background ask is already a call that returns at once with an id, survives a restart as a parked record, and delivers its answer later. Tasks would move that from the inbox to the protocol.
- **A dependency on a switch that is not ours.** Whether a session gets tasks is Anthropic's flag, per kind of session.
- **The mod's rules key on a blocking call.** The turn-end check's `pending_ask`, the look at the inbox before a blocking ask, and `askedJohn` all read "a blocking `ask_human` is in flight". Each needs a second reading for "a task is pending".

## What is in the way today

1. **The installed SDK tops out at revision 2025-11-25** (`mcp.shared.version.SUPPORTED_PROTOCOL_VERSIONS` in 1.27.0). Its `mcp.*.experimental` task modules speak the older, in-protocol task shape, with `tasks/result` and status notifications, which Claude Code does not use.
2. **Revision 2026-07-28 takes the 2.x SDK.** That is T-316.
3. **The 2.x SDK has no tasks yet.** Its "What's new in v2" page lists the experimental Tasks API under "Removed outright": "2026-07-28 moves tasks out of the core protocol and into an official extension (SEP-2663), which this SDK does not implement yet." Until it does, tasks would be hand-built on the low-level server.

## Measured: how fast answers come

From `logs/switchboard.jsonl`, the `duration_ms` of every `request_resolved` event:

| Answered after | Since 2026-04-22 | December 2026 |
| - | - | - |
| up to 30 s | 148 | 30 |
| 30 s to 120 s | 358 | 71 |
| 2 to 10 minutes | 277 | 46 |
| 10 minutes to 1 hour | 141 | 26 |
| over 1 hour | 199 | 55 |
| **total answered** | **1,123** | **228** |
| **inside 120 s** | **506 (45%)** | **101 (44%)** |

The smoke harness's own asks are in these counts and answer within seconds, so John's real share inside 120 s is somewhat lower. Median 149 s overall, 162 s in December.

## What a probe has to answer

None of this is known, and the first decides whether tasks can carry away mode at all:

1. **Does a completed task start a turn in an idle session with nobody at the terminal?** The changelog (2.1.319) says Claude Code "tells Claude the result when it finishes". The docs page says a line appears in the transcript, and "Ask Claude for the result."
2. What the model reads when the call returns at once, and whether it then stops and waits or works on without the answer.
3. Whether the mod's own `$.mcp.call` (the AskUserQuestion bridge, the notices) can become a task.
4. Whether an id rebuilt by hydration is picked up again after a service restart, inside the five minutes Claude Code keeps asking.
5. Whether a desktop-app session gets tasks at all on this account.
6. Whether the phone's Stop, which ends background work with `TaskStop`, ends an MCP task and sends `tasks/cancel`.

A throwaway server with one tool that answers with a task and completes after a set time is enough for all six. Run it in away mode with the redirect in play, since that is where the first answer matters.

## Part of the benefit without tasks

- **The AskUserQuestion bridge off MCP (T-276).** `$.http.fetch` takes `timeoutMs` up to ten minutes since 2.1.333, and a `$` call in flight does not count against a hook's budget. The bridge can hold one HTTP request per question and never meet the 120 s move to the background.
- **`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`** makes every MCP call wait in its turn. Known since 2026-08, and deliberately not relied on: the pending record carries the protocol, not the open call.

## Sources

- Claude Code docs, "Connect Claude Code to tools via MCP" (`code.claude.com/docs/en/mcp`), read 2026-12-26: "MCP client runtimes", "Automatic backgrounding of long tool calls", "MCP tasks that run on the server", "MCP tasks for server authors", "Time limits on MCP tool calls".
- Claude Code changelog (`~/.claude/cache/changelog.md`): 2.1.212 (backgrounding at two minutes), 2.1.319 (tasks in the terminal), 2.1.325 to 2.1.332 (task fixes), 2.1.347 (tasks in forks and in subagents in the apps).
- MCP Python SDK, "What's new in v2" and "Migration Guide: v1 to v2" (`py.sdk.modelcontextprotocol.io`), read 2026-12-26.
- PyPI release dates for `mcp`: 1.27.0 on 2026-04-02, 2.0.0 on 2026-07-28, 1.30.0 on 2026-09-07, 2.4.1 on 2026-12-23.
