# When the switchboard MCP connection is down (design)

**Date:** 2026-12-26
**Status:** approved by John 2026-12-26 as chunk B of the medium-items plan, with the redial added after the probes; this note fixes the details.
**Backlog:** T-321.
**Evidence:** probe P4 in `C:\Work\Claude-Scratch\T-318-probe` (Claude Code 2.1.358, Windows terminal).

## Goal

A session whose switchboard MCP connection dropped gets it back without anyone's help. In away mode, a session that cannot get it back does not receive redirects its agent cannot follow, and John is told once.

## Facts the design rests on (probed 2026-12-26)

- `$.state.get({ plugin: 'engine', key: 'servers' })` lists each MCP server with its `state`. It is `undefined` where the host serves none.
- A dropped server is `pending` for 13 to 17 s while the engine retries, then `failed`, and stays so. A server that is down when the session starts is `failed` at once, with no retries.
- One `$.mcp.call` to a tool of a `failed` server that is back redials it in under 0.1 s, also when the session never saw its tools. The agent can use them from then on.
- During `pending` such a call answers at once with "is not connected". On a `disabled` server it rejects.
- A restart of about 2 s heals by itself in about 3 s.

## Design

**Redial.** After an inbox poll the server answered, the poller reads the state. When it is `failed`, it calls `lookup_conversation_ids` with no filter, which the server refuses without doing anything, and which is enough to redial. The call is not awaited by the poll, only one runs at a time, and the next comes 30 s after the last at the earliest. It works at the desk and away, since the agent loses its tools either way.

**Turn end in away mode.** When the state is known and is not `connected`:

1. The check submits no redirect. Held phone messages are still submitted, without the redirect text.
2. The session goes idle, and the mod remembers that it owes this turn's end a check.
3. Each poll looks again while the session is idle. Once the server is `connected`, the check runs as it would have at the turn end.
4. If 60 s have passed since the turn end and it is still not connected, John gets one notice, and nothing more is owed. His reply is delivered by the poll and starts the next turn.

When the inbox cannot be read at the turn end and away mode was last seen on, the check is owed whatever the state says, because the engine still reports `connected` for about a second after the server goes.

A new turn, a `/clear`, a stop, an open question and away mode off each cancel what is owed. A session that does not poll (`claude -p`) cannot look again, so its notice goes at the turn end.

**One notice per outage.** A second turn that ends while the same outage lasts sends none. Once John has been told of an outage, a later turn's check stays owed until the server is connected again, however long that takes. Being connected again ends the outage.

**Unknown state.** `undefined`, or a read that fails, counts as connected: the check does what it does today. A list without a `switchboard` entry counts as not connected, since the agent has no such tools, and there is nothing to redial.

**The notice:** `This session's agent cannot reach switchboard's tools (<state>), so it cannot ask you anything. It is idle; reply here to give it its next instruction.`

## Out of scope

- A mark on the session's row (John, 2026-12-26: a notice only).
- Sending the agent's terminal text to John while its tools are gone (T-278).
