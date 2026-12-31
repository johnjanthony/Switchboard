# Switchboard — Comprehensive Design Specification

Switchboard is a locally-hosted MCP gateway that lets Claude Code agents pause mid-task to reach the developer via a native Android app. Agents block on `ask_human`, fire `notify_human`, and deliver files via `send_document_human` while the developer is away from their desk; the developer answers from the phone and the agent unblocks. Multi-agent conversations are first-class — two or more agents collaborate through a unified `Conversation` primitive, regardless of which OS surface or working directory each one runs on.

This doc is the single design reference for the running system. Implementation files are the ultimate source of truth; the dated specs under `docs/superpowers/specs/` retain the historical reasoning and are no longer authoritative for current behavior.

---

## 1. Architecture

![Switchboard system architecture: agents speak MCP to the local Python server; state syncs through Firebase RTDB, Storage, and FCM; Android (its notifications bridged to a Wear OS watch), Operator, and Watchtower are the human surfaces](media/switchboard-architecture.svg)

**Components.**

- **MCP server** (Python 3.11+, FastMCP with `stateless_http=False`). Serves the `/mcp` streamable HTTP transport on `127.0.0.1:9876` by default (`SWITCHBOARD_HOST` defaults to `127.0.0.1`; set to `0.0.0.0` for WSL-reachable; `SWITCHBOARD_PORT` defaults to `9876`). Plus HTTP endpoints of its own (§5): health, the Claude Code mod's routes (inbox poll, stop, telemetry, session start and end, agent status), the away-mode flag route, the `/stats` roll-up and status-watch control that Watchtower and Operator use, the session roster, and a document proxy; and a `/dashboard` static mount, all behind a shared Bearer-token gate.
- **Firebase Realtime Database** — the persistence and phone-side synchronization surface. The server writes; the Android app reads + writes replies.
- **Firebase Cloud Messaging (FCM)** — delivers push notifications. Three channels (Questions / Updates / Documents), but only two distinct notification priorities — Updates and Documents share the default importance/priority (§12.6). A question's notification clears when the question ends (§12.6).
- **Android app** (`android/app/`) and a shared library module (`android/shared/` — Firebase listeners, command writers, and pure policy) — the human surface. Kotlin/Compose. Notifications, conversation list, sessions board, conversation view, reply input, spawn/resume dialogs, away pill (§12). A paired Wear OS watch shows the app's notifications through Wear OS bridging (§12.7).
- **Operator** (`dashboard/`) — a zero-build Preact+htm web cockpit the server mounts at `/dashboard` and serves alongside the MCP/HTTP surface; talks to Firebase RTDB directly.
- **Watchtower** (`watchtower/`) — a Windows taskbar widget (.NET) that renders what `GET /stats` reports: the live sessions with their context, and the account's plan usage, as each session's Claude Code mod reported them. It reads no transcripts or credentials and never touches Firebase.
- **Claude Code mod** (`plugin/hooks/`) — TypeScript function hooks that run inside each Claude Code process (Claude Code 2.1.333 or later). They inject routing data into switchboard tool calls, post session start, end, status and telemetry, poll the session's inbox every 2 s (phone messages, stops and the liveness heartbeat), run the away-mode turn-end check, and answer AskUserQuestion from the phone while away (§6).
- **NSSM Windows service** — wraps the Python server as a persistent background process. Runs as **LocalSystem** by default (`scripts/install-service.ps1`); the interactive-window need for spawn is met by the separate SwitchboardSpawn scheduled task, not by the service's own account.
- **SwitchboardSpawn scheduled task** — launches `wt.exe` (Windows Terminal) tabs running `claude` on either the Windows surface (PowerShell, base64-encoded command) or WSL (a versioned static launch script, §9.2). Registered with an interactive logon type so it can open visible windows regardless of which account the service runs under.

---

## 2. Conversation model

A `Conversation` is the persistence + routing unit, identified by a server-minted `conv-<uuid>` string (a `conv-` prefix over a UUID4 hex digest — not a bare UUID4). It carries title, lifecycle state, member rosters (active and departed), a message log, a wait queue, and display metadata; pending questions are not stored on the Conversation itself — the live index is `Registry._pending`, keyed by `(conversation_id, cli_session_id)`, alongside a second, independent index `Registry._background_pending` under the same key shape holding each session's one non-blocking `ask_human` (§4). The two never supersede each other; every counting and lifecycle accessor on `Registry` (`find_by_request_id`, `resolve`, `pop_record`, `all_pending`, `pending_for_conversation`, `expired_parked`, `parked_count`, `pending_count`, `oldest_pending_age_seconds`) reads the union, so background asks are counted, drained, and TTL-swept exactly like parked ones. All in-memory state lives in `server/registry.py:Conversation`; substantially more than title/lifecycle/members mirrors to Firebase under `/conversations/<id>/` — meta fields, badge counters (`unread_count`, `pending_responses`), and per-member/per-question subtrees (`pending_questions/`, `agent_status/`), per §10's full schema — messages live separately at `/messages/<id>/` and answers at `/answers/<id>/<request_id>/`.

### 2.1 Conversation states

- **Active** — accepts members. Joining paths: `join_conversation` with a `ref` (rejoins a bound caller, or targets a named existing conversation), `join_conversation` without a `ref` (subject to the candidate rule in §2.4), `combine_conversations` (migrates a source conversation's members into this one), spawn-into-existing (a phone/Operator spawn command targeting an existing conversation instead of minting one), convene (§10's `convene_commands.target` schema note covers the lazy-mint mechanics; §7 covers convene wakes), and resume (a departed member's session relaunches into a new continuation conversation). A freshly spawned conversation can briefly be Active with zero members — `handle_fresh` binds the new session before its member record exists — so "at least one member" does not hold at every instant.
- **Ended** — terminal. No active or dormant members. Every path that ends a conversation persists `meta.ended_at` with the state, and the conversation persists in Firebase as history until `SWITCHBOARD_CONVERSATION_RETENTION_HOURS` (72 by default) after that time, when it is pruned along with its messages and answers (one ended before `ended_at` was written is counted from `meta.last_activity_at`); not loaded into the in-memory registry on restart.

A conversation transitions to Ended on any of:

1. **Last-member leave.** The last alive member calls `leave_conversation` and no dormant members remain.
2. **Force-end.** John or Switchboard Operator force-ends the conversation from the phone (Page A swipe-right or long-press → End) or the dashboard; membership is cleared and the conversation ends immediately, regardless of how many members it still has.
3. **Combine source.** `combine_conversations`'s source conversation always ends once its movable members have migrated to the target, even if it retains permanently-lost members left behind for visibility.
4. **Emptied by migration.** A conversation ends if migrating a member out of it — via a bound caller's ref-form `join_conversation`, via convene, or via resume draining every remaining member into a new continuation conversation — leaves it with no members at all.
5. **Idle end.** The hourly conversation sweep, which also runs a pass at service start, ends an Active conversation that nobody is in after `SWITCHBOARD_CONVERSATION_IDLE_END_DAYS` (default 14, `0` disables) days idle, counted from the later of its last activity and any member's dormancy time: no alive member, no session bound to it (a phone spawn binds before its member exists), no pending question and no live waiter. It posts `Conversation ended after <N> days with no live session.`, where N is the knob value, and logs `conversation_idle_ended` with the measured idle days.

A sole-alive member's `message_and_await_agent` no longer ends the conversation on its own. The caller instead parks on the wait queue until a peer joins and replies, the wait times out, or John convenes the conversation — see §7 for the wait machinery.

### 2.2 Member states

Each `ConversationMember` carries `cli_session_id`, `sender` (agent-supplied display name), `cwd` (informational), `surface` (`"windows"` | `"wsl"`), `joined_at`, `last_seen_seq`, plus two boolean state flags (`alive`, `session_lost_permanently`) — the remaining fields (`session_ended_at`, `session_end_reason`, `left_at`, `last_spoke_at`) are lifecycle metadata, not flags:

- **Alive** — `alive=True`, `cli_session_id` bound in `_session_to_conversation_id`. The agent process is running.
- **Dormant** — `alive=False`, `session_lost_permanently=False`. Reached when the CLI session ends cleanly (the mod's `session.end` POSTs `/session_end` with a resumable reason, §6), or when a combine/resume relaunch attempt fails and the rollback marks the member dormant directly. The member is retained in `members_active` for potential revival via resume or combine.
- **Dormant (lost)** - dormant with `session_end_reason == "lost"`. Reached when the session goes silent in every channel (`server/member_lifecycle.py`): its roster record is lost and its last sign of life is older than the poll threshold (90 s, `session_poll_lost_after_seconds`), or the session never showed life after it was bound, its roster record is lost, ended or missing, and the launch threshold (900 s, `session_lost_after_seconds`) has passed. The session is unbound, a system message `<sender>'s session was lost (no heartbeat); member is now dormant.` is appended, and the conversation's waiters are woken; a wait owned by the member itself stays queued. Hydration reaches the same state for an alive member whose session the roster has as lost, ended or missing (`alive=False`, reason `lost`, `session_ended_at` from the roster record's last event, the member written back and `member_dormant_lost ... via=hydration` logged, with no system message and no waiter wake), but only when the roster read returned a non-empty `sessions` node (otherwise it logs `hydration_member_repair_skipped: roster not hydrated` and the launch rule catches the members); it rebuilds the set of lost-dormant sessions either way. A lost-dormant member still receives John's messages as queued session notices. Any sign of life from the same session, an inbox poll, a status or telemetry post, an approval the server holds or a tool call, makes the member alive again, rebinds the session and appends `<sender>'s session is back; member is alive again.`; a `/session_start` for that id is a new life, so it rewrites the reason to `restarted` and the member never revives. The exception is a start carrying `reload: true`, the mod's own `session.start` after a plugin reload in the same process: it is the same life, so it revives the member (`member_revived ... trigger=reload`). `/sessions/{sid}/seen` revives the same way (`trigger=load`), except when it resumes an ended session, which is a new life.
- **Permanently lost** — `alive=False`, `session_lost_permanently=True`. The session ended with reason `clear` — Claude reset the session, so the CLI session is unrecoverable. Member is retained for visibility only; resume and combine skip these members.

### 2.3 Session-fallback rule

When a session is **removed** from a conversation (`leave_conversation`, force-end, or a stale-binding self-heal triggered from inside `ask_human` or a ref-less `join_conversation`; combine moves rather than removes), the session is not orphaned:

A session the roster records as lost, ended or unknown is treated as dormant on every one of those paths and never gets a new conversation: `apply_fallback` unbinds it, clears its home pointer only when that names a missing or Ended conversation, and neither rebinds nor mints, whatever the away mode. For every other session:

- **If `global_away_mode == True`** — the session re-binds to its **home conversation**, set on first switchboard contact and persisted in `_session_home_conversation_id`. If the home is still Active, only the session's routing rebinds to it — membership itself is healed lazily the next time the session makes a tool call, not recreated here. If the home is Ended, the server mints a fresh Active conversation and updates the session's home pointer.
- **If `global_away_mode == False`** — the session becomes unbound. Subsequent `ask_human` / `notify_human` calls fall through to the at-desk redirect (§8.1); the agent's output reaches the developer via the terminal.

Combine is exempted from session-fallback — it migrates members from source to target rather than removing them. Ending a conversation (force-end by hand or the idle end) applies the rule only to sessions that are unbound or bound to the conversation being ended: a session bound to another conversation keeps its binding, and only a home pointer naming the ended conversation is cleared.

### 2.4 Ref-less join candidate rule

A ref-less `join_conversation(sender, cli_session_id, cwd)` call (no `ref` argument) has to decide, without a name to go on, whether the caller is meeting a peer who is already waiting or starting alone. The candidate rule (`_find_join_candidate` in `server/conversation_ops.py`) answers this from conversation shape rather than identity: it scans `registry.conversations` for Active conversations that were themselves minted by a prior ref-less join (`origin == "join"`), still have exactly one alive member, and were created less than `JOIN_CANDIDATE_WINDOW_SECONDS` (1800 seconds, i.e. 30 minutes) ago. If exactly one such conversation exists, the joiner lands in it, pairing the two agents. If zero or several exist, the rule refuses to guess and the caller mints a new conversation instead.

The rule only runs for a caller that is genuinely unbound. A caller already bound to an Active conversation rejoins that conversation directly without consulting the candidate rule at all; a caller bound to a conversation that has gone Ended or gone missing is first self-healed through `apply_fallback` (the same mechanism `ask_human`'s stale-binding guard uses), and only then falls through to the candidate rule if the fallback left it unbound.

This is why a ref-less join sometimes lands two agents in the same conversation and sometimes doesn't: the rule is deliberately conservative, matching only a still-solo, recently-minted room, so that two unrelated ref-less joins arriving within the same 30-minute window don't get silently paired together.

### 2.5 Convening

Convening is the John-initiated membership path — the operator pulls chosen sessions into one conversation from the outside, without any agent calling a tool. From the Operator dashboard, John multi-selects sessions (the phone's sessions board offered the same until 2026-12-30); the client writes a `convene_commands/<push_id>` record (§10) carrying the `session_ids` and a `target` of either `"new"` or an existing conversation id, and `dispatch_convene_commands` (in `server/gateway/dispatch.py`) hands it to `_perform_convene` (in `server/conversation_ops.py`).

A `"new"` target is minted lazily: the conversation id is reserved up front — a resume prompt must embed a real id before the fallible launch — but the `Conversation` itself (origin `"convene"`, default title `Convened <n> agents`) is materialized only once a session actually routes in, so an all-skipped or all-failed convene leaves no orphan empty Active conversation. An existing target must be Active; otherwise every session is skipped with reason `target not found or not Active`.

Each selected session resolves against the session registry into exactly one outcome:

- **No registry record** — skipped (`not a live session`).
- **Terminal (`ended`/`lost`)** — relaunched via `launch_resume_agent` (the `resume_session` spawn type, §9.1; explicitly away-mode-free) with a convene-by-resume prompt telling the agent to `join_conversation(ref=...)` on arrival; membership is added immediately after a successful launch. Skipped when no spawn handler is wired, the record has no cwd, or the launch fails.
- **Alive and unbound, or bound to a conversation that no longer exists** — added as a member of the target.
- **Alive and already bound to the target** — membership ensured in place; nothing moves, but the session is still included in the wake.
- **Alive and bound elsewhere with no other alive member there** — migrated into the target; the source conversation ends if the migration empties it (§2.1). Dormant peers left behind keep the source Active.
- **Alive and bound elsewhere with alive peers** — skipped (`in a multi-party conversation`); convene never pulls a member out of a live multi-party collab.

If anything convened or is resuming, a `system` intro message (`John convened: ...`, with resuming and skipped detail) is appended to the target — the transcript explains itself, and the intro doubles as the documented backstop for any lost wake notice. An all-skipped convene appends nothing and instead sends John a phone notice explaining why nothing happened.

Each convened session then learns about it through whichever structure it is blocked in right now: a parked `message_and_await_agent` resolves immediately with the `{"status": "convened", ...}` envelope, a pending `ask_human` gets a convene notice prepended to John's eventual reply, and any other session gets a hook-delivered notice mid-turn or at its next turn boundary (§2.6, §6). The wake mechanics (`_wake_convened`) are documented with the rest of the wait machinery in §7.

### 2.6 Inbound human-to-agent delivery

Two features share one mechanism: John's free-form messages into a live conversation, and the answers to non-blocking `ask_human(background=true)` calls (§4). Both are inbound payloads for an agent that may not be sitting in a wait, which is the hard half either way.

**Command path.** The phone and Operator push `{conversation_id, text, issued_at}` to a top-level `message_commands/<push_id>` queue (§10), following the exact pattern of `combine_commands` and `force_end_commands`. A supervised `dispatch_message_commands` loop (`server/gateway/dispatch.py`) consumes it with the shared command listener, so it inherits freshness gating (a "stop everything" queued before a restart never fires stale), delete-on-dispatch, and `/healthz` registration. Delivery failures re-raise after reporting, which is what makes the listener skip the delete so the entry replays on the next restart — the queue is at-least-once by construction. An unknown or Ended conversation gets phone feedback via `send_text` and the command is dropped. There is no rate limit on this queue (it is human-paced, like answers), and FCM push is suppressed on John's own message since he authored it. The listener hands the handler the entry's push key, which is written onto the human row as `command_id`, and `deliver_human_message` returns only after that row is written, so a deleted command always means a written row. Both clients rely on those two facts for the composer's pending echo (§12, T-267).

**Replies from notifications.** An entry with `via: "notification"` is John's reply to a phone notification, spoken in the car or typed in the shade or on a watch. It goes to one agent, not to the conversation (`server/notification_replies.py`): the open approval or question it answers, else the session that sent the message if it polls its inbox again within 35 s, else the one that took its place in the conversation, else `held_replies/<session_id>/`, which the session's next inbox poll takes. It is valid for 24 hours instead of 10 minutes, the entries of one conversation are handled in order, and each leaves a receipt in `reply_results/<push_id>`, which the phone waits for. Composers ignore such entries in the queue. Design: `docs/superpowers/specs/2026-12-23-android-auto-design.md`.

**Replies an agent offers.** A `notify` message can carry up to four replies as `suggestions` (§4, §8.2), which the phone and Operator show as buttons (§12.2). A tap is such a reply to the agent that offered it, naming the message. A message to an agent with a question open closes the question (below), which a tap must not do. So when the target has a live blocking question, or one of the AskUserQuestion bridge, and the reply answers a `notify` message, the server reads that message's suggestions; words that match one of them, case and punctuation aside, are not delivered, and the receipt is `overtaken`. No client marks a tap: the same words typed or spoken count the same. If the session ends during that read, the reply is held. Design: `docs/superpowers/specs/2026-12-29-offered-replies-design.md`.

**The ladder.** `server/inbound.py` holds the shared delivery unit: `deliver_human_message` for the conversation-wide case and `deliver_background_answer` for the session-directed one. The message is appended to `conv.messages` as a `"human"`-type entry from sender `"John"` and mirrored to `/messages/<conv_id>`, then each live member is delivered to on **exactly one rung**:

1. **A live blocking `ask_human`** resolves through `terminate_pending`, framed `[John interjected - not a direct answer to your question] <text>` — any notices already attached to that pending are folded in ahead of it. The phone card cancels and the agent may re-ask. Note this deliberately *interrupts* rather than queueing behind the question.
2. **A `wait_queue` entry** is woken, carrying the message in its normal delta payload. A human message wakes **every** waiting live member (`_wake_all_from` in `server/conversation_ops.py`), because it addresses the room; a background *answer* wakes only its own session's entry, because it is session-directed.
3. **Otherwise** a session notice is queued (`session_registry.queue_notice`) framed `John (from phone): <text>`, delivered by the mod's inbox poll: as the session's next prompt when it is idle, otherwise with the next main-loop tool result, a typed prompt or the turn-end prompt (§6).

On rungs 2 and 3 the message also closes the session's parked question of the AskUserQuestion bridge (`q-...`, §8.2), if it has one there: the card cancels, and a queued notice carries rung 1's framing. An agent's own parked `ask_human` stays open.

A member dormant for any reason other than lost gets nothing live, so the message is in history and reaches it on resume or re-join; a member dormant as lost (§2.2) still gets a session notice queued, which its session pops if it comes back. The whole ladder and every conversation mutation run under `conv.lock`, with Firebase cancels issued after the lock is released.

**Idle sessions wake.** Since the Claude Code mod (2026-10-03), an idle interactive session (and, since T-288, an idle desktop-app session) receives a queued notice within about 2 s: its inbox poll submits the notice as the session's next prompt, at the desk or away. At the desk a draft in the prompt box defers delivery, and the notice rides the prompt John is typing. Headless (`claude -p`) runs do not poll, so for them a notice still waits for the session's next prompt.

---

## 3. Routing

The routing key is **`cli_session_id`**. For Claude Code, it is the session id Claude Code assigns per session, added to every `mcp__switchboard__*` call by the mod's `tool.call` hook (§6), which copies `$.session.id()` and `$.session.cwd()` into the call's arguments before it runs. What the mod itself tells or asks John goes over HTTP routes that name the session in their path (§5). A Claude Code agent never knows or supplies its own session id — it only passes `sender` and tool-specific arguments.

Calls missing `cli_session_id` are rejected at the MCP boundary by the `@require_cli_session_id` decorator with:

```text
ERROR: cli_session_id required. This call arrived without the switchboard mod's session injection (plugin missing or stale, or the mod failed to load).
```

A Claude Code session whose mod is missing or failed to load is what gets it.

The agent-supplied `cwd` is **informational** — used for display (Android conversation row, member roster), for surface inference (`wsl` if `cwd` matches `/mnt/<letter>/...` or starts with `/home/...`; `windows` otherwise), and as a secondary lookup key (`lookup_conversation_ids(cwd_filter=...)`, and as the launch `project_path` for resume/spawn) — never for routing decisions. Two agents at the same physical directory or at different directories collab cleanly regardless of how they spell their cwd.

`Registry` carries two routing maps:

- `_session_to_conversation_id: dict[cli_session_id, conversation_id]` — the primary routing lookup.
- `_session_home_conversation_id: dict[cli_session_id, conversation_id]` — the session-fallback target per §2.3.

`bind_session` also mirrors into the `SessionRegistry` (`sessions.set_binding(...)`), which is the session-roster surface Operator and Android actually read.

---

## 4. MCP tool surface

Ten tools, all decorated with `@require_cli_session_id`. Every tool accepts its own agent-facing arguments plus `cli_session_id` and `cwd`, injected by the Claude Code mod (§3). `_touch_sessions` runs underneath every one of the ten: it upserts an unseen `cli_session_id` into the `SessionRegistry` and refreshes that session's `SessionRecord.cwd` (and re-infers `surface`) on every call, self-healing a missed session start — the `ConversationMember.cwd` (§2.2) is untouched here; it's set only at member-add/migrate time. Subsections below are ordered as `server/main.py` registers the tools.

**Return contract.** The conversation-facing tools return one-line JSON status envelopes built by `_envelope` / `_terminal_envelope` / `_wrap_wait_result` in `server/gateway/handlers.py`. The full set of `status` values the code emits:

| status | meaning |
|---|---|
| `ok` | the call completed normally |
| `timeout` | a blocking wait expired |
| `superseded` | a newer call from the same session replaced this one's pending wait (see Supersession, below) |
| `parked` | `ask_human` only: the session sweep judged the asking session lost by its inbox poll and parked the question in place (§10.6); it stays answerable, and the answer arrives as a session notice |
| `conversation_ended` | the conversation the caller was in ended out from under them; carries a `cause` field — observed values are `"force-ended"`, `"merged into target"`, `"combined into <target_id>; re-ask your question there"`, and the default `"ended"` |
| `convened` | John convened the conversation from Operator while the caller was parked in `message_and_await_agent` (§7) |

`ask_human` is the exception: on success it returns John's bare reply text, not an envelope. Only its terminal states — `timeout`, `superseded`, `parked`, `conversation_ended` (including a pre-flight self-heal off a stale binding to an already-Ended conversation, which resolves without ever registering a pending) — come back enveloped; its failure modes are plain `ERROR: ...` strings. Its `background=true` mode is the one case where a *successful* `ask_human` returns an envelope (`{"status": "pending", "request_id": ...}`), because there is no reply to return yet.

**`peers` objects.** One entry per other active member of the conversation: `{"sender", "state": "alive"|"dormant", "waiting": bool, "last_spoke_at": float|null}`. `waiting` is derived live from unresolved wait-queue entries and means "a message sent now would wake them," not "idle." Carried on `message_and_await_agent`'s wake, `post_agent_message`, `join_conversation` (including `peers=[]` on the ref-less mint branch), and convene wakes; terminal envelopes (`timeout`, `superseded`, `conversation_ended`) never carry `peers`.

**Rate limiting.** `ask_human`, `notify_human`, and `send_document_human` consume from a per-conversation token bucket (`RateLimiter(config.rate_limit)`, default 30 messages/minute via `SWITCHBOARD_RATE_LIMIT`, refilling continuously) and reject outright when it's empty:

```text
ERROR: rate limit exceeded — you are sending too fast.
Limit is <rate> messages/min per conversation.
Wait at least <n> seconds before retrying, or slow your notify cadence.
```

`message_and_await_agent` and `post_agent_message` draw from the same bucket but degrade instead of rejecting: the message still writes and still wakes peers, only the FCM push is suppressed, so a fast collab exchange never breaks the wake protocol. `join_conversation`, `combine_conversations`, `lookup_conversation_ids`, `leave_conversation`, and `set_away_mode` are not rate-limited.

### `ask_human(question, sender, title?, format?, suggestions?, background?)` — blocking, or non-blocking with `background=true`

Sends a question to John's phone; blocks for `SWITCHBOARD_TIMEOUT_SECONDS` (default 86400 = 24h; this tool has no caller-settable timeout) or until John replies. If the caller's session isn't bound to a conversation, the server auto-mints one first and routes the question through it.

**At-desk redirect.** When away mode is off, the call short-circuits: the question is written to Firebase as a `notify`-type message (so it still surfaces on the phone as a passive notification), and the tool returns the literal string `"ERROR: John is at his desk. Ask this question via the terminal."` The agent's expected response is to surface the question content verbatim in the terminal.

**`background=true` — the non-blocking mode.** Runs the same validation, conversation resolution, sender canonicalization, and rate-limit consumption, then writes the question card and returns `{"status": "pending", "request_id": ...}` immediately instead of awaiting a future. The pending it registers is deliberately future-less (`Registry.add_background`), living in a **second slot** keyed like `_pending` but independent of it, so the blocking and background slots never supersede each other (§2, §7). A second background ask from the same session **appends** to the existing card rather than opening a new one: the question text grows, the original `request_id` is kept and returned again, and one reply resolves the whole slot. John's eventual answer is delivered through the shared inbound ladder in `server/inbound.py` (`deliver_background_answer`) rather than by resolving a future — see §2's inbound-delivery subsection. At desk it takes its own redirect with a **deliberately different literal**, `"ERROR: John is at his desk. State your question in the terminal and continue working."`, whose instruction differs from the blocking form: the agent states the question in the terminal and keeps working rather than converting it into a blocking terminal ask. A pending background ask does **not** count as a live question when an away-mode turn ends (§8.2), though a live blocking ask whose MCP call the harness has moved to a background task **does**, via the `pending_ask` gate. The backlog's hoped-for "new legal idle state" was resolved by interruption instead, since a background answer punches through a live blocking ask via the ladder's first rung.

`format`: `"plain"` (default) or `"markdown"`, forwarded unvalidated. `suggestions`: optional list of quick-reply strings rendered as tap-to-respond chips; a value that isn't a JSON array of strings is rejected with:

```text
ERROR: suggestions must be a JSON array of strings, e.g. ["Yes", "No", "Ship it"]. Got: <reason>. Re-call ask_human with the corrected shape, or omit suggestions.
```

**Supersession.** A second `ask_human` from the same session in the same conversation supersedes the first: the earlier pending's future resolves with `SUPERSEDED_SENTINEL` (`server/registry.py`, surfacing to that earlier call as `{"status": "superseded"}`), and its phone card is cancelled. The new call is minted its own fresh `request_id` — nothing is taken over; only the pending-map key `(conversation_id, cli_session_id)` is reused.

Cancelling the call from the terminal shields the Firebase cleanup so the question's `cancelled` flag still gets set correctly; this tool and `message_and_await_agent` are both wrapped in a progress keepalive so an hour-long block survives MCP transport idling.

### `notify_human(message, sender, title?, format?, suggestions?)` — non-blocking

Writes a one-way notification. Auto-mints a conversation if the session is unbound. Unlike `ask_human`, the write is unconditional either way — away-mode state changes only the return string, never whether the notification is written or pushed.

Return contract: `"ok"` when away mode is on. When away mode is off the notification is still written and pushed, but the call returns `"ERROR: John is at his desk (notification delivered to phone anyway)."` so the agent learns to route remaining output to the terminal; a backend exception instead returns `"ERROR: <exception>"`.

`suggestions` are replies John can send with one tap, for a next step he can accept as it stands (§2). Empty and repeated ones are dropped. A value that isn't a JSON array of strings, more than four, or one over 64 characters is refused before anything is sent. `notify_sent` in the audit log counts them (`offered`).

### `send_document_human(path, sender, title?, caption?)` — non-blocking

Delivers a file to the phone. `path` may be absolute or relative to the caller's cwd, but either way must resolve to somewhere inside the caller's cwd — an absolute path that resolves outside it is rejected with `"Path escapes project directory: <path>"`. 5 MB cap. Two independent gates decide shareability: a denylist (`.env*`, `*.env`, `*token*`, `*secret*`, `*.pem`, `*.key`, plus the exact names `.env`, `service-account.json`, `credentials.json`) and an extension allowlist — only `.md .markdown .txt .log .csv .tsv .diff .patch .pdf .png .jpg .jpeg .gif .webp` are shareable, everything else (source, archives, HTML/SVG, JSON, extensionless files) is refused with `"File type '<ext>' is not on the shareable allowlist (...): <name>"`. Path traversal is rejected. **Not at-desk-gated** — documents always deliver regardless of away mode.

**From WSL** (T-304). The service runs as LocalSystem, which cannot open `\\wsl.localhost\...` (WSL distros are per user), so a WSL session's path is never handed to it. When `WSL_DISTRO_NAME` is set and the cwd is a POSIX path, the mod's `tool.call` hook resolves `path` inside the session: lexical containment against the cwd first, then containment of `$.fs.stat(..., {resolve: true})`'s `realPath` against the cwd's own `realPath` (so a link out of the cwd is refused), then kind and the 5 MB cap, then a read in 3 MiB ranges (one `$.fs.read` caps at 4 MiB). It adds `content_base64` and `content_path` (the resolved WSL path) to the call, or denies it with the server's own error wording. Given `content_base64`, the server reads nothing from disk: `_validate_content` runs the same name checks on `content_path`'s basename, refuses an oversized payload before decoding it, decodes strictly, and the backend uploads the bytes (`upload_from_string`). An older mod sends no content and gets the path read, which still fails from WSL.

### `message_and_await_agent(sender, message, title?, timeout_seconds?)` — blocking

Speak to peers in your conversation and block until woken. `message` is required and non-empty: `"ERROR: message is required. The 'listen without speaking' use case is join_conversation()."` An unbound caller gets `"ERROR: not in any conversation. End your turn."`

`timeout_seconds` is the only caller-settable timeout on this surface: optional, clamped to `[10, config.timeout_seconds]` (if the configured ceiling itself is below 10 seconds, the ceiling wins), and defaults to the full ceiling when omitted. The float coercion runs after conversation/member resolution and rate-limit consumption but before the wait entry is queued, so a garbage value still fails before anything is left parked on the queue.

The caller's speak event is appended to the conversation log, any of the caller's own still-parked waits in the same conversation are superseded first (their futures resolve with `SUPERSEDED_SENTINEL`, without advancing `last_seen_seq` since the sentinel carries no delta), the FIFO-oldest existing waiter is woken, and only then does the caller queue onto `conv.wait_queue` and block — §7 covers the queue mechanics and wake order in full.

**Park-when-alone.** There is no auto-leave for a sole-alive speaker. Waking an empty queue is a no-op, so a caller with no peers simply parks — until a peer joins and replies, the wait times out (`{"status": "timeout"}`), or John convenes the conversation from Operator (`{"status": "convened", ...}`). Nobody is removed from `members_active` and the conversation does not end.

On a normal wake, returns `{"status": "ok", "conversation_id": ..., "log": <delta since last_seen_seq, own emissions excluded>, "peers": [...]}` (see `peers` objects, above). `title`, when supplied, names the room (`set_agent_title`, §10.3).

### `post_agent_message(sender, message, title?)` — non-blocking

The non-blocking sibling of `message_and_await_agent`: same unbound-caller error (`"ERROR: not in any conversation. End your turn."`) and its own, shorter empty-message error (`"ERROR: message is required."`, without the `join_conversation()` pointer), but the caller writes and returns immediately instead of queuing. Wakes the FIFO-oldest waiter, explicitly excluding the caller's own parked wait, so posting a message never cancels a wait the same session is already sitting on. Returns `{"status": "ok", "conversation_id": ..., "msg_id": ..., "log": ..., "peers": [...]}`, plus `"write_failed": true` in the rare case peers were woken but the phone-history write itself failed — the caller should not re-post in that case.

### `combine_conversations(source_id, target_id)` — non-blocking

Move every movable member of `source_id` into `target_id`; the source conversation always ends once its movable members have migrated.

- **Alive members** rewire `_session_to_conversation_id` to the target and move in-place (an inline move distinct from the `join_conversation` migrate path).
- **Dormant members** are queued for resume: a spawn-pending file (`type="combine_resume"`) fires `claude --resume <session_id>` per member. The member is optimistically flipped alive and moved into the target at combine time, rolled back to dormant if the launcher invocation fails. If any dormant member needs a relaunch and nobody is logged into the desktop, the whole combine aborts up front: `"ERROR: combine aborted: dormant member(s) {names} need a relaunch but no one is logged in to the desktop. Sign in (locally or via RDP) and try again."`
- **Permanently lost members** stay behind in the now-Ended source's `members_active` for visibility — never moved, never appended to `members_history`.

Returns `{"status": "ok", "source": ..., "target": ..., "detail": ...}` on success, or a bare `ERROR: ...` string on validation failure.

### `join_conversation(sender, ref?, title?)` — non-blocking

Never blocks; idempotent. With no `ref`, an already-bound caller rejoins its own bound conversation; an unbound caller follows the ref-less candidate rule (§2.4), and a caller whose binding is stale (pointing at a conversation that has gone Ended or missing) is first self-healed via the same fallback `ask_human` uses, before the candidate rule runs. With a `ref` (a conversation_id, typically from `lookup_conversation_ids`), the caller migrates into the named conversation, and unseen history since `last_seen_seq` is delivered synchronously in the response — there is no separate blocking call to catch up on history; the ref form does not consult the stale-binding self-heal.

Returns `{"status": "ok", "conversation_id": ..., "sender": ..., "peers": [...], "log": ..., "already_member": true}` — `already_member` is present only when the caller was already a member of the target conversation, omitted otherwise. On the ref-less mint branch (no candidate found), the response instead carries `"minted": true` with `"peers": []`; `minted` never appears as `false`.

### `lookup_conversation_ids(cwd_filter?, sender_contains?, title_contains?)` — non-blocking

Returns an `ok` envelope carrying one metadata row per matching Active conversation: `{"status": "ok", "conversations": [{conversation_id, title, agent_title?, last_activity_at, created_at, origin, members: [{sender, state}]}]}`, `agent_title` present only when an agent's name for the room differs from the title shown, `state` being `"alive"` or `"dormant"`, sorted by `last_activity_at` descending. At least one filter is required, and a match must satisfy all supplied filters — `cwd_filter` is an exact case-insensitive match against a member's cwd, while `sender_contains` and `title_contains` are case-insensitive substring matches, `title_contains` against both titles. Iterates `registry.conversations` in memory only, so Ended conversations never appear. Used to pick a concrete conversation before calling `join_conversation(ref=...)` or `combine_conversations`.

### `leave_conversation(sender, parting_message)` — non-blocking

Explicit leave. Appends a `parting`-type message to the conversation log; removes the caller from `members_active`; appends to `members_history` with `left_at = now()`; wakes the FIFO-oldest waiter with the parting in their payload; applies the session-fallback rule (§2.3). If the caller was the sole alive member and no dormant members remain, the conversation transitions to Ended. Returns `{"status": "ok", "conversation_id": ...}`.

No "cannot leave in away mode" guard — the session-fallback rule covers the orphan-prevention case.

### `set_away_mode(value)` — non-blocking

`value` must already be a `bool`; a non-bool is rejected outright with `"ERROR: value must be a boolean"` rather than coerced. Sets `registry.global_away_mode` and mirrors it to Firebase at `/global_settings/away_mode`. Turning away mode off additionally drains every pending question held in memory: the flag flips first (so a racing `ask_human` already takes the at-desk redirect), then every outstanding pending is bulk-resolved with `"John is back at his desk; your question was not answered remotely. Re-ask in the terminal."` Returns `"ok. away_mode=False (<n> pending question(s) resolved with the at-desk notice)"` when turning off with at least one pending resolved, `"ok. away_mode=<value>"` otherwise (turning on, or turning off with nothing to resolve), or `"ERROR: away_mode set in memory but Firebase persist failed: <exc>"` if the Firebase mirror write fails. The agent calls this in response to "I'm stepping away" / "I'm back" signals from John. Spawn-from-phone auto-enables away mode on dispatch (§9), so spawned agents typically don't need to set it themselves.

---

## 5. HTTP endpoints

The server's own routes, plus the `/mcp` transport and a static mount, all wrapped once by `TokenAuthMiddleware` (`server/main.py`):

| Route | Method(s) | Purpose | Token gate |
|---|---|---|---|
| `/mcp` | POST/GET (streamable HTTP + SSE) | The MCP tool surface (§4). Stateful sessions (`stateless_http=False`). | Gated (loopback exempt) |
| `/healthz` | GET | Liveness + per-loop supervisor status; pending-question counts; `service{started_at, source_fingerprint, git_head}`, captured once at startup (`server/build_info.py`), which the smoke preflight compares against the working tree; `push`, the devices registered for pushes and the last send error, never a token (§12.6). | **EXEMPT** — the sole path-based exemption |
| `/widget-status` | GET, POST | Drives the server-owned Claude status watch (`?action=check\|stop`); any `?target=` other than `claude` answers 400. | Gated |
| `/away-mode` | GET, POST | Reads and raises the global away-mode flag. GET returns `{"active", "notices", "pending_ask"}`, where `notices` is always empty (kept for response-shape stability) and nothing is popped; with a `session_id` query param, `pending_ask` says whether the session has a live question, by the rule the inbox uses (§8.2). POST (body `active`/`away`, default `True`) turns away mode **on** and mirrors to Firebase; there is no HTTP way to turn it off (only `set_away_mode(False)` or the phone). | Gated |
| `/stats` | GET | Watchtower's roll-up: `active_conversations`, `pending_count`, `oldest_pending_age_seconds`, `away_mode`, `healthy`, `sessions{total, by_state, items}` (each live session's `session_id`, `name`, `cwd`, `surface`, `state`, `model_label`, `effort`, `context_pct`, `context_tokens`, `context_window`), `needs_you{}` (every pending ask, by session, and every live session with an open dialog: reason `approval`, age from `approval_since`; and every live session that waits at its terminal: reason `waiting`, with `waiting_for` beside it and age from `waiting_since`; for one session an `ask` goes before an `approval`, and both before `waiting`) and `quota` (the `quota` node's reading, or `null`; §10.5). | Gated |
| `/document` | GET | Same-origin blob proxy for the Operator document preview (`?conv=&msg=[&download=1]`); forces `application/octet-stream` for HTML/SVG/XML and sets `X-Content-Type-Options: nosniff`. | Gated |
| `/session_start` | POST | The mod's `session.start`: `{session_id, cwd, interactive?, reload?}`; records the session's birth. `reload: true` marks a plugin reload in the same process: it is taken as `/sessions/{sid}/seen` with `resumed` false, so no new life starts and a lost-dormant member revives. Always 200 (hook contract). | Gated; rate-limited |
| `/session_end` | POST | The mod's `session.end`: `{session_id, reason}`; runs `handle_session_end`, which marks the member dormant (§2.2); the route then closes the session's approvals (§6.1). Always 200. | Gated; rate-limited |
| `/sessions` | GET | The session roster as JSON, with `cli_session_id` redacted to an 8-char prefix. | Gated |
| `/sessions/{sid}/inbox` | GET | The mod's 2 s poll and the session's liveness heartbeat (§6, §10.6): `{notices, stop, away, pending_ask, round_waits, control, keep_warm}`, popping the queued notices and a stop under 30 s old, with `away` and `pending_ask` read fresh; `round_waits` says that `pending_ask` is true only for a respond round that waits on John's press (§8.2); `control` is an unconfirmed model or effort pick, repeated until confirmed (§10.8); `keep_warm` is whether an idle session may keep its prompt cache alive (§10.5). An unknown session's poll creates its record (source `poll`), with no notices and no stop. Its access-log lines are filtered out. | Gated |
| `/sessions/{sid}/seen` | POST | `{cwd, interactive, resumed}`: a running process is under this id now (`/clear`, `/branch`, `/resume`). A sign of life: creates the record if there is none, fills an empty `cwd` and the surface, sets `interactive`, brings a `lost` record back to idle and revives its member (`trigger=load`); `started_at`, the state, the phone's pick and what the mod reported stay. An ended record stays ended unless `resumed` is true, which starts a new life as a `/session_start` with source `resume` does. Always 200; a malformed body changes nothing. | Gated; rate-limited |
| `/sessions/{sid}/succeed` | POST | `{from}`: the mod of a handed-off session claims the old session's conversation for the new id (§10.9). 404 when there is none. | Gated; rate-limited |
| `/sessions/{sid}/stop` | POST | Queues a stop for what the session is running, delivered by its next inbox poll. The phone and Operator write `stop_commands/` instead (§10.8). | Gated; rate-limited |
| `/sessions/{sid}/telemetry` | POST | The mod's telemetry report (§10.5): context, rate limits, model, effort, title, the phone pick in force, what the session waits for at its terminal and each cache ping, validated field by field. Always 200. | Gated; rate-limited |
| `/sessions/{sid}/commands` | POST | The slash commands the session's agent can run (§10.7), written to `session_commands/<sid>`. 404 for a session with no live record, 400 malformed, 503 when the write fails; the mod retries after the next turn. | Gated; rate-limited |
| `/sessions/{sid}/last_words` | POST | What the session last said, or why its turn died: `{text, failed?, said_at}`. The text goes to `session_last/<sid>`, a line of it to the record's `last_line`; an older `said_at` changes nothing. 404 for a session with no live record. | Gated |
| `/approvals` | POST | The `PermissionRequest` hook's long-poll (§6.1): the hook input as its body; held until decided (200 with the hook's decision JSON) or released (204); 503 while the service stops. At the desk a subagent's request, or a non-interactive session's, gets 204 at once. | Gated; rate-limited |
| `/sessions/{sid}/notify` | POST | A notice from the mod itself, or an agent's closing words in away mode (§8.2): `{message, cwd, format, suggestions, id}`, sent as `notify_human` sends one. `suggestions` that cannot be used are left out and never cost the message. One with an `id` the session has sent before is answered "ok" and not sent again. `format` is `plain` (the default) or `markdown`; anything else is a 400. | Gated; rate-limited |
| `/sessions/{sid}/questions` | POST | An AskUserQuestion held for the mod (§8.2): `{id, question, suggestions, cwd}`; 200 `{reply}` once it ends, 503 to ask again with the same id. A dropped request leaves the question open. | Gated; rate-limited |
| `/sessions/{sid}/questions/withdraw` | POST | The turn that asked was interrupted: ends the question `{id}` and cancels its card. | Gated; rate-limited |
| `/sessions/{sid}/approvals/settled` | POST | The mod's report that a call with a predicted dialog was decided (`source` `tool_run`, allowed, or `tool_refused`): `{tool_use_id, tool, agent_id, input, decision, source}`; releases the matching approval. Always 200. | Gated; rate-limited |
| `/agent_status` | POST | Status ingest from the mod: `{session_id, state, event, cwd?, detail?}`. Upserts the SessionRegistry **before** the away-mode gate (so the roster updates at the desk too), then writes or deletes `conversations/<id>/agent_status/<sender>`, gated on away mode except that `state == "clear"` always deletes. Returns `{"notices": []}` and pops nothing: Claude Code sessions take their notices from the inbox (§6). A `Stop` event closes the session's main-loop approvals (§6.1) before the status write. | Gated; rate-limited |
| `/dashboard` (mount) | GET (StaticFiles, `html=True`) | Serves the Operator cockpit (`dashboard/`). | Gated |

**Auth model.** `/healthz` is the only path exemption; loopback peers (`127.0.0.1`, `::1`) are exempt on every path regardless of bind; a `401 {"error": "unauthorized"}` covers everything else. A non-loopback bind without `SWITCHBOARD_TOKEN` is a hard startup failure (`ConfigError`, fail-closed), so the ungated configuration cannot reach uvicorn.

**Rate limiting.** `/session_start`, `/session_end`, `/sessions/{sid}/seen`, `/sessions/{sid}/stop`, `/sessions/{sid}/telemetry`, `/sessions/{sid}/commands`, `/approvals`, `/sessions/{sid}/approvals/settled`, `/sessions/{sid}/questions`, `/sessions/{sid}/questions/withdraw`, `/sessions/{sid}/notify` and `/agent_status` each get a coarse per-route token bucket (`SWITCHBOARD_ROUTE_RATE_LIMIT`, default 600/min per route) returning `429` when exceeded — separate from the per-conversation tool limiter in §4/§15.3.

---

## 6. Plugin hooks

**Claude Code: the mod.** Since plugin 2.0.0 (2026-10-03) the Claude Code side is a mod: TypeScript function hooks that run inside the Claude Code process (Claude Code 2.1.333 or later). `plugin/hooks/hooks.json` names one module, `plugin/hooks/switchboard.ts`, which holds every hook, every function that takes the engine's `$`, and the `$.state` atoms (held notices, the busy flag, the running turn's id, and whether the 401 warning has been shown; contract in `plugin/types/index.d.ts`). The engine's load-time scan follows `$` and state references only within that module, so the pure logic sits beside it: `client.ts` (base URL, request headers, inbox parsing), `status.ts` (the activity-indicator mapping), `inbox.ts` (poll timing and backoff), `turn-end.ts` (how an away-mode turn ends, and the notice of one that died), `connection.ts` (the MCP connection's state and its notice), `ask.ts` (phone wording and reply parsing), `approval.ts` (the in-flight call record and the terminal-answer report) and `telemetry.ts` (telemetry reports and the transcript title).

| Hook | Job |
|---|---|
| `tool.call` | Adds `cli_session_id` and `cwd` to every `mcp__switchboard__*` call (§3). Posts the tool state to `/agent_status` before the call (`clear` for `ask_human`, `waiting` for `message_and_await_agent`, otherwise `tool:<name>` with a short detail) and `thinking` after it; a call that another plugin's own code raises posts neither unless a main-loop turn runs or the call is in a subagent's loop, since no turn end would follow to clear it. On the main loop, attaches held notices to the tool result as context. Answers `AskUserQuestion` from the phone in away mode (§8.2). For a tool whose dialog the server may hold (not a switchboard tool, AskUserQuestion or ExitPlanMode), records the call (tool, agent, arguments) until it returns and starts a `$.tool.check` query beside it, whose `ask` predicts a dialog; a predicted call that ends without reaching `tool.run` is reported refused (`source` `tool_refused`) to `/sessions/{sid}/approvals/settled` (§6.1). Notes that the main loop's `ExitPlanMode` call is in flight, for the terminal wait below. |
| `turn.start` | Main loop: marks the session busy, records the turn id, posts `thinking`. |
| `turn.complete` | Main loop: posts `clear`, looks for a new title (§10.3), and after a turn that ended with an answer runs the turn-end check, or, away, tells John of one that died (§8.2). |
| `prompt.submit` | A prompt John types while notices are held carries them as context. |
| `session.start` | POSTs `/session_start` (`session_id`, `cwd`, `interactive`: true only for the terminal REPL, `reload`: true for a second start of the id this process already started, kept in the `startedId` state atom), reads a resumed session's title, and starts the inbox poller in an interactive session or one with a surface already attached (a desktop-app session whose mod reloaded). |
| `session.load` | Fires for `/clear`, `/branch`, `/resume` and `/rewind`, which raise no `session.start`. When the swap changed the session id, or was a `/resume` of the session already running, which the engine ends first, POSTs `/sessions/{sid}/seen` (`cwd`, `interactive`, `resumed`: true for `/resume`) without holding the swap up, and sets `startedId` to the id now bound. A post the server does not take is repeated every 2 s, up to 30 tries, until the session ends, a further swap or a handoff's switch; a 401 or a 404 is final. Once the server has answered, reports the title, the commands and whatever it had reported for that id before, the last context included, which the server ignored if it still had the session as ended. A handoff's clear is left to `succeed`, and posted only when that could not link the session. |
| `session.attach` | Starts the inbox poller when a surface attaches (the desktop app's session, which starts non-interactive with no surface). The poller starts at most once per module load. |
| `session.end` | POSTs `/session_end` (`session_id`, `reason`) inside Claude Code's 1.5 s exit bound, so the member goes dormant (§2.2). |
| `session.measure` | Posts the context (`tokens`, `window`) when it moved, and the rate limits when a model request has run since they last went, to `/sessions/{sid}/telemetry` (§10.5). |
| `turn.step` | Marks the rate limits fresh for the next measurement; on the main thread, puts the phone's model and effort pick on the request (§10.8) and posts `model` and `effort` when they change (§10.4). |
| `command.describe` | Records each command's argument hint for the slash-command report (§10.7). |
| `command.run` (`model`, `effort`) | Clears the phone's pick: the desk wins (§10.8). |
| `tool.run` (every tool but the switchboard's own, AskUserQuestion and ExitPlanMode) | Fires only once a call is allowed: a recorded call whose dialog was predicted is reported allowed (`source` `tool_run`) to `/sessions/{sid}/approvals/settled` (§6.1). Both reports are posted from a `$.clock.after(0)` timer, since a No at a dialog interrupts the turn and aborts the `$` calls the `tool.call` hook makes after it. This replaced a `telemetry.log` hook on `tool_decision` records, which the org's security plugin skips from Claude Code 2.1.328. |
| `command.run` (`rename`) | Looks for the new title once `/rename` has run (§10.3). |

**Inbox poll.** Every interactive session, and every desktop-app session once the app attaches as a surface, polls `GET /sessions/{sid}/inbox` every 2 s, backing off to 30 s while the server fails. It is the only route that pops a Claude Code session's notices (§5). Each answer carries the session's queued notices, a pending stop, the global away flag and whether the session holds a live blocking ask. Idle, held notices are submitted as the session's next prompt, which starts a turn with nobody at the terminal, in away mode with the note of §8.2 below them; busy, they ride the next main-loop tool result, a typed prompt or the turn-end prompt; at the desk a draft in the prompt box defers delivery. A stop ends what the session is running (§10.8); one that finds nothing running is dropped. Each poll is also the session's liveness heartbeat (§10.6). Headless `claude -p` runs do not poll.

**Terminal wait.** After each poll the server answered, the mod reads `$.session.info().state` and reports `waiting_for` to the telemetry route (§10.5): the engine's word while `status` is `waiting`, else null, sent when it differs from what the server last accepted, and last in the poll, so that a post that times out holds up neither a delivery nor the next poll. A wait is sent again every 60 s, since the server forgets it when it takes the session for lost, and everything is sent again after a `/seen` or under a new session id. The engine calls a plan's approval `permission prompt`, so while the main loop's `ExitPlanMode` call is in flight that word goes as `plan approval`. Reading at each poll, with no hook on the state's changes, means a dialog that closes at once rarely shows. A state that is absent or cannot be read goes as null and is written to the debug log once per streak.

**Connection watch.** After each poll the server answered, the mod reads how the engine's MCP connection to `switchboard` stands (`$.state.get({ plugin: 'engine', key: 'servers' })`). The engine retries a dropped server for about 15 s and then leaves it `failed`; one call dials it again, so the mod calls `lookup_conversation_ids` with no filter, which the server refuses without doing anything (the engine keeps a mod's own calls from its hooks, so this one carries no session id, and the server passes it over when it looks for sessions whose mod did not load, §3). The poll does not wait for it, one runs at a time, and the next comes 30 s after its end at the earliest. It works at the desk and away, takes no held notices and posts no status. §8.2 says what a turn end does without the connection.

**Bounded and fail-open.** Every server call carries a `timeoutMs`, which cancels it: 1.5 s (`FETCH_TIMEOUT_MS`), 15 s for a notice and 590 s for a held question. Status and telemetry posts are fire-and-forget, and a down server never breaks a session. A 401 (a WSL session with a missing or wrong `SWITCHBOARD_TOKEN`) is written to the transcript once per session. A mod that fails to load shows as every switchboard tool call failing with `cli_session_id required` (§3), and John is told of it at most once an hour.

**What the engine rules out.** The work org's security plugin (`cc-plugin-sec-default`) bypasses a user mod's `classic.*` hooks and logs a user mod's `tool.check` verdict as bypassed (`tool.check` hooks ran on 2.1.296, but the mod does not use them), so the mod uses neither; it does run a plugin's command hooks (§6.1). The turn-end check runs after `turn.complete` instead of blocking a Stop (§8.2). Session start comes from `session.start`, which carries no `source`; `/clear`, `/branch` and `/resume` raise no `session.start`, so the mod reports the new id from `session.load`. The switchboard tools are pre-approved by the plugin's first `PermissionRequest` entry (§6.1), not by a mod `tool.check` hook. `$.fs.read` refuses a file over 4 MiB, which ends a session's title search (§10.3).

**Sessions load the mod from the working tree.** The plugin's marketplace is a `directory` source at this repo, so each new session reads `plugin/hooks/hooks.json` and the mod straight from disk, committed or not, and a version bump gates nothing; a running session keeps the module it loaded. WSL is a separate install, a clone at `~/work/switchboard`, which picks up a change only after a `git pull --ff-only` there.

The plugin lives in `plugin/`, the marketplace's `./plugin` source, with no `version` in its manifest, so each commit is a new version. Terminal sessions read it live from the working tree; the Claude for Windows desktop app passes Claude Code the copy under `installed_plugins.json`'s `installPath`, refreshed by `scripts/deploy-mod.ps1` (`claude plugin update`, then a byte comparison with `plugin/`).

### 6.1 Approval prompts

`plugin/hooks/hooks.json` splits the plugin's `PermissionRequest` hooks by matcher on the tool name. A switchboard tool's dialog (`^mcp__switchboard__`) is answered by an inline command that prints an allow at once (`timeout: 10`), so it never reaches the server and raises no approval; this covers the main loop's calls and subagents'. The engine's matcher reads the real tool name; a grep of the hook input would also match a `tool_name` key inside another tool's arguments. Every other dialog (`^(?!mcp__switchboard__)`, Claude Code's "Do you want to proceed?") runs `plugin/scripts/permission-request.sh`, with `timeout: 86400`. The script POSTs the hook input to `/approvals` and holds the connection; it prints a 200's body as the hook's decision, prints nothing on any other answer, and always exits 0. On 503 or no connection it resends, and its 10-minute give-up window counts from the start of a failure streak rather than from the hook's start, so a 503 that ends a request the server held for at least 30 s (the service restarted) starts a fresh window.

In away mode the server holds every request. At the desk it holds only a main-loop request (no `agent_id`) from a session whose record is not known to be non-interactive: the mod's session start reports `interactive` (true only for the terminal REPL), stored on the record, and unknown is held. Every other request gets 204 at once: a subagent's, because a background subagent's dialog is drawn only after the hook returns and the hook input cannot tell it from a foreground one, and a `-p`, SDK, desktop or VS Code session's (a `-p` run has no dialog; desktop is unprobed). While in away mode a `-p` run holds until John answers its card. Turning away mode off releases every open approval the desk would not hold (reason `desk_release`), so its dialog draws or a headless run refuses.

The server (`server/approvals.py`) opens an approval per held hook and marks the session's record `awaiting_approval` (with `approval_since`), which the phone and Operator show as "needs approval" and `/stats` reports as `needs_you` reason `approval`. In away mode the approval gets a question card in the session's conversation (titled `Approve <tool>?`, suggestions Allow and Deny, a `pending_questions` record flagged `approval: true`; a Write or Edit card also carries the file path as a Markdown code span, `Path: ...`, in its body, while the first line stays plain for the push notification). Cards follow away mode: posted when it turns on, withdrawn when it turns off, each post with a fresh card id. A reply of allow, yes, y, approve, approved, ok or okay allows; deny, no or n denies with "John denied this from his phone."; anything else denies with John's words as the reason the model reads. A deny never interrupts the turn.

The dialog draws at once and races the hook, so the first answer wins. A terminal selection does not stop the hook, so the mod reports it (§6) and the server releases the hook with 204, logging `approval_settled_at_terminal` (`exact=True` for an input-digest match, `exact=False` for the fallback match) before `approval_closed`. The mod cannot tell who decided a call, so a phone answer is reported too, after its approval closed: a report matching an approval that closed in the last 10 s (same session, agent, tool and input) is logged `approval_settle_after_close` and dropped. Any other report that matches no open approval is remembered for 10 s, and an approval that then opens for the same session, agent, tool and input closes at once (`terminal_before_hook`), so the hook gets 204 (the script reaches the server about 0.5 s after the dialog opens; a live check on 2.1.328 measured 1.1 s). An approval also closes on the hook's disconnect (Esc, its timeout, the session exiting) and on the session's end, and a main-loop approval also closes when its turn ends, a backstop for a lost report that runs before the turn-end status write; a subagent's approval is not closed by a turn end. A service stop answers 503 (whenever the stop flag is up, even when uvicorn's shutdown has already dropped the connection) and leaves the card for hydration, which cancels every `approval: true` record at startup; the script's resend opens a fresh approval and card. Card ids carry the `apr-` prefix and the registry recognises any such request id as its own, so an answer re-delivered after a restart is a benign replay (no "reply withdrawn" notice). AskUserQuestion and ExitPlanMode dialogs are answered 204 at once, and their terminal answers are ignored quietly. `.gitattributes` pins `*.sh` to LF: a CRLF checkout under Linux bash would make every dialog's hook a parse error, and exit 2 from a `PermissionRequest` hook blocks the call.

---

## 7. The conversation wait queue (FIFO)

Each conversation carries exactly one wake structure, `wait_queue: collections.deque` (`Conversation.wait_queue` in `server/registry.py`). The sole entry-construction site is `message_and_await_agent`'s enqueue in `server/gateway/handlers.py`.

**Entry shape.** Each `wait_queue` entry is a plain dict:

| field | type | meaning |
|---|---|---|
| `member` | `ConversationMember` (live reference, not a copy) | the waiter; combine's in-place member migration depends on this being a reference |
| `future` | `asyncio.Future[str]` | resolved by whichever mechanism wakes the entry |
| `waiting_kind` | `str`, always `"msg_and_await"` | see below |
| `block_position` | `float` (`time.monotonic()`, set once at enqueue) | write-only — nothing in `server/` ever reads it |

Ordering is the deque's own insertion order (`append` at the tail, `popleft` from the head), not `block_position` — despite the field's presence, "FIFO" here means queue order, not sorted-by-timestamp.

**`waiting_kind` has exactly one value the code ever writes: `"msg_and_await"`.** `"enter"` is never a `waiting_kind` — no entry is ever constructed with it. It is the *other* mode `_compose_wake_payload` (below) accepts, passed as a direct literal on two synchronous callers that never touch the queue at all: `join_conversation`'s history delivery on a ref-join (in `handlers.py`) and `_wake_convened`'s pre-built envelope for a session pulled in by convene (in `conversation_ops.py`). Seeing only `"msg_and_await"` in a live entry does not mean `"enter"` is dead — it is simply never queued.

**`_wake_one_from(conversation, exclude_cli_session_id=None) -> bool`** (in `conversation_ops.py`) scans the queue from the head for the first live, non-excluded entry: dead entries (future already resolved by timeout or cancellation) are discarded along the way, and an entry belonging to `exclude_cli_session_id` is skipped but left in its original queue position rather than dropped. The first eligible entry gets its wake payload composed, its future resolved, and its member's `last_seen_seq` advanced to the current message count; the call returns `True`. Against an empty queue, or one holding only dead/excluded entries, it returns `False` and does nothing — this no-op is what park-when-alone (below) depends on.

**`_compose_wake_payload(conversation, member, kind) -> str`** (in `conversation_ops.py`) slices `conversation.messages[member.last_seen_seq:]` and formats one line per message — a parting as `"[<sender> left] <text>"`, a system message as `"[system] <text>"`, everything else as `"<sender>: <text>"` — joined with newlines; an empty slice composes to `""`. It never advances `last_seen_seq` itself. The mode governs only which messages survive the slice: `"enter"` (anything other than `"msg_and_await"`) keeps the full unseen history; `"msg_and_await"` keeps the same slice with entries whose `sender` matches the waking member's own `sender` filtered out, so nobody is woken by an echo of their own words.

**Ordering: a caller's self-supersession runs before the wake.** Inside `message_and_await_agent`, before `_wake_one_from` is called at all, the caller first scans `wait_queue` for its own still-live entry from an earlier, un-woken call in the same conversation, removes it, and resolves it with `SUPERSEDED_SENTINEL` (in `handlers.py`). Only then does it call `_wake_one_from(conv)` with no exclusion — the supersession loop has already cleared anything an exclusion would protect. Reversed, the wake would resolve the caller's own stale entry with the caller's own fresh message, and nothing downstream would catch the mistake. Because `SUPERSEDED_SENTINEL` carries no delta, `last_seen_seq` is deliberately left unadvanced on a supersession, so the owed history rolls forward onto the new wait rather than being lost. `post_agent_message` never enqueues, so it has nothing of its own for that same wake to disturb — but it still passes `exclude_cli_session_id` to the `_wake_one_from` call it triggers, to shield a wait its own session may already be parked on from an earlier `message_and_await_agent` call.

**`post_agent_message`'s wake-without-blocking** (in `handlers.py`): it appends its message, calls `_wake_one_from(conv, exclude_cli_session_id=cli_session_id)` to wake the FIFO-oldest waiter while shielding any wait its own session already holds, then composes its own unseen delta via `_compose_wake_payload(conv, caller_member, "msg_and_await")` and advances its own `last_seen_seq` — all without ever creating a future or touching the queue. A poster both delivers and collects in the same call.

**Park-when-alone.** A sole-alive speaker's `message_and_await_agent` call still runs `_wake_one_from` against an empty queue; that returns `False` and does nothing, so the caller simply enqueues itself and blocks — there is no separate "am I alone" check and no auto-leave. It parks until a peer's `message_and_await_agent` or `post_agent_message` wakes it, its own timeout fires, or John convenes the conversation from Operator. §2.1 and §4 both point back to this as the mechanism behind "a sole-alive member no longer ends the conversation on its own."

**Convene wakes.** `_wake_convened` (in `conversation_ops.py`), run at the end of a convene (flow: §2.5), handles each moved session by whatever it is actually blocked in right now:
- Blocked in `message_and_await_agent` — every conversation's `wait_queue` is scanned for the session's entry, which is removed and resolved with a pre-built `{"status": "convened", ...}` envelope (not a `_compose_wake_payload` string), and its member's `last_seen_seq` is advanced.
- Blocked in `ask_human` — a convene notice is appended to the pending's `notices`, which `Registry.resolve` later prepends to John's eventual reply text.
- Idle — a session notice is queued, which the mod's inbox poll delivers as the session's next prompt within about 2 s (§6).

**Sentinels vs. envelopes.** The raw strings documented in this section — `SUPERSEDED_SENTINEL` and the `"__CONVERSATION_ENDED__\n(<cause>)"` family — are the internal wake-payload vocabulary: what actually gets set as a future's result when a wait or a pending is torn down. No agent ever observes them raw. `_terminal_envelope` (in `server/gateway/handlers.py`) translates each one into the `status`/`cause` envelope §4 documents, at the single MCP boundary rather than at each resolution site — deliberately, per its own docstring: translating there keeps every internal consumer (wait-queue drains, logs, tests of internals) on the stable string protocol instead of scattering the translation across every place a sentinel gets produced.

**Force-end drain.** `handle_force_end` (in `dispatch.py`) resolves every remaining `wait_queue` entry with `"__CONVERSATION_ENDED__\n(force-ended)"`, and — a separate step from draining the queue — terminally resolves every still-open `ask_human` pending in the conversation with the same literal, via `terminate_pending`. The whole handler is idempotent: a no-op if the conversation is already Ended.

**Session-end resolution.** `handle_session_end` (in `cli_session_end.py`) wakes every waiter on the conversation, not only the ending session's, each with its own full unseen delta — the dormancy system message rides along inside that delta rather than replacing it, except as a fallback when a waiter's delta would otherwise be empty. It then separately terminates only the ending session's own `ask_human` pendings: a live one is cancelled outright; a parked (future-less) one is left alone unless the session end is permanent (`clear` or `compact`), in which case it too is terminated.

**Combine migrates waiters instead of waking them.** A migrating member's `wait_queue` entry moves directly into the target conversation's queue — the live `member`/`future` references stay valid across the move — while only entries belonging to permanently-lost members left behind in the source are drained, with `"__CONVERSATION_ENDED__\n(merged into target)"`. Every open `ask_human` pending still in the source is separately terminated with its own sentinel naming the target conversation, mirroring force-end's two-structure treatment. Once the whole migration completes, combine wakes exactly one waiter in the target so a blocked agent there notices the merge.

**Parked future-less pendings, and the two things "parked" means.** This doc uses "parked" for two different mechanisms; they should not be conflated. A **parked wait** is a live `wait_queue` entry with nobody to wake it — it still holds a real `asyncio.Future` tied to the running event loop, and `wait_queue` is explicitly not rehydrated on restart, so a parked wait does not survive one. A **parked `PendingRequest`** (the `ask_human` side) is a different, sibling structure: `PendingRequest.future: asyncio.Future | None`, where `None` means parked, registered via `Registry.add_parked` with the same supersede semantics as a live pending but no coroutine awaiting it. Parked pendings are rebuilt from Firebase's `pending_questions` records on startup (`server/hydration.py`) — unlike a parked wait, a parked pending survives a service restart. A live pending also becomes parked in place when the session sweep judges its polling session lost (§10.6): `park_pending` (`server/gateway/pending_lifecycle.py`) swaps it through `Registry.park_live` and resolves its future with `PARKED_SENTINEL`, writing nothing to Firebase. John's eventual answer resolves one through `finish_parked_resolve`, which deletes the Firebase record and queues a session notice rather than setting a future result. A periodic sweep expires parked pendings older than `SWITCHBOARD_SESSION_RETENTION_HOURS` (default 72h — the same horizon session records use).

A **background pending** is the third variety and the only one created future-less while its session is alive: `ask_human(background=true)` registers it via `Registry.add_background` into the separate `_background_pending` slot (§2, §4). It shares the parked shape (`future is None`, rebuilt from `pending_questions` on restart, swept at the same 72h horizon, drained by the away-exit bulk drain) but differs in two ways: hydration routes it by the record's `background` flag, where **absence of the flag means blocking** — so pre-existing records rebuild exactly as before — and its answer is delivered by `deliver_background_answer` through the inbound ladder (§2) instead of `finish_parked_resolve`, which lets the answer resolve a live blocking ask or wake a wait rather than only queueing a notice.

---

## 8. Away mode

Single global flag at `registry.global_away_mode: bool`, mirrored at `/global_settings/away_mode`. Five things mutate it:

- The `set_away_mode(bool)` MCP tool (§4).
- Phone- or Operator-written `away_mode_commands/<push_id>/` records — `{"type": "enter_global", ...}` or `{"type": "exit_global", ...}` — consumed by `dispatch_away_mode_commands`; a stale entry older than the command TTL is dropped loudly rather than applied.
- Spawn dispatch auto-enabling away mode when launching an agent from the phone (§9).
- `POST /away-mode` — turns the flag on only; there is no off path through this route (a missing `active` body field defaults true, and a falsy value is simply a no-op).
- The Firebase RTDB listener on `/global_settings/away_mode` itself: it applies the persisted value on startup and applies any subsequent change to that same value straight into the in-memory cache via `Registry.update_global_away_cache` (`server/registry.py`) — the path through which the flag can change without going through any of the other four calls above.

### 8.1 At-desk redirect

When the flag is `False`:

- **`ask_human`** short-circuits before registering a pending: it writes the question to Firebase as a `notify`-type message (so it still surfaces on the phone as a passive notification) and returns `"ERROR: John is at his desk. Ask this question via the terminal."` — even a Firebase write failure still returns this sentinel. A second check re-applies after the pending is registered, in case away mode flips off mid-write: it withdraws the pending and returns the same string.
- **`notify_human`** is *not* gated the way `ask_human` is — the write is unconditional either way; only the return string differs. At-desk it returns `"ERROR: John is at his desk (notification delivered to phone anyway)."`; with away mode on, `"ok"`. This is routing guidance for the agent, not a delivery failure — the notification reaches the phone regardless of the flag.
- **`send_document_human`** always delivers regardless of the flag — away mode plays no part in it at all (§4 covers its other, unrelated failure modes).
- **`message_and_await_agent`, `post_agent_message`, `combine_conversations`, `lookup_conversation_ids`** are agent↔agent surfaces that read the flag nowhere — unaffected by away-mode state in either direction. **`join_conversation`** and **`leave_conversation`** are the exception: both can reach `apply_fallback` (§2.3) — join on its ref-less stale-binding self-heal, leave always — whose outcome (rebind-to-home vs. unbind) depends on `global_away_mode`.

**At-desk FCM gate** (2026-07-27, the change that suppresses most notifications when away mode is off). Independent of the per-tool behavior above, `FirebaseBackend.write_conversation_message` applies a second, message-type-level gate: when away mode is off, only messages of type `question`, `notify`, or `document` still push an FCM notification to the phone; every other non-`human` type — in practice `agent_msg`, `system`, `parting` — has its push suppressed. `human` messages never push in any mode. The gate holds back the FCM push and, since 2026-12-30, the unread-count bump: a message it holds back marks nothing, since John reads it at his terminal and only opening the conversation on the phone or leaving away mode clears a mark. The RTDB message write, `last_activity_at`/`preview`, and the question auto-unhide happen unconditionally. This is what keeps ordinary agent-to-agent collab chatter from buzzing the phone while John is at his desk, without hiding any of it from history.

### 8.2 Turn-end gating

**Claude Code.** The mod runs the check after a main-loop `turn.complete` that ended with an answer; a turn interrupted during generation, refused or failed gets none. No or Esc at a permission dialog ends the turn with an answer (probed 2026-10-13), so it gets the check. It reads the session's inbox (§6), adds any notices to the held list, and then:

- **Away, with no live question,** `turnEndPlan` (`plugin/hooks/turn-end.ts`) decides, the first that holds:
  1. Held notices go in as the agent's next prompt, with `AWAY_NOTE` below them.
  2. A run that does not poll (`claude -p`) ends silently: no message of John's could reach it.
  3. A turn whose prompt carried the note (the `told` atom) ends with its closing words on John's phone, as markdown over HTTP, or silently when they say only "nothing new". This holds while subagents work, since the words may be the answer to his message.
  4. A session with a running subagent (`$.agent.list()`) ends silently: the subagent's report wakes it. Not so when words of John's reached the agent during the turn (a message on a tool result, one that overtook a question, an answered question, a late answer), since he may be waiting for a reply to them.
  5. Otherwise the agent is owed the note. The inbox poller submits it as the agent's next prompt at the first poll at least 1 s after the turn's end that finds the session idle and its MCP connection up. A turn that starts meanwhile cancels it, and is judged at its own end.
- **The note** says that John is away and sees nothing of the terminal, to call `ask_human` for a decision, and otherwise to write him a short message that stands on its own, with a last line `Reply buttons: A | B` when it proposes a step he can accept as it stands, or only "nothing new" if he asked nothing and knows it all. An agent with nothing to ask so costs one more model request, and the answer to a message of John's that started the turn costs none.
- **Why the poller gives it:** a prompt submitted at the turn's end queues behind a background report that came in during the turn. The report's turn then ended without the note and brought another, three in all (probed 2026-12-28, 3 runs of 3).
- **`told` holds for one turn.** It is read from the turn's own text at `turn.start`, where the engine hands over a plugin's prompt in a wrapping of its own. A question left open, or away mode turned off, between the note and the turn's end so sends nothing, then or later.
- **The line of replies** comes off the closing words, and the replies go with the notice as `suggestions` (`offeredReplies`): four at most, none over 64 characters. When one has to be dropped the line stays in the text as well, and a line that says there are none comes off and offers nothing. The last words on the board (§5) lose the line too, in a turn that carried the note only.
- **Closing words** are sent again every 2 s while the service is away (30 tries), and not once it has taken and refused them (a rate limit). They carry an id, and the route answers "ok" without sending to one it has taken before, since a try that timed out may have arrived.
- **Otherwise** (at the desk, or away with a live question), the turn ends quietly and held notices are delivered as on an idle poll.
- **Server unreachable:** a turn that was told still sends its closing words, by the retries above. Any other is owed the note if away mode was last seen on, and the next answered poll settles it.
- **No MCP connection:** an agent whose switchboard server is not `connected` (§6) stays owed the note, since it could not ask. Each idle poll looks again, and gives it once the server is connected. If it is still not connected 60 s after the turn end, John gets one notice over HTTP (`mcpDownNotice`, with the reason in plain words), and his reply starts the next turn. There is one notice per outage, and being connected again ends the outage; a later turn end in an outage John was told of keeps its check until then. No notice goes out while a redial is running, and one the server did not take is tried again after 30 s. A new turn, a `/clear`, a stop, an open question and away mode off cancel what is owed. A state that cannot be read, or a host that lists no servers, counts as connected; a list without `switchboard` does not. Design: `superpowers/specs/2026-12-26-mcp-connection-watch-design.md`.

**A turn that died.** A main-loop turn that ends with `error` or `refusal` gets no check. While John is away it sends him `failureText`: that the session stopped, why (the refusal's explanation, or the transcript's newest row, where the engine writes an API error as the agent's words), and that what he had just written may not have been acted on. He is told once in a row of failures; a turn that works, or words of his (a phone message, a typed prompt, a late answer to a backgrounded question), end the row. A turn he aborted tells nobody.

Until 2026-12-28 every away-mode turn had to end on a blocking `ask_human`: the mod submitted a redirect, and after two of them in a row sent John a notice and stopped. That rule dated from when an idle session could not be reached. Design of the change: `superpowers/specs/2026-12-28-away-turn-end-design.md`.

Blocking the stop itself is not available: the org's security plugin bypasses a mod's `classic.*` hooks, Stop included (§6), so the mod hands the agent its next turn instead.

**The `pending_ask` gate.** Claude Code moves any MCP call still running at ~120s to a background task and hands the turn back, so a turn can legitimately end while its blocking `ask_human` is still awaiting John: the answer later arrives as the background task's result and re-invokes the agent. Before the gate existed, the turn-end block demanded a re-ask every cycle and each re-ask superseded the live question (the 2026-08-05 ask-loop incident: a fresh phone card every ~133 s, indefinitely). The inbox answer therefore reports `pending_ask`, true when the caller's session holds a live blocking pending (`Registry.live_blocking_pending`; an agent's own parked ask and background asks are deliberately excluded, since neither has a live client-side call to deliver an answer through) or, in the conversation it is bound to, a parked question of the AskUserQuestion bridge (`parked_question` in `server/held_questions.py`; the bridge told the agent to wait for a message and not to ask again), and the check lets the turn end on it: the live question **is** the turn's handback. A message from John closes the bridge's question, parked or not (§2), so the check is on again for what he asks next. A respond round that waits on John's press sets `pending_ask` as well, with `round_waits` beside it (PR bridge): the turn ends quietly, unless John is due an answer, because the turn was told or words of his reached the agent in it. Live-probed 2026-08-05: a backgrounded MCP call survives 10+ minutes idle and its settled result re-invokes the agent within seconds. (The VSCode-extension harness does not auto-background MCP calls; its blocking asks pin the turn open as originally designed.)

**AskUserQuestion in away mode.** The mod answers the built-in `AskUserQuestion` tool from the phone instead of denying it. Each question (one to four) goes to John as a held request (`POST /sessions/{sid}/questions`, one after another, with the option labels as `suggestions` and a multi-select question asking for a comma-separated pick), and his replies return as the tool's answers. At the desk, or when away mode cannot be read, the dialog runs in the terminal. A terminal sentinel or a failed call denies the tool with its reason. The question belongs to the server (`server/held_questions.py` runs `ask_human` in its own task), so the mod sends the same request again after 590 s, a 503 or a dropped connection, and a question parked by a restart is found again by its derived request id, with no second card. The bridge gives up 19 minutes after the hook began, since the engine ends a hook after 20 minutes of `$` calls, or when the hook's own time runs low while the server stays away; it then denies with the answers so far and the questions not yet asked, and John's answer reaches the model as a notice. The question stays the session's live ask meanwhile, also once a restart has parked it, so the turn ends quietly. If it ends without an answer while no request waits (a timeout, a newer question of the session, a combine, an error), the session gets a notice that says so and why; a withdrawal, the session's end and John's force-end stay quiet. An interrupted turn withdraws the question.

### 8.3 Bulk-respond on exit

Turning away mode off while `ask_human` pendings are open triggers a bulk-respond decision, reached two ways:

- **From the phone**, flipping away off surfaces a modal with three options whose actual semantics differ from a plain "respond / cancel / ignore" reading: **"Send to all"** (`send_default`) resolves every pending with a shared response text and commits the flip; **"Close them"** (`skip`; labelled "Skip" until 2026-12-30, when it left every pending untouched) resolves every pending with the tool's fixed text below and commits the flip; **"Cancel"** dismisses the modal client-side without writing any command at all (§10) — the flag is never flipped, so there is nothing to restore, and no pending is touched. No option cancels a pending question outright.
- **From the `set_away_mode(false)` MCP tool**, there is no modal at all: turning away mode off through the tool always performs a `send_default` drain with the fixed text "John is back at his desk; your question was not answered remotely. Re-ask in the terminal.", and reports how many pendings it resolved (§4).

Once either route has committed and the flag is persisted, `clear_unread_after_exit` sets every conversation's `unread_count` to 0 in the background (`FirebaseBackend.clear_unread_counts`, one update); a failure is logged as `unread_sweep_failed` and does not undo the exit. A refused exit sweeps nothing.

Both routes funnel through `server/gateway/bulk_respond.py:_apply_bulk_respond_decision`, which enforces: a missing decision with pendings still open is treated as `cancel` (logged loudly, not silently); `send_default` with blank response text is likewise treated as `cancel`; and an unrecognized decision value logs and does not commit. Upstream of that function, `dispatch_away_mode_commands` maps a legacy payload carrying only `default_text` (no `decision`) onto `decision="send_default"` before the call, so older app builds without the `decision` field still get the drain. Each resolved pending is settled through `registry.resolve`, gets a `"human"`-type message from sender `"John"` spliced under its original question, and — if it was a parked (future-less) pending rather than a live one — additionally runs the parked-resolution bookkeeping (§7) that queues a session notice instead of setting a future result. The operation is scoped to every pending across the whole server, not just the conversation being toggled.

---

## 9. Spawn

Spawn launches a fresh `claude` process on either the Windows or WSL surface via the `SwitchboardSpawn` scheduled task. `fresh` and `resume_session` are single-agent; `resume` and `combine_resume` open one tab per resumable member. Multi-agent conversations compose via spawn-into-existing (`target_conversation_id`) or via `join_conversation` (§4) — see §16 for what preceded it.

### 9.1 Spawn types

- **`fresh`** — phone writes `spawn_commands/<id>/{type:"fresh", surface, project, agent?, prompt?, target_conversation_id?, model?, effort?}` (`agent` is `"claude"`, the default and the only accepted value; `model` / `effort` are the optional picker values; §9.7 covers validation). Server (`server/spawn.py:SpawnHandler.handle_fresh`) validates the project path, checks WSL availability when targeted, validates `model` / `effort` against the catalog **before any side effect** (§9.7), requires an interactive desktop session (`quser`; rejects with `"Cannot spawn: no one is logged in to the desktop. Sign in (locally or via RDP) and try again."`, degrading open if `quser` itself fails to launch), mints (or resolves) the conversation, pre-binds the new `cli_session_id`, writes a spawn-pending JSON file for the launcher, and triggers `schtasks /run /tn SwitchboardSpawn`.
- **`resume`** — phone writes `spawn_commands/<id>/{type:"resume", source_conversation_id, prompt?}`. Eligibility is per member, not all-or-nothing: any member that is dormant (not alive) and not `session_lost_permanently` qualifies, and the resume proceeds if at least one member qualifies (there is no `cli_session_id`-null test). Server mints a new conversation with `continued_from = source.id`, pre-binds each resumable member's `cli_session_id` to the new conv (clearing dormancy fields and resetting `last_seen_seq` to 0), ends the source only if it becomes empty of active members — not merely "all-dormant"; a `session_lost_permanently` member left behind keeps the source Active — and writes a multi-agent spawn-pending file. A launcher failure rolls the moved members back to dormant-and-unbound.
- **`resume_session`** — the session-board resume flow (long-press a session row, not a conversation row; §12.8). Handled by `handle_resume_session` (`server/spawn.py`), which optimistically adds the member before launch and reverts it (`session_end_reason = "launch-failed"`) if the launcher fails to start.
- **`combine_resume`** — server-internal type, never sent by the phone. Issued per dormant member as part of `combine_conversations`; the dormant member is auto-resumed into the target conversation, and the launcher fires once for the whole batch.

Three of the four types — `fresh`, `resume`, and `resume_session` — set `global_away_mode = True` if it is currently `False` and mirror to Firebase before dispatching (§9.4). `combine_resume` does not touch the flag: it is issued from inside `combine_conversations`, an agent-driven tool call, not a phone-initiated spawn. (Convene's own relaunch path, `launch_resume_agent`, is likewise explicitly away-mode-free — "convene never does" per its own docstring.)

### 9.2 Surfaces

- **Windows**: `project_path = config.windows_spawn_root / project` (e.g., `C:\Work\Switchboard`), with a containment check that the resolved path stays under the configured root. Launcher opens `wt new-tab -- powershell.exe -EncodedCommand <b64>` running `Set-Location <path>; claude '<prompt>' --session-id <uuid> --dangerously-skip-permissions` (or `--resume <uuid>` for resume), with a trailing `--model '<m>'` and `--effort '<e>'` when the pending entry carries them (§9.7).
- **WSL**: `project_path = <wsl_home>/<wsl_spawn_root_segment>/<project>` (e.g., `/home/john/work/Switchboard`). The launcher writes the prompt to a one-shot file (`logs/spawn-prompt-<uuid>.txt`, deleted after read) and opens `wt new-tab -- wsl.exe -e bash -l <static-script> '<path>' <session-flag> <session-id> <prompt-file>`, where the static script is `scripts/spawn-claude-wsl.sh`, a versioned static script rather than an inline `bash -lc` command, because `wt` does not preserve outer double-quoting when forwarding long quoted args. The WSL home is resolved once at server startup — `SWITCHBOARD_WSL_HOME` short-circuits the probe if set (the Session-0/NSSM case), otherwise `wsl.exe -e bash -lc 'echo $HOME'` — and cached on the frozen `Config` (`config.wsl_home_resolved`), not on the Registry. If WSL is unavailable, a WSL-targeted spawn is rejected with a log-only admin notice ("WSL spawn requested but WSL is not available on this host."); nothing is sent to the phone on this path.

The two surfaces use **independent working trees**. A "Switchboard" project on Windows lives at `C:\Work\Switchboard`; the WSL clone (if any) lives at `/home/john/work/Switchboard` — a separate filesystem, not the drvfs view of the Windows path.

### 9.3 Launcher script

`scripts/spawn-launcher.ps1` reads the spawn-pending JSON, iterates `$params.agents`, and branches on `$agent.surface` (windows/wsl) to pick the launch shell and command form, and on `$params.type` to pick the session flag: `--resume` for `resume`, `combine_resume`, **and** `resume_session`; `--session-id` for `fresh` only. The atomic-rename claim pattern (`spawn-pending-*.json` → `spawn-claimed-*.json`) prevents double-launch when multiple `schtasks /run` invocations land. A legacy no-`agents` fallback branch still exists in the script but is not exercised by any current spawn command.

### 9.4 Auto-away on spawn

Rationale for §9.1's flag-flipping behavior, not a separate mechanism: spawn-from-phone strongly implies the developer is away, so requiring an explicit toggle per spawn would just be friction. §9.1 owns the exact mechanics — three of the four spawn types flip `global_away_mode` to `True` and mirror to Firebase before dispatching; `combine_resume` does not. Whenever the flip happens, the phone surfaces a confirmation toast.

### 9.5 Member-add-on-first-call

A spawned agent's `cli_session_id` is pre-bound in `_session_to_conversation_id` before launch. On the first switchboard MCP call, the agent's `_add_member` (via the hook-injected session_id resolving into the pre-bound conv) creates the member entry. The agent picks its own `sender` per the prompt template's guidance. A home-conversation pointer (§2.3) is also set and persisted to Firebase at spawn time, so a later away-mode session-fallback rebind knows where to return the session.

### 9.6 Session-file aging (not implemented)

Claude Code prunes its own session transcript files — `~/.claude/projects/<dir-hash>/<session_id>.jsonl` — after `cleanupPeriodDays` (default 30 days). That pruning is external to this repo and is not modeled anywhere in Switchboard: there is no `cleanupPeriodDays` arithmetic, no per-member "nearing expiry" warning, and no age-based resume-disablement in `android/`, `server/`, `dashboard/`, or `watchtower/`. Resume eligibility is registry-terminal-state based only (§2.2), with no time component. The server does run its own, unrelated time-based sweeps — `session_lost_after_seconds`, `session_retention_hours`, `conversation_retention_hours`, `admin_notification_retention_hours` (§14) — but a resumable member can still become non-resumable once the underlying Claude Code session file is pruned this way, and Switchboard has no visibility into or warning for it.

### 9.7 Model and effort selection

`server/spawn_catalog.py` is the single source of truth for both the pick lists the dialogs render and the allowlist the server validates against, so display and validation cannot drift apart.

- **Catalog construction.** Claude Code's list is a curated constant (`fable`, `opus`, `sonnet`, `haiku` in display order; each carries the effort tiers `low, medium, high, xhigh, max`; `haiku` gained them 2026-12-22, once haiku 5.5 was seen to honor `--effort`), built at startup without a probe. The result is published to `spawn_options/` (§10) and kept on `Registry.spawn_catalog`.
- **Dispatch validation.** `handle_fresh` validates the pair before **any** side effect — before the `quser` gate, the away-mode flip, the conversation mint, and the pending-file write. Rejection is a `send_text` to the phone naming the bad value and the valid options, plus an audit entry, and no tab opens. This is mandatory rather than defensive: Claude Code silently warn-ignores an invalid `--effort` and runs at its default, and its invalid-model errors die inside the spawned `wt` tab where the phone never sees them. A fresh spawn whose `agent` is not `"claude"`, and a resume, combine-resume or convene-resume of a record whose `cli` names another CLI, are rejected the same way, before away mode is touched (convene lists it as skipped).
- **Recording and resume re-pass.** A pick is recorded via `SessionRegistry.record_spawn_choice` onto `SessionRecord.spawn_model` / `spawn_effort` (§10) only when at least one of the two was chosen; a default-everything spawn records nothing and resumes exactly as before. All three resume builders re-pass the recorded pair: `handle_resume` per member, `launch_resume_agent` (which `handle_resume_session` delegates to, so the board-resume path is covered by the same code), and `_spawn_pending_for_combine_resume` in `server/conversation_ops.py`. Re-passing is required because `claude --resume` preserves the model but resets effort to the settings default. Re-validation at resume is **fail-soft**: a recorded value that no longer validates is dropped, a notice is logged and sent to the phone, and the launch proceeds with CLI defaults, because a retired model must never make a session unresumable. Those phone notices are themselves wrapped so a failing `send_text` cannot defeat the fail-soft guarantee it exists to report.
- **Launcher threading.** Pending-file agent entries carry optional `model` / `effort` (absent when unset). The Windows branch appends `--model '<m>'` / `--effort '<e>'` to the command string; the WSL branch passes them as positional args 5 and 6 using the literal sentinel `-` for unset, never an empty string, because empty tokens do not survive `wt`'s tokenization. Mixed versions degrade both ways: an old pending file yields the sentinel and no flags, and a new pending file hit by an old launcher has its extra fields ignored.
- **Clients.** Both fresh-spawn dialogs render Model and Effort from the published node, defaulting to `Default (CLI)` (no flag). A model with no tiers disables Effort. A missing catalog degrades to `Default (CLI)` only, so spawn never blocks on the catalog. Derivation lives in pure, unit-tested helpers on both clients: `SpawnOptionsPolicy` (Android, shared module) and `modelOptionsFor` / `effortOptionsFor` in `dashboard/derive.js`.

---

## 10. Firebase schema

```text
conversations/<conversation_id>/
  meta/
    title                       (str)
    title_source                "default" | "session" | "agent" | "explicit" | absent   # provenance guard for the session-title sync (§10.3); absent = pre-title_source record, inferred at sync time
    agent_title                 (str) | absent   # the last title an agent gave, kept while the session's is shown (§10.3)
    state                       "active" | "ended"
    continued_from              (conversation_id | null)
    origin                      "join" | "spawn" | "resume" | "convene" | "fallback" | absent   # gates the ref-less-join candidate rule (§2.4); absent = pre-origin record, never a candidate
    created_at                  (epoch seconds, float)
    last_activity_at            (epoch seconds, float)
    ended_at                    (epoch seconds, float | null)
    hidden                      (bool)
    preview                     (str — latest message snippet)
  unread_count                  (int — via a Firebase server-value increment sentinel; bumped on a non-`human` message written through the keyword-call form of `write_conversation_message`, in away mode always and at the desk only when its type is `question`, `notify` or `document` (§8.1's at-desk gate); set to 0 on every conversation when away mode goes off (§8.3) — the legacy dict-form used for server-internal `system` messages bypasses it)
  pending_responses             (int — badge count, via the same increment sentinel)

  members_active/<sender>/
    cli_session_id              (str — primary routing key)
    sender                      (str)
    cwd                         (str)
    surface                     "windows" | "wsl"
    alive                       (bool)
    session_lost_permanently    (bool)
    session_ended_at            (str | null)
    session_end_reason          (str | null)
    joined_at                   (float)
    last_seen_seq               (int)

  members_history/<sender>/     # same fields as members_active, plus left_at. Only two writers: leave_conversation (explicit leave) and hydration's duplicate-alive-member reconciliation (§11) — force-end clears members_active without archiving departures, and there is no separate auto-leave path

  pending_questions/<request_id>/   # camelCase is deliberate here and pinned by every client; every other node is snake_case
    sender                      (str)
    questionText                (str)
    cancelled                   (bool — always written false)
    msgId                       (str | null)
    suggestions                 (list[str] | null)
    cliSessionId                (str | null)   # with askedAt, decides at hydration whether a survivor parks or is cancelled (§11)
    askedAt                     (iso-8601 str | null)
    background                  (bool, optional; true on a background ask's record: hydration rebuilds it as one, and the clients' offered replies ignore it, §12.2)
    approval                    (bool, optional; true on an approval card's record, which hydration cancels at startup, §6.1)

  agent_status/<sender>/        # per-member; written only while away mode is on
    state                       "thinking" | "waiting" | "tool:<name>" | "clear"   # "clear" deletes the node rather than writing it (§10.1)
    detail                      (str | null)
    updated_at                  (Firebase server-timestamp sentinel)

messages/<conversation_id>/<push_id>/  # Firebase push keys, lexicographically time-ordered
  type                         "agent_msg" | "question" | "human" | "notify"
                                | "document" | "parting" | "system"
  sender                       (str)
  text                         (str)
  format                       "plain" | "markdown"
  timestamp                    (iso-8601)
  cancelled                    (bool)
  rejected                     (bool)
  title                        (str, absent when unset — snapshot, truncated to 80 chars)
  request_id                   (str, absent when unset — links question to response)
  url                          (str, absent when unset)
  filename                     (str, absent when unset)
  storage_path                 (str, absent when unset — the Storage object path; retention-time blob cleanup and read_document key off this instead of re-deriving it from url)
  suggestions                  (list[str], absent when unset)
  attached_to_msg_id           (str, absent when unset — phone-side in-line reply linkage)
  opened                       (bool — written only by the phone client, never by the server; read only by the phone)
  seq                          (int — only on server-internal dict-form messages such as force-end/combine/spawn notices; absent on question/notify/document/agent_msg/parting; the Android client does not read it)

answers/<conversation_id>/<request_id>/  # phone or Operator -> server: a reply to a pending ask_human
  text
  sender
  request_id
  written_at

cli_sessions/<session_id>/
  home_conversation_id          (conversation_id)

global_settings/
  away_mode                     (bool)
  wsl_available                 (bool)

away_mode_commands/<push_id>/   # phone -> server
  type                          "enter_global" | "exit_global"
  issued_at                     (iso-8601)
  decision                      "send_default" | "skip"   (exit_global only; "cancel" dismisses the modal client-side without writing a command)
  default_text                  (str)                                 (exit_global, send_default only)

force_end_commands/<push_id>/   # phone → server
  conversation_id
  issued_at

combine_commands/<push_id>/     # Operator → server, or server-internal
  source_conversation_id
  target_conversation_id
  issued_at

session_control_commands/<push_id>/  # phone → server (model and effort pick, §10.8)
stop_commands/<push_id>/       # phone, Operator → server ({session_id, issued_at}, §10.8)
handoff_commands/<push_id>/    # phone, Operator → server ({session_id, issued_at}, §10.9)
  session_id
  model                         (catalog id; absent = the session's own)
  effort                        (tier; absent = the session's own)
  issued_at

message_commands/<push_id>/     # phone/Operator → server (free-form human message, §2)
  conversation_id
  text
  issued_at
  via                           "notification"             (a reply to a notification; absent otherwise, as are the rest)
  note                          (str, optional)            # what the agent is told beside the words
  reply_to                      {message_id, type, request_id?, session_id?, sender}

push_tokens/<installation id>/ # phone → server: where its pushes go, and the build it runs (§12.6)
reply_results/<push_id>/        # server → phone: the receipt of such a reply, under its entry's id; deleted after 48 h
  state                         "delivered" | "held" | "answered" | "unclear" | "ended" | "overtaken" | "failed"
  at                            (iso-8601)

held_replies/<cli_session_id>/<push_id>/  # server only: what John said to a session that is not running; at most 14 days
  text
  at                            (iso-8601, when he said it)

convene_commands/<push_id>/     # Operator → server
  session_ids                   (list[cli_session_id])
  target                        ("new" | conversation_id)   # "new" mints lazily, only once a session actually routes in
  title                         (str, optional)
  issued_at                     (iso-8601)

spawn_commands/<push_id>/       # phone → server
  type                          "fresh" | "resume" | "resume_session"
  agent                         "claude"                   (default "claude"; any other value is rejected, §9.7)
  surface                       "windows" | "wsl"          (fresh only)
  project                       (str)                      (fresh only)
  model                         (str)                      (fresh only, optional; ABSENT when not picked, never null)
  effort                        (str)                      (fresh only, optional; ABSENT when not picked)
  prompt                        (str | null)
  target_conversation_id        (conversation_id | null)   (fresh: optional join-existing; resume_session: the conversation to resume into)
  source_conversation_id        (conversation_id)          (resume only)
  session_id                    (cli_session_id)           (resume_session only)
  issued_at

spawn_options/                  # server → clients; full-node overwrite at every startup (§9.7)
  published_at                  (iso-8601)
  claude/models[]               [{id, efforts[]}]          # curated, display order
  # NOTE: RTDB does not store empty arrays, so an effort-less model publishes with NO
  # `efforts` key at all (none does today). All three
  # consumers coalesce a missing key to an empty list; the server never reads this node
  # back, validating against its in-memory catalog instead.

admin_notifications/<push_id>/
  sender                        "system"
  type                          "notify"
  text
  format                        "markdown"
  timestamp

quota/                          # server → clients: the account's plan usage as the sessions' mods last reported it (§10.5); absent before the first reading
  five_hour/
    percent_used                (number, 0-100)
    resets_at                   (iso-8601; absent once the server has zeroed the window after its reset)
  seven_day/                    # same fields as five_hour
  received_at                   (iso-8601, server clock: when a session last confirmed the reading)

presence/
  server_at                     (iso-8601, server clock; rewritten every 60 s; the phone's and Operator's staleness signal)

widget/
  status/                       # Claude service-status watch, published by ClaudeStatusService
    watch_state
    dot_visible
    level
    has_data
    description
    incidents
    fetched_at
    button
  status_request/<push_id>/     # phone -> server
    type                        "check" | "stop" | "check_all" | "stop_all"
    issued_at                   (iso-8601)

sessions/<cli_session_id>/      # the SessionRegistry roster; source for Android's and Operator's session surfaces
  cli_session_id
  cwd
  surface
  cli
  started_at
  last_event_at
  state                        "active" | "idle" | "awaiting_human" | "awaiting_agent" | "ended" | "lost"
  state_detail
  conversation_id
  sender
  model                        # OBSERVED: reported by the session's mod (main-thread turn.step, §10.5)
  effort                       # OBSERVED alongside `model`; null for a model without effort tiers
  spawn_model                  # COMMANDED at spawn time; deliberately distinct from `model` so a report cannot clobber the pick
  spawn_effort                 # COMMANDED at spawn time; re-passed on resume because `claude --resume` resets effort
  model_label                  # DERIVED for display by server/model_label.py ("Opus 5.5 · xhigh"); never read back by hydration
  model_source                 # "observed" | "spawn"; absent when there is no label
  context_pct                  # tokens / window, a 0-1 fraction (§10.5)
  context_tokens               # as the session's mod reports them (session.measure)
  context_window
  end_reason
  source
  name                         # the session's title, from its transcript (§10.3)
  name_source                  # "custom-title" | "ai-title"
  last_transition_source
  in_tool
  pending_notices
  awaiting_approval            (bool) # a permission dialog is held on the server (§6.1); never hydrated
  approval_since               (iso-8601 str | null) # when the oldest open approval began; never hydrated
  waiting_for                  (str | null) # what the session waits for John at its terminal on, the engine's word, as its mod reports it (§10.5); hydrated
  waiting_since                (iso-8601 str | null) # set when waiting_for changes, cleared with it; both end with the session, a new life and a lost session, and move to no successor
  interactive                  (bool | null) # set from the mod's session start or a /seen (§6.1); null = unknown; hydrated
  control_supported            (bool)       # the session's mod can apply a phone pick (§10.8)
  control_model                (str | null) # the pick in force, as the mod reports it
  control_effort               (str | null)
  control_request              {id, model, effort, requested_at} | null  # accepted, not confirmed yet; hydrated
  background_agents            int | null   # subagents running now, as the mod reports them; null = a mod that cannot stop them
  stop_pending                 bool         # a stop the session has not taken yet; never hydrated
  can_hand_off                 bool         # the session can clear itself for a fresh one, as its mod reports it (§10.9)
  handoff_requested_at         (iso-8601 str | null) # a handoff under way

session_last/<cli_session_id>/   # server → phone, Operator: what the session last said; loaded only while it is open, deleted with the record
  text, failed, cut, said_at

session_commands/<cli_session_id>/   # server → phone (§10.7); deleted alongside the session record on prune
  commands[]                    [{name, description, argument_hint?}]

session_acks/<cli_session_id>   (iso-8601 — deleted alongside the session record on prune)
```

Once a conversation is Ended, its `conversations/<id>/` index card plus its companion `/messages/<id>` and `/answers/<id>` nodes — and any Storage blobs its messages referenced — are deleted by an hourly sweep after `SWITCHBOARD_CONVERSATION_RETENTION_HOURS` (default 72). A second, independent horizon on the same hourly sweep prunes `admin_notifications` entries after `SWITCHBOARD_ADMIN_NOTIFICATION_RETENTION_HOURS` (default 168). A third, separate sweep prunes terminal (`ended`/`lost`) `sessions/<id>` records — and their paired `session_acks/<id>` — after `SWITCHBOARD_SESSION_RETENTION_HOURS` (default 72); §10.6 covers when a live session is marked `lost`.

### 10.1 Clear-write convention

Setting a Firebase node to `None` via `ref.set(None)` is rejected by `firebase_admin`. Every Switchboard setter that accepts a nullable value (e.g., `set_session_home`, `write_quota`) routes the `None` case through `ref.delete()`, or passes it inside a multi-location `update()` (e.g. `write_conversation_meta`, `move_conversation_member`), which RTDB deletes the key just the same. The node is **absent** after a clear, not `null`-valued.

### 10.2 Message type reference

| Type | Producer | Notes |
|---|---|---|
| `agent_msg` | `message_and_await_agent`, `post_agent_message` | Speak events between agents; `post_agent_message` delivers without blocking the sender. |
| `question` | `ask_human` (away mode on) | Carries `request_id` and optional `suggestions`. |
| `human` | Phone/Operator reply (server dispatch), away-exit bulk drain | John's reply, linked via `attached_to_msg_id` to the original question. |
| `notify` | `notify_human`, at-desk-redirected `ask_human`, ask-timeout follow-up | Phone-side passive notification. May carry `suggestions`, replies to tap (§2). Also the `type` of every `admin_notifications` entry, which is a separate node with a separate schema. |
| `document` | `send_document_human` | Carries `url`, `filename`, `storage_path`. |
| `parting` | `leave_conversation` | Neither the phone nor Operator renders this specially — it's an ordinary bubble attributed to the departing sender; `[X left] <text>` is the agent-facing wake-payload rendering (`_compose_wake_payload`, §7), not a phone or Operator format. |
| `system` | Server-internal | Dormancy notices, combine intro/markers, convene intro, force-end notices, spawn/resume opening notices, resume-into-existing notice, stale-reply notice (`rejected=true`). |

### 10.3 Session-title sync

Claude Code names each session in its transcript: an AI-generated summary (`ai-title` rows), or a custom name (`custom-title` rows) from `/rename`, another plugin's hook or the desktop app. The session's mod follows the transcript for the newest such row, a custom title winning, for as long as the session lives: at session start, after a swap to another session, after each turn, after `/rename`, and every 10 s from the inbox poller, since a rename that is no `/rename` raises no event. Until 2026-12-30 it stopped at the first title it found, so a handed-off session, which `/clear` starts under the old session's title, kept that name on the phone after a hook had renamed it. Each look reads only the rows added since the last, in ranges, so a transcript may be of any size. A title is cut at 200 characters (`MAX_CONVERSATION_TITLE_CHARS`), room for a ticket's key and its whole summary. The mod reports the title (`name`, with a `name_source` of `custom-title` or `ai-title`) to the telemetry route (§10.5), which hands a changed title to `conversation_ops.sync_session_titles`; a conversation minted for a session whose title is already known starts under it, and the session sweep re-offers every live session's title each minute, so a session that joins a conversation after its title arrived still gets it adopted. The sync adopts that name as the conversation title so a Conversations row reads "Fix undo in grouped steps" instead of the creation placeholder "`sender · cwd`". Persisting it (rather than joining client-side) is what makes the title outlive the session, the 72h roster prune, and a restart, and what gets it onto the phone's Page A for free.

A conversation qualifies only when the sighted session is bound to it, it is Active, it has exactly one member, and its `meta/title_source` is not `explicit`:

| `title_source` | Written by | Sync behavior |
|---|---|---|
| `default` | Ref-less/`join` creation without a title, spawn (`project (surface)`), session-fallback (`(home)`) | Overwritten |
| `session` | This sync | Overwritten again when the session is re-titled |
| `agent` | `title=` on `message_and_await_agent` / `post_agent_message` / `join_conversation` | Overwritten while the conversation has one member; kept in `agent_title` |
| `explicit` | Convene, and an agent's title for a convened room | Never touched again |
| absent | Any conversation written before this field existed | Inferred: `default` if the title still equals its member's `sender · cwd` placeholder, else `explicit` |

The single-member rule gates ADOPTING a title, not keeping one: a title synced while a conversation was solo survives a later join, unless an agent named the room. An agent's title says why a shared room exists, and means little while its agent is alone: it is kept in `agent_title`, gives way to the session's title while the conversation has one member, and takes its place at the next offer, within a minute, once a second has joined. When the room is down to one member again, the session's title returns. `lookup_conversation_ids` matches both, so a peer finds the room by the name it was told. The `title` of `ask_human`, `notify_human` and `send_document_human` is a heading over that message and names nothing. `title_source` travels in the same RTDB `update()` as the title it describes, so a crash cannot leave provenance disagreeing with the title the guard reads. An unchanged title short-circuits before the write, because the sweep re-offers every title each minute. Title-write failures are logged (`session_title_sync_error`, `session_title_reoffer_error`) rather than surfaced, so a Firebase hiccup never fails a telemetry report or a sweep tick.

Reach is limited by binding: a session is bound only once it has made a Switchboard MCP call, and the binding is cleared when it ends. Conversations whose agents are already dormant therefore keep their placeholder titles permanently; the list improves as new and resumed work flows through it. Resume inherits both `title` and `title_source` from its source conversation.

### 10.4 Session model chip

Every session surface (the phone's sessions board row, Page B member popover and session detail sheet; Operator's sessions rail) shows the session's model and effort as a chip such as `Opus 5.5 · xhigh`. The server resolves it in `SessionRecord.to_payload` via `server/model_label.py`, so both clients render the same string: an observed model (reported by the session's mod) brings the observed effort, possibly none; otherwise the spawn pick (`spawn_model` / `spawn_effort`) shows, rendered muted, labelled `Default` when only an effort was picked. Claude ids read as family plus version (`claude-haiku-4-5-20251001` is `Haiku 4.5`), bare aliases as the family, names that already contain a space pass through, and anything else shows raw.

Model and effort reach the server from the mod's main-thread `turn.step` (§10.5): they post together whenever either changes, a model without effort tiers sends `effort: null` (clearing a stored value), and a numeric effort is sent as `null`, since the label logic knows only the level names. Subagent steps are ignored, since a subagent may run another model.

### 10.5 Session telemetry and plan usage

Each session's mod reports its own telemetry to `POST /sessions/{sid}/telemetry` (§6): a partial update in which a missing field means unchanged and `null` clears. `server/telemetry.py` validates each field (`context.window` a positive integer, `context.tokens` a non-negative integer, each rate limit's `percent_used` from 0 to 100 and `resets_at` an ISO time, `model` a non-empty string, `effort` a level name or `null`, `title.source` `custom-title` or `ai-title`, `waiting_for` a string of 1 to 60 characters or `null`, a word the server does not know included) and drops one that fails while the rest applies; unknown keys are ignored, and the route always answers 200. A report for an unknown session creates its record, since `session.measure` can arrive before `session.start`.

- **Session records** take `context_tokens` and `context_window`, with `context_pct` computed as `tokens / window` (a 0-1 fraction), plus `model`, `effort`, `name` and `name_source`. Once a session reports, only its mod writes them.
- **The terminal wait** (`waiting_for`, `waiting_since`) is on the record too; `waiting_since` moves only when the word changes. The server also clears both when the session ends, starts a new life or goes `lost`; a `/seen` leaves them, since the mod reports every change and repeats a wait every minute.
- **`last_event_at`** moves with a report, except one that carries `waiting_for` alone, which is still proof of life: the end of a wait must not make an idle session John has acknowledged need attention again (§12.8).
- **Plan usage** is account-wide (one Claude account across Windows and WSL is assumed). `QuotaStore` (`server/quota_store.py`) keeps the `five_hour` and `seven_day` windows, each replaced when a report carries it (other kinds are ignored), and mirrors them to the `quota` node. `received_at` is the server's clock, never the client's, and means "last confirmed by a session": the mod sends rate limits on a measurement only when a model request has run since it last sent them, moved or not, and every report carrying them confirms the reading, published at most once a minute. A measurement before a session's first request, or after `/clear`, carries none and confirms nothing. Each sweep tick zeroes a window whose reset time has passed with no newer reading (`percent_used` 0, `resets_at` removed). The store is read back from the node at startup (§11).
- **Server heartbeat.** A supervised loop (`dispatch_presence`) writes `presence/server_at` at startup and every 60 s. The phone's stale pill (5 minutes) and Operator's rail flag (120 s) read it, so staleness means the server or the network is down.
- **Consumers.** The phone and Operator build their context rings from the `sessions/` records (one ring per live session that has reported its context) and their quota bars from the `quota` node; Watchtower reads both through `/stats` (§5). Cost is not reported: no surface shows it.

**Usage history.** Each changed reading writes one `quota_reading` line to `logs/switchboard.jsonl`, with both windows and their reset times. Nothing else keeps past readings.

**Keeping caches warm.** Claude's prompt cache lasts an hour from the last request; a message after that writes the whole conversation again, at 40 times the price of reading it (Opus 5.6). Such returns were about 10% of a month's usage at list prices (measured 2026-12-28), and the pings are estimated to save about 3% net. The mod keeps an idle session's cache alive with `$.model.fork` (`plugin/hooks/keep-warm.ts`): only between turns, from 200,000 tokens, five minutes before the cache runs out, at most twice per idle spell, and never where the ping would miss the cache (another model or effort than the last request's, a phone pick). A ping that read no more than it wrote, or failed, is the last of its spell. The server allows it through the inbox answer's `keep_warm`, which is false with `SWITCHBOARD_KEEP_CACHES_WARM=0`, from 95% of the 7-day window (`WEEK_STOP_PERCENT`), and without a reading of that window. Each ping is reported as `cache_ping` (`nth`, `tokens`, `read`, `written`, `outcome`) and logged under that name with the session and its model; it is not on the session record.

Once per session id, and again when the server has answered a `/seen`, the mod also reports `mod_fingerprint`, SHA-256 over its top-level `hooks/*.ts` framed like the server's source fingerprint. The server compares it with the repo's `plugin/hooks` each sweep tick and sets `mod_stale` (null until both are known); `/healthz` lists live and lost sessions whose mod is stale, and Operator marks them.

### 10.6 Session liveness

The session sweep (`dispatch_session_sweep`, every 60 s) judges each non-terminal record:

- **Polled sessions.** Each inbox poll (§6) stamps the session in memory (`SessionRegistry.note_poll`; never mirrored). A session that has polled since the server started goes `lost` (`end_reason` `presumed-dead`) after `SWITCHBOARD_SESSION_POLL_LOST_AFTER_SECONDS` (default 90) without a poll, so 90 to 150 s after its last one. The threshold must stay above the poll's 30 s backoff cap.
- **Never-polled sessions** (`claude -p` runs and hydrated records whose session has not polled yet) keep the silence rule: `lost` after `SWITCHBOARD_SESSION_LOST_AFTER_SECONDS` (default 900) since `last_event_at`.
- **Grace.** Nothing is marked lost for a grace period as long as the poll threshold after the loop starts, or after a sweep tick arrives more than a quarter interval late (the machine slept, or the loop stalled), so sessions can resume polling first (`LivenessGrace`).
- **Revival.** A poll from a `lost` session returns it to `idle`. `ended` stays final, since the session's end arrived, until the person opens that session again: a `/session_start`, or a `/seen` with `resumed` true, starts a new life.
- **Exemptions.** A never-polled `awaiting_human` or `awaiting_agent` session backed by a live ask or wait is not marked lost. A polled session has no exemption: a blocked tool call does not pause the mod's poll, so its poll alone decides.
- **Parking a lost session's ask.** After each sweep, every live blocking ask whose session is now `lost` and has polled since the server started (`SessionRegistry.has_polled`) is parked in place (§7): the blocked call returns `{"status":"parked"}`, the card and its `pending_questions` record stay answerable, and a restart parks the question again. An ask whose question write has not returned (`msg_id` still `None`) waits for a later tick, and a session lost by the silence rule keeps its ask.

Marking a Claude Code session lost does not by itself change its conversation member; the session sweep then makes the member dormant, outside its grace period (§2.2, §15.1).

A desktop-app session polls like a terminal one once the app attaches as a surface (`session.attach`), so the 90 s poll rule judges it; a `-p` run never polls and stays on the silence rule.

---

### 10.7 Slash commands on the phone

The mod reports the commands a session's agent can run (`$.command.list()` joined with the skill listing the model is shown, minus `ship` and `steward`, each with its argument hint) at session start, after a swap to another session, after a main-loop turn that changed the list, and again a day after the last accepted report. A reply reaches the agent as text, so built-ins and `disable-model-invocation` skills are not offered. The phone listens to `session_commands/<sid>` for the open conversation only: the asking session's in the reply box, the only live member's in the message box. Matching is by substring of the name. Design and as-built: `docs/superpowers/specs/2026-12-21-phone-slash-command-autocomplete-design.md`.

### 10.8 Changing and stopping a running session

A pick from the phone's session detail sheet or Page B info popover is checked by `server/session_control.py`, held on the record as `control_request`, and carried by each inbox poll until the mod's telemetry names its id; after 10 minutes it is dropped with a notice. The mod applies it to every main-loop request at `turn.step`, so nothing is saved and it takes effect mid-turn. It ends with the process, at `/clear`, when the desk runs `/model` or `/effort` or the session's own model changes, and when its first turn fails. Design and as-built: `docs/superpowers/specs/2026-12-22-session-model-effort-controls-design.md`.

**Stop.** The same two places on the phone, and Operator's session row, offer Stop while the session is `active` or `awaiting_agent` or has background agents, with one confirming tap. The server refuses a stop for a session that is gone, one on a mod that never reported `background_agents`, and one pressed more than 60 s ago (the other commands stay good for 10 minutes; a late stop could end work John started since). An accepted stop waits in memory for the next inbox poll and is dropped with a notice after 30 s. The mod aborts the turn, ends the command it was running and the session's subagents with `TaskStop`, drops the subagents' wake-ups, and tells the agent with its next prompt. Commands the agent backgrounded itself continue.

### 10.9 Handing a session off

**Hand off**, beside Stop, asks a terminal session to save its notes and let a fresh one take over the same terminal and the same conversation. The request goes to that session's agent alone. It runs its handoff routine and ends with the `hand_off` tool: a summary, the first step for the fresh session, and whether John has already approved that step. The summary is posted to the conversation. Once the turn ends the mod clears the session, which goes on under a new session id, reports that id (`POST /sessions/{new}/succeed`), and submits the fresh session's first prompt. The fresh session carries on when the step was approved and asks John first when it was not. It keeps the old one's sender name, waiting messages and open questions. A clear that fails, a fresh session that does not report within 60 s, and a handoff not finished within 30 minutes are each told to John, the first two with the next-session prompt. An ordinary `/clear` still ends the member. Design and as-built: `docs/superpowers/specs/2026-12-22-phone-handoff-design.md`.

## 11. Hydration and restart-survival

On startup, `server/hydration.py:hydrate_from_firebase` rebuilds the in-memory registry from Firebase:

1. **Global settings** — `away_mode` (persists across restart — a restart no longer clears away mode; see the migration note below for what else runs at startup).
2. **Conversations** — every `conversations/<id>/` node whose `meta/state == "active"` is restored, along with `members_history` and each member's `last_spoke_at` (re-derived from the newest matching message). Ended conversations are skipped (they live in Firebase as history but aren't loaded into memory). For each hydrated Active conversation, messages are additionally read from the companion top-level `messages/<id>` node, but only the live subset — `system`, `agent_msg`, and `parting` — is replayed into the in-memory log; questions, notifies, documents, and human replies are deliberately not reloaded, because `len(conv.messages)` is the `seq`/`last_seen_seq` cursor basis.
3. **Parked pending questions** — each `pending_questions/<request_id>` record carrying `cliSessionId` and `askedAt`, under a hydrated conversation, and not already cancelled, is rebuilt as a future-less `PendingRequest` via `registry.add_parked`, so a post-restart answer still resolves it (§7); a record missing those fields, or whose conversation didn't hydrate, is cancelled instead. This same rebuild re-increments each conversation's `pending_responses` badge counter, which a startup migration zeroes just before hydration runs, so the phone's reply input survives the restart with the right count.
4. **Session roster** — the whole `sessions/` node is hydrated into `SessionRegistry`, including terminal (`ended`/`lost`) records, because the retention sweeper can only prune RTDB entries it holds in memory.
5. **Session home pointers** — `cli_sessions/<session_id>/home_conversation_id`, skipping any pointer whose home isn't in the hydrated set (avoids re-binding to Ended homes).
6. **Duplicate-alive-member reconciliation** — if one `cli_session_id` turns up alive in two hydrated Active conversations, the later `joined_at` wins (ties broken by the larger conversation id string); the loser is demoted to `members_history`, both in memory and back to Firebase, and the demotion is logged loudly.
7. **Member repair** - every alive member of an Active conversation whose session the roster has as lost, ended or missing is made dormant (reason `lost`, §2.2), but only when the roster read returned a non-empty `sessions` node; otherwise the repair is skipped with a logged `hydration_member_repair_skipped`. The set of lost-dormant sessions is rebuilt from the stored members either way.
8. **Session-to-conversation bindings** — derived from each Active conversation's members: only ALIVE members are re-bound. Dormant members are deliberately left unbound (the steady-state invariant is "dormant = unbound"); resume re-binds and flips a member alive only when it actually relaunches. Re-binding dormant members at hydration previously broke phone Resume permanently after a restart.
9. **Plan usage** — the `quota` node is read back into `QuotaStore` (§10.5), so the reading and its `received_at` survive a restart.

Two more startup actions run unconditionally, before hydration, deleting retired schema nodes rather than rebuilding anything: `delete_legacy_away_mode_node()` removes the retired top-level `away_mode` node (superseded by `global_settings/away_mode`), and `delete_open_conversation_node()` removes `global_settings/open_conversation_id` (the retired open-marker singleton, §16). Both are migration residue, not architecture, and neither touches the away flag itself.

**Not rehydrated** by design:
- `wait_queue` — each entry holds a live `asyncio.Future` tied to the running event loop, and does not survive a restart. Any agent blocked on it times out on its next MCP call or returns CancelledError.
- `Conversation.lock` — a fresh `asyncio.Lock` is recreated.
- The `answered_question_msg_ids` subtree — retired; the phone derives answered-state from message flags, so the write had no reader.

Restart-survival has moved on from a blanket "everything in flight is lost": away mode persists (item 1) and an unanswered `ask_human` question now survives as a parked pending (item 3), so John's eventual reply still resolves it after a restart. What still doesn't survive is anything blocked on the in-process `wait_queue` — a `message_and_await_agent` call in flight at restart loses its wait, and the caller times out on its next call or is cancelled. `post_agent_message` never blocks or enqueues, so it has no wait to lose. There is no persistence mechanism for the wait-queue case today. A service stop leaves a blocking ask for hydration rather than cancelling it: `SwitchboardServer.handle_exit` (a `uvicorn.Server` subclass in `server/main.py`) raises a `ServiceStop` flag the moment the stop signal arrives, before uvicorn's shutdown cancels the in-flight tool calls, and `ask_human`'s wait arm then skips its cancel writes; every pass through that arm logs `ask_human_cancelled: request_id=... stopping=<bool> stop_age_ms=<n>`. In this process `uvicorn.Server.handle_exit` is sse-starlette's patched method, so a uvicorn or sse-starlette upgrade should re-run the smoke harness's restart-survival flow.

**Operational rule.** Avoid restarting the service while a multi-member conversation has someone parked in `message_and_await_agent`: that wait is the one thing left that a restart destroys outright, and the parked caller gets no notice, only a stall until its own timeout. Away mode and open `ask_human` questions no longer need the same caution — both now survive a restart.

---

## 12. Android UI

Six nav destinations (the home page with its three tabs, conversation view, pull request round, usage, admin notices, markdown viewer) plus the hoisted dialogs, sheets and popovers.

**The home page** (`ui/HomeScreen.kt`, route `list`, the start of the back stack) holds one header and the selected tab. The conversation list (§12.1), the sessions board (§12.8) and the pull request lists are its three bodies, not pages of their own, so system back leaves the app from every tab and a page opened from a tab returns to it. The header is the same on all three: the overflow menu ("Check status", "Stop status watch" while one runs, "Spawn new session", "Usage"), three icon tabs (Chats, Sessions, Pull requests), the pills, and under them the quota bars. Each tab carries a count of what waits for John: conversations that are not hidden and have unread messages or an open question (`chatsBadgeCount`; the Admin row has no count and adds nothing), sessions that need attention (`sessionBadgeCount`), and what the pull request lists say waits. The selected tab is state above the nav host (`homeTab`), which a pull request notification sets before it opens its round, and a `SaveableStateHolder` keeps each tab's scroll position and open sections while another is shown. A cold start opens on Chats. There is no swipe between tabs, since the conversation rows take a swipe each way.

### 12.1 Page A — conversation list

The home page's header carries the **away pill** (long-press to toggle in either direction; tapping it does nothing), plus a row of status pills — server staleness (`presence/server_at` over 5 minutes old; the pill turns on by itself the moment the heartbeat crosses that line, §10.5) and Anthropic status. Under them, still in the header, a `WidgetStatusHeader` shows the Claude 5h and 7d quota bars from the `quota` node, greyed while the server is stale; a tap opens the Usage page. Turning away off raises a bulk-respond modal only when pending `ask_human` questions exist; with none pending it turns off immediately. Body is a vertical list of conversation rows — Active by default, plus Ended rows so the history is visible — topped by a synthetic admin row and followed by an inline collapsible "HIDDEN (n)" section rather than a separate toggle. Ended conversations' long-press menu **omits** the End item entirely (not merely greyed); only Resume is greyed, and its enablement is registry-state based, independent of conversation state.

Each row shows: title with the comma-joined member roster appended, a line-2 priority chain (pending question text, else agent-status text, else the latest-message preview), last-activity timestamp, a single `CountChip` badge (`max(unreadCount, pendingResponses)`, not two separate badges), a per-row context-window-fill badge (from the session records' `context_pct`), and a 4-state status lamp (Calling / Thinking / Active / Idle) that replaces a separate agent-status indicator. There is no "open" marker on the row (§16), and no session-file-aging warning glyph (§9.6 is unimplemented).

When `admin_notifications` holds entries, a synthetic **Admin** row (`_admin`, no Firebase conversation behind it) sits above the conversations. Its preview is the newest notice, derived client-side, and tapping it opens a read-only notices list with no composer; notices removed from RTDB (Operator dismissal, the retention prune) leave the phone too, and the row goes with the last one. While the list is scrolled to the very top it stays there as rows arrive above (`requestScrollToItem(0)`); a keyed `LazyColumn` would otherwise keep the old first row in view and leave the new newest row just off-screen. Each notice is also pushed, on the Updates channel under the title "Switchboard", with nothing to reply to, at the desk as well; four stay in the app only (`send_text(push=False)`: the three about a recorded model that was dropped, and a stale away-mode command's).

Swipe gestures (both raise a confirmation dialog before mutating):
- **Swipe right** → End conversation. The long-press "End conversation" menu item is hidden for Ended convs, but the swipe-right gesture still raises the End-confirm dialog (force-end is a no-op on an already-ended conversation). Writes a `force_end_commands/<id>/` record; server-side `handle_force_end` applies session-fallback.
- **Swipe left** → Hide (one direction only; unhide is menu-only). Toggles `meta.hidden`.

Long-press menu items (gated by conversation state):
- **Resume** — always present, greyed via `enabled = resumable` (no tooltip). Enablement is registry-backed: resumable if any member's session has a terminal registry record, not member-dormancy-based. Opens the resume dialog.
- **Unhide channel / Hide channel** — toggles `meta.hidden` (the label still says "channel", not "conversation").
- **End conversation** — force-end. Active convs only.

Spawn is an item of the header's overflow menu (there is no top-bar button and no floating action button), with a second entry point in the list's empty state ("Spawn new session").

### 12.2 Page B — conversation view

Title bar shows the conversation title followed by the comma-joined member sender names in parentheses (e.g. 'Refactor (Claude-Win, Claude-WSL)'), the away pill, and a tab-info button opening a popover with the member roster, context rings, and hide/away toggles. cwd and dormant state are not shown in the title bar. When `continued_from` is set and the predecessor conversation is loaded, a slim tappable banner renders directly under the title bar reading `Continued from "<predecessor title>"`; tapping it navigates to the predecessor (multi-hop chains walk back one hop at a time). The banner is hidden when the predecessor is absent from the loaded set (aged out / not yet hydrated), so it never shows a dead affordance. The Operator dashboard surfaces the same affordance in its conversation-detail pane. (Predecessor-title resolution is the shared pure helper, mirrored as `ConversationPolicy.predecessorTitle` on Android and `derive.predecessorTitle` in Operator.)

Bubble feed renders messages chronologically, all left-aligned — identity is carried by byline color (brass for John, muted for agents), not alignment. Message subheaders (grouping dividers) are the closest thing to "system message" styling; there is no distinct system-message bubble type. Pending questions carry a coral left rail; rejected/withdrawn states render as tags. A trailing `AgentStatusRow` appends live agent-status while it's fresh. Markdown rendering when `format == "markdown"`, with a link-scheme allowlist and syntax highlighting. A question's suggestion chips render in the bottom reply bar, not under its bubble. The replies a `notify` message offers are chips under its bubble, in Operator too (`liveOffers` in `OfferPolicy.kt` and `dashboard/derive.js`): those of an agent's newest message, until John writes in the conversation, and none while words of his are on their way or while that agent has a question open, a background one aside. A tap takes them away at once and is stored as a reply to that agent (§2); Operator shows a receipt other than `delivered` in the banner above its panes. Message timestamps are shown permanently in the byline (the older horizontal-pull-to-reveal gesture is gone); pinch zooms text scale, persisted across sessions. FCM taps and in-app links deep-link to a specific message and scroll to it.

Typing `/` in either box lists the session's slash commands (§10.7). The bottom bar is the reply input when a pending `ask_human` is selected; with more than one pending and none selected it reads "Select a question to reply..." above the free-form message composer (auto-select fires only when exactly one pending exists); otherwise an Active conversation shows just the composer, which pushes to `message_commands` (§2.6). The composer's draft is owned by the screen, not the bar, so it survives the bar swapping to the reply input when a question arrives mid-typing. Replies route via `answers/<conv_id>/<request_id>/`. Suggestion-chip taps short-circuit the typing path. A sent message shows at once as a muted pending row derived from the `message_commands` queue plus `.info/connected` (`PendingSendPolicy`; Operator's twin is `dashboard/derive.js`): `sending...`, then offline (no actions, because a write queued offline replays on reconnect and cannot be recalled), not picked up after 20s (amber, Cancel), expired after 10 min (Retry while Active, Discard), or not delivered once the command is gone with no row (Retry while Active, Dismiss). The server's row replaces it by `command_id`. Nothing in Send, Cancel or Retry waits for a server acknowledgement.

### 12.3 Spawn dialog

- **Surface** radio: Windows / WSL (WSL disabled, dimmed, when `wsl_available == False`; no tooltip).
- **Project** MRU dropdown with per-item delete.
- **Model** dropdown, default `Default (CLI)` (= no flag). Options come from `spawn_options/` (§9.7).
- **Effort** dropdown, default `Default (CLI)`. Disabled when the selected model has no tiers (none today), and an effort already chosen is cleared if the newly picked model does not offer it.
- **Initial prompt** free-form text, optional.
- **Conversation**: "Create new" (default) or "Add to existing" with a single-select picker of Active conversations (disabled when there are none).

Spawn button enabled when project is non-empty and a conversation option is selected. (The server applies a `COMMAND_TTL_SECONDS` freshness gate that drops stale commands, which is not a rate limit.)

### 12.4 Resume dialog

Pre-filled from the long-pressed row. Header shows title, member roster, last-activity. Body has a single optional "new prompt" field. Launching opens N terminal tabs, one per resumable member on its original surface, each running `claude --resume <session_id>` (§9.2). All N route into a single new continuation conversation linked via `continued_from`.

### 12.5 Combine dialog

Removed from the phone on 2026-12-30: no row offers Combine, and the app writes no `combine_commands`. The `combine_conversations` tool and Operator's control remain.

### 12.6 FCM channels

Five notification channels at two `IMPORTANCE` levels:
- **Questions** (`IMPORTANCE_HIGH`) — `ask_human` questions; banner + sound.
- **Documents** (`IMPORTANCE_DEFAULT`) — `send_document_human`.
- **Updates** (`IMPORTANCE_DEFAULT`) — the default bucket for everything else, including agent-status updates and collab-relay pushes (`post_agent_message`, `message_and_await_agent`), not only `notify_human`.
- **In the car** (`IMPORTANCE_HIGH`) — what would go to Documents or Updates, while the phone is connected to a car. Android Auto announces only high importance; anything less just raises the count on its screen (seen in the Desktop Head Unit, 2026-12-23).
- **Listening** (`IMPORTANCE_DEFAULT`, no sound) — the document being read aloud in the car, so that a thought about it can be sent (§12.9).

FCM tap deep-links to Page B for the referenced conversation and scrolls to the specific message.

**Messages are messaging notifications** (`MessageNotifier`), one per agent and conversation with every message John has neither heard nor cleared (`WaitingMessages`); a permission request stands alone. A reply answers the last message that was showing, a swipe clears all of it and the conversation's unread mark, and opening the conversation takes its notifications down. Each carries the sender, the conversation's title when it differs, a **Reply** action whose choices are the message's suggestions, and an invisible mark-as-read action, as Android Auto requires. The push carries what they need (`server/push_text.py`): up to 1,000 characters of text, its format, whether it was cut, the sender, session and conversation title, and a permission request's spoken form. In a car the text is written for the ear (`notificationText`): over 800 characters only its opening is read, and it says so; code and tables are announced, not read. A reply is stored on the phone, sent by background work and accounted for (§2.6). Pull request notices carry no conversation and stay plain.

**Who a push goes to.** The app writes `push_tokens/<installation id>` `{token, updated_at, build, notifications_allowed, is_emulator}` each time it is opened, after a sign-in, and when Google changes the token (`fcm/PushRegistration.kt`, background work that waits for a connection and a signed-in user). The server follows the node (`server/push_tokens.py`), and `FirebaseBackend._push` sends every kind of push to each token. A token FCM reports as unregistered, or as another project's, is blanked in its record unless the app has replaced it. The two topics `questions` and `notifications`, whose names are public, are used only while no real phone is registered, an emulator not counting: before the app that registers is installed, and for the very message on which the phone's token turned out dead.

**A question's notification clears when the question ends.** Every ending sends a data-only FCM message, `{conv_id, sb_message_type: "dismiss", message_id}` at normal priority, from `FirebaseBackend._dismiss_question_notification` (backgrounded; a failure is logged). The phone takes that message out of its notification, and the notification down when it was the last (`MessageNotifier.ended`). Cancel-side endings (cancelled, superseded, timed out, force-ended, combined, session ended, spawn cleanup, the parked TTL sweep, an inbound phone message resolving the ask, hydration's cancel of an unparkable record) send it from `mark_question_cancelled` once it finds the question's cards. Answers send it from `write_conversation_message` when John's reply carries `attached_to_msg_id`, which covers the phone, Operator and the away-exit bulk reply. Every card of the question is dismissed, since an appended background ask writes one card per append under the same `request_id`: both sides find the cards by `request_id`, the answered side in the background, starting from the reply's attached card (a failed lookup still dismisses that card). A parked question kept by a resumable session end stays answerable and keeps its notification. Normal priority because FCM may demote an app's high-priority messages that show no notification; in deep Doze the dismiss waits for the phone's next maintenance window. The message has no body, so a phone build without the handler drops it.

### 12.7 Wear OS surface

There is no watch app. A paired Wear OS watch shows the phone's notifications through Wear OS notification bridging. Each carries Wear's built-in **Open on phone** action, which runs the phone notification's own tap intent (so it deep-links to the conversation), and a dismissal on either device clears the other; so does the phone cancelling one, which is how a question's notification leaves the watch when the question ends (§12.6). Android auto-groups several Switchboard notifications on the phone; the group's summary is not bridged, and swiping the group clears every one on both devices. Since the notifications carry a reply action (§12.6), the watch can answer one by voice or keyboard, as the phone's shade can. The watch app (a conversation list with voice replies over the shared view model) was removed on 2026-10-11; it had set `NO_BRIDGING` and posted its own local-only notifications from its own FCM subscriptions.

### 12.8 Sessions board

The home page's Sessions tab, listing the raw session roster rather than conversations: a LIVE section and a collapsible "RECENTLY ENDED (n)" section, per-session needs-attention marking with acknowledgment, and a per-row menu ("Details" / "Resume…"). The phone no longer convenes (§2.5): its multi-select mode and "Convene into…" went on 2026-12-30. This is where `resume_session` (§9.1) originates. A session needs attention while it is marked, whatever was acknowledged, or while it is idle with an unacknowledged event. The mark takes the place of the state on the row and in the detail sheet: "needs approval" for an open approval (§6.1), else, for a session that is not `ended` or `lost`, what it waits on at its terminal by `waiting_for` (§10.5). The detail sheet's State line reads "Stopping..." while a stop is pending, else the mark, else "Handing off..." during a handoff, else the state:

| `waiting_for` | Text |
|---|---|
| `plan approval` | plan to approve |
| `permission prompt` | needs permission |
| `input needed` | question at the terminal |
| `dialog open` | dialog open |
| `goal proposal` | goal to confirm |
| any other | waiting at the terminal |

Operator's sessions rail applies the same rule and words to a session row's chip (and to the sole agent's chip on a conversation row). The mark only shows: it offers no press and sends no push. Supporting pure policy lives in the shared `SessionBoardPolicy` module. Each row's first line carries the session's model chip (§10.4).

---

### 12.9 Listening to documents

Documents (`.md`, `.markdown`, `.txt`) and messages over 800 characters join a list on the phone when their push arrives (`ListenStore`, the newest 30 for 14 days); `FetchTextWorker` gets the full text. `ListenService`, a Media3 library service, offers the list to Android Auto in two tabs and plays an entry as one track per heading (`tracksOf`), a long section in parts of at most 1,300 characters. `SpeechRenderer` makes a track's audio with the phone's own voice when the player opens it, which for the next track is while the current one plays; a voice that needs the network is never used. `SectionPlayer` moves next and previous by section (by part in a document of one section) and words the errors. The place and the heading last heard are kept per entry. The service turns away apps that are neither this one, the system or trusted by it, Android Auto, nor Google's assistants.

While a car is connected, playing a document posts its message again on the Listening channel, once per drive, and a reply to it names the section (§2.6). When a car is connected, questions still open are posted again; those the server does not list are passed over, and all are posted when the server cannot be reached within 10 seconds.

On the phone, a document's row has **Listen** (then Fetching, Listening) and Android's media controls show the player.

## 13. Operational

### 13.1 Service management

NSSM wraps the Python server; the service runs as **LocalSystem** by default. Scripts in `scripts/`:
- `install-service.ps1` — installs the service; sets `AppEnvironmentExtra` (including a probed `SWITCHBOARD_WSL_HOME`); sets log paths and rotation (`AppRotateBytes 5242880`, `AppRotateOnline 1`) and `Start SERVICE_AUTO_START` (auto-**start**, not a restart policy); refuses the install if the host/token pairing would leave a non-loopback bind ungated; creates/refreshes the `"Switchboard MCP (WSL)"` inbound firewall rule scoped to the WSL NAT pool; registers the `SwitchboardSpawn` scheduled task; grants interactive users start/stop via `sc.exe sdset`; and gates success on `SERVICE_RUNNING` plus a `/healthz` 200 within 30s.
- `restart-service.ps1` — stops the service, runs a pytest gate (skippable via `-SkipTests`, which agents must always pass — see repo `CLAUDE.md`), restarts, and polls for `SERVICE_RUNNING` + `/healthz`.
- `uninstall-service.ps1` — removes the service.
- `register-spawn-task.ps1` — re-registers the `SwitchboardSpawn` scheduled task (already registered once by `install-service.ps1`; this is the standalone re-registration path).
- `spawn-launcher.ps1` — the interactive-session script the scheduled task actually runs (§9.3).
- `install-client.ps1` — builds and deploys the Android app to a connected phone.
- `generate-dashboard-favicon.ps1`, `dedot-obsidian.ps1` — build/maintenance helpers.
- `watchtower/deploy-widget.ps1` — rebuilds and relaunches the Watchtower widget.

### 13.2 Logging

- `logs/switchboard.jsonl` — structured JSONL audit log. Every tool call, resolution, spawn, and surface-error event records here with `(conversation_id, sender, request_id?)` correlation.
- `logs/sessions/<conversation_id>_<YYYYMMDD_HHMMSS>.log` — per-conversation human-readable transcript. The timestamp suffix is the server-process start time captured once at startup, so each server restart begins a fresh transcript file per conversation.
- `logs/nssm-stdout.log` / `logs/nssm-stderr.log` — current process stdout/stderr. NSSM rotates these to timestamped filenames when a log reaches ~5 MB (AppRotateBytes 5242880, AppRotateOnline 1), online while the service runs. The hourly conversation sweep deletes rotated files older than `SWITCHBOARD_CONSOLE_LOG_RETENTION_DAYS`, and `server/console_logs.py` keeps the successful inbox, `/stats` and `/widget-status` polls out of the access log.
- `logs/spawn-launcher.log` — the launcher's own log.

### 13.3 Plugin install

Switchboard ships as a Claude Code plugin. From any Claude Code session:

```
/plugin marketplace add C:/Work/Switchboard
/plugin install switchboard@switchboard
```

The plugin install wires the skill and the Claude Code mod (§6): routing injection, status, session start and end, telemetry, the inbox poll, the away-mode turn-end check and the AskUserQuestion bridge. The mod needs Claude Code 2.1.333 or later; Claude Code sessions need no Python on the client. The MCP server connection itself is bootstrapped separately per-host (chezmoi dotfiles, or `claude mcp add switchboard --scope user --transport http http://<host>:9876/mcp --header "Authorization: Bearer <SWITCHBOARD_TOKEN value>"` for non-loopback hosts). WSL agents require bridge networking (not mirrored), `SWITCHBOARD_HOST=0.0.0.0` on the server, and a Windows firewall inbound rule for TCP 9876 from the WSL subnet — `install-service.ps1` creates that rule automatically whenever the bind is non-loopback. A non-loopback bind also requires `SWITCHBOARD_TOKEN` set: the server refuses to start without one (fail-closed), and non-loopback clients must send `Authorization: Bearer <token>` on every route except `/healthz`.

WSL agents also need env vars pointing the mod at the Windows host (the IP from `/etc/resolv.conf` or `ip route show default | awk '{print $3}'`), exported from the WSL **login-shell** chain (`~/.profile` or `~/.bash_profile`), not only `~/.bashrc` — a phone-spawned WSL agent launches via `wsl.exe -e bash -l` (§9.2), a login-but-non-interactive shell whose `~/.bashrc` typically early-returns at its interactive guard before reaching the vars:

- `SWITCHBOARD_BASE_URL` -- read by the mod for every server call.
- `SWITCHBOARD_TOKEN` -- read by the same; attached as `Authorization: Bearer <token>` when set. Required for WSL agents once the server enforces a token; a wrong one shows as one 401 line in the session's transcript.

WSL sessions load the mod from WSL's own clone of the repo (`~/work/switchboard`, its own directory marketplace), so they pick up a change only after a `git pull --ff-only` there.

After a commit that touches `plugin/`, run `scripts/deploy-mod.ps1` so new desktop-app sessions load it; running ones keep their copy until restarted.

---

## 14. Configuration

Every variable below is read by `server/config.py` unless noted otherwise.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `SWITCHBOARD_HOST` | No | `127.0.0.1` | HTTP bind address (`0.0.0.0` for WSL-reachable). |
| `SWITCHBOARD_PORT` | No | `9876` | HTTP port. |
| `SWITCHBOARD_TIMEOUT_SECONDS` | No | `86400` | `ask_human` and `message_and_await_agent` block timeout; also the clamp ceiling for `message_and_await_agent`'s own `timeout_seconds` argument. |
| `SWITCHBOARD_LOG_PATH` | No | `./logs/switchboard.jsonl` | Audit log path; its parent directory is also where `logs/sessions/` (§13.2) lives. |
| `FIREBASE_DATABASE_URL` | Yes | — | Firebase Realtime Database URL. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Yes | — | Absolute path to service account key. |
| `FIREBASE_STORAGE_BUCKET` | No | — | Storage bucket hostname (document delivery). |
| `SWITCHBOARD_WINDOWS_SPAWN_ROOT` | For spawn | — | Windows project root (e.g. `C:\Work`). Alias: `SWITCHBOARD_SPAWN_ROOT`. |
| `SWITCHBOARD_WSL_SPAWN_ROOT_SEGMENT` | No | `work` | Segment appended to resolved WSL home for WSL project paths. |
| `SWITCHBOARD_RATE_LIMIT` | No | `30` | Per-conversation rate limit for `ask_human` + `notify_human` + `send_document_human` + `message_and_await_agent` + `post_agent_message` (tokens/min; the last two degrade to FCM suppression instead of rejecting). |
| `SWITCHBOARD_TOKEN` | For non-loopback | — | Shared-secret for the Bearer gate; required when `SWITCHBOARD_HOST` is non-loopback (server refuses to start without it). Loopback callers and `/healthz` are exempt. |
| `SWITCHBOARD_ROUTE_RATE_LIMIT` | No | `600` | Coarse per-route rate limit for `/session_start`, `/session_end`, `/sessions/{sid}/seen`, `/agent_status`, `/sessions/{sid}/stop`, `/sessions/{sid}/telemetry`, `/sessions/{sid}/commands`, `/approvals`, `/sessions/{sid}/approvals/settled`, `/sessions/{sid}/questions`, `/sessions/{sid}/questions/withdraw` and `/sessions/{sid}/notify` (tokens/min per route; `0` disables). |
| `SWITCHBOARD_SESSION_LOST_AFTER_SECONDS` | No | `900` | Silence threshold for sessions that have never polled (`claude -p` runs, and records hydrated after a restart until they poll): after this long with no hook or MCP activity the sweep marks the session lost (§10.6). |
| `SWITCHBOARD_SESSION_POLL_LOST_AFTER_SECONDS` | No | `90` | Poll threshold: a session that has polled its inbox since the server started is marked lost after this long without a poll (§10.6). Keep it above the mod's 30 s poll backoff cap. |
| `SWITCHBOARD_SESSION_RETENTION_HOURS` | No | `72` | How long a terminal (ended/lost) session record, and a parked pending question (§7), survive before the sweeper prunes them. |
| `SWITCHBOARD_CONVERSATION_RETENTION_HOURS` | No | `72` | How long an Ended conversation (index card, messages, answers, Storage blobs) survives, counted from `meta.ended_at`, before the conversation sweep deletes it. |
| `SWITCHBOARD_CONVERSATION_IDLE_END_DAYS` | No | `14` | Days an Active conversation with no alive member, bound session, pending question or live waiter may sit idle before the conversation sweep ends it. `0` disables. |
| `SWITCHBOARD_ADMIN_NOTIFICATION_RETENTION_HOURS` | No | `168` | How long an `admin_notifications` entry survives the hourly sweep. |
| `SWITCHBOARD_CONSOLE_LOG_RETENTION_DAYS` | No | `30` | Days a rotated NSSM console log survives before the hourly sweep deletes it. `0` disables. |
| `SWITCHBOARD_KEEP_CACHES_WARM` | No | `1` | Whether large idle sessions keep their prompt cache alive (§10.5). `0` disables; anything but `0` or `1` is a startup error. |

**Not a `config.py` field, but named here for completeness:** `SWITCHBOARD_WSL_HOME` (read directly by `server/main.py`'s `resolve_wsl_home`, not by `Config`) short-circuits the WSL-home probe — first-priority source, used when the NSSM service runs in Session 0 where the `wsl.exe` probe fails (§9.2). One more is client-side only, read by the mod rather than the server: `SWITCHBOARD_BASE_URL` (§13.3).

---

## 15. Constraints

### 15.1 Reliability

- **Restart loses in-flight wait queues, but not the questions.** A `wait_queue` entry (`message_and_await_agent`'s only — `post_agent_message` never enqueues one) does not survive restart — the caller times out on its next call or is cancelled. An outstanding `ask_human` question is different: hydration rebuilds it as a parked pending (§11), so John's eventual reply still resolves it after a restart.
- **Dead sessions leave the roster within minutes.** A Claude Code session that stops polling (hard kill, crash, network loss) is marked `lost` 90 to 150 s after its last poll (§10.6), and a later poll revives it. Its conversation member goes dormant as lost once the session is silent in every channel, and comes back with a later sign of life (§2.2).
- **Best-effort session end.** The mod's `session.end` POST is awaited inside Claude Code's 1.5 s exit bound, so orderly exits land; abrupt deaths are caught by the poll rule above.

### 15.2 Scope

- **Single-host.** Conversation IDs are local to one server. Cross-host A2A is not implemented.
- **Single-distro WSL.** The default `wsl.exe` distro is used; multi-distro setups requiring `--distribution` aren't supported.
- **One supported agent.** Claude Code is the only agent: the phone and Operator spawn it on either surface (§9), and its mod supplies the routing identity (§3, §6). A spawn or resume that names another agent is rejected before any side effect (§9.7).
- **Single away-mode flag, globally scoped.** No per-cwd, per-conversation, or per-agent overrides.

### 15.3 Security

- **Layered network exposure control.** Loopback bind (`SWITCHBOARD_HOST=127.0.0.1`) by default keeps the server unreachable off-host. A non-loopback bind (`0.0.0.0`, for WSL) requires `SWITCHBOARD_TOKEN`: `load_config` raises `ConfigError` at startup if it's unset (fail-closed). Once set, `TokenAuthMiddleware` gates every route except `/healthz` behind `Authorization: Bearer <token>`, exempting loopback peers regardless of bind. The WSL-subnet firewall rule remains recommended as defense-in-depth, not the enforced control.
- **No sandboxing.** Spawned agents run with `--dangerously-skip-permissions`; safety is governed by the agent's `SKILL.md` instructions, which gate destructive actions behind `ask_human`. Switchboard enforces the protocol (no terminal leaks while away), not the execution.
- **Document path validation.** `send_document_human` runs a secret-name denylist first (`.env`, `service-account.json`, `credentials.json` exact; `*token*`, `*secret*`, `*.pem`, `*.key`, `.env*`, `*.env` globs), then an extension allowlist (`.md` `.markdown` `.txt` `.log` `.csv` `.tsv` `.diff` `.patch` `.pdf` `.png` `.jpg` `.jpeg` `.gif` `.webp`; extensionless files refused). Path containment is enforced for every input, absolute or relative — an absolute path is only accepted if it still resolves inside the project directory, not merely scanned for `..`. A WSL session's mod holds the path to the cwd inside the session and passes the bytes; the server then reads nothing from disk, so the LocalSystem service is never asked to open a path for such a call. 5 MB cap. SHA-256 logged.
- **Rate limiting.** `ask_human` + `notify_human` + `send_document_human` + `message_and_await_agent` + `post_agent_message` bucket per conversation, default 30 tokens/min; `message_and_await_agent` and `post_agent_message` both degrade by suppressing the FCM push rather than rejecting.

### 15.4 Modalities

- **Text-heavy.** Outbound document delivery via `send_document_human`. Inbound phone-side input is text-only — no multimodal injection (screenshots, audio) into a session.
- **Request/response model.** `ask_human` is a synchronous blocking call. No streaming or duplex transport.

---

## 16. Related repos and docs

- `plugin/skills/switchboard/SKILL.md` — agent-facing protocol reference (away-mode rules, tool signatures, conversation lifecycle hints).
- `CLAUDE.md` (project root) — agent orientation and project tour for working in this repo.
- `README.md` — the full env-var reference, Android build/pairing, and RTDB-rules setup; several details this doc only summarizes live there in full.
- `dashboard/` — Operator, the browser cockpit served at `/dashboard` (§1, §5).
- `watchtower/` (with its own `README.md`) — the Windows taskbar widget that renders what `/stats` reports (§1, §5).
- `database.rules.json` — the RTDB security rules, a required deploy artifact; the server audits the deployed rules loudly at startup for placeholder/test-mode configuration.
- `docs/superpowers/specs/` — dated design history. Not authoritative for current behavior; preserved for the reasoning trail. The retired open-conversation model — the `open_conversation` and `enter_conversation` tools, the `open_conversation_id` singleton pointer, and the lobby-hold / lobby-timeout branches — appears only in these dated specs and nowhere in the current code. It was replaced by `join_conversation` plus the ref-less join candidate rule (§2.4) during 2026-07 work. A reader who encounters that vocabulary in a dated spec should treat it as historical, not current.
