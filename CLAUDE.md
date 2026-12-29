# Switchboard — Agent Orientation

Switchboard is the mission-control hub for a multi-agent workstation: it tracks Claude Code sessions and conversations, routes questions and notifications to a phone, mirrors telemetry to ambient surfaces (Operator, Watchtower), and dispatches phone-issued commands (spawn, combine, away mode). Its founding feature - and still the core protocol - is away mode: agents pause mid-task and request human input, answered from the phone.

This file orients any agent (Claude Code, etc.) working **on Switchboard itself** or **consuming** its tools. Switchboard ships as a Claude Code plugin; see [Setup](#setup) below.

Design history lives under [`docs/`](docs/); the current end-to-end design is [`docs/switchboard-design-spec-comprehensive.md`](docs/switchboard-design-spec-comprehensive.md), and the dated specs under [`docs/superpowers/specs/`](docs/superpowers/specs/) record how each subsystem evolved. The newest dated spec wins where two overlap.

## Project shape

Single Python process, one asyncio event loop, MCP HTTP server on `localhost:9876`, with a Firebase backend (Android + Realtime Database). The server also serves **Switchboard Operator**, a launch-on-demand web cockpit (a zero-build Preact+htm app in `dashboard/`), at `/dashboard`, plus a small widget-facing `GET /stats` roll-up. The dashboard talks to Firebase RTDB directly and reads `/healthz` for its health panel.

Away mode is the founding feature, not the whole product: ask/notify blocking semantics are away-mode-scoped (at-desk interaction uses the terminal), while session tracking, telemetry fan-out, Operator, and Watchtower are always-on ambient surfaces.

The Registry is in-memory. The pending-request index is keyed by `(conversation_id, cli_session_id)` tuples where `conversation_id` is a `conv-<uuid>` string from `Registry.conversations` — not a filesystem path; answers resolve by `(conversation_id, request_id)`. A second index under the same key shape holds each session's one non-blocking `ask_human(background=true)`; the two never supersede each other, and every count/lifecycle accessor reads their union. Pending ask_human futures die on restart, but the questions survive: hydration rebuilds pending_questions records as parked (future-less) pendings, an arriving answer resolves them with a history write plus a session notice, and unanswered ones expire at the 72h retention horizon (chunk 7). Conversations (the persistence unit) survive restart via Firebase hydration — see `server/hydration.py`.

## Layout

```text
server/
  __init__.py          Package marker
  __main__.py          Enables `python -m server`
  main.py              Entry point — wires config, registry, backend, MCP, uvicorn
  http_auth.py         TokenAuthMiddleware - shared-secret Bearer gate (loopback peers and /healthz exempt; active when SWITCHBOARD_TOKEN is set)
  config.py            Env-based Config loader (dotenv fallback)
  registry.py          PendingRequest + Registry (in-memory); conversations dict with members/pendings keyed by cli_session_id; session_to_conversation_id routing map; per-session asyncio.Lock for race-free first-call conv creation; away-mode flag
  session_registry.py  SessionRecord + SessionRegistry (session roster; push-fed; sweeper rules: inbox-poll heartbeat for polling sessions with no awaiting exemption, silence for the rest, LivenessGrace after a start or a sleep)
  approvals.py         ApprovalRegistry: open permission dialogs held by the PermissionRequest hook's POST /approvals long-poll; question cards with Allow/Deny that follow away mode; one close path (phone answer, a terminal answer the mod reports, hook gone, session or main-loop turn end, desk release when away mode turns off, service stop)
  approval_card.py     Pure: an approval card's title and text, its spoken form for the car, the reply-to-decision mapping, the tool-input digest
  telemetry.py         Field-by-field validation of the mod's telemetry reports (POST /sessions/{sid}/telemetry)
  session_control.py   Pure: why a phone model/effort pick or a stop for a running session is refused (the pick lives in the SessionRecord control_* fields, the stop in SessionRegistry memory)
  session_commands.py  Validation of the slash commands the mod posts to POST /sessions/{sid}/commands, written to RTDB session_commands/<sid> for the phone's reply box
  quota_store.py       QuotaStore: the account's plan usage (5-hour and 7-day windows) as the mods last reported it; mirrored to RTDB quota, zeroed when a window's reset passes
  pr_inbox.py          PrInbox: the pull request lists and respond rounds the PR bridge posts, mirrored to RTDB pr_inbox and pr_rounds/<key>, pushed in away mode when something newly waits; the usage page (pr_auto); the phone's presses for the bridge, each handed out once, and their outcomes (pr_results/<id>)
  model_label.py       Session model chip text: friendly model names + observed-else-spawn-pick resolution, published on sessions/ records as model_label / model_source
  messenger.py         Backend lifecycle base + 3 trait ABCs (MessageWriter, ResponsePoller, AwayModeMirror) + ConversationStore protocol + IncomingResponse
  firebase.py          FirebaseBackend (implements every messenger surface); Firebase admin logic (FCM, Realtime DB)
  spawn.py             Agent session spawner (triggered from Android app)
  spawn_catalog.py     Claude Code model/effort catalog (curated list; published to spawn_options/, dispatch validation allowlist)
  conversation_ops.py  Conversation lifecycle helpers (create, add/migrate member, queue-for-intro, wake, combine, session-fallback); sender-collision auto-disambiguation ('Claude Win' -> 'Claude Win 2' etc.)
  cli_session_end.py   handle_session_end: marks a member dormant on session end; invoked by the POST /session_end route
  rate_limiter.py      Per-conversation token-bucket rate limiter consumed by ask_human, notify_human, send_document_human, and message_and_await_agent / post_agent_message (which degrade to FCM suppression instead of rejecting)
  canonicalization.py  Canonical-cwd normalization (display-only; cwd is a display tag)
  logging_jsonl.py     JSONL audit log
  console_logs.py      NSSM console logs: DropPolledAccessLines (successful inbox, /stats and /widget-status polls stay out of the access log) and prune_rotated_logs, run by the hourly conversation sweep
  push_text.py         Pure: the data of a message's push (up to 1,000 characters, sender, session, conversation title), kept under FCM's size limit
  notification_replies.py  John's replies to notifications: which one agent each goes to, and its receipt in RTDB reply_results/<id>
  held_questions.py    HeldQuestions: the AskUserQuestion bridge's questions, each an ask_human task the server owns, so one outlives a dropped request and a restart (POST /sessions/{sid}/questions)
  held_replies.py      HeldReplies: what he said to a session that is not running, kept in RTDB held_replies/<sid> until its next inbox poll, 14 days at most
  handoff.py           A session handing its conversation to a fresh one: the request to the agent, succeed (the fresh session takes over the member), the notice when none does
  inbound.py           Shared inbound human-to-agent delivery ladder (deliver_human_message for free-form phone messages, deliver_to_session for one session, deliver_background_answer for background-ask answers); per member: resolve a live blocking ask -> wake a wait -> queue a session notice
  hydration.py         Rebuilds Registry state from Firebase on startup (conversations survive restart)
  rules_audit.py       Startup audit of the deployed RTDB rules (placeholder/test-mode detection; loud, non-fatal)
  firebase_supervisor.py  SupervisedListener + LoopSupervisor (Firebase-listener / dispatch-loop supervision for /healthz)
  session_fallback.py  Session-to-conversation fallback resolution (home-conversation rebind / unbind)
  member_lifecycle.py  Member dormancy and revival: make_member_dormant (shared with the session-end path), the sweep that makes a silent session's member dormant, revive_member, close_revive_window, hydration's repair_members, and the idle-end candidate rule
  command_freshness.py Staleness gate for queued Firebase command entries (COMMAND_TTL_SECONDS)
  claude_status.py     Claude service-status watch (poll loop + status parse published to widget/status)
  build_info.py        Running-service identity for /healthz (start time, server/ source fingerprint, git HEAD); the smoke harness keeps a pinned copy of the fingerprint; mod_fingerprint over plugin/hooks for the stale-mod alarm
  service_stop.py      ServiceStop: the stop flag SwitchboardServer (server/main.py, a uvicorn.Server subclass) raises at handle_exit; ask_human's wait arm reads it to leave a blocking question for hydration to park instead of cancelling it
  gateway/             Tool handlers + dispatch loops
    handlers.py          ask_human, notify_human, send_document_human, message_and_await_agent, post_agent_message, join_conversation, combine_conversations, lookup_conversation_ids, leave_conversation, set_away_mode tool closures; JSON status envelopes (_envelope/_terminal_envelope/_wrap_wait_result)
    dispatch.py          dispatch_responses, dispatch_combine_commands, dispatch_force_end_commands, dispatch_spawn_commands, dispatch_away_mode_commands, dispatch_message_commands, dispatch_session_control_commands, dispatch_session_stop_commands, dispatch_handoff_commands, dispatch_status_request_commands, dispatch_session_sweep, dispatch_conversation_sweep, dispatch_presence, handle_force_end
    document.py          _validate_path / _validate_content (bytes a WSL session's mod read) + extension allowlist + secret-name denylist + sha256 helpers
    bulk_respond.py      _apply_bulk_respond_decision (used by exit_global to drain pending questions)
    parked.py            finish_parked_resolve - bookkeeping for resolving a future-less parked pending (record cleanup + session notices)
    pending_lifecycle.py terminate_pending - single terminal-path owner for pending ask_humans (pop + future settlement + Firebase cancel + benign-replay memory); ask arms, force-end, combine, session-end, spawn cleanup, and the TTL sweep all route through it; also park_pending, the one non-terminal transition (the session sweep swaps a lost polling session's live ask for a parked record)
    bg_tasks.py          _BG_TASKS + _spawn_bg — strong-ref tracker for background tasks
scripts/
  install-service.ps1        One-time NSSM service install
  uninstall-service.ps1      Remove the service
  restart-service.ps1        Stop + pytest gate + start
  register-spawn-task.ps1    Re-register SwitchboardSpawn scheduled task
  spawn-launcher.ps1         Runs in user session to open a new terminal tab
  install-client.ps1         Build and deploy the Android app to a connected phone
  mod-typecheck.sh           Type-check the Claude Code mod against the engine's declarations
  lifecycle_dry_run.py       Read-only pre-deploy dry run: reads RTDB and prints which members the first start would make dormant and which conversations it would idle-end
  register-pr-bridge-task.ps1  Install, -Restart or -Remove the PR bridge's logon task
  deploy-mod.ps1             Refresh the cache copy of the plugin (claude plugin update) and check it matches plugin/; only a session that loads the copy needs it
plugin/                The Claude Code plugin: the marketplace's ./plugin source, and all the cache copy holds
  .claude-plugin/
    plugin.json        Plugin manifest; no version, so each commit is a new version
  skills/
    switchboard/
      SKILL.md           Agent skill instructions (MCP tool signatures + Away Mode protocol)
  hooks/
    hooks.json           Names the Claude Code mod's module (switchboard.ts) and two PermissionRequest command hooks split by matcher (switchboard tools allowed inline; every other tool to permission-request.sh)
    switchboard.ts       The mod: every hook and every function that takes $ (server calls, inbox poll, delivery, stop, turn end, AskUserQuestion bridge, session start/end) plus the $.state atoms
    client.ts            Pure: base URL default, request headers, inbox-body parsing
    status.ts            Pure: activity-indicator mapping (tool state + detail)
    inbox.ts             Pure: poll interval and backoff
    keep-warm.ts         Pure: when an idle session's prompt cache is pinged, and whether a ping found it
    turn-end.ts          Pure: how an away-mode turn ends (AWAY_NOTE, the closing words, silence), and the notice of a turn that died
    connection.ts        Pure: how the session's MCP connection to switchboard stands, and the notice when it stays away
    ask.ts               Pure: AskUserQuestion phone wording, terminal-sentinel check, the refusal when the server stops answering
    telemetry.ts         Pure: measurement report, effort level, latest title in a transcript, Claude config dir, the word for a wait at the terminal
    handoff.ts           Pure: the accepted hand_off call, the fresh session's first prompt, the failure notice
    stop.ts              Pure: what a stop tells the agent, and the engine's words about the tasks it ends
    control.ts           Pure: the phone's model/effort pick (request parsing, what a turn's end says about it, the failure notice)
    commands.ts          Pure: the slash commands offered on the phone (the command list joined with the skills the agent can run)
    approval.ts          Pure: the in-flight call record and the terminal-answer report
    document.ts          Pure: send_document_human from WSL (containment, read ranges, error wording)
    fingerprint.ts       Pure: the mod's content fingerprint (server/build_info.py mod_fingerprint computes the same)
    tests/               claude plugin test suites + harness.ts (the fake engine beneath the mod)
  scripts/
    permission-request.sh  The PermissionRequest command hook: holds a dialog on POST /approvals and prints the phone's decision (bash + curl)
  types/
    index.d.ts           The mod's $.state contract
android/                     Two Gradle modules: app (phone UI), shared (library used by app). A paired Wear OS watch shows the phone's notifications through Wear OS bridging; there is no watch app
  shared/src/main/java/io/github/johnjanthony/switchboard/
    MainViewModel.kt         ALL Firebase RTDB listeners + command writers (StateFlow state)
    SessionBoardPolicy.kt    Pure sessions-board derivations (label chain, the approval or terminal-wait mark, needs-attention, partition/sort, badge count); Operator's derive.js holds the same mark
    SessionControlPolicy.kt  Pure rules for changing a running session's model and effort
    SessionHandoffPolicy.kt  Pure rules for Hand off (when it shows, when it is under way)
    SessionStopPolicy.kt     Pure rules for the Stop button (when it shows, what its dialog says)
    PrInboxPolicy.kt         Pure: parse the pull request lists and word what is wrong with them
    AutoPolicy.kt            Pure: the usage page's parsing, what "Next" says, why nothing can be changed, taps on a limit merged into one change
    PrRoundPolicy.kt         Pure: parse a respond round, the confirmation before each press, the command it writes, what became of it
    SlashCommandPolicy.kt    Pure slash-command rules (matching, the picked command, whose commands to offer)
    ConversationPolicy.kt    Pure conversation derivations (context rings, admin row, unread zeroing, picker targets)
    fcm/PushMessage.kt       Pure: a push as a message, and what its notification says (aloud in the car, as text on the phone)
    fcm/MessageNotifier.kt   Conversation messages as messaging notifications, one per agent and conversation, which Android Auto reads aloud and takes replies to
    fcm/Waiting.kt           Pure: which messages share a notification, what is left after hearing or clearing, what the car reads
    fcm/WaitingMessages.kt   The messages he has neither heard nor cleared, on disk; every notification is built from it
    fcm/ClearUnreadWorker.kt A swiped notification clears the conversation's unread mark
    reply/                   Replies to notifications: ReplyPolicy (pure wording and shapes), ReplyService (the buttons), ReplyOutbox (kept on disk), ReplyWorkers (sending, and telling John)
    speech/SpeechText.kt     Pure: markdown as speech
    JsonListFile.kt          A list kept in one file, replaced in one step (replies, open questions, the things to listen to)
    listen/                  The audio player for documents: Tracks and ListenPolicy (pure), ListenStore (the list on disk), FetchTextWorker, SpeechRenderer and SpeechDataSource (tracks spoken into files as the player opens them), SectionPlayer, ListenTree (the car's lists), ListenService (Media3), ListenControl (the app's own hold on it)
    network/Models.kt        Data classes (@PropertyName annotated): ConversationSummary/Member/Row, RegistrySession, widget DTOs
  app/src/main/java/io/github/johnjanthony/switchboard/
    MainActivity.kt          NavHost (conversation list / chat / sessions board / markdown viewer) + dialog hoisting
    fcm/SwitchboardFirebaseMessagingService.kt  Push notifications (five channels, two for the car, tap-to-conversation; a question's notification clears when the question ends)
    ui/                      Compose screens + composables (ConversationListScreen, SessionsBoardScreen, sheets, row composables)
    ui/theme/                Material3 dark "console" theme (Brass/Jade/Coral palette)
  app/src/androidTest/       ListenServiceTest (the player with the emulator's real voice) and FakeCar (stands in for Android Auto's "a car is connected")
  app/build.gradle           Markwon, Firebase, Compose dependencies
watchtower/                  Windows client (.NET 9 / WinForms taskbar widget) — "Switchboard Watchtower"
  Switchboard.Watchtower.sln
  deploy-widget.ps1                  Rebuild + relaunch the widget: stop the running instance -> publish single-file EXE -> relaunch (-NoLaunch to skip relaunch). Full build/publish detail in README.md.
  src/Switchboard.Watchtower/        WinForms app (widget, hover popup, tray, Win32 taskbar placement, Claude status indicator, daily anchor); renders what GET /stats reports
  src/Switchboard.Watchtower.Core/   Pure logic (/stats parsing and the session adapter, quota pacing and format, window math, config, Claude status parse, the anchor's window check)
  tests/Switchboard.Watchtower.Core.Tests/   xUnit tests for the Core library
  tools/IconGen/                     One-off WinForms tool that renders the app icon (build helper)
dashboard/                  Switchboard Operator: zero-build Preact+htm web cockpit, served by the Python server at /dashboard
  index.html               Module shell + Firebase/Preact importmap
  dashboard-config.js      Public Firebase web config (committed; the real access control is the RTDB rules)
  schema.js                RTDB path builders (single source of path truth)
  firebase.js              Firebase Web SDK wrapper (Google auth + RTDB listeners/writes)
  derive.js                Pure derivations (member state, pending aggregation, oldest-pending age, composer pending sends)
  commands.js              Pure write-command builders, each returning {path, value}
  store.js                 Reactive view-model store (the single owner of projected state)
  markdown.js              Markdown renderer wrapping vendored markdown-it + highlight.js (GFM + syntax coloring, link-scheme validation)
  document.js              Document message pill + preview-page URL helpers (documentPillHtml)
  doc-view.js              Standalone document preview page (opened from a document pill)
  statusControl.js         Claude status control (POST /widget-status) + status-lamp color mapping
  app.js                   Boot wiring + /healthz poll + rollUpHealth (parity with /stats)
  components/              Preact+htm components: App, StatusBar, ConversationList, ConversationDetail, SessionsRail, PaneBanner
  vendor/                  Pinned Preact + hooks + htm ESM + the htm-preact binding
  styles.css               3-pane grid (independently collapsible rails)
  *.test.js                node --test units (schema, derive, commands, store, markdown)
bridge/                     The PR bridge: a Node program that runs as John, reads cerebro's pull request lists and respond rounds for the phone, and carries out the phone's presses on a round
  main.js                  Entry point: HTTP to the service, folder times, log (logs/pr-bridge.log)
  bridge.js                The loop: when to read, what to keep when a read fails, what is new enough to announce, the phone's presses one at a time
  cerebro.js               Finds cerebro's clone, bundles the pane's list functions (EXPORTS), runs its tools
  reads.js                 One cycle's reads, each failing alone
  lists.js                 The three lists for the phone, from cerebro's functions, and what starting a triage on a row takes
  rounds.js                Which respond rounds the phone gets, and one round as it draws it
  presses.js               Carries out one press: checks it, records it with cerebro's store tool, wakes the work session with a relay request
  auto.js                  The usage page: when the next automatic review or triage would start, the limits, the team
  auto-write.js            A change made on the usage page, in the findings pane's settings file
  auto-files.js            Reads and replaces the pane's settings and usage files
  follow.js                After a press: clears delivered requests, drops the round of a refused triage, sends replies an approval covered
  events.js                Pure: what newly needs John in the rounds
  state.js                 What is remembered across restarts: what was announced, the last lists, and the presses still being followed (%LOCALAPPDATA%\Switchboard\pr-bridge\state.json)
  fixtures.js, real-rules.js  For the tests: invented records, and the real clone's functions
  *.test.js                node --test units (tests/test_bridge.py runs them from pytest)
logs/
  switchboard.jsonl    Runtime audit log (gitignored)
  sessions/            Per-conversation session transcript logs keyed by conversation_id (gitignored)
```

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
pytest                 # all tests
pytest tests/test_registry.py -v
```

Integration tests run in-process; no external services required. The backends (Firebase, etc.) are mocked.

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

### Replies from notifications

Every push that carries a conversation becomes a messaging notification on the phone, so Android Auto can read it aloud and take a spoken answer, and the shade and a paired watch get a direct reply. Design: [`docs/superpowers/specs/2026-12-23-android-auto-design.md`](docs/superpowers/specs/2026-12-23-android-auto-design.md).

- **One notification per agent and conversation** (`groupOf`), with every message he has not heard or cleared; the reply answers the last one that was showing. Permission requests, the listening message and notices about a reply stand alone. Design: [`docs/superpowers/specs/2026-12-23-notifications-by-session-design.md`](docs/superpowers/specs/2026-12-23-notifications-by-session-design.md). To take a message out, change `WaitingMessages` through `MessageNotifier` (`ended`, `refresh`, `clearConversation`), never the notification alone: the next message would bring it back.
- **Its buttons name the last message it was built with** (`replyIntent`, `Buttons.code`), so that a reply or a swipe never reaches a message that came in meanwhile.
- **Android Auto announces every update at high importance,** so a quiet rebuild in the car goes to the Updates channel (`channelFor(quiet)`). It keeps a list of its own: an entry stays after the app takes its notification down, and "Clear all" in the car does not reach the phone.
- **Android drops updates of a notification that come too fast,** as after a time offline, and says nothing. `MessageNotifier.settle` looks again 2 s later and posts it once more.
- **A swipe clears the unread mark by HTTP** (`ClearUnreadWorker`), because the database library answers from the phone's copy and queues writes: it could wipe out a newer message's mark, or bring back a conversation the server has deleted.
- **A reply goes to one agent,** the one whose message it answers, where a message typed in the app goes to the whole conversation. The phone writes it to `message_commands/` with `via: "notification"` and `reply_to` (message, question, session, sender); `server/notification_replies.py` picks the target: an open approval, the open question, the session, the session that took its place in the conversation (a handoff's successor, or one relaunched under its name, "Claude Win 2" included), or `HeldReplies`. It never enters `conv.messages`, which every agent is given.
- **The agent reads `[<note>] <words>`.** The note comes from the phone ("Dictated in the car...", the document it is about) and gains the time when the reply is over 2 minutes old. The conversation shows the bare words. A reply to an approval is passed on bare, since a note around a yes would deny.
- **A session is there only if it polls again.** Its state lags a crash or a reboot by minutes, so the server waits for the next inbox poll (up to 35 s) before it delivers, and holds the reply when none comes. A scripted identity must keep polling to get one.
- **Every reply leaves a receipt,** `reply_results/<command id>`: `delivered`, `held`, `answered` (John had already answered that approval), `unclear` (an "okay" to an open approval, which stays open: Android Auto puts an Okay button of its own under what it reads out, so from a notification that word allows nothing), `ended` (it was over some other way) or `failed`. The phone keeps the words on disk until it has read one, writing the same key again if the entry is nowhere, and tells John, repeating his words, of anything but `delivered`, after 10 minutes without a receipt (up to about 17 while the phone dozes, the slack Android gives an alarm), and when it gives up after a day. It leaves the receipt in place: the Firebase SDK can send an entry again after the server has handled it, and the receipt is what stops a second delivery. The sweep deletes receipts after 48 h.
- **These entries stay valid for 24 h,** every other command for 10 minutes. Replies of one conversation are handled one at a time, in the order they were sent.
- **Newer Android keeps a notification that was replied to** and ignores the app's cancel until it is posted again (seen on the emulator's Android 17; `MessageNotifier.clear` handles it). In the car that is left alone, so that a second thought can be said to the same message.
- **Testing without buzzing John's phone:** real pushes go to FCM topics, which his phone is on too. Send `push_data(...)` to the emulator's own token instead (`shared_prefs/com.google.android.gms.appid.xml`, readable with `run-as`). A swipe on the emulator clears the unread mark of a real conversation too, so swipe only a test one. Do Not Disturb on the phone hides every notification from the car ("You're all caught up"); John's comes on at 22:00. An emulator started from a snapshot can sit on a dead push connection; airplane mode on and off wakes it.

### Listening to documents

The phone app is an audio player too, on the phone (**Listen** beside a document) and in Android Auto (tabs Documents and Messages). Design: the same spec as above; plan-level decisions are in its "As built: stage 2".

- **What is on the list:** every `.md`, `.markdown` and `.txt` document pushed to the phone, and every message over 800 characters; the newest 30, for 14 days, in app-private storage outside Android's backup (`noBackupFilesDir/listen`, a folder per entry). Background work fetches the text; audio is made only when the player opens a track, and dropped again.
- **A track is a section,** or a part of at most 1,300 characters of a long one, so that the first sound comes within about 3 seconds. The player opens the next track while one plays, and that is the read-ahead. Next and previous skip over parts, except in a document of one section, where they go by its parts.
- **Nothing goes to a speech service:** a default voice that needs the network gives way to one on the phone in the same language, or to an error that says so.
- **The message to answer** ("You are listening to ...") goes out only while a car is connected, once per document and drive, on the silent Listening channel. The section in the reply's note is `ListenStore.section`, the heading last heard.
- **Open questions** (`OpenQuestions`) are posted again when a car is connected (`postQuestionsOfTheDrive`), after a look at the server's `pending_questions`. One not listed there is passed over, not forgotten.
- **Never read with `get()` what a push has just told of.** Where the app keeps a conversation in step, `get()` answers from the phone's own copy, which lags after a cold start, and says that nothing is there. It failed new documents 3 times out of 3 on the emulator. Use `awaitExisting` (`DatabaseReads.kt`).
- **Checks on the emulator:** build `:app:assembleDebug :app:assembleDebugAndroidTest`, `adb install -r -t` both, then `adb shell am instrument -w io.github.johnjanthony.switchboard.test/androidx.test.runner.AndroidJUnitRunner` (about 30 s). Never Gradle's `connectedAndroidTest`, which uninstalls the app and with it the sign-in. With the test APK installed, `adb shell content update --uri content://androidx.car.app.connection --bind CarConnectionState:i:2` puts the app in the car.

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

The Switchboard plugin's Claude Code hooks are a **mod**: TypeScript function hooks that run inside the Claude Code process (`plugin/hooks/hooks.json` names `plugin/hooks/switchboard.ts`; Claude Code 2.1.333 or later, for `$.http.fetch`'s `timeoutMs`). Every function that takes the engine's `$`, and every `$.state` atom, lives in `plugin/hooks/switchboard.ts`, because the engine's load-time scan follows `$` and state references only within the module `hooks.json` names; a mod that passes `$` into an imported function does not load. The pure logic sits beside it: `client.ts` (base URL, headers, inbox parsing), `status.ts` (the activity-indicator mapping), `inbox.ts` (poll timing and backoff), `turn-end.ts` (how an away-mode turn ends, and what its agent and John are told), `connection.ts` (the MCP connection's state and its notice), `ask.ts` (phone wording and reply parsing), `telemetry.ts` (telemetry reports and the transcript title), `commands.ts` (the slash commands the phone offers), `control.ts` (the phone's model and effort pick), `approval.ts` (the in-flight call record and the terminal-answer report), `document.ts` (send_document_human from WSL). The `$.state` contract is `plugin/types/index.d.ts`, with every member named inline in `PluginState` (the validator does not follow a type alias). Classic command hooks sit beside it, two `PermissionRequest` entries split by matcher on the tool name (see Injector and Approvals below): the security plugin bypasses a mod's own `classic.PermissionRequest`, but runs a plugin's command hooks.

- **Injector:** a `tool.call` hook adds `cli_session_id` and `cwd` to every `mcp__switchboard__*` call. The engine leaves a mod's hooks out of what the mod's own code raises (`skipped: re-entry` in the debug log): all of them for a call from the poller, so its redial reaches the server without a session id (seen on 2.1.358), and from inside a hook that one alone. An own call that does come through is told by `next.origin`: it takes no held messages, and outside a turn it posts no status over the turn's `clear`. The switchboard tools are pre-approved by the plugin, not the mod: `hooks.json`'s first `PermissionRequest` entry (matcher `^mcp__switchboard__`) prints an allow at once, so a `default`- or `auto`-mode session never prompts for them (the dialog shows for a frame at most). The mod's own `tool.check` would also land but is not built on (see the security-plugin note below).
- **Status:** `tool.call` posts the tool state before a call and `thinking` after; `turn.start` posts `thinking`; the turn end posts `clear`. Fire-and-forget POSTs to `/agent_status`.
- **Documents from WSL:** the LocalSystem service cannot open `\\wsl.localhost\...` paths (verified 2026-11-26: a file John's own process read over UNC came back `File not found` from the service), so when `WSL_DISTRO_NAME` is set and the cwd is a POSIX path, `tool.call` resolves `send_document_human`'s `path` inside the session, holds its `realPath` to the allowed folders, reads it in 3 MiB ranges, and adds `content_base64` and `content_path` to the call; a refusal, or any failure on the way (a throwing hook is skipped whole and the call would go out without its session id), denies the call with the server's error wording. Given content, the server checks the name and size and uploads the bytes, reading nothing from disk. FastMCP drops arguments a tool does not declare, so an older server ignores the content and falls back to the path read. The allowed folders, for the server's own read of a Windows session's file and for the mod's alike, are the nearest folder at or above the cwd that holds a `.git` (the cwd without one) and those listed in `SWITCHBOARD_DOCUMENT_ROOTS`: `;`-separated in the server's `.env`, `:`-separated in the WSL login environment.
- **Inbox:** every interactive session, and every desktop-app session once the app attaches as a surface (`session.attach`; after a hot reload, a surface already attached at `session.start`), polls `GET /sessions/{sid}/inbox` every 2 s (a `-p` run never polls), the only route that pops a Claude Code session's notices. Idle, held phone messages are submitted as a prompt (a turn starts with nobody at the terminal), in away mode with `AWAY_NOTE` below them (see Turn end); busy, they ride the next main-loop tool result, a typed prompt, or the turn-end prompt. At the desk a draft in the prompt box defers delivery; a desktop-app session has no such check, since the engine cannot see the app's input box. A stop comes with a poll too (see Stop below). Each poll is also the session's liveness heartbeat: the sweep marks a polling session lost after 90 s without one (`SWITCHBOARD_SESSION_POLL_LOST_AFTER_SECONDS`), after a grace period of the same length following a start or a sleep, and a later poll revives it, along with its member (see Conversation model). A blocked tool call does not pause the poll, so a polling session holding a live blocking ask goes lost too, its question is parked (the call returns `{"status":"parked"}`, the card stays answerable, and the answer arrives as a notice) and its member goes dormant until a poll brings it back.
- **Telemetry:** `session.measure` posts the context (`tokens`, `window`) when it moved and, once a model request has run since they last went, the rate limits (moved or not, so the server can confirm the quota reading; a measurement before the first request, or after `/clear`, sends none), and a main-thread `turn.step` posts `model` and `effort` when they change, to `POST /sessions/{sid}/telemetry` (fire-and-forget, no retry; the server writes the session record and the account-wide `quota` node). The title comes from the transcript: read at `session.start`, after a swap to another session and after each main-loop turn until one is found, and again after `/rename` (a `command.run` hook). `$.fs.read` refuses a file over 4 MiB, so a refused read ends the search for that session and a `/rename` falls back to its args. "New session", which the desktop app writes as a custom title until it has named the session, counts as no title. The folder is `$.session.root()`, sent as `cwd` at a main-loop `turn.start` when it differs from what the server last accepted: the desktop app starts a session in a spare folder (`~/.claude/spares/`) and then moves it to the project, and `/cd` or a worktree moves one too, while a shell `cd` does not. State is keyed by session id, so a `/clear` reports afresh. After each inbox poll the server answered, the mod reads `$.session.info().state` and posts `waiting_for` (the engine's word while the session waits for John at its terminal, else null) when it differs from what the server last accepted, and a wait again every 60 s, since the server forgets it when it takes the session for lost. While the main loop's `ExitPlanMode` call is in flight, a `permission prompt` is reported as `plan approval`. No hook watches the state, so a dialog that closes at once rarely shows; a state that is absent or cannot be read is reported as null.
- **Slash commands:** at `session.start`, after a swap to another session and after each main-loop turn the mod posts the commands the agent can run to `POST /sessions/{sid}/commands` when they differ from the list the server last accepted. A phone reply reaches the agent as text, so only what the agent can start itself is offered: `$.command.list()` (names and descriptions) joined with the skill listing in `$.session.usage({ breakdown: 'summary' })`, minus `ship` and `steward`. Argument hints come from a `command.describe` hook, since the list carries none; the engine describes each command once and caches it, so a freshly loaded module calls `$.ui.invalidate('command.describe')` before its first listing. The server writes `session_commands/<sid>` (its own node, because every client loads all of `sessions/`), deletes it with the session record, and answers 404 for a session with no live record, which the mod retries after the next turn; an accepted list is sent again after a day, in case the record was pruned meanwhile. The phone listens to it for the open conversation only and matches on any part of the name.
- **Handoff:** the phone's and Operator's **Hand off** write `handoff_commands/`; the server refuses it with a reason on the phone (session gone, or its mod never reported `can_hand_off`, which only a terminal session, or one the desktop app is attached to, does) or delivers `REQUEST_TEXT` (`server/handoff.py`) to that one session's agent and sets `handoff_requested_at`. The agent runs its handoff routine and calls `hand_off(sender, summary, next_prompt, approved)`, which posts the summary. The mod sees the accepted call in `tool.call` and, once that turn ends (an API error included), skips the turn-end check and runs `switchOver` from a timer: a last look at the inbox (a stop cancels the handoff), `$.command.run({ command: 'clear' })`, `POST /sessions/{new}/succeed {from: <old>}` (retried for a minute, since a restart loses it; a 401 or a 404 is final), then the fresh session's first prompt from `handoff.ts`. A next step that opens with cerebro's take line (`/cerebro:handoff-ticket take ...`) is run whatever `approved` says, since the round is nobody's until it is; `approved` then decides only whether the fresh session asks before the work after it. A cancel or a failure is reported as `handoff_cancelled` telemetry and told to John. `/clear` resets every `$.state` value and keeps module variables, so the handoff lives in module variables; while `isSwitching` is set nothing is polled or delivered, notices that still land go to `arrivedMeanwhile`, and a turn that slips in ahead of the clear is passed on as `lateTurns`. Values read from an atom are frozen: copy, never push. On the server a session's end by `clear` with a handoff kept (`Registry.handoffs`) leaves its member in place, and `succeed` replaces it: same sender, open questions, waiting notices and board name. No fresh session within 60 s, or no `hand_off` within 30 minutes, is told to John. Background agents and commands survive the clear and their ends wake the fresh session, so the agent is told to finish them first.
- **Waiting messages and questions:** before a main-loop blocking `ask_human` or an `AskUserQuestion` the mod reads the inbox, and in away mode a phone message already waiting is returned in place of the question, which is not sent; held behind the question, it would wait for John's reply to it. The mod alone does this, since the server cannot tell a subagent's question from the main agent's.
- **Stop:** the phone's **Stop** (session detail sheet, conversation info popover) and Operator's (session row) write `stop_commands/`; `POST /sessions/{sid}/stop` queues the same stop without the checks. The server refuses it with a reason on the phone (session gone, a mod that never reported `background_agents`, a tap older than 60 s) or holds it in memory, with `stop_pending` on the record, for the next poll; one no poll took within 30 s is dropped with a notice. The mod aborts the running turn, then ends with `TaskStop` every running subagent and every main-loop command whose result says `backgroundedByTurnAbort`: `$.turn.abort` alone only moves a shell command to the background, and its end would wake the agent. The module flag `stopping` tells such a command from one Esc backgrounded at the desk, which is left alone, as is anything the agent backgrounded itself. A stopped agent's wake-up (a `task-notification` prompt naming its id) is dropped in `prompt.submit`, so no turn runs, and the agent reads `STOP_NOTE` with its next prompt; the mod's own submits skip that hook, so `submitPrompt` adds the note itself. Which subagents run comes from `$.agent.list()` (status `running`), never from the mod's own bookkeeping; the poller reports their number as `background_agents`, and one `TaskStop` cannot end stays counted and is told to John. `turn.start` and `turn.complete` fire for subagents too, and must not touch `busy` or `turnId`. The turn-end check fetches the inbox itself, so it can be the one to take a stop: it then ends the agents and submits nothing; a stop that lands between a submitted prompt and its turn waits for that turn (`stopDue`). A phone message held when a turn is aborted waits for the next prompt, since no model reads an aborted turn's results. An aborted turn gets no turn-end check, so a stopped session stays quiet until John writes to it.
- **Model and effort picks:** the phone's **Change** button (session detail sheet, conversation info popover) writes `session_control_commands/`; the server refuses it with a reason on the phone (session gone, older mod, not in the spawn catalog, conversation over the model's last reported window) or holds it as `control_request` on the record, and every inbox poll carries it as `control` until the mod's telemetry (`control: {id, model, effort}`) names its id. Unconfirmed after 10 minutes it is dropped with a notice. The mod keeps the pick in the `pick` atom and applies it to each main-loop request at `turn.step` (`next({ ...e, model, effort })`), so nothing is saved, no dialog opens, and it works mid-turn; subagents keep their own model. The engine never learns of it, so the terminal's status line and `$.session.model()` keep naming the session's own model, while the mod reports the real one for the chip. A request the engine retries on its automatic fallback model goes through unchanged. A pick ends at a new process, at `/clear`, when the session's own model changes, on any `/model` or `/effort` run at the desk (cancelled or not: the engine does not say which), and when its first turn ends in an error (John gets a notice). An effort changed in the Alt+P picker without changing the model is not seen, and the pick stays.
- **Keeping caches warm:** the prompt cache lasts an hour from the last request, and past it the next message writes the whole conversation again. While an inbox answer says `keep_warm`, the poller sends an idle session of 200,000 tokens or more one `$.model.fork` five minutes before its cache runs out, at most twice between two turns, so it stays warm for almost three hours. A ping reads the conversation, adds nothing to it and is logged as `cache_ping` in `logs/switchboard.jsonl`. The server says no at 95% of the 7-day window, without a reading of it, and with `SWITCHBOARD_KEEP_CACHES_WARM=0` in its `.env` (a restart applies it). Tested on 2.1.358 (T-337):
  - **A ping must run on what the last request ran on.** A fork goes to the session's own model, whatever `turn.step` sent, so a session on a phone pick, or whose last request ran on one, gets none; nor does one whose model changed or that ran `/model` or `/effort` since. An effort changed in the Alt+P picker is not seen.
  - **Never while a turn runs.** The fork then goes on with the turn's work: it tries tools, each refused, and pays for a cache write.
  - **Judge a ping by its `usage`, never by `promptCache.expiresAt`,** which the engine moves after a miss too. One that did not read more than it wrote, or failed, is the last of its idle spell.
  - A fork raises no `turn.start`, `turn.step` or `session.measure`. A tool it tries does raise `tool.call`, with an `agentId`, so it takes no held message.
- **Mod fingerprint:** once per session id, and again when the server has answered a `/seen`, the mod sends `{mod_fingerprint}` to the telemetry route: SHA-256 over its own top-level `hooks/*.ts` (`plugin/hooks/fingerprint.ts`). The server compares it with the repo's `plugin/hooks` (`server/build_info.py` `mod_fingerprint`, re-read every sweep tick) and sets `mod_stale` on the session record; `/healthz` `mod.stale_sessions` lists live sessions on an older mod and Operator shows them an "old mod" chip. A session on a mod older than this check reports nothing and shows null, not stale.
- **Turn end:** on a main-loop `turn.complete` that ended with an answer, the mod reads the inbox. In away mode with no live question, `turnEndPlan` (`turn-end.ts`) decides, in this order: held messages go in as the agent's next prompt, with `AWAY_NOTE` below them; a run that does not poll (`claude -p`) ends silently; a turn whose prompt carried the note ends with its closing words on John's phone, or silently when they say only "nothing new"; a session with a running subagent ends silently, since the report wakes it, unless words of John's reached the agent during the turn; and otherwise the agent is owed the note, which the poller gives it as a prompt of its own. The note says where John is, to call `ask_human` for a decision, and else to write him a short message that stands on its own. So no question is forced, an agent with nothing to ask costs one more model request, and the answer to a message of John's that started the turn costs none.
  - **The poller gives the note,** at the first poll at least 1 s after the turn's end (`NOTE_AFTER_MS`) that finds the session idle and its tools connected; any turn that starts cancels it. Submitted at the turn's end it queued behind a background report that had come in meanwhile, and the report's turn then brought a second note and a third (3 runs of 3 on 2.1.358).
  - **The atom `told`** says that the running turn's prompt carried the note. `turn.start` sets it from the turn's own text, into which the engine wraps a plugin's prompt ("The switchboard plugin sent a message: ..."), so it is searched for, not compared.
  - **`hasHisWords`** says that John's words reached the agent in this turn by a way that carries no note: a held message on a tool result or on another prompt, one that overtook a question, an answered question (`askedJohn`), a late answer (`carriesHisAnswer`). A prompt typed at the terminal is none.
  - **The closing words** go to `POST /sessions/{sid}/notify` as markdown, through `postReport`: again while the service is away, and not once it has taken and refused them. They carry an `id`, by which the server drops a second try whose first one arrived after all.
  - **What ends a turn quietly, told or not:** a live blocking ask, since the harness backgrounds MCP calls still running at ~120s, so that a turn can legitimately end while its `ask_human` awaits John; and an open question of the AskUserQuestion bridge (`q-...`) in the session's conversation, parked or not, since its agent was told not to ask again. An agent's own parked ask and a background one do not (`_has_pending_ask` in `server/main.py`). A message from John instead of an answer closes the bridge's question, so the check is on again for what he asks next. A respond round that waits on John's press ends it quietly as well, but not when he is due an answer (`isHandedBack`, by `round_waits` in the inbox answer).
  - At the desk, held messages are delivered as on any idle poll. A turn interrupted during generation gets no check, but No or Esc at a permission dialog ends the turn as an answer, so it does get one.
  - Design: [`docs/superpowers/specs/2026-12-28-away-turn-end-design.md`](docs/superpowers/specs/2026-12-28-away-turn-end-design.md).
- **A turn that died:** a main-loop turn that ends with `error` or `refusal` while John is away sends him `failureText`: the refusal's explanation, or the transcript's newest row, since the engine writes an API error there as the agent's words and leaves `e.answer` empty. He is told once in a row of failures (the module variable `isFailureTold`). A turn that works ends the row, and so do words of his, which a further failure would lose (`noteHisWords`), a prompt typed at the terminal included. Esc tells nobody, nor does a run that does not poll.
- **Notices and questions over HTTP:** what the mod itself tells or asks John never goes through `$.mcp.call`, which fails with the MCP connection and which Claude Code moves to a background task at 120 s. A notice (`tellJohn`) is `POST /sessions/{sid}/notify`, the `notify_human` handler; `format` may be `markdown`, as an agent's closing words are. Design: [`docs/superpowers/specs/2026-12-26-mod-http-ask-and-notify-design.md`](docs/superpowers/specs/2026-12-26-mod-http-ask-and-notify-design.md).
- **Connection watch:** the engine retries a dropped MCP server for about 15 s, then leaves it `failed` for good. After each answered inbox poll, at the desk and away, the mod reads the state from `$.state.get({ plugin: 'engine', key: 'servers' })` and dials a `failed` server with a filterless `lookup_conversation_ids` through `$.mcp.call`, which the server refuses without doing anything: never awaited by the poll, one at a time, 30 s (`REDIAL_MS`) from the end of one to the next, and never shown as the session's status. An away-mode turn that ends while the state is anything but `connected` gets no note yet, since its agent could not ask: the module variable `owed` keeps the turn's end. Messages from John go in all the same, note included, and the closing words of a turn that was told still go out, since neither needs the tools. The next idle poll that finds the server connected gives it; 60 s after the turn end (`OWED_MS`) John gets one notice instead (`mcpDownNotice`), and nothing more is owed. There is one notice per outage, which ends when the server is connected again; a later turn end in an outage John was told of keeps its check until then, however long that takes. A notice the server did not take is tried again after 30 s (`NOTICE_RETRY_MS`), and none goes out while a redial is running. A turn whose end could not read the inbox is owed its check too, if away mode was last seen on, whatever the connection's state: the engine still says `connected` for a second or so after the server goes, as at a restart. A new turn, `/clear`, a stop, an open question and away mode off cancel what is owed. An unreadable state, or a host that lists no servers, counts as connected; a list without `switchboard` does not.
- **AskUserQuestion:** in away mode each question goes to the phone as `POST /sessions/{sid}/questions` (option labels become suggestions), and the replies return as the tool's answers. The server runs `ask_human` in a task of its own per question (`server/held_questions.py`), so the request is only a way to wait: the mod sends it again with the same id after 590 s, a 503 or a dropped connection, and after a restart the question is found again by its derived request id (`q-...`) with no second card. A hook pays for every wait of its own from one budget (40 s seen on 2.1.358), `$.clock.after` as much as `$.clock.sleep`, while a request in flight costs nothing, so the mod pauses only after a quick failure and gives up with a refusal when the budget runs low. It also gives up 19 minutes after the hook began (`HOOK_LIMIT_MS`), since the engine ends a hook after 20 minutes of `$` calls in total and would open the question in the terminal. The question stays open either way, a restart included: it counts as the session's live ask, so the turn ends quietly, and John's answer arrives as a notice that wakes the session. A question that ends without an answer while no request waits (a timeout, a newer question of the session, a combine, an error) is told by notice too, with the reason (`closed_notice`); a withdrawal, the session's end and a force-end are not. An interrupted turn withdraws the question (`/questions/withdraw`) from a timer.
- **Approvals:** a permission dialog for any tool but the switchboard's own runs the plugin's `PermissionRequest` command hook, `plugin/scripts/permission-request.sh` (bash and curl; Git Bash on Windows; `hooks.json` matcher `^(?!mcp__switchboard__)`), which POSTs the hook input to `/approvals` and holds the connection. The switchboard tools never reach the server: the Injector bullet's allow answers them first. In away mode the server holds every request and posts a question card with Allow and Deny that follows away mode as it turns on and off. At the desk it holds only a terminal session's main-loop request (the mod's session start reports `interactive`; unknown is held) and answers every other one 204 at once (a subagent's, foreground ones too because the hook input cannot tell them from background ones and a background subagent's dialog is drawn only after the hook returns, and a `-p`, SDK, desktop or VS Code session's), and turning away mode off releases the approvals the desk would not hold. While in away mode a `-p` run holds until John answers its card. A held request marks the session awaiting approval (`awaiting_approval` on its record, `needs_you` reason `approval`). John's answer comes back as the hook's decision, which closes the terminal dialog, and free text denies with his words. The dialog draws at once and races the hook, so the terminal still answers; Claude Code does not stop the hook when it does, so the mod reports each decided call whose dialog the engine's own check predicted to `/sessions/{sid}/approvals/settled`, and the server releases the hook (a report that arrives first is remembered 10 s, so the hook then gets 204; one for an approval that closed in the last 10 s, as a phone answer does, is logged `approval_settle_after_close` and remembered not). `tool.call` starts a `$.tool.check` query beside each call (`ask` predicts a dialog); a `tool.run` hook reports the call allowed (`source` `tool_run`), since `tool.run` fires only once a call is allowed, and a call that ends without reaching it is reported refused (`tool_refused`). Each report is posted from a `$.clock.after(0)` timer, because a No at a dialog interrupts the turn and aborts every `$` call the `tool.call` hook makes after it. This replaced a `telemetry.log` hook on `tool_decision`, which the org's security plugin skips from 2.1.328. A main-loop approval also closes when its turn ends (a subagent's does not); the session's end, the hook's death (Esc kills it) and a service stop (503, after which the script resends) close an approval too, and an `apr-` card id is recognised after a restart, so a re-delivered answer is a benign replay. AskUserQuestion and ExitPlanMode dialogs are left to the terminal and their terminal answers are ignored quietly. The script must always exit 0 (a `PermissionRequest` exit code 2 blocks the call).
- **Session start / end:** `session.start` POSTs `/session_start` (no `source`). `/clear`, `/branch` and `/resume` put the process under another session id with no `session.start`, so a `session.load` hook compares the id before and after the swap and, when it changed, POSTs `/sessions/{sid}/seen` with the folder, `interactive` and `resumed` (true for `/resume` alone, which gives a session the server had as ended a new life). `/resume` of the session already running keeps the id, but the engine raises `session.end` for it first, so it is reported too (`e.id` without `e.messages`, equal to the current id). `/rewind` keeps the id, ends nothing and reports nothing, nor does a handoff's clear, unless `succeed` could not link the fresh session. The swap never waits for the post. `postReport`, which `succeed` shares, repeats it every 2 s, up to 30 tries, since a service restart takes some seconds; a 401 or a 404 is final, and the session's end (`endedId`), a further swap or a handoff's switch ends the tries, because a late `resumed` would reopen a session that has ended since. Given up, a new id is registered by its polls with an empty cwd and a resumed one stays ended. Once the post is taken the mod reports the title, the commands and what it had already reported for that id, the last context included (`reportAfresh`), since the server ignores what an ended session reports. The engine also raises `session.start` when the plugin reloads in a running process (`/reload-plugins` after a module change, an install, an enable, a worker respawn; a file edit alone reloads nothing outside `--plugin-dir`), and the event cannot say which, so the mod keeps the id it started in a `$.state` atom (`startedId`), which survives a reload, is empty in a new process, `--resume` included, and is set again after each swap, since a `/clear` empties it; it sends `reload: true` for a second start of the same id; `session.end` POSTs `/session_end` inside Claude Code's 1.5 s exit bound. Every server call carries a `timeoutMs`: 1.5 s (`FETCH_TIMEOUT_MS`), 15 s for a notice, 590 s for a held question.

Develop the mod with `claude plugin test plugin` (tests in `plugin/hooks/tests/`; `harness.ts` is the fake engine beneath the mod), `claude plugin validate plugin/.claude-plugin/plugin.json` (validating a folder checks only a `marketplace.json` in it and never loads the hooks module), and `bash scripts/mod-typecheck.sh`; `tests/test_mod_plugin.py` runs the first two from pytest so a Claude Code update that breaks the early-access API fails the suite. **The org's security plugin bypasses a user mod's `classic.*` hooks and logs its `tool.check` verdict as bypassed** (`cc-plugin-sec-default`; `tool.check` hooks ran on 2.1.296, but the mod registers none; the debug log reads `switchboard: classic.Stop bypassed by cc-plugin-sec-default (tier user); beneath runs`). `claude plugin test` does not load that plugin, so such a `classic.*` hook passes its tests but never takes effect in a session: build on `turn.*`, `session.*`, `tool.call`, `tool.run` and `prompt.submit`, and check a new event with `claude -p --debug-file`. From 2.1.328 it also skips a user mod's `telemetry.log` hook, and every session opens with a notice naming each plugin it skipped (`switchboard: its telemetry.log hook was skipped. "cc-plugin-sec-default" runs first and sent the event on past it.`); the mod no longer hooks it. The kit also routes the mod's own submits differently from the engine: live, its own `$.prompt.submit` skips its `prompt.submit` hook (logged as re-entry) unless the prompt had to queue behind another; in the kit, a submit raised inside a hook reaches `prompt.submit`. A test of that path proves only the kit's behaviour.

**Sessions load the plugin from the live repo.** The marketplace is a `directory` source at this repo whose plugin is the `plugin/` folder: a new terminal session reads `plugin/hooks/hooks.json` and the mod straight from the working tree (a version bump does not gate it), and `${CLAUDE_PLUGIN_ROOT}` in a running session's hook commands expands to the working tree, not the version-gated cache. A mod edit on disk, committed or not, reaches the next session opened; deploy the server first when the two change together. Deleting or renaming a script that some session's loaded `hooks.json` still calls breaks that session at once (a Python "can't open file" exits 2, which blocks every PreToolUse). Remove a hook script only after every session has relaunched onto hooks that no longer call it. That includes `plugin/scripts/permission-request.sh`, which every permission dialog runs. WSL is a separate install: its marketplace is its own clone (`~/work/switchboard`, per `~/.claude/plugins/known_marketplaces.json` there), so WSL sessions pick up a change only after a `git pull --ff-only` in that clone, and the same relaunch rule applies to WSL sessions before a pull that deletes a script.

**Desktop sessions load it in place too.** A new Claude for Windows desktop session loads a directory-marketplace plugin from its folder, as a terminal session does, so a mod edit on disk reaches the next desktop session opened. That changed in mid-October 2026 and was confirmed with this plugin on 2026-12-22 (engine 2.1.354). The earlier evidence is cerebro's, which is also a directory marketplace: an uncommitted mod patch ran in new desktop sessions on 2026-10-16 (engine 2.1.299; vault note `Reference/Claude Code Plugin Cache Updates`), and a desktop session on 2026-11-12 (engine 2.1.321) loaded a cerebro skill from the clone. Before that the app passed each installed plugin to Claude Code by its `installPath` in `~/.claude/plugins/installed_plugins.json`, a copy under `~/.claude/plugins/cache/`, and its sessions loaded the mod from there as `switchboard@inline` (a terminal session's debug log says `switchboard@switchboard`); desktop transcripts show that as late as 2026-10-12, on engine 2.1.295. To tell which a session did, read the `Base directory for this skill:` line a skill load prints, or its debug log. `scripts/deploy-mod.ps1` still refreshes and checks the copy (it refuses an uncommitted `plugin/`, runs `claude plugin update`, which follows the commit because `plugin/.claude-plugin/plugin.json` has no `version`, and compares the result with `plugin/`), but only a session that loads the copy needs it. Either way a running session keeps the mod it loaded until restarted, and `/healthz` `mod.stale_sessions` lists the sessions on an older one.

**Server-side gating.** The server's `/agent_status` handler skips the Firebase conversation-status write when away mode is off, so the phone status indicator is only visible during away mode. The route upserts the SessionRegistry before that gate, so the session roster always updates. The HTTP layer always returns 200.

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

**Diagnostic:** `curl -s http://localhost:9876/healthz | python -m json.tool` reports listener supervision state, dispatch-loop crash counts, pending-question state, what the process is running (`service`: start time, source fingerprint, git HEAD), and which live sessions run an older mod than the repo (`mod`: `repo_fingerprint`, `stale_sessions`). `smoke.py --preflight-only` is the read-only way to ask "is the deployed service current?".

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

The phone's **Pull requests** screen (conversation list menu) shows the three lists of cerebro's findings pane (`/pr-inbox`), and takes a respond round on John's own pull requests from Start triage to Resolve. The two review lists only show. Design: [`docs/superpowers/specs/2026-12-22-phone-pull-requests-design.md`](docs/superpowers/specs/2026-12-22-phone-pull-requests-design.md).

- **The service cannot read them**: it runs as LocalSystem, with no Bitbucket, Jira or Azure sign-in. The **PR bridge** (`bridge/`, logon task `SwitchboardPrBridge`) runs as John, reads every 5 minutes or on a refresh, looks at cerebro's round folders every 2 s, and posts one snapshot to `POST /pr/snapshot`. It polls `GET /pr/commands` every 2 s for the phone's requests. It posts what became of each to `POST /pr/commands/{id}/result`. All three routes answer only this machine, and none creates a command: those come only from RTDB `pr_commands/`, which the phone writes.
- **cerebro's rules are never copied.** Which rows show, their order, their words and whose move it is come from the pane's own TypeScript, bundled with esbuild from the clone in `~/.claude/plugins/known_marketplaces.json` (or `SWITCHBOARD_CEREBRO_ROOT`) and bundled again when those files change, a branch switch included. A cerebro change that removes or reshapes a function in `bridge/cerebro.js` `EXPORTS` breaks the lists: the phone keeps the last ones and says why, and `tests/test_bridge.py` fails. The clone must hold cerebro's `round-state.ts` (CER-117) with `roundEnded` (CER-200); the Usage page also needs `TRIAGE_QUIET_MS` (CER-138).
- **A round's end brings the next read forward,** as in the pane: its pull requests changed on Bitbucket then. Until that read, one the round kept in draft stays listed.
- **Hidden rows** (drafts, claimed PRs) come in the snapshot's `all`, null for a list that hides none; the phone's Show button swaps to it.
- **It writes nothing to Bitbucket,** and leaves the pane's saved answers alone. In cerebro's triage store it records only what John pressed on the phone, plus the automatic send below. The work session does the pushing, posting and merging.
- **A press is John's yes, so it is held to what he saw.** It carries the round, revisions and pins the phone had drawn; the store's pins start again with each round, so the round number is checked too. Start triage, Approve, Send and Resolve are refused when over 60 s old. The entry leaves Firebase before anything runs, and nothing is ever run twice: a press whose outcome is unknown is looked up in the round, never repeated.
- **Waking the work session** goes through cerebro's relay folder, which any open cerebro session in that environment polls every 3 s. With none open the press waits and the phone says so. A press recorded whose session could not be told is kept as `untold` in the bridge's state, and Retry tells it.
- **The automatic send:** an Approve made while the pane's Respond is on says that it sends the replies too, and the bridge then presses Send itself (`--by auto`) once the store finds nothing in them the triage did not show. Only for rounds approved on the phone; the pane does it for its own.
- **Away mode lets a work session stop while its round waits on a press.** The bridge names such sessions (`held_sessions` in the snapshot, never mirrored to Firebase), and the inbox answers `pending_ask` true for them, so the turn ends quietly, with `round_waits` true beside it, so that the answer to a message of his still goes out. Without it the session asks through `ask_human`, and the press waits behind that question for up to two minutes.
- **cerebro's guard** refuses the person's commands (`request`, `press`, `relay-put` and the like) from a session's own shell. Do not run them on a real round from an agent; test with `TRIAGE_STORE_DIR` set to a scratch folder, which no session watches.
- **Notifications** go out only in away mode, once per event, for the lists and for what a round needs (a triage or replies ready, a question, ready to resolve, a failure, a press that did not reach its session): the bridge keeps what it has announced in its state file and stores it once the service has answered 200. A rebuild after a round change announces only what a round needs, never a move in the lists, since the pull request data is then older than the round.
- **The Usage page** opens from the usage bar above the conversation list and from the Pull requests screen (design: [`docs/superpowers/specs/2026-12-23-phone-usage-page-design.md`](docs/superpowers/specs/2026-12-23-phone-usage-page-design.md)). Its top figures are Switchboard's own `quota`, as the bar's are, so they show with the bridge down. The rest is the findings pane's auto mode, posted as the snapshot's `auto` and mirrored to `pr_auto`, which only an open page listens to.
  - **The settings are the pane's own file,** `~/.cache/findings-store-auto.json`, shared by every pane in Windows and WSL. It has no lock: the bridge applies cerebro's function in the running session's name, renames the file into place, looks again after 1 s and tries once more. It never writes over a file it cannot read. Test changes with `FINDINGS_STORE_DIR` set to a scratch folder, never on the real file: a switch turned on starts real reviews and triages in any open pane.
  - **Which rows count as waiting is repeated from the pane** (`autoLook` in cerebro's `source.ts`, `autoTriageLook` in `register.tsx`), since that code cannot be called from outside it. Everything else is cerebro's functions, in a bundle of its own (`AUTO_EXPORTS`), so a cerebro change that breaks this page leaves the lists working.
  - With no pane open nothing starts, whatever the switches say, and the page says so.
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
