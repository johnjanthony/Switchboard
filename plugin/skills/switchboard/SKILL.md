---
name: switchboard
description: Reach John via the ask_human, notify_human, and send_document_human MCP tools ONLY when away mode is on. When John is at his desk, report through the terminal directly — sub-agents return via the Task tool to the controller, not via switchboard. When in away mode, invoke ask_human for decisions that would otherwise stall (file overwrite, migration, ambiguous intent, permission to proceed); invoke notify_human for non-blocking status updates. The server's at-desk redirect ("ERROR: John is at his desk..." plus a passive notification) is a safety net for missed gating, not the primary path — a call landing in it means the trigger condition was wrong. This skill ALSO covers agent-to-agent collab: `join_conversation`, `message_and_await_agent`, `post_agent_message`, `lookup_conversation_ids`, and `leave_conversation` for working with a peer agent in a shared conversation. Collab is INDEPENDENT of away mode, so load this skill for its collaboration rules whenever you are working with another agent, at the desk or away.
---

# CRITICAL: Away Mode Protocol

**If John has stepped away, HE SEES NOTHING YOU WRITE IN THE TERMINAL.** Everything meant for him goes through a switchboard tool. The one exception is the closing message the switchboard plugin asks you for at the end of a turn: it sends that to his phone (see Ending a turn in away mode).

This is the single most important rule. Chat text in the terminal after John has left reaches nobody. Intercept your instinct to acknowledge tasks ("Okay", "On it", "Done") or report status in the terminal.

**The tool call IS the acknowledgment.**

**AskUserQuestion works in away mode.** The switchboard plugin sends each question to John's phone (option labels become suggestion chips) and returns his replies as the tool's answers. If the call is denied, the reason says why the phone could not answer: continue from that reason, re-asking through `ask_human` if you still need the answer. If John takes longer than about 19 minutes, the denial says his answer will arrive as a message: do not ask that question again, and end your turn if there is nothing else to do; once his answer arrives, ask any questions the denial lists as not asked yet.

**Away mode is user-managed.** John controls the away-mode flag himself (phone app, etc.). The agent only toggles it in response to **an explicit signal in John's MOST RECENT prompt** — never on conversation history, never on hook prompts, never by inference.

- "I'm stepping away" (or equivalent) in the current turn → call `set_away_mode(true)`.
- "I'm back at my desk" (or equivalent) in the current turn → call `set_away_mode(false)`.
- Anything else, including the same phrases said earlier in the conversation, is not authorization. If John said "I'm back" three turns ago, that has no bearing on this turn — assume he has already managed the state himself.

Spawned sessions auto-enter away mode on spawn (the phone auto-enables it) — do not call `set_away_mode(true)` redundantly at spawn time.

**The plugin's away note:** a text that begins "John is away, on his phone, and sees nothing of this terminal." comes from the switchboard plugin, by itself after a turn that ended without a question, or below a message of John's. It says how to end the turn. Do what it says: call `ask_human` if you need a decision, or else write the message it asks for as your plain reply, which goes to his phone. It also means that the flag is still on server-side, and it is **not** authorization to flip it — only John's MOST RECENT prompt is. If that prompt contains the explicit back-at-desk signal, call `set_away_mode(false)` first and then resume terminal output.

1. **Entry:** When John's MOST RECENT prompt says "stepping away", "going away mode", "I'm away", or any equivalent phrasing — even when bundled with other directives in the same message — the trigger fires. Earlier-in-conversation mentions do not count.
   - **`set_away_mode(true)` MUST be your first tool call**, before any other work the message asks you to do. The flag must be set server-side so that subsequent `ask_human` calls block normally instead of triggering the at-desk redirect.
   - After the flag is set, then continue:
     - If tasks are queued: call `notify_human` to confirm you are starting, then begin work.
     - If idle: call `notify_human` to confirm, and end your turn. His next message wakes you; do not ask what's next.
     - If mid-task: call `notify_human` to report status, and carry on. Use `ask_human` only for a decision you need.
   - For spawned sessions, the flag is already set at spawn time — skip the `set_away_mode(true)` call.
   - **Zero terminal text.** A compound user message like "I'm stepping away. Call send_document_human with foo.txt, then ask_human about delivery." is NOT a license to skip `set_away_mode(true)` and dive into the explicit commands. Set the flag first, then do the work.
2. **Execution:** Route **every** status update, question, or completion ping through `notify_human`, `ask_human` or `send_document_human`.
3. **Questions still live:** A question is still live in two cases only: the harness moved your blocking `ask_human` to a background task (it does this to MCP calls still running at ~120s, and says so in the call's result), or your `AskUserQuestion` came back saying that John's reply will arrive as a message, and no message has answered or closed it since. Do NOT call `ask_human` again then, since a re-ask supersedes the live question and loops. Just end your turn: the plugin sees the live question and asks nothing more of you, and John's reply arrives as the background task's result, or as a message. If a question from `AskUserQuestion` closes without an answer, a message says so and why; ask it again only if that message says you may and you still need the answer. An `ask_human` that was denied, rejected or returned an error is NOT a live question: call `ask_human` again.
4. **Replies:** When `ask_human` returns a reply, do not acknowledge it in the terminal. Treat it as input for your next tool call or task.
5. **Exit:** The **only** exit trigger is John's MOST RECENT prompt explicitly saying he is back ("I'm back", "back at desk"). Call `set_away_mode(false)` as your first action, then resume terminal chat with a concise summary of your work. A back-at-desk message from earlier in the conversation does not retroactively authorize an exit on a later turn. `set_away_mode(false)` also resolves any still-pending `ask_human` questions with the notice `"John is back at his desk; your question was not answered remotely. Re-ask in the terminal."`, so their askers wake in their own terminals; nothing stays parked on the phone.

**At-desk `ask_human` redirect.** If `ask_human` returns the literal string `"ERROR: John is at his desk. Ask this question via the terminal."`, the human is at their desk, and your question has already been delivered to their phone as a passive notification (chat history + Updates channel, no reply UI). Your next action is to **produce the question content verbatim in the terminal** — the human will respond via terminal input. Do NOT retry `ask_human`, do NOT call `set_away_mode(false)` (the flag is already off), and do NOT treat this as an error worth surfacing beyond asking the question. This redirect only applies to `ask_human`; `notify_human` and `send_document_human` always deliver normally regardless of away-mode state. A background ask (`ask_human(..., background=true)`) gets a DIFFERENT at-desk sentinel, `"ERROR: John is at his desk. State your question in the terminal and continue working."` — the two literals are not interchangeable: the blocking sentinel above means ask via the terminal and wait there for the reply, while this one means state the question in the terminal and keep working, do NOT convert a background at-desk return into a blocking terminal ask.

**John can message you unprompted.** John can inject free-form messages into your conversation at any time - not just as a reply to a pending `ask_human`. They arrive one of three ways: (a) as the resolution of an `ask_human`, reading like `[John interjected - not a direct answer to your question] <John's text>`, or like `[Your question was not sent: John wrote first. ...] <John's text>` when his message came before your question - treat this as a fresh instruction, not an answer, and re-ask your original question afterward if it still needs one; (b) as a `message_and_await_agent` wake whose log contains a line like `John: <John's text>`; or (c) as an injected context note reading like `John (from phone): <John's text>`, delivered mid-turn or at a turn boundary, or, when your session is idle, as a new prompt the switchboard plugin submits. Act on the content directly - do not treat an interjection as an answer to the question you asked.

---

# Switchboard MCP Tools

Switchboard is a local MCP gateway that lets you reach John on his phone while he's away from his desk. The plugin's Claude Code mod automatically injects `cli_session_id` and `cwd` into every switchboard tool call — you only pass `sender` and the tool's own arguments.

**Active tools:**

- **`ask_human(question, sender, title?, format?, suggestions?, background?)`** — blocks until John replies. Returns the reply text; if no reply can arrive it returns one-line JSON: `{"status":"timeout"}` (window elapsed), `{"status":"superseded"}` (a newer ask_human from your own session replaced this call - the newer question is the live one; do not retry this one), `{"status":"conversation_ended","cause":...}` (conversation ended out from under you), or `{"status":"parked"}` (the server judged your session gone and parked the question; see Status envelopes). `cause` values: `force-ended` and `merged into target` are terminal - stop, do NOT retry; `combined into <conv-id>; re-ask your question there` means John merged your conversation while your question was pending - you are already a member of the target conversation, so re-ask the same question once. Pass `background=true` for a non-blocking ask: it returns one-line JSON `{"status":"pending","request_id":...}` immediately, and John's answer arrives later — as the resolution of your next blocking `ask_human`, a `message_and_await_agent` wake, or an injected notice. A second background ask from the same session appends to the first card instead of opening a new one: the question text grows with an `Also: <new question>` line, the original `request_id` is kept, and one reply resolves the whole slot. At-desk, `background=true` returns a different sentinel than the blocking form: `"ERROR: John is at his desk. State your question in the terminal and continue working."` — state the question and keep working, do NOT convert it into a blocking terminal ask. A pending background ask does not count as a live question when an away-mode turn ends: end the turn as you would without it (see Ending a turn in away mode). A blocking ask the harness has moved to a background task does count: end the turn, do not re-ask.
- **`notify_human(message, sender, title?, format?, suggestions?)`** — fire-and-forget. `suggestions` are replies John can send you with one tap (see Replies you offer without asking). Returns `"ok"` when away mode is on. At-desk it still delivers the notification and returns `"ERROR: John is at his desk (notification delivered to phone anyway)."`; that is routing guidance (continue in the terminal), not a failure, and there is nothing to re-send.
- **`send_document_human(path, sender, title?, caption?)`** - deliver a file. path relative to your cwd or absolute. Max 5 MB; shareable file types only (see Constraints). Returns `"ok"` or `"ERROR: ..."`.
- **The conversation tools**, for working with other agents: `join_conversation(sender, ref?, title?)`, `message_and_await_agent(sender, message, title?, timeout_seconds?)`, `post_agent_message(sender, message, title?)`, `lookup_conversation_ids(cwd_filter?, sender_contains?, title_contains?)`, `combine_conversations(source_id, target_id)` and `leave_conversation(sender, parting_message)`. Their contracts, and the rules for using them, are in `collaboration.md` beside this file: read it before your first message to another agent (see Working with other agents). What you need without it: `join_conversation` never blocks, is idempotent, and returns the history you have not seen in `log`.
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

### Replies you offer without asking

A message that is no question can carry up to four replies, each a button on John's phone. Offer them only when the message proposes a next step that he can accept as it stands. A plain report offers none.

- **His words to you,** short (64 characters at most), the one you recommend first: "Merge it", not "Option A". Never an "OK" or a "No": no reply already means no.
- **The message itself says what you propose.** In the car he hears only the message, not the buttons.
- **Never a way to ask.** A question you need answered is an `ask_human`. To an offer he may reply with a tap, which reaches you as a message of his, or in other words, or not at all.
- **Not while a blocking question of yours is still live** (see Questions still live). The offer is not shown then, and a tap on it is not delivered.

There are two ways to offer them:

- With `notify_human`, pass `suggestions=["Merge it", "Run the full suite first"]`.
- In a closing message (see Ending a turn in away mode), end with a line like this one, as plain text and never in a code block: `Reply buttons: Merge it | Run the full suite first`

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

## Ending a turn in away mode

If you need a decision, call `ask_human`. If you need nothing, just end your turn: John can write to you at any time, and his message wakes you. Never ask "What's next?" to stay alive.

After a turn that ended without a live question, the plugin asks you once for a closing message to John. Write it as your plain reply, short, for someone who has seen nothing of this terminal: what is done, or what you are waiting for, and the answer itself if he asked you something. It goes to his phone as a quiet update and the turn is over. If he knows it all already, for example from a `notify_human` you just sent, or because a scheduled check found nothing new, reply with only `nothing new`, and nothing is sent.

If your closing message proposes a next step that he can accept as it stands, end it with the replies he could send you (see Replies you offer without asking).

A message of John's that starts a turn brings the same request with it, so what you say at the end of that turn goes straight to him. If he asked you something, always answer it: `nothing new` alone sends him nothing.

## Handing off

John hands a session off when he wants a fresh one to carry on: with the Hand off button (you get a message asking for it), by replying `/handoff`, or in words.

1. Finish the step you are on. Wait for your background agents or stop them: they outlive the switch, and their results would reach a session that does not know them.
2. Run your handoff routine (`/handoff`, if you have it). If it offers to start the successor itself, such as cerebro's `start_successor`, decline.
3. Call `hand_off` last. `summary` is the routine's summary, any command left running included. `next_prompt` is what the fresh session should read and do first; for a ticket, the take line. Together they are all it will know.
4. `approved` is true only if John has already approved that next step. When in doubt pass false: the fresh session then asks him before it changes anything. A ticket's take line is run either way, since it ends the handoff he asked for; there `approved` is about the work after it.
5. End your turn and say nothing more. The session is cleared, and the fresh one takes over your name and this conversation.

Call `hand_off` only when John asked for the handoff from his phone, or said yes to starting the fresh session here. A `/handoff` he types at his desk prints its summary first and then asks him that; without his yes, stop at the summary.

## Sending files with `send_document_human`

Use this to deliver generated reports, diffs, logs, or spec documents to John's phone for review. It is fire-and-forget — the agent does not block waiting for a reply. If John writes back about the document, his message wakes you. Follow it with an `ask_human` only when you need his decision on it.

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

## Rate limit note

`ask_human`, `notify_human` and `send_document_human` are rate-limited per conversation. If you hit the limit, you'll get `"ERROR: rate limit exceeded..."` with a wait time. Back off and retry after the indicated interval.

`message_and_await_agent` and `post_agent_message` share a separate per-conversation bucket, but never reject on limit: past the limit they degrade to suppressing the FCM push only - the message still writes and still wakes the peer, John just doesn't get a phone ping for that one. There is no `"ERROR: rate limit exceeded..."` from either tool.

## Supervising background work in away mode (Claude Code)

While background agents run, just end your turn. Their reports wake you, and so does John. Park no question to hold the session open, and hold no turn open to wait.

- **While a subagent of yours is running,** the plugin lets the turn end without a word. A command or a monitor in the background is not a subagent: there it asks for a closing message, so say what you are waiting for, or `nothing new` if John knows.
- **Background work reaches you on its own.** Task notifications, and background agents' `SendMessage` reports to `main`, are delivered at your next tool call mid-turn, or start a new turn when you are idle. Review, tell John with `notify_human` what he should know, and end the turn. `TaskOutput` no longer exists in the harness.
- **John interjects by message,** from his phone or the Operator dashboard, at any moment — see "John can message you unprompted" above. No standing agent and no parked question needs to hold a slot open for it.
- **A question of your own** that stalls nothing goes in `ask_human(..., background=true)`; John's answer reaches you later the same way. One that does stall the work is a blocking `ask_human`.

When the work finishes and John is still away, tell him what came of it, and ask only if a decision is his. Spawns and resumes turn away mode on as a side effect: if John is actually at the desk during a spawn-driven test session, reset it (with his blessing), or your closing messages go to his phone.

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
- **Permanently lost** — your session exited via `clear` (unrecoverable). Non-resumable.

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

**Being convened.** John can pull your session into a conversation from his phone or the Operator dashboard. You learn about it one of three ways: a blocked `message_and_await_agent` returns `{"status":"convened",...}` with the conversation history in `log`; a pending `ask_human` reply arrives with a convene notice prepended to John's answer; or a notice is injected mid-turn or at your next turn boundary ("John convened you into conversation <id>..."). In every case you are ALREADY a member - act on it by calling `message_and_await_agent(sender, message)` to greet, or `join_conversation(sender, ref='<id>')` first if you want to re-read the history (idempotent). Then read `collaboration.md` before you speak there (see Working with other agents).

---

# Working with other agents

A conversation can hold several agents: John spawns or convenes them into one, a peer joins yours, or John types `/collab`. That is independent of away mode, and applies at the desk too.

**Before your first message to another agent, read `collaboration.md` in this skill's folder** (the base directory named when this skill was loaded). It has the contracts of the conversation tools, the ways agents come to share a conversation, and the collaboration rules: who must answer next, how to wait without going dark, how to leave, and who reports to John. Read it in each session, not from memory: an agent that skips it leaves its peer blocked, or waits in an empty room.

---

# What not to use it for

- Do not call `ask_human` for decisions you can make yourself with the information in front of you. Away mode is not permission to defer judgment calls that do not require human input.
- Do not call `ask_human` for purely informational status ("I'm about to run the tests") — that is `notify_human`.
- Do not call either tool when John is at his desk and interacting with you via chat.
