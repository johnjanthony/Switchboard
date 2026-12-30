# Layout

Every file of the repo, with what it holds. `CLAUDE.md` has one line per folder. When you add a file, add its line here.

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
  last_words.py        Pure: what a session last said, as the mod posts it to POST /sessions/{sid}/last_words (cut to its last 10,000 characters), and the one line of it for the board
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
  push_tokens.py       PushTokens: the devices that registered for pushes (RTDB push_tokens/<installation id>), who is a real phone, and what /healthz says of them; no token leaves it but to be sent to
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
    bulk_respond.py      _apply_bulk_respond_decision (an exit from away mode closes every open question, with John's text or the at-desk one), BACK_AT_DESK_REPLY, clear_unread_after_exit (every unread count to 0 once an exit is persisted)
    parked.py            finish_parked_resolve - bookkeeping for resolving a future-less parked pending (record cleanup + session notices)
    pending_lifecycle.py terminate_pending - single terminal-path owner for pending ask_humans (pop + future settlement + Firebase cancel + benign-replay memory); ask arms, force-end, combine, session-end, spawn cleanup, and the TTL sweep all route through it; also park_pending, the one non-terminal transition (the session sweep swaps a lost polling session's live ask for a parked record)
    bg_tasks.py          _BG_TASKS + _spawn_bg — strong-ref tracker for background tasks
scripts/
  test-all.sh                The whole pytest suite in parallel parts
  rig/                       The test rig: the real server over a stand-in for Firebase (rigserver.py, fakedb.py), kept to itself (guard.py), real sessions on it (rig.py, driver.py), a stand-in for the Messages API (fake_api.py), a second plugin that calls a tool by itself (relay/), and the cases (cases.py)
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
      collaboration.md   Its part on working with other agents: the conversation tools, composition patterns, collaboration rules
  hooks/
    hooks.json           Names the Claude Code mod's module (switchboard.ts) and two PermissionRequest command hooks split by matcher (switchboard tools allowed inline; every other tool to permission-request.sh)
    switchboard.ts       The mod: every hook and every function that takes $ (server calls, inbox poll, delivery, stop, turn end, AskUserQuestion bridge, session start/end) plus the $.state atoms
    client.ts            Pure: base URL default, request headers, inbox-body parsing
    status.ts            Pure: activity-indicator mapping (tool state + detail)
    inbox.ts             Pure: poll interval and backoff
    keep-warm.ts         Pure: when an idle session's prompt cache is pinged, and whether a ping found it
    turn-end.ts          Pure: how an away-mode turn ends (AWAY_NOTE, the closing words and the replies they offer, silence), and the notice of a turn that died
    connection.ts        Pure: how the session's MCP connection to switchboard stands, and the notice when it stays away
    ask.ts               Pure: AskUserQuestion phone wording, terminal-sentinel check, the refusal when the server stops answering
    telemetry.ts         Pure: measurement report, effort level, latest title in a transcript, Claude config dir, the word for a wait at the terminal
    handoff.ts           Pure: the accepted hand_off call, the fresh session's first prompt, the failure notice
    stop.ts              Pure: what a stop tells the agent, and the engine's words about the tasks it ends
    control.ts           Pure: the phone's model/effort pick (request parsing, what a turn's end says about it, the failure notice)
    last-words.ts        Pure: what a turn's end leaves for the board: its closing text, why it died, or nothing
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
    LastWordsPolicy.kt       Pure: what a session last said, who a reply to it goes to, and when the session gets it
    OfferPolicy.kt           Pure: which messages still offer replies as buttons, who a tapped one goes to, and whether words of his are still on their way
    PrInboxPolicy.kt         Pure: parse the pull request lists and word what is wrong with them
    AutoPolicy.kt            Pure: the usage page's parsing, what "Next" says, why nothing can be changed, taps on a limit merged into one change
    PrRoundPolicy.kt         Pure: parse a respond round, the confirmation before each press, the command it writes, what became of it
    SlashCommandPolicy.kt    Pure slash-command rules (matching, the picked command, whose commands to offer)
    ConversationPolicy.kt    Pure conversation derivations (context rings, admin row, unread zeroing, picker targets)
    fcm/PushMessage.kt       Pure: a push as a message, and what its notification says (aloud in the car, as text on the phone)
    fcm/PushRegistration.kt  Writes this phone's token, its build and whether notifications are allowed to push_tokens/, in the background: when the app is opened, after a sign-in, and when Google changes the token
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
    MainActivity.kt          NavHost (the home page / chat / pull request round / usage / admin notices / markdown viewer) + dialog hoisting
    fcm/SwitchboardFirebaseMessagingService.kt  Push notifications (five channels, two for the car, tap-to-conversation; a question's notification clears when the question ends)
    ui/                      Compose screens + composables (HomeScreen with the header and the three tabs; its bodies ConversationListScreen, SessionsBoardScreen and PullRequestsScreen; sheets, row composables)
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
  derive.js                Pure derivations (member state, pending aggregation, oldest-pending age, composer pending sends, the replies a message still offers)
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
  cerebro.js               Finds cerebro's clone, bundles the pane's list functions (EXPORTS) and, apart, the triage page's for a round (ROUND_EXPORTS), runs its tools
  reads.js                 One cycle's reads, each failing alone
  lists.js                 The three lists for the phone, from cerebro's functions, and what starting a triage on a row takes
  rounds.js                Which respond rounds the phone gets, and one round as it draws it: what the triage page says and offers (judgeRound), what the round holds, its earlier rounds
  round-words.js           The wording the triage page keeps in functions nothing outside it can call, repeated: the title, the lines under a press, a row's notes and place, a reply's facts, the batch's lines
  presses.js               Carries out one press or other thing asked of a round: checks it, records it with cerebro's store tool, wakes the work session with a relay request
  auto.js                  The usage page: when the next automatic review or triage would start, the limits, the team
  auto-write.js            A change made on the usage page, in the findings pane's settings file
  auto-files.js            Reads and replaces the pane's settings and usage files
  follow.js                After a press: clears delivered requests, drops the round of a refused triage, sends replies an approval covered
  events.js                Pure: what newly needs John in the rounds
  state.js                 What is remembered across restarts: what was announced, the last lists, and the presses still being followed (%LOCALAPPDATA%\Switchboard\pr-bridge\state.json)
  fixtures.js, real-rules.js, page-originals.js  For the tests: invented records, the real clone's functions, and the page's own unexported ones that round-words.js is held to
  *.test.js                node --test units (tests/test_bridge.py runs them from pytest)
logs/
  switchboard.jsonl    Runtime audit log (gitignored)
  sessions/            Per-conversation session transcript logs keyed by conversation_id (gitignored)
docs/
  mod.md               The mod in full: each hook, what it posts and waits for, what was tried and failed
  phone.md             Notifications, replies, listening and pull requests on the phone, in full
  layout.md            This file
  switchboard-design-spec-comprehensive.md   The current end-to-end design
  superpowers/specs/   Dated design specs; the newest wins where two overlap
  tracking/            Backlog, ledger and rejected proposals (on disk only)
```
