# Switchboard — Agent Orientation

Switchboard is the mission-control hub for a multi-agent workstation: it tracks Claude Code sessions and conversations, routes questions and notifications to a phone, mirrors telemetry to ambient surfaces (Operator, Watchtower), and dispatches phone-issued commands (spawn, combine, away mode). Its founding feature - and still the core protocol - is away mode: agents pause mid-task and request human input, answered from the phone.

This file orients any agent (Claude Code, etc.) working **on Switchboard itself** or **consuming** its tools. Switchboard ships as a Claude Code plugin; see [Setup](#setup) below.

Design history lives under [`docs/`](docs/); the current end-to-end design is [`docs/switchboard-design-spec-comprehensive.md`](docs/switchboard-design-spec-comprehensive.md), and the dated specs under [`docs/superpowers/specs/`](docs/superpowers/specs/) record how each subsystem evolved. The newest dated spec wins where two overlap.

## Project shape

Single Python process, one asyncio event loop, MCP HTTP server on `localhost:9876`, with a Firebase backend (Android + Realtime Database). The server also serves **Switchboard Operator**, a launch-on-demand web cockpit (a zero-build Preact+htm app in `dashboard/`), at `/dashboard`, plus a small widget-facing `GET /stats` roll-up. The dashboard talks to Firebase RTDB directly and reads `/healthz` for its health panel.

Away mode is the founding feature, not the whole product: ask/notify blocking semantics are away-mode-scoped (at-desk interaction uses the terminal), while session tracking, telemetry fan-out, Operator, and Watchtower are always-on ambient surfaces.

The Registry is in-memory. The pending-request index is keyed by `(conversation_id, cli_session_id)` tuples where `conversation_id` is a `conv-<uuid>` string from `Registry.conversations` — not a filesystem path; answers resolve by `(conversation_id, request_id)`. A second index under the same key shape holds each session's one non-blocking `ask_human(background=true)`; the two never supersede each other, and every count/lifecycle accessor reads their union. Pending ask_human futures die on restart, but the questions survive: hydration rebuilds pending_questions records as parked (future-less) pendings, an arriving answer resolves them with a history write plus a session notice, and unanswered ones expire at the 72h retention horizon (chunk 7). Conversations (the persistence unit) survive restart via Firebase hydration — see `server/hydration.py`.

## Layout

One line per folder. [`docs/layout.md`](docs/layout.md) lists every file with what it holds: add a line there when you add a file.

- **`server/`** - the service. `main.py` wires config, registry, backend, MCP and every HTTP route; `registry.py` and `session_registry.py` hold the state in memory; `firebase.py` is the one backend; a module per feature sits beside them.
- **`server/gateway/`** - the MCP tool handlers (`handlers.py`) and the loops that act on what the phone writes to RTDB (`dispatch.py`).
- **`plugin/`** - the Claude Code plugin, and all the cache copy holds: the mod (`hooks/switchboard.ts`, its pure modules and their tests), the skill (`skills/switchboard/`), the permission hook script (`scripts/`) and the `$.state` contract (`types/`).
- **`android/`** - two Gradle modules. `shared` has every Firebase listener and command writer (`MainViewModel.kt`), the pure `*Policy.kt` rules, notifications, replies and the audio player; `app` has the Compose screens and the push service. A paired Wear OS watch shows the phone's notifications through bridging; there is no watch app.
- **`dashboard/`** - Switchboard Operator, a zero-build Preact+htm cockpit served at `/dashboard`, with `node --test` units beside its modules.
- **`bridge/`** - the PR bridge, a Node program that runs as John (see Pull requests on the phone).
- **`watchtower/`** - Switchboard Watchtower, the Windows taskbar widget (.NET 9, WinForms), which renders what `GET /stats` reports. `deploy-widget.ps1` rebuilds and relaunches it.
- **`scripts/`** - service install and restart, the spawn launcher, the live smoke harness (`smoke/`), the test rig (`rig/`) and `test-all.sh`.
- **`tests/`** - pytest, which also runs the mod's and the bridge's own suites.
- **`docs/`** - `mod.md`, `phone.md` and `layout.md`, the comprehensive design spec, and the dated specs under `superpowers/specs/`. The tracking docs under `docs/tracking/` are on disk only.
- **`logs/`** - `switchboard.jsonl` (the audit log), `sessions/` and the NSSM console logs; gitignored.

## Running locally

```bash
pip install -c constraints.txt -e ".[dev]"
# Either set FIREBASE_SERVICE_ACCOUNT_JSON and FIREBASE_DATABASE_URL as OS env vars,
# or create a .env file from .env.example and fill in the values.
python -m server
```

`constraints.txt` holds the versions the service was last checked on, since `pyproject.toml` gives only floors and two bounds: to raise one, edit its line, reinstall and run the full smoke.

Gateway comes up on `http://127.0.0.1:9876`. Point your agent at `http://localhost:9876/mcp` (HTTP transport).

## Testing

```bash
bash scripts/test-all.sh           # all tests, in parallel parts, under a minute
pytest tests/test_registry.py -v
```

The tests need no external service, and nearly all run in-process with the backends mocked. `tests/test_boot.py` starts the real server as a process, over the test rig's stand-in for Firebase: a route or a loop added to `server/main.py` fails there until it has a check of its own.

### The test rig

`scripts/rig/cases.py` runs whole scenarios with a real Claude Code session and the working tree's mod on the real server, over a stand-in for Firebase: no phone, and no away mode on the real service. Without arguments it lists its cases; `all` runs them four at a time, in about four minutes. Use it for a change to the mod or to what a session gets from the server, and the smoke run below after a deploy.

- **It costs usage:** about 100,000 weighted tokens a case, 1.7 million for all, half of it on Opus.
- **A rig server keeps to itself:** `guard.py` refuses every new process and every connection that leaves the machine, and pushes and terminal tabs are only written down (`pushes.jsonl`, `launches.jsonl`, `refused.jsonl` in the run's folder).
- **Each run leaves its folder,** which it names at the end: the database (`db.json`), the service's logs, the session's screens (`session/history.txt`) and its debug log. They lie in `switchboard-rig` under the temp folder, so that the sessions load no workspace's `CLAUDE.md`. Nothing deletes them, nor the transcripts under `~/.claude/projects/*switchboard-rig*`.
- **For a before and after,** `RIG_PLUGIN` names another mod and `RIG_REPO` another tree to take the server from.
- **`fakedb.py` is a second model of Firebase.** When the server starts to use a call it lacks, it raises; add the call there with a line in `tests/test_fakedb.py`, which holds it against the real client.
- **The rig turns cerebro off in its sessions:** any open cerebro session polls John's real relay folder, and one on the rig once took two of his messages.

### Live smoke harness

`.venv\Scripts\python.exe scripts\smoke\smoke.py` drives the DEPLOYED service end-to-end: away-mode round-trip, at-desk redirect, live ask->answer->resolve, fastest-answer round-trip, message interjection, an answer from a notification, background ask, killed-session parking (a session whose poll stops while it holds a live ask; about 2.5 minutes of waiting on the sweep), restart survival (parked-pending recovery), cleanup. Preflight first asserts the running service matches the working tree (the `/healthz` `service.source_fingerprint` against a hash of `server/**/*.py`) and fails with the restart command if not: a healthy-but-stale process otherwise passes flows it has no code for. It asserts, never restarts. Real Firebase, real service, real FCM — each run pings the phone about three times and holds away mode on for several minutes; the default run RESTARTS the service (severs every live MCP session). Use `--skip-restart` when other agents are working, and `--skip-killed-session` to skip the sweep wait; `--preflight-only` is read-only and always safe. The run leaves two hidden Ended conversations (its own and the killed-session flow's) for the 72h retention sweep. Exit 0 = all flows passed.

## Building the Android app

The Android project lives entirely under `android/` — its own `settings.gradle`, wrapper, and `gradle.properties`. There is no Gradle build at the repo root.

```bash
cd android
./gradlew build
```

Requirements:

- **JDK** — the Gradle daemon is pinned to JetBrains JDK 21 by `android/gradle/gradle-daemon-jvm.properties` (auto-provisioned), so `JAVA_HOME` only launches the wrapper; Android Studio's bundled JBR (JDK 25) works.
- **`android/local.properties`** with `sdk.dir=...` pointing at your Android SDK. Gitignored — first-time setup only.
- **`android/app/google-services.json`** — Firebase config, gitignored. Download from the Firebase Console (Project Settings -> Your apps) for an app registered under this module's `applicationId`.
- **Android Studio**: open the `android/` directory (NOT the repo root) as the project.

**Installing on the phone.** `scripts/install-client.ps1` installs the debug build. For the release build run `.\gradlew.bat :app:installRelease` from `android/`: release is signed with the debug key (see `app/build.gradle`), so it installs over a debug install in place and Google sign-in keeps working. It is not a distribution signing setup.

**AV-induced first-build failures.** On Windows boxes with active on-access AV, the first build after a clean transforms cache can die with `Could not move temporary workspace ... AccessDeniedException` — the AV holds a handle on a freshly written jar while Gradle tries to atomic-rename its parent dir. Fix: re-run the build; by the second attempt the scan has finished. The failure only recurs after a cache wipe or Kotlin/AGP version bump.

## MCP tool surface

Active tools: `ask_human`, `notify_human`, `send_document_human`, `message_and_await_agent`, `post_agent_message`, `join_conversation`, `combine_conversations`, `lookup_conversation_ids`, `leave_conversation`, `set_away_mode`, `hand_off`. Conversation tools return one-line JSON status envelopes (`ok | timeout | conversation_ended`); `ask_human` returns bare reply text with JSON terminal sentinels, `parked` among them when the session sweep judged the asking session gone while it waited (its question stays answerable). `ask_human` also takes `background=true`, which returns `{"status":"pending","request_id":...}` immediately instead of blocking: the question becomes a future-less pending in a second registry slot (so it never supersedes, and is never superseded by, the session's blocking ask), a second background ask appends to the same card, and John's answer is delivered later through `server/inbound.py`'s ladder. A pending background ask does not count as a live question when an away-mode turn ends; a live blocking ask (e.g. one the harness moved to a background task at ~120s) does.

A call without a session id comes from a session whose mod did not load: it is refused, logged as `missing_session_id` each time, and told to John at most once an hour (`_note_missing_id`). The mod's own redial carries no id either and is passed over, by its shape: `lookup_conversation_ids` with no filter.

**Notices that belong to no conversation** (`send_text`: a resume, handoff, stop or pick that failed, a loop that keeps failing, unsafe rules) are a line in the app's Admin list and a push on the Updates channel, at the desk too, since the server cannot tell a tap on the phone from one in Operator. Four stay in the app only (`push=False`): the three about a recorded model that was dropped, and a stale away-mode command, which arrives with its spawn's own notice.

Routing is by `cli_session_id`, injected by the plugin's Claude Code mod (a `tool.call` hook). Agents pass `sender` and tool-specific args only.

## Conversation model

Conversations are the persistence + routing unit. States: `Active` / `Ended`. A ref-less `join_conversation()` mints a new Active conversation, or lands the caller in the single still-solo conversation another agent minted ref-less within the last ~30 minutes (the candidate rule); zero or several candidates both mint a new room. An already-bound caller's ref-less join rejoins its bound conversation (the candidate rule applies only to unbound callers). Routing key is `cli_session_id` (hook-injected), not cwd. Away mode is a single global flag (`set_away_mode(bool)`). Ended conversations are retention-pruned from Firebase (index card + /messages + /answers, plus any Storage document blobs the messages reference) 72h after `meta.ended_at` (SWITCHBOARD_CONVERSATION_RETENTION_HOURS; `last_activity_at` for one ended before `ended_at` was written), which every path that ends a conversation persists with the state; admin_notifications entries are pruned by the same hourly sweep after 168h (SWITCHBOARD_ADMIN_NOTIFICATION_RETENTION_HOURS); messages live at /messages/<conv_id>, answers at /answers/<conv_id>/<request_id>.

A lost session's member goes dormant (reason `lost`, a system message, the conversation's waiters woken) once the session is silent in every channel, which the session sweep judges two ways: its record is lost and its last sign of life is older than 90 s (`session_poll_lost_after_seconds`), or it never showed life after it was bound, its record is lost, ended or missing, and 900 s (`session_lost_after_seconds`) have passed, the launch that never came up. The same life rejoins on any sign of life, an inbox poll, a status or telemetry post, an approval the server holds or an MCP tool call (`revive_member`: alive again, rebound, a system message, `member_revived` logged); a `/session_start` for that id is a new life and closes the window (reason `restarted`), so it never revives, unless it carries `reload: true`, the mod's own start after a plugin reload in the same process, which is no new life: the record keeps its turn and what the mod reported, an ended one stays ended, and it revives like any other sign of life (`trigger=reload`). `POST /sessions/{sid}/seen` is the same sign of life for a process that moved to another id (`trigger=load`); with `resumed` true it starts an ended session's new life. A lost-dormant member still receives John's messages as queued session notices. Hydration reaches the same state for an alive member whose session the roster has as lost, ended or missing (`alive=False`, reason `lost`, `session_ended_at` from the roster record's last event, the member written back, `member_dormant_lost ... via=hydration` logged, no system message and no waiter wake), but only when the roster read returned a non-empty `sessions` node; it rebuilds the lost-dormant set either way; with no roster it logs `hydration_member_repair_skipped: roster not hydrated` and the sweep's 900 s rule catches the members. `apply_fallback` treats a session the roster records as lost, ended or unknown as dormant on every removal path (leave, force-end, stale-binding self-heal), so no "(home)" conversation is minted for it. `handle_force_end` (by hand or idle) applies the fallback only to sessions that are unbound or bound to the conversation being ended, so a session bound to another conversation keeps that binding and only a home pointer naming the ended conversation is cleared. The hourly conversation sweep, which also runs a pass at service start, ends an Active conversation nobody is in after `SWITCHBOARD_CONVERSATION_IDLE_END_DAYS` (default 14, 0 disables) idle days: no alive member, no session bound to it (a phone spawn binds before its member exists), no pending question and no live waiter. The system message reads `Conversation ended after <N> days with no live session.` (N is the knob value) and `conversation_idle_ended` is logged with the measured idle days. `scripts/lifecycle_dry_run.py` previews both on the live data before a deploy.

### Notifications, replies and listening on the phone

Every push that carries a conversation becomes a messaging notification on the phone, one per agent and conversation, which Android Auto reads aloud and takes a spoken answer to; the shade and a paired watch get a direct reply. The app is also an audio player for documents and long messages. How all of it works, with Android's and the car's quirks, is in [`docs/phone.md`](docs/phone.md): read it before you change `fcm/`, `reply/`, `listen/` or `server/notification_replies.py`. The rules that bite:

- **To take a message out of a notification, change `WaitingMessages` through `MessageNotifier`** (`ended`, `refresh`, `clearConversation`), never the notification alone: the next message would bring it back.
- **A reply from a notification goes to one agent,** the one whose message it answers, and never enters `conv.messages`, which every agent is given. A message typed in the app goes to the whole conversation.
- **Every reply leaves a receipt,** `reply_results/<command id>`, and the receipt is what stops a second delivery: the phone leaves it in place, and the sweep deletes it after 48 h. Reply entries stay valid for 24 h, every other command for 10 minutes.
- **A session is there only if it polls again.** The server waits for the next inbox poll (up to 35 s) before it delivers a reply, and holds the reply when none comes (`HeldReplies`). A scripted identity must keep polling to get one.
- **Never read with `get()` what a push has just told of:** it answers from the phone's own copy, which lags after a cold start. Use `awaitExisting` (`DatabaseReads.kt`).
- **A swipe clears the unread mark by HTTP** (`ClearUnreadWorker`), never through the database library, which could wipe out a newer message's mark.
- **Nothing goes to a speech service:** documents are read by a voice on the phone.
- **Testing without buzzing John's phone:** real pushes go to every registered device, his phone included. Give a `FirebaseBackend` a `PushTokens` that holds only the emulator's record from `push_tokens/`, with `is_emulator` set to false so that the topics stay out of it, and call its `_push` or the method under test. Swipe only a test conversation's notification on the emulator: a swipe clears the unread mark of a real one too. Do Not Disturb on the phone hides every notification from the car, and John's comes on at 22:00.
- **Checks on the emulator:** build `:app:assembleDebug :app:assembleDebugAndroidTest`, `adb install -r -t` both, then `adb shell am instrument -w io.github.johnjanthony.switchboard.test/androidx.test.runner.AndroidJUnitRunner` (about 30 s). Never Gradle's `connectedAndroidTest`, which uninstalls the app and with it the sign-in.

## Architectural constraints (decided)

- **Local gateway, cloud-synchronized state.** The compute is local; conversation/session/telemetry state persists and transits through Firebase (RTDB + FCM), which is a hard startup dependency. The founding "localhost only" principle was retired deliberately (2026-07-01 architecture review, D1); there is no Firebase-less run mode.
- **The service runs as LocalSystem** (NSSM; the installer's explicit default since the ops-hardening chunk - the earlier interactive-user intent never took effect and was removed; -ServiceUser overrides deliberately, verified post-set). It therefore cannot read `~/.claude/projects`, cannot reach WSL, and receives all session/telemetry data by push: the Claude Code mod's posts and MCP calls. Do not design features that assume the server can see John's files (D6).
- **Sessions are first-class** (2026-07-06): `server/session_registry.py` tracks every Claude Code session birth-to-death via the mod's session start, status, telemetry and session end posts, its 2 s inbox poll (the liveness heartbeat), and MCP calls, mirrored to RTDB `sessions/` for the roster surfaces. Identity is `cli_session_id` everywhere; `sender` is a display attribute (D4).

## Setup

Switchboard ships as a Claude Code plugin. From any Claude Code session:

```
/plugin marketplace add <path-to-this-repo>
/plugin install switchboard@switchboard
```

The plugin install wires the skill and the Claude Code mod (`plugin/`). Two things are installed separately:

1. **The MCP server connection.**

    ```bash
    # Windows
    claude mcp add switchboard --scope user --transport http http://localhost:9876/mcp

    # WSL (replace <windows-host-ip> with the value from `/etc/resolv.conf` or `ip route show default | awk '{print $3}'`)
    claude mcp add switchboard --scope user --transport http http://<windows-host-ip>:9876/mcp --header "Authorization: Bearer <SWITCHBOARD_TOKEN value>"
    ```

    WSL must use bridge networking (NOT mirrored). The Windows server requires `SWITCHBOARD_HOST=0.0.0.0` AND `SWITCHBOARD_TOKEN` set - the server refuses to start non-loopback without a token (REV-003 fail-closed), and every non-loopback client must send `Authorization: Bearer <token>` on all routes except `/healthz` (loopback callers are exempt). install-service.ps1 creates the inbound firewall rule (TCP 9876, scoped to the WSL NAT pool 172.16.0.0/12, rule name "Switchboard MCP (WSL)") as defense-in-depth; the token is the enforced control.

    For WSL agents, also point the mod at the Windows host so its HTTP callbacks don't fall back to `127.0.0.1` (unreachable from WSL). Export these in the WSL **login-shell** chain (`~/.profile` or `~/.bash_profile`, sourced directly), NOT only `~/.bashrc`: phone-spawned WSL agents launch via `wsl.exe -e bash -l` (a login, non-interactive shell) whose `~/.bashrc` early-returns at its interactive guard before reaching the var, so a `~/.bashrc`-only value never reaches a spawned agent and its `Bearer ${SWITCHBOARD_TOKEN}` header then expands empty (401):

    - `SWITCHBOARD_BASE_URL=http://<windows-host-ip>:9876` - read by the Claude Code mod (`plugin/hooks/switchboard.ts`).
    - `SWITCHBOARD_TOKEN=<same value as the server's .env>` - read by the same; sent as `Authorization: Bearer <token>`. Required for WSL agents once the server has a token; a wrong one shows as one `401` line in the session's transcript.

    The approval hook script (`plugin/scripts/permission-request.sh`) also needs `curl` on the WSL `PATH`: without it the hook exits quietly and no dialog is marked or carded.

2. **The Python server (NSSM Windows service).** Install with `scripts/install-service.ps1`. The plugin's MCP connection is useless until this is running.

## Hooks

The Switchboard plugin's Claude Code hooks are a **mod**: TypeScript function hooks that run inside the Claude Code process (`plugin/hooks/hooks.json` names `plugin/hooks/switchboard.ts`; Claude Code 2.1.333 or later, for `$.http.fetch`'s `timeoutMs`). Every function that takes the engine's `$`, and every `$.state` atom, lives in `plugin/hooks/switchboard.ts`, because the engine's load-time scan follows `$` and state references only within the module `hooks.json` names; a mod that passes `$` into an imported function does not load. The pure logic sits beside it, a file per concern (`docs/layout.md` names them). The `$.state` contract is `plugin/types/index.d.ts`, with every member named inline in `PluginState` (the validator does not follow a type alias). Classic command hooks sit beside the mod, two `PermissionRequest` entries split by matcher on the tool name: the org's security plugin bypasses a mod's own `classic.PermissionRequest`, but runs a plugin's command hooks.

**Read [`docs/mod.md`](docs/mod.md) before you change the mod, or a server route it calls.** It has each part in full: what it posts and waits for, the timings, and what was tried and failed. Below is each part in a line, then the rules that hold across them.

### What each part does

- **Injector:** `tool.call` adds `cli_session_id` and `cwd` to every `mcp__switchboard__*` call. `hooks.json`'s first `PermissionRequest` entry pre-approves those tools, so no session prompts for them.
- **Status:** tool state, `thinking` and `clear` go to `POST /agent_status`, fire-and-forget. The server writes the conversation's status only in away mode, updates the session roster always, and answers 200 whatever happens.
- **Documents from WSL:** the LocalSystem service cannot open `\\wsl.localhost\...` paths, so in WSL the mod reads `send_document_human`'s file itself and adds its bytes to the call. The allowed folders, there and for the server's own read of a Windows session's file, are the nearest folder at or above the cwd that holds a `.git`, and `SWITCHBOARD_DOCUMENT_ROOTS`.
- **Inbox:** every interactive session polls `GET /sessions/{sid}/inbox` every 2 s; a `-p` run never polls. It is the only route that pops a session's notices, it carries a stop and a model pick, and it is the liveness heartbeat: after 90 s without a poll the sweep takes the session for lost, parks its live question, which stays answerable, and makes its member dormant; a later poll revives the session and its member. Idle, held phone messages are submitted as a prompt; busy, they ride the next tool result or prompt.
- **Telemetry:** context, rate limits, model, effort, title, folder and what the session waits for at its terminal go to `POST /sessions/{sid}/telemetry`.
- **Slash commands:** what the agent can run goes to `POST /sessions/{sid}/commands`, for the phone's reply box.
- **Last words:** each main-loop turn's closing text, at the desk too, goes to `POST /sessions/{sid}/last_words`. It pushes nothing, and it is no event of the session.
- **Handoff:** on the phone's Hand off the agent calls `hand_off`, the mod clears the session, and the fresh one claims the old one's place with `POST /sessions/{new}/succeed`.
- **Waiting messages and questions:** in away mode a phone message that already waits is returned in place of a main-loop `ask_human` or `AskUserQuestion`, which is then not sent.
- **Stop:** the phone's Stop aborts the turn, ends the running subagents and the commands the abort moved to the background, and drops their wake-ups.
- **Model and effort picks:** the phone's Change is applied to each main-loop request at `turn.step`. The engine never learns of it, so the terminal's status line keeps naming the session's own model.
- **Keeping caches warm:** an idle session of 200,000 tokens or more gets one `$.model.fork` five minutes before its prompt cache runs out, at most twice between two turns. The server says no at 95% of the 7-day window, without a reading of it, and with `SWITCHBOARD_KEEP_CACHES_WARM=0`.
- **Mod fingerprint:** SHA-256 over `plugin/hooks/*.ts`, which the server compares with the repo's: `/healthz` `mod.stale_sessions`, and Operator's "old mod" chip.
- **Turn end:** in away mode with no live question, held messages go in as the agent's next prompt. Else the poller asks the agent once for a closing message (`AWAY_NOTE`), which goes to John's phone, and "nothing new" sends nothing. A session with a running subagent ends its turn silently, unless words of John's reached the agent in that turn.
- **A turn that died:** in away mode John is told why, once in a row of failures.
- **Notices and questions over HTTP:** what the mod itself tells or asks John goes to `POST /sessions/{sid}/notify` and `/questions`, never through `$.mcp.call`.
- **Connection watch:** the mod redials a `failed` switchboard MCP server every 30 s, holds the turn-end note back meanwhile, and tells John once after 60 s.
- **AskUserQuestion:** in away mode each question goes to the phone through `POST /sessions/{sid}/questions`. The server holds it in a task of its own, so it outlives a dropped request and a restart.
- **Approvals:** a permission dialog for any tool but the switchboard's own runs `plugin/scripts/permission-request.sh`, which holds `POST /approvals`. In away mode the server posts a card with Allow and Deny; at the desk it holds only a terminal session's main-loop request. The mod reports a dialog answered at the terminal to `/sessions/{sid}/approvals/settled`.
- **Session start / end:** `POST /session_start`, `/sessions/{sid}/seen` after `/clear`, `/branch` and `/resume` (which move the process to another session id with no `session.start`), and `/session_end`.

### Rules that hold across the mod

- **Build on `turn.*`, `session.*`, `tool.call`, `tool.run` and `prompt.submit`.** The org's security plugin (`cc-plugin-sec-default`) bypasses a user mod's `classic.*` hooks, logs its `tool.check` verdict as bypassed, and from 2.1.328 skips its `telemetry.log` hook. `claude plugin test` does not load that plugin, so such a hook passes its tests and never takes effect in a session. Check a new event with `claude -p --debug-file`.
- **The engine leaves a mod's hooks out of what the mod's own code raises** (`skipped: re-entry` in the debug log): all of them for a call from the poller, so its redial reaches the server without a session id. The mod's own `$.prompt.submit` skips its `prompt.submit` hook, unless the prompt had to queue behind another. The test kit routes these differently, so a test of that path proves only the kit's behaviour.
- **A hook that throws is skipped whole,** and a switchboard call would then go out without its session id. Deny the call on any failure on the way.
- **Never `$.mcp.call` for what the mod tells or asks John:** it fails with the MCP connection, and Claude Code moves it to a background task at 120 s.
- **Every server call carries a `timeoutMs`:** 1.5 s (`FETCH_TIMEOUT_MS`), 15 s for a notice, 590 s for a held question.
- **A hook pays for every wait of its own from one budget** (40 s seen on 2.1.358), `$.clock.after` as much as `$.clock.sleep`, while a request in flight costs nothing. The engine ends a hook after 20 minutes of `$` calls in total.
- **`/clear` resets every `$.state` value and keeps module variables.** What must outlive a clear, such as a handoff, lives in module variables. A value read from an atom is frozen: copy, never push.
- **`turn.start` and `turn.complete` fire for subagents too,** and must not touch `busy` or `turnId`. Which subagents run comes from `$.agent.list()`, never from the mod's own bookkeeping.
- **A No at a permission dialog interrupts the turn** and aborts every `$` call the `tool.call` hook makes after it, so the report of a decided call is posted from a `$.clock.after(0)` timer. No or Esc at a dialog ends the turn as an answer, so it gets a turn-end check; a turn interrupted during generation gets none.
- **A `$.model.fork` never runs while a turn does:** it would go on with the turn's work. It runs on the session's own model, whatever `turn.step` sent. Judge a ping by its `usage`, never by `promptCache.expiresAt`.
- **`$.fs.read` refuses a file over 4 MiB.**
- **`plugin/scripts/permission-request.sh` must always exit 0:** a `PermissionRequest` exit code 2 blocks the call.
- **The harness moves an MCP call that still runs at about 120 s to a background task,** so a turn can end while its `ask_human` still waits for John. The inbox answer says so with `pending_ask`.

### Developing and deploying it

- **Check it with** `claude plugin test plugin` (tests in `plugin/hooks/tests/`; `harness.ts` is the fake engine beneath the mod), `claude plugin validate plugin/.claude-plugin/plugin.json` (validating a folder checks only a `marketplace.json` in it and never loads the hooks module), and `bash scripts/mod-typecheck.sh`. `tests/test_mod_plugin.py` runs the first two from pytest, so a Claude Code update that breaks the early-access API fails the suite. Whole scenarios with a real session run on the test rig.
- **Sessions load the plugin from the live repo,** terminal and desktop sessions alike (desktop ones since mid-October 2026): the marketplace is a `directory` source at this repo whose plugin is the `plugin/` folder. A mod edit on disk, committed or not, reaches the next session opened, so deploy the server first when the two change together.
- **A running session keeps the mod it loaded** until it is restarted or runs `/reload-plugins`. `/healthz` `mod.stale_sessions` lists the sessions on an older one.
- **Deleting or renaming a script that some session's loaded `hooks.json` still calls breaks that session at once.** Remove a hook script only after every session has relaunched onto hooks that no longer call it. That includes `plugin/scripts/permission-request.sh`, which every permission dialog runs.
- **WSL is a separate install:** its marketplace is its own clone (`~/work/switchboard`), so WSL sessions pick up a change only after a `git pull --ff-only` there, and the same relaunch rule applies before a pull that deletes a script.
- **Since Claude Code 2.1.339 an edit to a plugin loaded from a local marketplace folder asks first** in default and accept-edits modes, so an agent that edits `plugin/` in away mode raises an approval card.
- `scripts/deploy-mod.ps1` refreshes the cache copy of the plugin, which only a session that loads the copy needs; desktop sessions did until October 2026.

## Service management (Windows service via NSSM)

The server runs as a Windows service so it starts automatically and survives the terminal closing.

```powershell
# One-time install (elevated PowerShell):
choco install nssm          # install NSSM via Chocolatey
.\scripts\install-service.ps1

# Check status:
nssm status switchboard

# Restart after code changes — stops service, runs pytest gate, restarts:
.\scripts\restart-service.ps1 -SkipTests   # ALWAYS use -SkipTests when running as an agent
.\scripts\restart-service.ps1              # human-initiated restarts may omit -SkipTests to run the gate

# Re-register the SwitchboardSpawn scheduled task (if missing or after re-install):
.\scripts\register-spawn-task.ps1      # elevated PowerShell

# Remove the service:
.\scripts\uninstall-service.ps1  # elevated PowerShell
```

**Agents rebuilding or restarting the service MUST use `-SkipTests`.** The pytest gate takes ~15 seconds, which consumes the auto-reconnect window (31 seconds) and causes the MCP connection to drop permanently. With `-SkipTests`, the service restarts in ~3 seconds and agents auto-reconnect within the window.

Logs: `logs\switchboard.jsonl` (JSONL audit), `logs\nssm-stdout.log` / `nssm-stderr.log` (uvicorn console). NSSM rotates the console logs at 5 MB and on every start; the hourly sweep, which also runs at service start, deletes rotated ones older than `SWITCHBOARD_CONSOLE_LOG_RETENTION_DAYS` (default 30, 0 disables). NSSM sets `AppDirectory` to the repo root so `config.py`'s `.env` fallback resolves correctly.

**Diagnostic:** `curl -s http://localhost:9876/healthz | python -m json.tool` reports listener supervision state, dispatch-loop crash counts, pending-question state, what the process is running (`service`: start time, source fingerprint, git HEAD), and which live sessions run an older mod than the repo (`mod`: `repo_fingerprint`, `stale_sessions`), and who gets pushes (`push`: phones and emulators registered, each one's app build and whether notifications are allowed, whether the public topics are in use, the last send error). `smoke.py --preflight-only` is the read-only way to ask "is the deployed service current?".

## Away Mode Protocol

**CRITICAL: When away mode is active, John sees nothing written in the terminal.** The one exception is the closing message the plugin asks for at a turn's end, which it sends to his phone.

The moment the operator says they are stepping away (or any similar phrasing), switch all output to the `notify_human` and `ask_human` tools. Any other terminal output after this point reaches nobody.

**Activation:**

- If tasks are queued: `notify_human` to confirm you have entered away mode and are starting work, then proceed.
- If idle: `notify_human` to confirm, then end the turn. His next message wakes the session; do not ask what's next.
- If mid-task: `notify_human` to report status, then carry on.

**The tool call IS the acknowledgment.** Do not type "Got it" or "Okay" in the terminal first.

**Execution:**

- Route **every** subsequent output (status, questions, completion) through `ask_human`, `notify_human`, or `send_document_human`.
- End a turn that needs no decision by just ending it. The plugin then asks once for a closing message to John (a prompt that begins "John is away, on his phone..."): write it as the reply, or `nothing new`. A message of his brings the same request along.
- Receiving a reply to `ask_human` **does not** exit away mode. Do not respond to replies in the terminal.
- The built-in `AskUserQuestion` tool works in away mode: the plugin's mod sends each question to John's phone and returns his replies as the answers. If the call is denied, its reason says why the phone could not answer; continue from it, re-asking through `ask_human` if you still need the answer. The exception is a wait of more than about 19 minutes: the denial then says that his answer will arrive as a message, so do not ask that question again, and end your turn if there is nothing else to do. If the question closes without an answer, a message says so.

**Exit:**

- Only exit when the operator explicitly says they are back ("I'm back", "back at desk").
- When you resume terminal interaction, give a concise summary of what you did while away.

**MCP transport:**

- Server uses stateful HTTP (`stateless_http=False`). This is what makes per-tool-call `notifications/cancelled` propagate from the CLI to the in-flight responder so a cancel from the terminal correctly marks the question `cancelled: true`.
- Cost: a server restart momentarily interrupts every active MCP session. Claude Code re-establishes its session on its own after the restart (observed 2026-07-24, and again 2026-12-26 on 2.1.358 for two Windows sessions and one in WSL: the server answers the old session's next request 400 and the client makes a fresh handshake). It is not instant: a call about 15 s after the restart failed with `MCP server "switchboard" is not connected`, the Windows sessions were back within a minute and the WSL one within some minutes, so retry before concluding the tools are gone. If a session does not recover, `/exit` + relaunch restores the tools. Away mode is NOT affected by a restart - it persists across restarts (T-029) and is toggled only from the phone/dashboard (or the `set_away_mode` tool), so a pre-restart agent resumes with away mode intact and keeps routing through the switchboard tools.

## Recovery when away mode is on and the MCP tools are unavailable

If the Switchboard MCP tools disconnect from a session while the away-mode flag is on, the agent cannot ask him anything. The mod brings a failed connection back by itself, usually within a poll or two of the server's return (see Connection watch above; after a long outage the poll itself has backed off to up to 30 s), and holds the turn-end note back meanwhile. If the tools stay away for 60 s after a turn's end, the session is idle and John gets one notice on his phone, which goes over HTTP and names the reason; his reply starts the next turn. The mod cannot bring back a server that is turned off (`/mcp enable switchboard` does), needs a sign-in or is not set up in the session. A session on a mod from before 2026-12-28 gets up to two redirects its agent cannot follow, then a notice that the reminder has stopped. To get the tools back, or out of away mode, in order of preference:

1. **Turn away mode off from the phone or Operator.** On the phone, long-press the global pill chip in the conversation list's top bar and choose Exit; in Operator, use its away-mode control. Either writes `global_settings/away_mode = false`, and turns end as at the desk again.
2. **Restart the service** (`.\scripts\restart-service.ps1 -SkipTests`) if the tools are genuinely wedged; Claude Code re-establishes its MCP session afterwards, and if a session does not recover, `/exit` and relaunch restores the tools. A restart does not turn away mode off (it persists across restarts), so it is not a way out of away mode.
3. **Inspect `/healthz`.** It reports per-listener state (`live` / `reconnecting` / `starting` / `stopped`), per-loop crash counts, and pending-question state. A `reconnecting` listener means the supervisor detected its SDK thread died and is rebuilding with exponential backoff; wait about 5 s and retry.

## Spawn flow

When the user taps "+" on the phone, they choose surface (Windows / WSL), project, optional prompt, and whether to create a new conversation or add the spawned agent into an existing one. The server dispatches via structured Firebase `/spawn_commands/` entries; `SpawnHandler.handle_fresh` and `handle_resume` are the two entry points. Spawn auto-enables away mode if currently off.

The fresh-spawn dialogs (phone and Operator) also offer **Model** and **Effort** pickers, populated from the server-published `spawn_options/` catalog that `server/spawn_catalog.py` builds; blank means no flag and the CLI's own default. Invalid picks are rejected loudly at dispatch (`send_text` to the phone plus an audit entry, no tab opened) because Claude Code cannot be trusted to reject them: it silently ignores a bad `--effort`, and real launch errors die inside the spawned `wt` tab where the phone never sees them. A pick is recorded on the session (`SessionRecord.spawn_model` / `spawn_effort`, distinct from the ring-observed `model`) and re-passed by every resume path, since `claude --resume` preserves the model but resets effort; a recorded value that no longer validates is dropped fail-soft with a phone notice rather than blocking the resume. A spawn that names another agent, or a resume of a record another CLI wrote, is rejected the same way.

**Spawn-root env vars** (both consumed by `config.py`):

- `SWITCHBOARD_WINDOWS_SPAWN_ROOT` — Windows root containing project folders (e.g. `C:\Work`). Legacy alias `SWITCHBOARD_SPAWN_ROOT` is still accepted.
- `SWITCHBOARD_WSL_SPAWN_ROOT_SEGMENT` — segment appended to the resolved WSL home to locate the WSL workspace root. Default `work`. The WSL surface is rejected at spawn time if the WSL home is unresolved.

`handle_fresh` and `handle_resume` call `_user_has_interactive_session()` (runs `quser`) before triggering the scheduled task and abort with a "Cannot spawn: no one is logged in..." message if no `Active` / `Disc` session exists. Without this, `schtasks /run` returns success even when there's no interactive desktop session for it to launch `wt` into. The gate degrades open if `quser` fails to launch.

## Pull requests on the phone

The phone's **Pull requests** screen shows the three lists of cerebro's findings pane (`/pr-inbox`) and takes a respond round on John's own pull requests from Start triage to Resolve; its **Usage** page shows and changes the pane's auto mode. The service cannot read any of that: it runs as LocalSystem, with no Bitbucket, Jira or Azure sign-in. So the **PR bridge** (`bridge/`, logon task `SwitchboardPrBridge`) runs as John, posts snapshots to `POST /pr/snapshot`, polls `GET /pr/commands` for what the phone asked, and posts what became of each to `POST /pr/commands/{id}/result`. All three routes answer only this machine, and none creates a command: those come only from RTDB `pr_commands/`, which the phone writes. The whole of it is in [`docs/phone.md`](docs/phone.md): read it before you change `bridge/`, `server/pr_inbox.py`, or the phone's `PrInboxPolicy.kt`, `PrRoundPolicy.kt` and `AutoPolicy.kt`. The rules that bite:

- **cerebro's rules are never copied.** Which rows show, their order and words, and whose move it is come from the pane's own TypeScript, bundled from cerebro's clone. A cerebro change that removes or reshapes a function in `bridge/cerebro.js` `EXPORTS` breaks the lists: the phone keeps the last ones and says why, and `tests/test_bridge.py` fails.
- **The bridge writes nothing to Bitbucket.** The work session does the pushing, posting and merging.
- **A press is John's yes, so it is held to what he saw** (the round, revisions and pins the phone had drawn), refused when over 60 s old, and never run twice: a press whose outcome is unknown is looked up in the round, never repeated.
- **cerebro's guard refuses the person's commands** (`request`, `press`, `relay-put` and the like) from a session's own shell. Do not run them on a real round from an agent: test with `TRIAGE_STORE_DIR` set to a scratch folder, which no session watches.
- **The auto mode's settings are the pane's own file,** `~/.cache/findings-store-auto.json`, shared by every pane in Windows and WSL. Test changes with `FINDINGS_STORE_DIR` set to a scratch folder, never on the real file: a switch turned on starts real reviews and triages in any open pane.
- **Away mode lets a work session stop while its round waits on a press:** the bridge names such sessions (`held_sessions`), and the inbox answers `pending_ask` and `round_waits` for them.
- **Notifications go out only in away mode,** once per event.
- **After a change** to `bridge/*.js` run `scripts/register-pr-bridge-task.ps1 -Restart`; to `bridge/package.json`, run it with no switch. `/healthz` `pr_bridge` says when the bridge last polled and which cerebro commit the lists come from.

## List-based UI

The Android client uses a list-based two-page nav:

- **Page A**: conversation list, ordered by last activity. Each row shows the title, relative timestamp, unseen-activity dot, AWAY badge (when away mode is on), and the open-conversation accent border + "open" label. Swipe-right to end; swipe-left to hide. Long-press for a context menu: Resume, Combine into..., Hide/Unhide, End conversation. The Resume item is enabled when any of the conversation's member sessions has a terminal (ended/lost) registry record.
- **Page B**: per-conversation message view with the tab info popover and a reply input (visible only when there's a pending question).

Hidden conversations are accessible via the overflow menu's "Show hidden" toggle. FCM notification taps deep-link directly to Page B. A tapped notification for a question selects that question for the reply bar (`questionToAnswer` in `ConversationPolicy.kt`); the screen is reused between conversations, so its effects must be keyed on the conversation too, not only on counts.

A long press on a message's speaker icon reads the whole message aloud in the phone's own text-to-speech voice (`MessageSpeaker.kt`, `SpeechText.kt`); a tap stops it, as does leaving the conversation.

## Conventions

- **Python 3.11+, asyncio end-to-end.** No threads, no `run_in_executor` unless a blocking library forces it.
- **Tool handlers stay thin.** `ask_human` in `gateway/handlers.py` should create the pending record, broadcast it to surfaces, and `await future` — nothing else. Complexity lives in the per-surface modules.
- **Single mandatory backend.** Firebase is required; the server exits at startup with a ConfigError if its env vars are unset. Optional sub-features degrade gracefully (document delivery needs `FIREBASE_STORAGE_BUCKET`; spawn needs the spawn-root vars), but the core gateway does not start without Firebase.
- **Conversations persist; in-flight futures don't.** Conversation state persists in Firebase and rehydrates on restart (`server/hydration.py`); pending `ask_human` futures and wait queues are in-memory and do not survive restart. Don't add a second datastore without a design revision.
- **Comments sparingly.** Explain why, not what.

## Git policy

John's global CLAUDE.md Git tiers apply: `add` / `commit` are allowed subject to the Branch Check; `push` and PR creation only at John's explicit direction; everything else (merge, rebase, reset, checkout/switch, branch creation) is prohibited.

**This repo opts in to direct commits on `develop`.** Work here happens on `develop`, so the Branch Check's protected-branch rule does not block committing there. The opt-in does not extend to `main` or any other protected line, and every other step of the Branch Check still runs: confirm the branch fresh, confirm no merge or rebase is in progress, and never sweep changes you did not make into your commit.

## Tracking and the journal

The tracking docs are on disk only (gitignored); the daily backup takes them.

- **Open items** live in `docs/tracking/backlog.md`. Each has inline frontmatter (`<!-- id: T-NNN | status: ... -->`), so grep by id.
- **Shipped items** are recorded by their commits (`git log --grep=T-NNN`) and the journal, and are cut from the backlog with no ledger row. Name the item in the commit message.
- **Closures without code** (obviated, subsumed, already done) go to `docs/tracking/completed-ledger.md`, with the reason.
- **Rejected proposals** live in `docs/tracking/decisions-rejected.md`, with their reasoning and no ids. Never promote one back to the backlog without explicit reconsideration.
- **Ids:** `T-NNN`, one namespace, never reused. Take the highest across backlog, ledger, journal and git commit messages, plus one.
- **The `bug` tag** is for current, reproducible defects only, not for preventive work.
- **`priority` is the ranking signal;** the order in the file is only grouping. John reviews and reorders in conversation ("show me the list", "move X to the top").
- **The journal:** a session that produces a decision, a spec revision or a non-trivial implementation step adds an entry to `PROJECT-JOURNAL.md`: `## YYYY-MM-DD - short title`, then terse bullets on what changed and why, the commits, what was checked and what is left. The session that ships an item cuts it from the backlog, writes the entry, and folds the as-built into the design spec.
- The system's own design is `docs/tracking/task-tracking-design.md`.

## Knowledge graph & Obsidian vault

The repo has a Graphify knowledge graph (`graphify-out/graph.json`, gitignored, rebuilt automatically by post-commit/post-checkout git hooks — AST-only, no LLM cost).

- **Query it before grepping** for architecture / what-calls-what / data-flow questions: `graphify query "<question>"`, `graphify explain "<node>"`, `graphify path "A" "B"`. Human-readable map: `graphify-out/GRAPH_REPORT.md`; interactive: `graphify-out/graph.html`.
- **Architecture questions: use the production-only view.** Test code is ~52% of the nodes and ~65% of the edges in the full graph, so default queries drown in test scaffolding. Append `--graph graphify-out/graph-src.json` to `query` / `explain` / `path` / `affected` for architecture questions; use the full `graph.json` only when tests are the point (e.g. "which tests cover X"). The view is derived by `scripts/graphify-src-view.py`; the git hooks refresh it after each rebuild. If `graph-src.json` is older than `graph.json` (e.g. after `graphify hook install` re-writes the hooks and drops the refresh step), regenerate it: `python scripts/graphify-src-view.py`.
- **Edge verdicts** (`.graphify-verdicts.json`, repo root, git-tracked): confirm/reject records for INFERRED/AMBIGUOUS edges, keyed by (source, target, relation). `scripts/graphify-src-view.py` re-applies it on every rebuild, after the dup-merge/junk-filter and before community recompute - rejected edges are dropped from `graph-src.json`, confirmed edges flip to EXTRACTED with `verified` provenance; `graph.json` itself is never touched. The src-view summary line reports confirmed/rejected/stale/unverdicted counts; stale verdicts (matching no edge) are warned and kept, and new shaky edges from later commits sit unverdicted until the next sweep.
- **The doc layer ages silently.** The hooks rebuild code only (AST, no LLM), so new design docs/specs/images never enter the graph on their own - the concept/rationale/document notes are frozen at the last semantic extraction. Periodic fix (quarterly or after a doc wave): run the semantic re-extraction runbook in the main vault's Graphify Usage note (`graphify extract` incremental + view/vault refresh + mini-sweep of the new unverdicted count).
- **Obsidian vault** at `graphify-out/obsidian/` is a generated view of the **production-only** graph (`graph-src.json` - no test notes) - entry point `Start Here.md`; `Flow Index.md` / `Rationale Index.md` enumerate the flow hyperedges and rationale notes; shaky-extraction review in `INFERRED Review.base`. Notes carry a source excerpt and a greppable `Source: <path>:<line>` line - for what-is-X / what-does-X-do questions, read the note before opening source. The git hooks re-run hygiene + enrichment on every commit; `refresh-obsidian-vault.py` warns loudly when `graph-src.json` is stale.
- **Use the vault when the task benefits from it:** grounding in an unfamiliar subsystem (start at `Start Here.md`, then the indexes), structural questions (what calls X, what shares data with Y, which design docs shaped Z), locating the rationale behind a design decision, and design-spec reviews that need the component map. Plain grep remains better for exact-string hunts and exhaustive edge-case sweeps.
- **Obsidian app dependency:** the `obsidian` CLI (obsidian-cli skill) needs a RUNNING Obsidian instance and hangs indefinitely without one (no error, no timeout). If a task wants Obsidian tooling (vault search, backlinks, dev commands) and the app is not running, STOP and ask John to start it - do not fall back silently and do not leave a hung command in the background. Reading vault files directly with Read/Grep needs no running app and is always safe.
- **Re-exporting the vault**: `python scripts/refresh-obsidian-vault.py` — the one canonical pipeline (export from `graph-src.json` + dedot + ownership-manifest sync). Do NOT run bare `graphify export obsidian` into this vault: the raw exporter crashes partway on control chars in node labels (a tab makes an invalid Windows filename; this is what produced a silent 665-note partial vault on 2026-07-18), and without the manifest sync every re-export accumulates duplicate " (method)" notes. `scripts/dedot-obsidian.ps1` remains for ad-hoc exports elsewhere; the dedot logic also lives inside the refresh script.
- **`.graphifyignore` is load-bearing** (excludes `dashboard/vendor/`); without it a rebuild regenerates ~300 junk nodes from vendored JS.
- Don't commit `graphify-out/` — regenerable output, and the post-commit hook would dirty the tree on every commit if tracked.
- Vault conventions and the full Graphify lesson list live in the main knowledge vault: `C:\Work\ClaudeObsidian\Claude Vault\Reference\Graphify Usage.md`.
