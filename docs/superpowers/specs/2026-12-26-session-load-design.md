# Telling the server when a process moves to another session (design)

**Date:** 2026-12-26
**Status:** approved by John 2026-12-26 as chunk C of the medium-items plan; this note fixes the details.
**Backlog:** T-319, T-303, and the second bullet of T-293.
**Evidence:** probe P2 in `C:\Work\Claude-Scratch\T-318-probe`, and the baseline `C:\Work\Claude-Scratch\T-318-live\c0.py` (the real server and mod over a fake Firebase), Claude Code 2.1.358.

## Goal

When `/clear`, `/branch` or `/resume` puts a running process under another session id, the server knows at once which session it is, where it runs and that it is alive.

## What happens today (seen live)

- After `/clear` the new id is registered by its first poll, with no folder and no `interactive`, until its next turn. The desk then holds approvals of a session that is not a terminal.
- **After `/resume` of a session that had ended, the server lists it as ended for good.** Its polls and status posts do not lift an explicit end, so a whole turn ran in a session the phone and Operator show as over.
- A plugin reload sends `/session_start`, which moves `started_at`, sets the state to idle in the middle of a turn, and would bring back an ended record (T-303).
- `/clear` empties the mod's `startedId`, so a reload after it is taken for a new process and closes the revive window.

## Facts the design rests on (probed 2026-12-26)

- `session.load` fires for `/clear`, `/branch`, `/resume`, `/rewind` and the mod's own clear, also in a headless run. `e.id` is there for a resume and a rewind only, and a rewind has `e.messages` too. `/rewind` keeps the id and ends nothing. `/resume` of the session already running keeps the id as well, but `session.end` (reason `resume`) is raised for it.
- `session.end` for the old id is raised before `next(e)` resolves. Afterwards `$.session.id()` and `$.session.cwd()` are the new session's.
- `next.origin` does not tell the mod's own clear from a typed one.

## Server

**`POST /sessions/{sid}/seen`** `{cwd, interactive, resumed}`, always 200, rate-limited like the other session routes. A sign of life that knows more than a poll:

- It marks life, creates the record if there is none, fills an empty `cwd` (and the surface with it), and sets `interactive` when given.
- A `lost` record goes back to idle, as a poll brings it back, and its member is revived (`trigger=load`).
- It leaves `started_at`, the state, the phone's pick and what the mod reported alone.
- **An ended record stays ended, unless `resumed` is true.** Then the person has opened that session again, and it is a new life: the same as a `/session_start` with source `resume`, the closed revive window included.

**`/session_start` with `reload: true`** takes the same light path with `resumed` false, in place of `record_session_start`. Older mods in WSL send that too.

## Mod

- A `session.load` hook compares the id before and after `next(e)`. When it changed, and no handoff is switching over, it posts `/seen` with `resumed` true when `e.id` was given, and sets `startedId` to the new id. The post is not awaited by the swap.
- A `/resume` of the session already running (`e.id` without `e.messages`, equal to the current id) is reported in the same way, since the engine has just ended that session. A rewind and a refused swap are not.
- A `/seen` the server does not take goes again every 2 s, up to 30 tries, since a service restart takes some seconds. It stops when the session ends, which the mod notes at `session.end` because the process keeps the old id for a moment longer, when the process moves to another session again or a handoff begins to switch over, because a late `resumed` would reopen a session that has ended since, and a 401 or a 404 is not repeated.
- Once the server has answered, the title and the slash commands are reported, as at a session's start. What the mod had told the server of that id goes again too, the last context included, because an ended session's reports are ignored and a new life starts without some of them.
- `interactive` is remembered from `session.start` in a module variable, which a `/clear` keeps.
- A handoff's clear is reported by `succeed`. When `succeed` could not link the new session, the mod posts `/seen` for it.

## Out of scope

- Carrying the conversation over a `/clear` typed at the desk (John, 2026-12-26: stays on T-299).
- Rejoining the conversation of a session that had ended, on `/resume`: as with `claude --resume`, it starts unbound.
