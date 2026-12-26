# A mark for a session that waits at its terminal (design)

**Date:** 2026-12-26
**Status:** approved by John 2026-12-26 as chunk D of the medium-items plan, `permission prompt` included after the probes; this note fixes the details.
**Backlog:** T-320.
**Evidence:** probe P3 in `C:\Work\Claude-Scratch\T-318-probe` (Claude Code 2.1.358).

## Goal

The phone, Operator and Watchtower show that a session waits for John at its terminal, and on what, also where no card and no approval mark says so: a plan's approval, a dialog a command opened, a question at the desk, a subagent's permission dialog.

## Facts the design rests on (probed 2026-12-26)

- `$.session.info().state` is `{ status, waitingFor? }`, the same as the `session.state` event says, so the poller can read it with no hook.
- An `AskUserQuestion` at the desk is `input needed`, `/usage` and the rewind list are `dialog open`, a tool's permission dialog is `permission prompt`.
- **A plan's approval and a subagent's dialog are `permission prompt` too.** The approval mark covers neither the first nor, at the desk, the second.
- An `AskUserQuestion` answered from the phone never raises `waiting`.
- A dialog open for 0.3 s still raises it, so an event hook would report every flicker.

## Mod

After an inbox poll the server answered, the poller reads the state and reports `waiting_for` in the telemetry when it differs from what the server last accepted: the engine's word while `status` is `waiting`, else null. While the session waits, the word goes again every 60 s, since the server forgets it when it takes the session for lost. While the main loop's `ExitPlanMode` call is in flight, a `permission prompt` is reported as `plan approval`. A state that is absent, or a read that fails, reports null.

Reading it every 2 s means a dialog that closes at once rarely shows.

## Server

- Telemetry field `waiting_for`: a string of 1 to 60 characters, or null. A word the server does not know is kept, since the engine may add some.
- Session record: `waiting_for` and `waiting_since` (set when the word changes, cleared with it). Both end with the session, a new life and a lost session, and move to no successor. They are published like the other fields, and kept across a restart: the mod reports every change until it is accepted.
- A report that carries `waiting_for` alone leaves `last_event_at` as it was: a wait that ends must not make an idle session John has acknowledged need attention again, or move it up the lists.
- `/stats` `needs_you` gains the reason `waiting`, with `waiting_for` beside it and the age from `waiting_since`. An open question or a held approval of the same session goes first.

## Surfaces

An approval mark, where there is one, is shown and not the wait. Otherwise the session needs attention, whatever was acknowledged, and its state reads:

| `waiting_for` | Text |
|---|---|
| `plan approval` | plan to approve |
| `permission prompt` | needs permission |
| `input needed` | question at the terminal |
| `dialog open` | dialog open |
| `goal proposal` | goal to confirm |
| any other | waiting at the terminal |

- **Phone:** the sessions board's row, in the place and colour of "needs approval", and its count of sessions that need him.
- **Operator:** the session row's chip, the same way.
- **Watchtower:** reads `needs_you` and needs no change.

It is a mark, not an answer: nothing on it can be pressed, and no push goes out for it. Answering a plan from the phone stays T-295.
