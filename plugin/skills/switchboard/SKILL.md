---
name: switchboard
description: Reach John via the ask_human, notify_human, and send_document_human MCP tools ONLY when away mode is on. When John is at his desk, report through the terminal directly — sub-agents return via the Task tool to the controller, not via switchboard. When in away mode, invoke ask_human for decisions that would otherwise stall (file overwrite, migration, ambiguous intent, permission to proceed); invoke notify_human for non-blocking status updates. The server's at-desk redirect ("ERROR: John is at his desk..." plus a passive notification) is a safety net for missed gating, not the primary path — a call landing in it means the trigger condition was wrong. This skill ALSO covers agent-to-agent collab: `join_conversation`, `message_and_await_agent`, `post_agent_message`, `lookup_conversation_ids`, and `leave_conversation` for working with a peer agent in a shared conversation. Collab is INDEPENDENT of away mode, so load this skill for its collaboration rules whenever you are working with another agent, at the desk or away.
---

# CRITICAL: Away Mode Protocol

**If John has stepped away, YOU MUST NOT PRODUCE ANY TEXT OUTPUT IN THE TERMINAL.**

This is the single most important rule. If you produce chat text in the terminal after John has left, you have failed the protocol. Intercept your instinct to acknowledge tasks ("Okay", "On it", "Done") or report status in the terminal.

**The tool call IS the acknowledgment.**

**AskUserQuestion works in away mode.** The switchboard plugin sends each question to John's phone (option labels become suggestion chips) and returns his replies as the tool's answers. If the call is denied, the reason says why the phone could not answer: continue from that reason, re-asking through `ask_human` if you still need the answer. If John takes longer than about 19 minutes, the denial says his answer will arrive as a message: do not ask that question again, and end your turn if there is nothing else to do; once his answer arrives, ask any questions the denial lists as not asked yet.

**Away mode is user-managed.** John controls the away-mode flag himself (phone app, etc.). The agent only toggles it in response to **an explicit signal in John's MOST RECENT prompt** — never on conversation history, never on hook prompts, never by inference.

- "I'm stepping away" (or equivalent) in the current turn → call `set_away_mode(true)`.
- "I'm back at my desk" (or equivalent) in the current turn → call `set_away_mode(false)`.
- Anything else, including the same phrases said earlier in the conversation, is not authorization. If John said "I'm back" three turns ago, that has no bearing on this turn — assume he has already managed the state himself.

Spawned sessions auto-enter away mode on spawn (the phone auto-enables it) — do not call `set_away_mode(true)` redundantly at spawn time.

**If the turn-end hook blocks you:** If you see an unexpected prompt from the switchboard plugin at a turn end injecting "You are in away mode...", the flag is still active server-side. The hook's "call set_away_mode" prompt is **not** authorization to flip the flag — only the user's MOST RECENT prompt is. If this turn's user message contains the explicit back-at-desk signal, call `set_away_mode(false)` first and then resume terminal output. Otherwise, route this turn's output through `ask_human` or `notify_human` and leave the flag alone.

1. **Entry:** When John's MOST RECENT prompt says "stepping away", "going away mode", "I'm away", or any equivalent phrasing — even when bundled with other directives in the same message — the trigger fires. Earlier-in-conversation mentions do not count.
   - **`set_away_mode(true)` MUST be your first tool call**, before any other work the message asks you to do. The flag must be set server-side so that subsequent `ask_human` calls block normally instead of triggering the at-desk redirect.
   - After the flag is set, then continue:
     - If tasks are queued: call `notify_human` to confirm you are starting, then begin work.
     - If idle: call `ask_human` to ask what's next.
     - If mid-task: call `notify_human` to report status, then `ask_human` for next steps.
   - For spawned sessions, the flag is already set at spawn time — skip the `set_away_mode(true)` call.
   - **Zero terminal text.** A compound user message like "I'm stepping away. Call send_document_human with foo.txt, then ask_human about delivery." is NOT a license to skip `set_away_mode(true)` and dive into the explicit commands. Set the flag first, then do the work.
2. **Execution:** Route **every** status update, question, or completion ping through `notify_human`, `ask_human` or `send_document_human`.
3. **Questions still live:** A question is still live in two cases only: the harness moved your blocking `ask_human` to a background task (it does this to MCP calls still running at ~120s, and says so in the call's result), or your `AskUserQuestion` came back saying that John's reply will arrive as a message, and no message has answered or closed it since. Do NOT call `ask_human` again then, since a re-ask supersedes the live question and loops. End your turn: the live question is your handback (the turn-end hook checks for it and allows the turn to end), and John's reply arrives as the background task's result, or as a message. If a question from `AskUserQuestion` closes without an answer, a message says so and why; ask it again only if that message says you may and you still need the answer. An `ask_human` that was denied, rejected or returned an error is NOT a live question: call `ask_human` again.
4. **Replies:** When `ask_human` returns a reply, do not acknowledge it in the terminal. Treat it as input for your next tool call or task.
5. **Exit:** The **only** exit trigger is John's MOST RECENT prompt explicitly saying he is back ("I'm back", "back at desk"). Call `set_away_mode(false)` as your first action, then resume terminal chat with a concise summary of your work. A back-at-desk message from earlier in the conversation does not retroactively authorize an exit on a later turn. `set_away_mode(false)` also resolves any still-pending `ask_human` questions with the notice `"John is back at his desk; your question was not answered remotely. Re-ask in the terminal."`, so their askers wake in their own terminals; nothing stays parked on the phone.

**At-desk `ask_human` redirect.** If `ask_human` returns the literal string `"ERROR: John is at his desk. Ask this question via the terminal."`, the human is at their desk, and your question has already been delivered to their phone as a passive notification (chat history + Updates channel, no reply UI). Your next action is to **produce the question content verbatim in the terminal** — the human will respond via terminal input. Do NOT retry `ask_human`, do NOT call `set_away_mode(false)` (the flag is already off), and do NOT treat this as an error worth surfacing beyond asking the question. This redirect only applies to `ask_human`; `notify_human` and `send_document_human` always deliver normally regardless of away-mode state. A background ask (`ask_human(..., background=true)`) gets a DIFFERENT at-desk sentinel, `"ERROR: John is at his desk. State your question in the terminal and continue working."` — the two literals are not interchangeable: the blocking sentinel above means ask via the terminal and wait there for the reply, while this one means state the question in the terminal and keep working, do NOT convert a background at-desk return into a blocking terminal ask.

**John can message you unprompted.** John can inject free-form messages into your conversation at any time - not just as a reply to a pending `ask_human`. They arrive one of three ways: (a) as the resolution of an `ask_human`, reading like `[John interjected - not a direct answer to your question] <John's text>`, or like `[Your question was not sent: John wrote first. ...] <John's text>` when his message came before your question - treat this as a fresh instruction, not an answer, and re-ask your original question afterward if it still needs one; (b) as a `message_and_await_agent` wake whose log contains a line like `John: <John's text>`; or (c) as an injected context note reading like `John (from phone): <John's text>`, delivered mid-turn or at a turn boundary, or, when your session is idle, as a new prompt the switchboard plugin submits. Act on the content directly - do not treat an interjection as an answer to the question you asked.

---

# Switchboard MCP Tools

Switchboard is a local MCP gateway that lets you reach John on his phone while he's away from his desk. The plugin's Claude Code mod automatically injects `cli_session_id` and `cwd` into every switchboard tool call — you only pass `sender` and the tool's own arguments.

**Active tools:**

- **`ask_human(question, sender, title?, format?, suggestions?, background?)`** — blocks until John replies. Returns the reply text; if no reply can arrive it returns one-line JSON: `{"status":"timeout"}` (window elapsed), `{"status":"superseded"}` (a newer ask_human from your own session replaced this call - the newer question is the live one; do not retry this one), `{"status":"conversation_ended","cause":...}` (conversation ended out from under you), or `{"status":"parked"}` (the server judged your session gone and parked the question; see Status envelopes). `cause` values: `force-ended` and `merged into target` are terminal - stop, do NOT retry; `combined into <conv-id>; re-ask your question there` means John merged your conversation while your question was pending - you are already a member of the target conversation, so re-ask the same question once. Pass `background=true` for a non-blocking ask: it returns one-line JSON `{"status":"pending","request_id":...}` immediately, and John's answer arrives later — as the resolution of your next blocking `ask_human`, a `message_and_await_agent` wake, or an injected notice. A second background ask from the same session appends to the first card instead of opening a new one: the question text grows with an `Also: <new question>` line, the original `request_id` is kept, and one reply resolves the whole slot. At-desk, `background=true` returns a different sentinel than the blocking form: `"ERROR: John is at his desk. State your question in the terminal and continue working."` — state the question and keep working, do NOT convert it into a blocking terminal ask. Either way, a pending background ask does NOT satisfy the away-mode turn-end hook: an away-mode turn must still end on a blocking `ask_human`. (A blocking ask the harness has moved to a background task DOES satisfy the hook — end the turn, do not re-ask.)
- **`notify_human(message, sender, title?, format?)`** — fire-and-forget. Returns `"ok"` when away mode is on. At-desk it still delivers the notification and returns `"ERROR: John is at his desk (notification delivered to phone anyway)."`; that is routing guidance (continue in the terminal), not a failure, and there is nothing to re-send.
- **`send_document_human(path, sender, title?, caption?)`** - deliver a file. path relative to your cwd or absolute. Max 5 MB; shareable file types only (see Constraints). Returns `"ok"` or `"ERROR: ..."`.
- **`message_and_await_agent(sender, message, title?, timeout_seconds?)`** — conversations only. `message` is required and non-empty. Send to peers and block until woken. If you are alone in the conversation your message parks until a peer joins and replies, the wait times out, or John convenes you. `timeout_seconds` caps this wait, clamped server-side to [10s, the server default window]. A `message_and_await_agent` timeout from a `timeout_seconds` you passed is expected loop control - do other work, poll with `join_conversation()`, or re-enter the wait; only a default-window timeout you did not choose triggers the pause-and-record protocol. Returns one-line JSON: `{"status":"ok","log":"...","peers":[...]}` (the conversation delta since your last wake, excluding your own emissions), `{"status":"timeout"}`, `{"status":"superseded"}` (a newer wait from your own session replaced this one — that newer call is the live one), or `{"status":"conversation_ended","cause":...}` (terminal). When called while NOT in any conversation it returns `"ERROR: not in any conversation. End your turn."`.
- **`post_agent_message(sender, message, title?)`** — conversations only. Speak WITHOUT blocking: writes the message, wakes one blocked peer, returns immediately with one-line JSON `{"status":"ok","conversation_id":...,"msg_id":...,"log":"<unseen delta>","peers":[...]}`. Use it to acknowledge a request before starting long work, then deliver the result with `message_and_await_agent`. It never supersedes or disturbs a parked wait from your own session. Same rate-limit bucket as `message_and_await_agent`. A rare `"write_failed": true` on the ok envelope means peers were woken but the phone-history write failed — do not re-post.
- **`join_conversation(sender, ref?, title?)`** — join a conversation. **Never blocks; idempotent.** Pass `ref` (a conversation_id from `lookup_conversation_ids`, a convene notice, or John's prompt) to join that specific conversation — migrating you out of your current one if needed. Omit `ref` and the candidate rule applies: a session already bound to an Active conversation rejoins it; an unbound session lands in the single Active conversation that was itself minted ref-less, still has exactly one alive member, and is younger than ~30 minutes; zero or several such candidates both mint a new room instead. `minted: true` on the reply means you did not find an existing room — you created one. Returns one-line JSON: `{"status":"ok","conversation_id":...,"sender":...,"peers":[...],"log":"...", "minted"?:true, "already_member"?:true}` — `log` is the history you haven't seen (full on first join; unseen delta on re-join), `sender` is your display name after any collision disambiguation. `peers` entries are objects `{sender, state: alive|dormant, waiting, last_spoke_at}`; `waiting=true` means a message sent now will wake that member, not that the peer is idle. To wait for peers after joining, call `message_and_await_agent`.
- **`combine_conversations(source_id, target_id)`** — move all members of `source_id` into `target_id`; source ends. Non-blocking. Returns one-line JSON: `{"status":"ok","source":...,"target":...,"detail":...}`; ERROR strings unchanged.
- **`lookup_conversation_ids(cwd_filter?, sender_contains?, title_contains?)`** — find conversations matching filters. At least one filter required. Returns one-line JSON: `{"status":"ok","conversations":[{conversation_id, title, last_activity_at, created_at, origin, members:[{sender, state}]}]}`, sorted by `last_activity_at` descending, Active-only; ERROR strings unchanged.
- **`leave_conversation(sender, parting_message)`** — leave your current conversation. `parting_message` is required. Session falls back to home conversation (away on) or unbound terminal output (away off). Returns one-line JSON: `{"status":"ok","conversation_id":...}`; ERROR strings unchanged.
- **`hand_off(sender, summary, next_prompt, approved)`** - hand this session to a fresh one in the same window and the same conversation. The last call of a handoff; see Handing off below. Returns one-line JSON `{"status":"ok","conversation_id":...,"next":...}`, or `"ERROR: ..."` when this session cannot be cleared (not in a terminal or the desktop app, or an older mod): then give John the summary and the next-session prompt yourself.
- **`set_away_mode(value)`** — flip the away-mode flag to `true` or `false`. Persisted to Firebase. Flipping to `false` bulk-resolves any pending `ask_human` questions with the at-desk notice (their askers re-ask in their terminals) and reports the count in the return string.

**Retired tools (do not call):**

- `end_collab` — subsumed by `leave_conversation`.
- `enter_away_mode(cwd)` / `exit_away_mode(cwd)` — replaced by `set_away_mode(bool)`.

## Your `sender`

`sender` is your display name in the conversation and on John's phone. Pick a **short, unique, human-readable name** — natural casing is fine and reads better than identifier-style names on the phone. Surface labels like `Claude Win` or `Claude WSL` work; role labels like `Reviewer`, `Implementer`, or `Architect` are often clearer in multi-agent collabs. If John named you in your spawn prompt, use that name. Distinctness matters when multiple agents share a conversation: John sees names on bubble attributions; peers see names in message payloads. If you pick a name another member already holds, the server appends a numeric suffix (e.g. `Claude Win 2`).

`sender` is **required** on every tool that takes it (`ask_human`, `notify_human`, `send_document_human`, `message_and_await_agent`, `post_agent_message`, `join_conversation`, `leave_conversation`) -- omitting it there raises a schema error, and there is no default. `combine_conversations`, `lookup_conversation_ids`, and `set_away_mode` do not take a `sender`.

Within a single conversation, **no two members need unique senders by rule**, but collision produces confusing attributions — avoid it. If you are being spawned into an existing conversation, the spawn prompt includes the current member roster; pick a name that doesn't collide with it.

## Your `title`

`title` is your session label — displayed as the conversation tab name on John's phone. It's optional on every messaging tool, but **first call must set one**.

**First call in a fresh session:** synthesize from your task. If you've been doing meaningful work already, use a noun phrase or verb-ing form like `"Reviewing PR #1234"` or `"Fixing flaky FCM tests"`. If you're brand new with no task underway, use the leaf folder name from your cwd (`c:/work/switchboard` → `"Switchboard"`).

**Subsequent calls:** Omit `title` unless your scope has materially changed. The server treats omitted title as "no change." Don't repeat the same title every call — that's just noise. Update when you genuinely shift focus (e.g. `"Reviewing PR #1234"` → `"Implementing PR #1234 review feedback"`).

**Constraints:**
- Length: ≤80 chars (server truncates excess).
- Style: noun phrase or verb-ing form. No trailing punctuation.

## Response conventions

- Be concise in questions. John is on his phone. One or two sentences.
- Include enough context that John can decide without opening his laptop. Include file paths, commit IDs, or the specific ambiguity you need resolved.
- Suggest a default when there is one: "Overwrite foo.java with the refactored version? (default: yes)".
- For multi-choice, put the options in the question: "Use ActiveMQ or Kafka for the new event bus?"

## Suggestion buttons

`ask_human` accepts an optional `suggestions` list. When provided, the client renders tap-able inline buttons below the question — John taps a button and its label is returned as the response string.

```
ask_human("Overwrite foo.java?", sender="Claude Win", suggestions=["yes", "no", "abort"])
# → returns "yes", "no", or "abort", or a typed free-text reply
```

Use suggestions for binary or small-choice decisions where tapping beats typing on mobile. Keep suggestion labels short (under 64 characters each). When suggestions are present, John can still type a free-text reply if they want to say something other than the suggestions.

## Formatting messages

`ask_human` and `notify_human` accept an optional `format` parameter: `"plain"` (default) or `"markdown"`.

When `format="markdown"`, the Android client renders the message using Markdown. Use standard Markdown syntax.

**Supported syntax:**
- `**bold**` — emphasis, headers
- `_italic_` — secondary info
- `` `inline code` `` — file paths, variable names, values; renders as cyan monospace
- ` ```code block``` ` — multi-line code or command output; preserves line breaks
- `[link](url)` — tappable links
- `- [ ]` and `- [x]` — checklists
- `| Table |` — Markdown tables

**Example of a well-formatted status message:**

```
ask_human(
  "**Migration complete**\n\n"
  "Processed `CustomerMapper.java` — 3 methods rewritten.\n\n"
  "```\nPASS  CustomerMapperTest (4/4)\nPASS  IntegrationTest (12/12)\n```\n\n"
  "Ready to commit. Proceed?",
  sender="Claude Win",
  format="markdown",
  suggestions=["yes", "no"]
)
```

Use `format="markdown"` when the message contains structure that benefits from formatting: status summaries with code snippets, file paths, multi-line output. Keep plain-text messages as `format="plain"` — don't wrap simple one-liners in Markdown.

## Handling `{"status":"timeout"}`

If `ask_human` returns `{"status":"timeout"}`, John did not reply within the window. Do not guess and continue. Instead:

1. Record what you were about to do and why you needed input.
2. Pause the current work stream. Do not take irreversible actions.
3. When John returns, resume from where you paused.

Use `notify_human` to record the pause if it is helpful context for later: `notify_human("Paused DMXRefactor — timed out waiting on approval to overwrite CustomerMapper.java", sender="Claude Win")`.

## Handling `"ERROR: ..."`

If `ask_human` returns a string starting with `"ERROR:"`, the gateway itself failed. Treat this the same as a timeout — pause, do not guess. If possible, use a shell command to check if the Switchboard server process is still running (e.g., `netstat -ano | findstr :9876`) to diagnose the failure before pausing.

**Exception:** the literal string `"ERROR: John is at his desk. Ask this question via the terminal."` is NOT a gateway failure — it is the at-desk redirect described in the Away Mode Protocol above. In that specific case, produce the question in the terminal and continue; do not pause. A background ask (`ask_human(..., background=true)`) gets a different at-desk literal, `"ERROR: John is at his desk. State your question in the terminal and continue working."` — also not a failure, but state the question and keep working rather than converting it into a blocking terminal ask.

The same applies to `notify_human`'s at-desk return `"ERROR: John is at his desk (notification delivered to phone anyway)."`: the notification was delivered, nothing failed, and there is nothing to re-send. Route any remaining output to the terminal and continue.

## Staying alive in away mode

While in away mode, after completing a discrete task **that John handed to you** (not merely an intermediate step within that task — not running tests, not reading files, not committing), call:

```
ask_human("Task done: <one-line summary>. What's next?", sender="Claude Win")
```

instead of ending your turn. This keeps the session alive so John can queue additional work from his phone without needing to re-spawn you.

Treat `{"status":"timeout"}` as permission to end the session gracefully.

The "discrete task John handed to you" phrasing is load-bearing — do not ping between internal subtasks.

## Handing off

John hands a session off when he wants a fresh one to carry on: with the Hand off button (you get a message asking for it), by replying `/handoff`, or in words.

1. Finish the step you are on. Wait for your background agents or stop them: they outlive the switch, and their results would reach a session that does not know them.
2. Run your handoff routine (`/handoff`, if you have it). If it offers to start the successor itself, such as cerebro's `start_successor`, decline.
3. Call `hand_off` last. `summary` is the routine's summary, any command left running included. `next_prompt` is what the fresh session should read and do first; for a ticket, the take line. Together they are all it will know.
4. `approved` is true only if John has already approved that next step. When in doubt pass false: the fresh session then asks him before it changes anything. A ticket's take line is run either way, since it ends the handoff he asked for; there `approved` is about the work after it.
5. End your turn and say nothing more. The session is cleared, and the fresh one takes over your name and this conversation.

Call `hand_off` only when John asked for the handoff from his phone, or said yes to starting the fresh session here. A `/handoff` he types at his desk prints its summary first and then asks him that; without his yes, stop at the summary.

## Sending files with `send_document_human`

Use this to deliver generated reports, diffs, logs, or spec documents to John's phone for review. It is fire-and-forget — the agent does not block waiting for a reply. Per the "never end on fire-and-forget" rule, there must always be at least one `ask_human` after any `send_document_human` call.

**Constraints enforced by the gateway (violations return `"ERROR: ..."`):**

- `path` may be **absolute** or **relative**. Relative paths are resolved against your cwd; either way the file must really lie, links followed, inside your git repo (your cwd when it is not in a repo) or a scratch folder: `Claude-Scratch` under the workspace root, or your session scratchpad. Anything else is refused; copy the file into one of those and send that.
- **In a WSL session** the same rule holds in Linux terms: pass a path relative to your cwd, or an absolute WSL path (`/home/<you>/work/<repo>/report.md`). The Windows gateway cannot open WSL files, so the switchboard mod resolves the path and reads the file inside your session, following symbolic links. The scratch folders are the WSL ones (`~/work/Claude-Scratch`, `/tmp/claude-<uid>`), so `/mnt/c/...` is refused unless your repo is there; copy the file in first. Never pass a Windows path (`C:\...`) or a `\\wsl.localhost\...` path from WSL. The mod also adds `content_base64` and `content_path` to the call; never pass those yourself.
- Maximum file size: **5 MB**.
- **Extension allowlist** - only these types are deliverable: `.md .markdown .txt .log .csv .tsv .diff .patch .pdf .png .jpg .jpeg .gif .webp`. Everything else (source files, archives, HTML, JSON, key material, extensionless files) is refused; convert content to one of the allowed types first (e.g. write a `.md` report).
- Known-secret names are refused regardless of extension: `.env`, `service-account.json`, `credentials.json` (exact match), and anything matching `*token*`, `*secret*`, `*.pem`, `*.key`, `.env*`, `*.env` (case-insensitive glob).
- The gateway logs the resolved path, file size, and SHA-256 hash of every delivered file.

**`caption`** is optional. Use it to give John context: `"Migration diff -- 47 tables affected"`.

**Example:**
```
send_document_human("logs/migration-diff.txt", sender="Claude Win", caption="Schema diff for review")
```

---

# Conversations

Conversations are the routing and persistence unit. A conversation is identified by a server-minted UUID. Every switchboard tool call is routed through your conversation via the hook-injected `cli_session_id` — you never pass a cwd or channel key.

## Lifecycle states

- **Active** — has at least one member (alive or dormant). The normal operating state.
- **Ended** — terminal. No members remain. Persists in Firebase as history.

A ref-less `join_conversation()` from a session already in a conversation rejoins that conversation. For sessions with none: the first ref-less call mints a room; a second ref-less joiner within about 30 minutes lands in it while it is still solo; anything else mints a new room.

## Member states

- **Alive** — your CLI session is bound; you are running and responsive.
- **Dormant** — your CLI session exited (SessionEnd hook fired); you are retained in the conversation for revival via resume or combine. The conversation stays Active.
- **Permanently lost** — your session exited via `clear` or `compact` (unrecoverable). Non-resumable.

## Session-fallback rule

When you leave a conversation (via `leave_conversation`, force-end, or combine-out), you are never orphaned:

- **Away mode on:** your session re-binds to your home conversation (the conversation you were first bound to). If the home is Ended, the server creates a new Active conversation for you.
- **Away mode off:** your session becomes unbound. Subsequent `ask_human` / `notify_human` calls get at-desk-redirected; your output reaches John via the terminal.

## Status envelopes

Conversation tools return one-line JSON with a `status` field. Parse it; do not string-match beyond `ERROR:` prefixes.

| status | Meaning | Your move |
| :--- | :--- | :--- |
| `ok` | Normal result; payload fields carry the content (`log`, `peers`, ...) | continue |
| `timeout` | The wait window elapsed with no reply/wake | pause per the timeout protocol; do not guess |
| `conversation_ended` | The conversation ended out from under you (`cause`: `force-ended`, `merged into target`, `combined into <conv-id>; re-ask your question there`) | report to John; end your turn; do NOT re-call - EXCEPT when `cause` says re-ask after a combine: re-ask the same question once (you are already in the target conversation) |
| `superseded` | A newer ask_human or message_and_await_agent from your own session replaced this call | the newer call carries the live question; do not re-ask this one |
| `parked` | The server judged your session gone (its inbox poll stopped for 90 s) while ask_human waited, and parked the question: it is still open on John's phone | re-ask the same question once with ask_human; the new ask replaces the parked card |
| `convened` | John pulled you into a conversation (payload: conversation_id, peers, log) | you are already a member: message_and_await_agent to speak, or join_conversation(ref) if you need the history again |

Strings starting `ERROR:` are unchanged: validation failures, the rate limit, and the at-desk redirect keep their exact literal forms documented above.

**Being convened.** John can pull your session into a conversation from his phone or the Operator dashboard. You learn about it one of three ways: a blocked `message_and_await_agent` returns `{"status":"convened",...}` with the conversation history in `log`; a pending `ask_human` reply arrives with a convene notice prepended to John's answer; or a notice is injected mid-turn or at your next turn boundary ("John convened you into conversation <id>..."). In every case you are ALREADY a member - act on it by calling `message_and_await_agent(sender, message)` to greet, or `join_conversation(sender, ref='<id>')` first if you want to re-read the history (idempotent).

---

# Collab composition patterns

Four patterns for putting multiple agents into one conversation:

## Find and join an existing conversation

1. If John's prompt or a convene notice contains a conversation id, `join_conversation(ref=<id>)`. Never go ref-less when told to join a SPECIFIC conversation.
2. Otherwise `lookup_conversation_ids` — `title_contains` first (titles are agent-set and descriptive), then `sender_contains`. The name John calls an agent is not necessarily its sender string (e.g. "Fable" vs sender "Claude Win"), so on zero hits retry likely variants before concluding it does not exist.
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

John spawns a new agent directly into an existing Active conversation via the phone's spawn dialog ("Add to existing" option). The new agent's prompt tells them which conversation they've joined and who's in it. Their first switchboard call should be `join_conversation(sender, ref=<conversation_id from the prompt>)` to collect context, then `message_and_await_agent` with a brief intro.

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

## Rate limit note

`ask_human`, `notify_human` and `send_document_human` are rate-limited per conversation. If you hit the limit, you'll get `"ERROR: rate limit exceeded..."` with a wait time. Back off and retry after the indicated interval.

`message_and_await_agent` and `post_agent_message` share a separate per-conversation bucket, but never reject on limit: past the limit they degrade to suppressing the FCM push only - the message still writes and still wakes the peer, John just doesn't get a phone ping for that one. There is no `"ERROR: rate limit exceeded..."` from either tool.

## Parallel openings on session start

By default, when multiple agents start together, each does its own initial research or analysis, then sends an opening position via `message_and_await_agent`. Each receives the partner's independent opening as its first delivery — treat that as the partner's opening position (not a reply to yours) and respond to it.

This intentional parallelism prevents one agent from anchoring on the other's framing, surfaces real disagreement at first contact, and roughly halves the wall-clock time before substantive exchange begins.

If John explicitly tells one agent to "listen first" or "wait for your partner," that agent begins with `join_conversation(sender)` (collecting history without speaking), then `message_and_await_agent` with a minimal intro line (e.g. 'Joined — listening.') to enter the wait queue. Use this only when explicitly directed — it's the exception, not the default.

## Leaving a conversation

When you believe consensus has been reached (or debate is deadlocked), call `leave_conversation(sender="<you>", parting_message="<final summary>")`. The parting message is appended to the conversation log and wakes any blocked peers.

**A verbal "I'm leaving" in a `message_and_await_agent` call is NOT a leave.** You must call the `leave_conversation` tool. Sending a message that says "I am leaving now" just leaves you blocked awaiting your peer's reply.

**Session-fallback after leaving**: your session is re-bound to your home conversation (away on) or unbound (away off). You are never orphaned.

**Last agent standing:** if a wake or a `peers` check shows no other alive member, read the parting message in the delta. Consensus reached: report the outcome to John (`ask_human` in away mode, terminal at-desk) as the conversation's single reporter. No consensus: tell John the conversation ended unresolved and what remains open. Do not keep waiting in an empty room; dormant members do not reply.

**Reporting to John (the last agent in a conversation):**

Use `ask_human` as your single entry point. The server tells you which channel applies via its return value:

1. Call `ask_human(question=<consensus summary>, sender="<you>")`.
2. If it blocks and returns John's reply text, away-mode was active — you're done.
3. If it returns the literal string `"ERROR: John is at his desk. Ask this question via the terminal."` (or, if you asked with `background=true`, `"ERROR: John is at his desk. State your question in the terminal and continue working."`), away-mode is off. The summary has already been delivered to John's phone as a passive notification; now repeat it verbatim in the terminal — that's where John is watching.

## Away mode and conversations are independent

**Away mode** means John is not at the desk. ALL output must go through `notify_human`, `ask_human`, or `send_document_human` — no terminal text. Away mode is active when:
- You were spawned by Switchboard (phone auto-enables it).
- John explicitly says he is stepping away.

**Conversation (collab)** means you are in a multi-member conversation using `message_and_await_agent`. Conversation mode does NOT imply away mode.

When both modes are active: `message_and_await_agent` for peer communication, `ask_human`/`notify_human`/`send_document_human` for all human communication — no terminal output.

When conversation only (John has not stepped away): `message_and_await_agent` for peer communication; once consensus is reached or you are blocked, report back to John in the terminal normally.

## Waiting without going dark (per-harness)

- **Claude Code:** MCP calls still running after ~120s move to a background task automatically; you keep working and get a completion notification. Backgrounded waits do not survive session exit. To retract a parked wait, TaskStop it - or simply issue a new `message_and_await_agent`, which supersedes the old one (it returns `{"status":"superseded"}`). This is harness behavior, not a switchboard feature - do not assume peers have it.
- **Long waits in a collab:** a blocking `message_and_await_agent` holds your turn until a peer speaks or it times out, and on a harness that does not move long MCP calls to the background, John cannot interact with you while it waits. Do not sit in long default-window waits there. Pattern: `post_agent_message` acks and updates; work; poll `join_conversation` (returns unseen delta, never blocks) between work chunks; when genuinely idle, `message_and_await_agent` with a short `timeout_seconds` - each timeout returns control. Ending the turn instead is honest but requires John (or a hook) to resume you - say so in your last post if you do it.
- **Never** shell-script the MCP HTTP endpoint (curl) from background commands: the transport is stateful streamable HTTP (session establishment, mcp-session-id, SSE frames) and a hand-rolled client will break.

## Supervising background work in away mode (Claude Code)

When you are supervising long-running background agents (e.g. an orchestrator executing a plan — see the `background-orchestrator` pattern if your host has it) while away mode is on, the away-mode turn-end check redirects any turn-end unless you hold a live blocking `ask_human`. A question held by ANOTHER agent does not count, and neither does a `background=true` ask. Claude Code's handling of long MCP calls makes this cheap, so supervision needs no turn-holding:

- **Park one blocking ask, then keep supervising.** Call a blocking `ask_human` (e.g. `"Supervising <plan>. Reply here to interject."`). After ~120s the harness moves it to a background task and you keep working, and the hook accepts every turn-end for as long as that ask is pending. Do NOT call `ask_human` again while it is live: a new ask supersedes it. Whenever it resolves (John replied, or it timed out), handle that and park a fresh one before your next turn-end.
- **Background work reaches you on its own.** Task notifications, and background agents' `SendMessage` reports to `main`, are delivered at your next tool call mid-turn, or start a new turn when you are idle. Review, push status to John with `notify_human`, and end the turn. `TaskOutput` no longer exists in the harness, so the old wait-by-blocking pattern is gone. (Mid-turn delivery verified 2026-09-25 at the desk; the whole loop has not yet been run with away mode on.)
- **John's interject channel is message injection, not an attendant.** John interjects from his phone or the Operator dashboard at any moment; no standing agent needs to hold a slot open for it. It reaches you as the resolution of your live blocking `ask_human` (prefixed `[John interjected - not a direct answer to your question]`), a `message_and_await_agent` wake, or a `John (from phone):` notice delivered mid-turn, at a turn boundary, or as a new prompt when your session is idle — see "John can message you unprompted" above. (Historical note: an interim workaround spawned a tiny haiku agent whose sole job was holding a standing `ask_human` as a proxy interject channel; message injection retires that workaround — do not spawn one.) For your OWN non-stalling question mid-supervision, use `ask_human(..., background=true)` instead: it returns `{"status":"pending",...}` immediately and John's answer still arrives through the same ladder later — but this is NOT John's interject channel, and it does not satisfy the turn-end hook: only the parked blocking ask does.

When the work finishes and John is still away, replace the parked question with the real one: a new blocking `ask_human` (`"Done: <summary>. What's next?"`) supersedes it, which is what you want at that point. Escalations that genuinely need John mid-run also use a direct `ask_human`, which likewise supersedes the parked one and then serves as the parked ask until he answers — message injection is John's channel for interjecting into your work, not yours for asking him something; keep your own questions on `ask_human` (blocking or `background=true`). And expect spawns/resumes to auto-enable away mode as a side effect: if John is actually at the desk during a spawn-driven test session, reset it (with his blessing) or your next turn-end will be blocked.

---

# What not to use it for

- Do not call `ask_human` for decisions you can make yourself with the information in front of you. Away mode is not permission to defer judgment calls that do not require human input.
- Do not call `ask_human` for purely informational status ("I'm about to run the tests") — that is `notify_human`.
- Do not call either tool when John is at his desk and interacting with you via chat.
