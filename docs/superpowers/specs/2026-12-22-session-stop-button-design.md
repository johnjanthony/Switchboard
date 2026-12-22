# Stop button for a running session (design)

**Date:** 2026-12-22
**Status:** approved by John 2026-12-22.
**Backlog:** T-275. The server route and the mod's stop handling exist since the 2026-10-03 mod work; no client can reach them.
**Evidence:** probe mod, runner and logs in `C:\Work\Claude-Scratch\T-275-stop-probe\` (Claude Code 2.1.355, Windows terminal, haiku sessions).

## Goal

From the phone or Operator, John stops a session that is going wrong, and it stays stopped until he writes to it.

## Facts the design rests on (probed 2026-12-22)

- `$.turn.abort` alone does not stop a running shell command. Claude Code moves it to the background, and when it finishes the agent wakes and carries on.
- The command's result then carries `backgroundTaskId` and `backgroundedByTurnAbort: true`. `$.tool.call({ tool: 'TaskStop', task_id })` on that id kills the command (Bash and PowerShell), and the agent does not wake.
- Answering from a `tool.run` hook does not work: the command keeps running while the agent is told it was stopped.
- Subagents launch in the background, so the main turn is often over while they work. `TaskStop` on an agent's id ends the agent and the command it is running.
- Each stopped agent then wakes the main agent with a task notification. A `prompt.submit` hook can drop that prompt by its `<task-id>`. The session stays idle, and text added to the next prompt tells the agent what happened: it answered that John's stop ended both agents and that it would not restart them until he said so.
- `TaskStop` from the mod ran with no permission dialog in `default` mode as well as under bypass.
- The session's `state` on the server cannot show that subagents are running: the main turn's end sets it to `idle` while they work.

## Decisions (John, 2026-12-22)

1. Stop covers the running turn, the command it is running and the session's background subagents. Commands the agent deliberately left running, such as a dev server, continue.
2. The button is on the phone beside **Change** and in Operator's session list, shown only while something is running, with one confirming tap.

## Design

**Phone.** The session detail sheet and the conversation's info popover get a **Stop** button. It asks once, naming what will end:

```
+--------------------------------------+
| Stop this session?                   |
|  Ends its turn, the command it is    |
|  running and 2 background agents.    |
|  Their unfinished work is lost.      |
|                   [Cancel]  [Stop]   |
+--------------------------------------+
```

It then reads "Stopping..." until the session has taken the stop.

**Operator.** The session's row gets the same button; the first click turns it into "Really stop?" for a few seconds.

**When it shows.** The session is live, its mod supports this, and it is `active` or `awaiting_agent`, or has background agents. A session that is only waiting for John's answer shows no Stop.

**Server.** Both clients write `stop_commands/<push>` with `{ session_id, issued_at }`. A dispatch loop like the other command loops queues the stop through `SessionRegistry.request_stop`, and the session's next inbox poll takes it, within about 2 s. The record gains `stop_pending`, for "Stopping...", and `background_agents`, reported by the mod; a session that has never reported it runs an older mod and gets no button. John gets a sentence on the phone when a stop cannot be applied: the session is gone, its mod is too old, it did not poll within 30 s, or the command arrived too late.

**A late stop never applies.** The other phone commands stay valid for 10 minutes. A stop older than 60 s is refused, since it could end work John started afterwards.

**Mod.** It keeps the ids of running subagents, from `turn.start` and `turn.complete`, and reports their number when it changes. On a stop it:

1. records that John stopped the session, and which agents;
2. aborts the turn if one is running;
3. stops each agent, and each main-loop command whose result says the abort moved it to the background;
4. drops the wake-ups of the agents it stopped.

These values live in `$.state`, so they survive a plugin reload, and they end at `/clear`.

**What the agent is told.** With its next prompt, wherever that comes from: "John pressed Stop. It ended your turn, your background agents and the command you were running: that command is not running any more, whatever its result says about the background. Do not resume or restart that work unless he asks. Only commands you had started in the background yourself are still running."

**Away mode.** A stopped turn gets no away-mode redirect, as today, so the session stays quiet until John sends it a message.

## As built

- **The note's wording changed after the live check.** The first text led agents to say the stopped command was still running, because the command's own result says it moved to the background. The text above is the final one.
- **`turn.start` also fires for subagents.** The mod had taken a subagent's turn for the session's own, so a stop after a subagent launched aborted the wrong id, and a subagent starting while the session was idle held back phone messages. Both now ignore subagents.
- A stopped subagent's last tool post marks the session active and no turn follows to clear it, so the mod posts the clear when it drops the wake-up.
- **The engine's list, not the mod's.** Running subagents come from `$.agent.list()`, so the count holds across a reload and a `/clear`. A workflow's agents are not on that list, so Stop neither counts nor ends them.
- **A stop at the edge of a turn.** The turn-end check reads the inbox too and can take the stop: it then ends the agents and starts no away-mode redirect. A stop between a submitted prompt and its turn aborts that turn as it starts.
- **An agent that cannot be stopped** stays counted, keeps its own report, and is told to John.
- **A stopped question left the session "active".** The server marks a session active when its question is cancelled, and that came after the turn's own end; it now does so only while the session still waits. The same happened on Esc during a question.
- **A phone message waiting when Stop is pressed** starts the next turn, after the note, instead of being lost in the aborted turn's results.
- A stop no poll took is told to John by the session sweep, which runs every 60 s.
- **Live, 2026-12-22:** a shell command, two subagents, an open permission dialog and an open MCP call in a Windows terminal, a shell command in WSL and in the desktop app, the phone app on the emulator and Operator in Chrome. Each session was idle within 2.5 s and did not wake; one with a phone message waiting acted on the message. In away mode, a stop with a question open beside a working subagent ended the subagent and withdrew the question. Not checked: a command a subagent itself left in the background.

## Approaches considered

- **Abort plus `TaskStop`, with the wake-ups dropped (picked).** Really stops the work and costs no model turn.
- **The same, letting the agents' wake-ups through with the note.** Simpler, and also worked, but it costs one model turn per stopped agent, and in away mode each of those turns would end in the redirect.
- **Abort only, and tell the agent not to resume.** The command keeps running, which is the thing John wants to end.
- **End the whole session.** Certain, but he loses the live session and has to resume it.

## Not in scope

Stopping one agent or command on its own, a "stop everything" for all sessions, and stopping commands the agent deliberately left running.

## Checks

- Unit tests: the refusals, the 60 s limit, `stop_pending` and its expiry (server); stopping with a command, with agents and with both, the dropped wake-ups, the note on a typed prompt and on a phone message, a reload, `/clear` (mod); when the button shows (phone and Operator).
- Live, terminal: a stop during a shell command, during two subagents, with a permission dialog open, and while an `ask_human` call is open beside a running agent, checking what happens to the question's card.
- Live, elsewhere: a WSL and a desktop-app session; the phone's screens on the emulator; Operator in the browser.
- Not known yet: whether a command that a subagent itself left in the background ends with the subagent.
