# The mod's notices and bridged questions over HTTP (design)

**Date:** 2026-12-26
**Status:** approved by John 2026-12-26 as chunk A of the medium-items plan; this note fixes the details.
**Backlog:** T-318, T-276.
**Evidence:** probe P1 in `C:\Work\Claude-Scratch\T-318-probe` (Claude Code 2.1.358, haiku sessions under the org's security plugin).

## Goal

The mod reaches John over the HTTP channel its inbox poll already uses, never through `$.mcp.call`:

- A notice arrives when the MCP connection is what went wrong.
- An `AskUserQuestion` asked in away mode is answered as the tool's own answer for up to 19 minutes, and after that as a message that wakes the session. Today Claude Code moves the mod's MCP call to a background task at 120 s, and the bridge gives up.

## Facts the design rests on (probed 2026-12-26)

- A `tool.call` hook held one `$.http.fetch` for 180 s and answered the tool itself. The answer reached the agent, nothing went to the background, and the hook's budget (40 s) was untouched.
- `timeoutMs` rejects on time and drops the connection. Esc rejects the fetch at once, sets `next.signal.aborted` and drops the connection.
- `timeoutMs` is ten minutes at most, so a longer wait needs more than one request.
- **A `tool.call` hook may spend 20 minutes in total on `$` calls.** At 1,199,987 ms the held fetch was rejected with `signal.aborted` true, the hook was skipped and the question opened as a dialog in the terminal. `next.budget` does not show this limit.

## Server

**`POST /sessions/{sid}/notify`** `{message, cwd}` runs the `notify_human` handler as sender `Claude` and answers 200 `{"reply": <its text>}`, or 400 for a body without a message.

**`POST /sessions/{sid}/questions`** `{id, question, suggestions, cwd}` holds the request until the question ends.

- `server/held_questions.py` runs the existing `ask_human` handler in a task that the server owns, one per `(sid, id)`. The rate limit, supersession, the away-exit drain, the timeout and session end therefore work as for any blocking question, and it counts as the session's live ask.
- **A dropped request changes nothing.** The question stays open, and the next request with the same id waits on the same task.
- 200 `{"reply": <the handler's text>}` is the end of it: John's words, a terminal envelope or an `ERROR:` line. The reply is kept for 15 minutes, so a request whose answer was lost on the way gets it again.
- John's answer to a question that no request is waiting on is also queued as a session notice, since the mod may have given up. A request that still comes for it takes the notice back.
- A question that ends without an answer while no request waits, parked or not (a timeout, a supersession, a combine, an `ERROR:` line that is not John's own words), queues a notice too, saying that it closed and why; a withdrawal, the session's end and John's force-end stay quiet.
- An open question of the bridge counts as the session's live ask (`pending_ask` in the inbox answer) also while it is parked, in the conversation the session is bound to, so a restart after the bridge gave up brings no redirect; an agent's own parked `ask_human` does not count.
- A message from John to the session instead of an answer closes the question, parked or not: the card is cancelled and the session is told in the message's own words, once. Left open, a parked one would keep the turn-end check off after John had moved on.
- 503 means "ask again with the same id": the service is stopping, or the session sweep parked the question.
- 400 is a malformed body.

**`POST /sessions/{sid}/questions/withdraw`** `{id}` ends the question as a cancelled tool call does: the card is cancelled. An id withdrawn before its question arrived is remembered, and that question is refused.

**After a restart** the question comes back as a parked record. The mod's next request carries the same id, so the server must recognise it:

- The Firebase request id is derived from `(sid, id)`: `q-` and the first 12 hex digits of a SHA-256.
- `ask_human` takes an internal `request_id`. When a parked record of that session carries it, the handler puts a future back in its slot (`Registry.unpark`) and waits on that. No second card is posted.
- If John answered while the service was down, the answer resolves the parked record before the mod asks again. `finish_parked_resolve` hands an answer to a `q-` question to `held_questions` as well as queueing the notice. The next request gets it as the reply, and the notice is taken back if it is still queued.

## Mod

- `fetchBounded` goes; each call passes `timeoutMs`. Posts and polls keep 1.5 s. A notice gets 15 s, since the handler writes to Firebase and sends a push before it answers.
- `tellJohn` posts to `/sessions/{sid}/notify`.
- `askFromPhone` posts each question with the id `<tool_use_id>-<index>` and `timeoutMs` 590,000. On a 503, or a request that failed while the turn still runs, it waits and sends it again. It gives up with a refusal once the hook's budget runs low, or 19 minutes after the hook began, and tells the agent that John's answer arrives as a message. The question stays open on the server: it counts as the session's live ask, so the turn ends with no redirect, and John's answer is queued as a notice, which wakes the session.
- When the turn is interrupted it posts the withdrawal from a `$.clock.after(0)` timer, because an aborted turn aborts the hook's own `$` calls.
- While a question waits, the session shows as waiting for John: the bridge posts the status that an `ask_human` call posts.
- `backgroundedTaskId`, `backgroundedDeny`, `raceAbort` and `replyText` go, with their tests.

## Out of scope

- The agent's own `ask_human` stays on MCP.
- Marking a session whose MCP connection is down: chunk B sends a notice only.
