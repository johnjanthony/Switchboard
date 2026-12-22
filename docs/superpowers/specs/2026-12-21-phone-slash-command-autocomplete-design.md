# Slash-command autocomplete on the phone (design)

**Date:** 2026-12-21
**Status:** approved by John 2026-12-21 and implemented the same day; the As built section records what was added.
**Backlog:** T-305. Split out of it: T-306 (Model and Effort controls for a running session), T-307 (really running a built-in from the phone).
**Evidence:** probe mod, driver and logs in `C:\Work\Claude-Scratch\T-305-command-probe\` (Claude Code 2.1.354, Windows terminal, plus one `-p` run).

## Goal

Typing `/` at the start of the phone's reply box offers the asking session's skills and commands, filtered as John types, each with its one-line description. Picking one fills it in. Today he has to remember each name exactly, plugin prefix included, on a phone keyboard.

## Facts the design rests on (probed 2026-12-21)

- `$.command.list()` returned 207 entries (`name`, `description`, `source`, `plugin`) in 1 to 4 ms, already complete at `session.start`. It holds built-ins that open a dialog or need the terminal, and it does not say which entries the agent can run.
- `$.session.usage({ breakdown: 'summary' })` lists the skills the model is shown (`context.breakdown.skills.skillFrontmatter`): 102 names, all present in the command list, in 20 to 42 ms, the same before and after the first turn. It left out the `disable-model-invocation` test skill and kept 19 built-in skills (`code-review`, `simplify`, `loop` and so on). It left out `/compact`, `/model`, `/effort`.
- A phone message reaches the agent as text. Asked for the `disable-model-invocation` skill that way, the agent answered that it had no such skill.
- With descriptions cut to 120 characters, 86 entries came to about 14 KB of JSON.

## Design

**What is offered.** The names in both lists: what the agent can run from a reply. Descriptions come from the command list. `ship` and `steward` are left out, because their own text tells the agent never to start them unless the user typed the line.

**Mod.** A new pure module, `plugin/hooks/commands.ts`, joins the two lists, cuts each description to 120 characters, and sorts by name. `switchboard.ts` reads the lists at session start and after each main-loop turn, and posts only when the result differs from the last one sent for that session id. That covers a plugin reload, a skill added mid-session and `/clear`. Fire-and-forget to a new route, `POST /sessions/{sid}/commands`. A failed post is retried after the next turn.

**Server.** Validates the entries, caps the list at 500, and writes `session_commands/<sid>`. It has its own node because the phone and Operator load all of `sessions/`, and that node is rewritten on every status change. The entry is deleted with its session record. Nothing is kept in memory: the node survives a server restart. The database rules grant access at the root, so they need no change.

**Phone.** The reply box listens to `session_commands/<sid>` for the asking session only while that conversation is open. When the text starts with `/` and has no space yet, a scrolling list of matches shows above the box, each row a name and one line of description. A match is a case-insensitive substring of the name, names that start with the text (with or without the plugin prefix) first. Tapping a row replaces the text with `/name ` and leaves the cursor at the end, ready for arguments. Nothing is sent until Send. The "Message the agents" box gets the same list when the conversation has exactly one live member; with more, the message goes to all of them, so there is no single list to offer.

**Delivery is unchanged.** The reply is still sent as plain text and is not marked as a command.

**No list available** (a session on an older mod, or an older server): the box behaves as it does today.

```
+--------------------------------------+
| /cerebro:respond-ticket              |
|   Answer the review feedback on ev...|
| /cerebro:resolve-ticket              |
|   Use when the user wants to close...|
+--------------------------------------+
| /res                          [Send] |
+--------------------------------------+
```

## Approaches considered

- **A. Suggest what already works; delivery unchanged.** Small. Does not reach built-ins.
- **B. A, plus really running commands** through `$.command.run`. Reaches `/compact`, but the open question has to be closed and the turn ended first, and it needs a safe list: `/usage` opened a dialog that held the session until Esc.
- **C. A, plus Model and Effort controls.** John picked C on 2026-12-21: A first, this document, then the controls as their own design (T-306).

## Not in scope

Operator (it can read the same node later), T-306 and T-307.

## As built

- **Argument hints were added** at John's request during the build. `$.command.list()` carries none, but the engine raises `command.describe` for each command with its `argumentHint`; the mod keeps those and sends `argument_hint` (at most 200 characters). The phone shows the hint beside the name in the list, and above the box from the moment a command is picked until it is sent.
- The engine caches those descriptions, and they arrive before `session.start`, so a mod reloaded mid-session would miss them. The mod calls `$.ui.invalidate('command.describe')` once before its first listing, which makes the next listing describe every command again.
- The route answers 404 for a session with no live record, 400 for a malformed body and 503 for a failed write; the mod retries after the next turn in each case.
- An accepted list is posted again after the first turn a day later. The server deletes the node when it prunes a session silent for days, and such a session can come back.
- A session reloaded mid-run (`--plugin-dir` copy, module edited) reported the same 16 hints again.
- An approval card offers nothing, because free text there denies the call.
- **Live, 2026-12-21:** a Windows terminal session reported 98 commands (17 KB, 16 with hints) and a WSL session 99. On the emulator, `/ticket` listed the five `...-ticket` commands; picking one filled it in, showed its hint, and left the cursor at the end, also when the pick was made with the cursor mid-word; the message box did the same. A desktop-app session has not been checked.

## Checks

- Unit tests: the mod's join, trim and change detection; the server's validation, write and delete; the phone's matching and fill-in as pure functions.
- Live: a real session's list in RTDB after a deploy, then the reply box on the emulator, with a fixture conversation. Not checked by the probe and to be confirmed live: a desktop-app session and a WSL session reporting their lists.
