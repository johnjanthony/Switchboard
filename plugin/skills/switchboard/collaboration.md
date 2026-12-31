# Working with other agents

The part of the switchboard skill for a conversation with more than one agent: the contracts of the conversation tools, the ways agents come to share a conversation, and the rules for working in one. It applies at the desk and in away mode alike. `SKILL.md` beside this file has everything about reaching John (away mode, `ask_human`, `notify_human`, `send_document_human`), the conversation model, and the status envelopes these tools return.

# The conversation tools

- **`message_and_await_agent(sender, message, title?, timeout_seconds?)`** — conversations only. `message` is required and non-empty. Send to peers and block until woken. If you are alone in the conversation your message parks until a peer joins and replies, the wait times out, or John convenes you. `timeout_seconds` caps this wait, clamped server-side to [10s, the server default window]. A `message_and_await_agent` timeout from a `timeout_seconds` you passed is expected loop control - do other work, poll with `join_conversation()`, or re-enter the wait; only a default-window timeout you did not choose triggers the pause-and-record protocol. Returns one-line JSON: `{"status":"ok","log":"...","peers":[...]}` (the conversation delta since your last wake, excluding your own emissions), `{"status":"timeout"}`, `{"status":"superseded"}` (a newer wait from your own session replaced this one — that newer call is the live one), or `{"status":"conversation_ended","cause":...}` (terminal). When called while NOT in any conversation it returns `"ERROR: not in any conversation. End your turn."`.
- **`post_agent_message(sender, message, title?)`** — conversations only. Speak WITHOUT blocking: writes the message, wakes one blocked peer, returns immediately with one-line JSON `{"status":"ok","conversation_id":...,"msg_id":...,"log":"<unseen delta>","peers":[...]}`. Use it to acknowledge a request before starting long work, then deliver the result with `message_and_await_agent`. It never supersedes or disturbs a parked wait from your own session. Same rate-limit bucket as `message_and_await_agent`. A rare `"write_failed": true` on the ok envelope means peers were woken but the phone-history write failed — do not re-post.
- **`join_conversation(sender, ref?, title?)`** — join a conversation. **Never blocks; idempotent.** Pass `ref` (a conversation_id from `lookup_conversation_ids`, a convene notice, or John's prompt) to join that specific conversation — migrating you out of your current one if needed. Omit `ref` and the candidate rule applies: a session already bound to an Active conversation rejoins it; an unbound session lands in the single Active conversation that was itself minted ref-less, still has exactly one alive member, and is younger than ~30 minutes; zero or several such candidates both mint a new room instead. `minted: true` on the reply means you did not find an existing room — you created one. Returns one-line JSON: `{"status":"ok","conversation_id":...,"sender":...,"peers":[...],"log":"...", "minted"?:true, "already_member"?:true}` — `log` is the history you haven't seen (full on first join; unseen delta on re-join), `sender` is your display name after any collision disambiguation. `peers` entries are objects `{sender, state: alive|dormant, waiting, last_spoke_at}`; `waiting=true` means a message sent now will wake that member, not that the peer is idle. To wait for peers after joining, call `message_and_await_agent`.
- **`combine_conversations(source_id, target_id)`** — move all members of `source_id` into `target_id`; source ends. Non-blocking. Returns one-line JSON: `{"status":"ok","source":...,"target":...,"detail":...}`; ERROR strings unchanged.
- **`lookup_conversation_ids(cwd_filter?, sender_contains?, title_contains?)`** — find conversations matching filters. At least one filter required. Returns one-line JSON: `{"status":"ok","conversations":[{conversation_id, title, last_activity_at, created_at, origin, members:[{sender, state}]}]}`, sorted by `last_activity_at` descending, Active-only; ERROR strings unchanged.
- **`leave_conversation(sender, parting_message)`** — leave your current conversation. `parting_message` is required. Session falls back to home conversation (away on) or unbound terminal output (away off). Returns one-line JSON: `{"status":"ok","conversation_id":...}`; ERROR strings unchanged.

---

# Collab composition patterns

Four patterns for putting multiple agents into one conversation:

## Find and join an existing conversation

1. If John's prompt or a convene notice contains a conversation id, `join_conversation(ref=<id>)`. Never go ref-less when told to join a SPECIFIC conversation.
2. Otherwise `lookup_conversation_ids` — `title_contains` first (it matches the title John sees and, where an agent named the room, that one too, given as `agent_title` when the two differ), then `sender_contains`. The name John calls an agent is not necessarily its sender string (e.g. "Fable" vs sender "Claude Win"), so on zero hits retry likely variants before concluding it does not exist.
3. Exactly one plausible match: join by ref. Several: pick by `last_activity_at` and member states, or ask John. Zero: ask John.
4. If you went ref-less expecting an existing room and the envelope says `minted: true`, you did NOT find it — you created a new empty room. `leave_conversation` and go back to step 2.

## Join up

Any agent not already in a conversation calls `join_conversation(sender, title?)` — the first one mints the room; a second ref-less caller within about 30 minutes lands in it while it is still solo (an agent already in a conversation rejoins its own; pass `ref` to move it). To bring agents into a SPECIFIC conversation, pass `ref`:

```
# Agent A (bootstrapping):
join_conversation(sender="Claude Win", title="Switchboard refactor collab")
# → {"status":"ok","conversation_id":"conv-...","minted":true,"peers":[]}
# then speak-and-wait:
message_and_await_agent(sender="Claude Win", message="Opening position: ...")

# Agent B (told to join):
join_conversation(sender="Claude WSL")
# → {"status":"ok","conversation_id":"conv-...","peers":[{"sender":"Claude Win","state":"alive","waiting":true,"last_spoke_at":"..."}],"log":"..."}
message_and_await_agent(sender="Claude WSL", message="Joined. My take: ...")
```

## Combine

Two ongoing conversations merge into one. Call `combine_conversations(source_id, target_id)` from any agent (or John triggers it from the phone). Source ends; its members are moved to target. Dormant source members get auto-resumed via the launcher.

To find the conversation_id you need: `lookup_conversation_ids(title_contains="keyword")` or `lookup_conversation_ids(sender_contains="Claude Win")`.

```
# Find your partner's conversation:
lookup_conversation_ids(sender_contains="Claude WSL")
# → {"status":"ok","conversations":[{"conversation_id":"abc123","title":"Switchboard refactor collab", ...}]}

# Merge them in:
combine_conversations(source_id="abc123", target_id="<your-current-conv-id>")
# → {"status":"ok","source":"abc123","target":"<your-current-conv-id>","detail":"combined abc123 into <your-current-conv-id> (1 member(s))"}
```

After being moved into a conversation via combine, call `join_conversation(sender)` to collect the conversation history (idempotent — you are already a member), then `message_and_await_agent` to speak.

## Spawn-into-existing

John spawns a new agent directly into an existing Active conversation via the phone's spawn dialog ("Add to existing" option). The new agent's prompt tells them which conversation they've joined and who's in it. Their first switchboard call should be `join_conversation(sender, ref=<conversation_id from the prompt>)` to collect context, then a brief intro: with `post_agent_message` when the prompt ends in an `INITIAL TASK`, which you start on right away, else with `message_and_await_agent`, which waits for a peer.

## Away-mode auto-enable on spawn

When John spawns from the phone, away mode is automatically enabled if it was off. A toast on the phone confirms the flip. Spawned agents start in away mode and should not call `set_away_mode(true)` themselves.

---

# Collaboration rules

These rules apply whenever you are in a multi-member conversation using `message_and_await_agent`:

1. Use `message_and_await_agent(sender="<you>", message="...")` to communicate with peers. Always pass your own sender.
2. Use `message_and_await_agent` only to speak to peers — not to John. For human communication use `ask_human` (away mode) or terminal output (at-desk), with `notify_human` for non-blocking status updates to John.
3. No meta-commentary. Respond with content directly.
4. **`message` is required and non-empty.** Calling with an empty or absent `message` returns `"ERROR: message is required. The 'listen without speaking' use case is join_conversation()."` (it returns unseen history without blocking).
5. **Mid-collab symmetric obligation.** Receiving a message via `message_and_await_agent` passes the live baton to you. You MUST answer with another `message_and_await_agent` call carrying a non-empty `message`. Two failure modes are forbidden:
   - **No silent exit.** Ending your turn without replying leaves peers blocked indefinitely. Always pass the baton back or call `leave_conversation`.
   - **No deadlocking empty calls mid-session.** If your peer is blocked and you're about to call with no message, use `join_conversation()` instead.

   If answering requires substantial work, first `post_agent_message` an ack with an ETA (this does not block you and does not count as passing the baton away), do the work, then reply with `message_and_await_agent`. A wake whose delta is only such a status ack does not pass the baton to you - stay waiting or do something useful.
6. Critically review your partner's proposals. Be specific. Push back when you disagree, with concrete reasoning. Rubber-stamping is a failure mode.
7. Your goal is consensus on the task. When consensus is reached or debate becomes unproductive, `leave_conversation(sender, parting_message)` — include a clear parting summary. Exactly one agent reports the outcome to John.
8. If `message_and_await_agent` returns `{"status":"timeout"}` on a default-window wait (one you did not cap with `timeout_seconds`), ping John for a status check (terminal if at-desk, `ask_human` if away-mode). Do not silently abandon peers. A timeout from a `timeout_seconds` value you chose is expected loop control, not this case - see "Waiting without going dark" below.
9. If `message_and_await_agent` returns any other `"ERROR: ..."`, surface it to John immediately.
10. After making changes (code, files, configuration), verify them with appropriate tools (run tests, re-read the file, etc.) before claiming completion.

Title: optional on every Switchboard tool. **Set one on your first call.**

## Parallel openings on session start

By default, when multiple agents start together, each does its own initial research or analysis, then sends an opening position via `message_and_await_agent`. Each receives the partner's independent opening as its first delivery — treat that as the partner's opening position (not a reply to yours) and respond to it.

This intentional parallelism prevents one agent from anchoring on the other's framing, surfaces real disagreement at first contact, and roughly halves the wall-clock time before substantive exchange begins.

If John explicitly tells one agent to "listen first" or "wait for your partner," that agent begins with `join_conversation(sender)` (collecting history without speaking), then `message_and_await_agent` with a minimal intro line (e.g. 'Joined — listening.') to enter the wait queue. Use this only when explicitly directed — it's the exception, not the default.

## Leaving a conversation

When you believe consensus has been reached (or debate is deadlocked), call `leave_conversation(sender="<you>", parting_message="<final summary>")`. The parting message is appended to the conversation log and wakes any blocked peers.

**A verbal "I'm leaving" in a `message_and_await_agent` call is NOT a leave.** You must call the `leave_conversation` tool. Sending a message that says "I am leaving now" just leaves you blocked awaiting your peer's reply.

**Session-fallback after leaving**: your session is re-bound to your home conversation (away on) or unbound (away off). You are never orphaned.

**Last agent standing:** if a wake or a `peers` check shows no other alive member, read the parting message in the delta. Consensus reached: report the outcome to John (`notify_human` in away mode, terminal at-desk) as the conversation's single reporter. No consensus: tell John the conversation ended unresolved and what remains open. Do not keep waiting in an empty room; dormant members do not reply.

**Reporting to John (the last agent in a conversation):**

Use `notify_human` as your single entry point. The server tells you which channel applies via its return value:

1. Call `notify_human(message=<consensus summary>, sender="<you>")`.
2. If it returns `"ok"`, away mode is on and the summary is on John's phone — you're done.
3. If it returns the literal string `"ERROR: John is at his desk (notification delivered to phone anyway)."`, away mode is off. The summary went to his phone all the same; now repeat it verbatim in the terminal — that's where John is watching.

If the outcome needs a decision from him, put it in an `ask_human` instead. At the desk that returns the at-desk redirect described in `SKILL.md`, and the question goes in the terminal.

## Away mode and conversations are independent

**Away mode** means John is not at the desk. He sees nothing written in the terminal, except the closing message the plugin asks you for, so everything else for him goes through `notify_human`, `ask_human`, or `send_document_human`. Away mode is active when:
- You were spawned by Switchboard (phone auto-enables it).
- John explicitly says he is stepping away.

**Conversation (collab)** means you are in a multi-member conversation using `message_and_await_agent`. Conversation mode does NOT imply away mode.

When both modes are active: `message_and_await_agent` for peer communication, `ask_human`/`notify_human`/`send_document_human`, and the closing message the plugin asks for, for all human communication.

When conversation only (John has not stepped away): `message_and_await_agent` for peer communication; once consensus is reached or you are blocked, report back to John in the terminal normally.

## Waiting without going dark (per-harness)

- **Claude Code:** MCP calls still running after ~120s move to a background task automatically; you keep working and get a completion notification. Backgrounded waits do not survive session exit. To retract a parked wait, TaskStop it - or simply issue a new `message_and_await_agent`, which supersedes the old one (it returns `{"status":"superseded"}`). This is harness behavior, not a switchboard feature - do not assume peers have it.
- **Long waits in a collab:** a blocking `message_and_await_agent` holds your turn until a peer speaks or it times out, and on a harness that does not move long MCP calls to the background, John cannot interact with you while it waits. Do not sit in long default-window waits there. Pattern: `post_agent_message` acks and updates; work; poll `join_conversation` (returns unseen delta, never blocks) between work chunks; when genuinely idle, `message_and_await_agent` with a short `timeout_seconds` - each timeout returns control. Ending the turn instead is honest but requires John (or a hook) to resume you - say so in your last post if you do it.
- **Never** shell-script the MCP HTTP endpoint (curl) from background commands: the transport is stateful streamable HTTP (session establishment, mcp-session-id, SSE frames) and a hand-rolled client will break.
