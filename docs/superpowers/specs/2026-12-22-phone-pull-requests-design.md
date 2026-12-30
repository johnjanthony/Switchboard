# Pull requests and triage on the phone (design)

**Date:** 2026-12-22
**Status:** approved by John 2026-12-22, after a reviewer agent read it against cerebro's code.
**Backlog:** T-314.
**Source of the behaviour:** cerebro's findings pane (`/pr-inbox`), including "Respond in the pane" (CER-117) and its last stage, CER-143 (cerebro PR 218, open on 2026-12-22).

## Intent

cerebro's findings pane shows John which pull requests wait on him and lets him answer the review feedback on his own: read the triage, rule on it, approve it, send the replies, resolve the ticket. It lives in a Claude Code session at his desk. Away from the desk, a round that needs one tap from him waits until he is back, and he does not know it is waiting.

John cannot reach Bitbucket from his phone, so the phone has to show what he needs to decide. A link is no help.

## Decisions (John, 2026-12-22)

1. All three of the pane's lists, and an equivalent of the new triage, the work on the CER-143 branch included.
2. Resolve, which merges pull requests, is included.
3. Phone only. Operator gets nothing.
4. The two review lists are read-only, with no links to Bitbucket, until stage C.
5. An Approve on the phone sends the replies too when automatic sending (the pane's Respond) is on, as an Approve in the pane or a yes in chat does.
6. A round shows what the pane shows. The code around a comment, and the fixes' diffs, are a possible later enhancement.
7. Notifications only in away mode.
8. Two more stages after B: acting on findings (C), and the pane's usage and Team boxes (D). Each gets a design of its own before it is planned; this document covers A and B.

## Goals

- See the three lists on the phone, as the pane would draw them.
- Take a round from its triage to resolved from the phone, with the pane's own checks.
- Hear about it when something newly needs John while he is away.

## Non-goals (stages A and B)

- Starting a review, ruling on findings or sending them: stage C. Until then the review lists only show.
- The usage box and the Team box: stage D.
- The pane's auto mode (but see Approve in section 1), and handing a round off.
- Showing code: the lines a comment is on, or a fix's diff (decision 6).
- Writing anything to Bitbucket from Switchboard. The work session does that, as today.

## Anti-goals

- **A second copy of cerebro's rules.** Whose move it is, what a press grants and whether it still applies are cerebro's to decide. Where the phone and the pane disagree, this has failed.
- **A press nobody made.** No HTTP route may create a press. Only an entry the phone writes under John's Google sign-in does, and each of the three presses is confirmed on the phone first.
- **A press that looks done and is not.** The phone shows what became of each press, including "nobody was there to take it".

## Facts the design rests on

Checked 2026-12-22 on John's machine unless marked otherwise. cerebro's Windows clone was on the CER-117 branch, its WSL clone on CER-143. The Windows clone moved to CER-143 later that day, with John's yes.

- **Rounds are files both environments share.** `C:\Users\JohnAnthony\.cache\triage-store` holds one JSON file per round; the WSL tool answers the same folder. 91 round files, the median 35 KB and the largest 104 KB.
- **The store tool computes the hard parts.** `triage-store-tool show` answers each press's label, whether it can be made and why not, and the revisions ("pins") the press has to match. A press on a round that has changed since is refused.
- **A press reaches the work session without the pane.** Every interactive cerebro session polls the store's `relay` folder every 3 s, pane open or not, and delivers the requests addressed to its environment. Read in the code of both clones. Not tried: a request made by something other than a pane, or one for the environment it was made in.
- **Each environment says whether a cerebro session is open there.** `relay-list` gives each one's last beat, made every 30 s.
- **The Bitbucket reads work outside a session.** `bitbucket-tool review-queue` took 1.7 s and `findings-store-tool bot-queue` 10.9 s, each run once from a plain shell as John.
- **The pane's list code runs outside the pane.** `queue-join.ts`, bundled with esbuild and run under Node 20, joined the review bot's saved queue into 8 rows. Node 20 cannot load the TypeScript directly.
- **The Switchboard service cannot do any of this itself.** It runs as LocalSystem, with no Bitbucket or Jira token, no `az` sign-in and no view of John's files.
- **Versions differ.** cerebro's master has the three lists, but neither the relay nor the code that words a round's state on a row (`round-state.ts`). `respond-switch` exists only on CER-143.
- **Only a pane sends replies by itself.** With Respond on, the automatic send is made by an open pane running the auto mode. With no pane open, nothing makes it.
- **A closed work session needs John's yes.** Every press by hand for a session that is not running comes back asking whether to run it in the background, unless the request already carries that yes.
- **An offered Resolve may not be possible yet.** The store says a ticket can be resolved as soon as the round's report offers it. The pane shows the button only once a merge check on Bitbucket passes.

## Approaches

- **A small program running as John reads cerebro's tools and passes the results to the service (picked).** It works with no pane open and adds nothing to cerebro. Its cost is one more thing to keep running.
- **cerebro's or Switchboard's mod does it from inside a Claude session.** Nothing extra to run, but several sessions would have to agree on which one does the reading, and the lists stop with the last session.
- **The service does it.** It would need John's Bitbucket token and Azure sign-in under LocalSystem, and would break the rule that sessions and tools push to the server.

John approved the first with this document.

For the lists' logic, the program bundles cerebro's own TypeScript instead of repeating it. The cleaner long-term answer is a cerebro command that prints the drawn rows. That is worth a CER ticket if the bundle turns out to break often.

## Design

```
cerebro tools and round files
        ^  |
        |  v
   PR bridge (runs as John)  <-- HTTP, loopback -->  Switchboard service  <-->  Firebase  <-->  phone
        |
        v
   relay folder  -->  an open cerebro session  -->  the ticket's work session
```

### 1. The bridge

A Node program in `bridge/`, started at John's logon by a scheduled task, `SwitchboardPrBridge`, which starts it again if it has stopped. It finds cerebro through Claude Code's list of marketplaces, and `SWITCHBOARD_CEREBRO_ROOT` overrides that. Node, because the rules it needs are cerebro's own TypeScript functions, which it can then call directly. It imports none of cerebro's Python: every read and write goes through a tool's command line and JSON.

**Lists.** Every 5 minutes, and when John pulls to refresh, it makes the reads the pane makes: the two queues, the two session listings, the pull requests Jira lists for each ticket, and the ticket's other pull requests. Without the Jira read, tickets are grouped from Bitbucket alone and the phone says so. It never writes the pane's saved answers or cerebro's store as part of a list read.

The rows come from code bundled from cerebro's own functions for joining, hiding, sorting and wording rows (`queue-join.ts`, `queue.tsx`, `my-work.tsx`, `round-state.ts`), and bundled again whenever those files change. If the bundle or a row's shape fails, the phone keeps the last lists, with the time they were read and the reason. They are never shown as current.

**Rounds.** It looks at the `rounds` and `relay` folders every 2 s and, on a change, reads the newest round of each ticket that is not over, plus the newest sent round of each ticket. A sent round stays until a newer one starts, its pull requests are all merged or declined, or 7 days have passed, so John can always read the report after a Send.

**Presses.** It carries out one command at a time, always from what the phone showed:

| Phone action | What the bridge runs |
|---|---|
| Start triage | `request`, then a relay request |
| Change a verdict | `rule` at the row's revision |
| Answer a question | `answer`, or `answer --recommended`, pinned to the round; a relay request once no question is open |
| Ask about a row | `query`, pinned to the round and row, then a relay request |
| Edit a reply, strike a hold or a reset | `edit`, `strike` |
| Approve | `press approve` with the pins the phone showed, then a relay request |
| Send | `press send` with those pins, then a relay request |
| Resolve | a fresh merge check of each pull request, `press resolve`, then a relay request |
| Retry | on a failed round `retry`, then a relay request; on a stalled one only the relay request |
| Drop | `drop`, pinned to the round and revision |
| Yes to a relayed question | the relay request again, carrying that yes |

**Approve covers the send while Respond is on** (`respond-switch`), and the confirmation says so: "sends the replies by itself when they hold nothing this triage did not show". The bridge reads the switch again at the press. If it was turned off since the phone drew the confirmation, the approval goes in without the send, and the phone says the replies will wait for his Send. A cerebro without `respond-switch` never covers it.

**The bridge makes that send itself, for rounds approved on the phone.** Otherwise it would depend on a pane being open. When such a round's replies are ready it looks once: if Respond is still on and the store says the batch may go (`auto_sendable`), it runs `press send --by auto`, which the store refuses for any other batch, then a relay request. If not, the replies wait for John's Send, with the store's reasons shown, until the session writes them again. Where a pane sends first, the store answers that the press is a repeat and the bridge does nothing more. Rounds approved in a pane or in chat are left to the pane, and the bridge runs no other part of the auto mode.

**Resolve is offered only once a merge check passes.** After each list read the bridge checks the pull requests of every sent round whose report offers Resolve, as the pane does. The button, the count and the notification all go by that check, and it runs once more at the press.

The relay request names the environment of the round's owner, or of the ticket's recorded session. If the published list of running sessions shows that session closed, the phone's confirmation says a press will start it in the background, and the request carries that yes, so John is not asked again minutes later. The bridge watches for the result, passes it to the phone and clears a delivered one, by its id. A triage request the receiver refuses has its round dropped, as the pane does, so no empty round is left behind.

### 2. The service

- `POST /pr/snapshot` takes the lists and rounds from the bridge. `GET /pr/commands` hands the bridge the phone's waiting commands, and `POST /pr/commands/{id}/result` takes the outcome. All three answer only callers on this machine. None of them creates a command.
- The phone's commands arrive as Firebase entries under `pr_commands/`, through the same listener as the other phone commands. They are removed before they are acted on, so a restart cannot repeat one.
- **Approve, Send, Resolve and Start triage are refused when older than 60 s**, as a Stop is, so a tap made offline does not merge something hours later. The rest keep the usual 10 minutes.
- Firebase gets `pr_inbox/` (the lists, one summary per round, when the bridge last reported) and `pr_rounds/<key>` (one whole round). A round is stored as one JSON string, because Firebase drops empty lists and refuses some characters in keys. The phone loads a whole round only while that round is open.
- A round the bridge no longer reports leaves Firebase at the next snapshot. Command results are removed after an hour.
- `/healthz` reports when the bridge last reported and which cerebro commit it reads. A bridge not heard from for 2 minutes marks the lists stale on the phone.

### 3. Notifications

Sent only in away mode, like questions and approvals. Each says what is wanted and opens the round or the list. One per event, remembered across a restart, and the first run announces nothing.

- A triage is ready, or the agent asked a question about it.
- Replies are ready and wait for his Send. Replies that go by themselves do not notify; the round's end does, once the ticket can be resolved.
- A ticket can be resolved: the offer is there and the merge check passes.
- A round failed, or a press was refused, or it needs a yes.
- One of John's pull requests newly became his move, with no round already on it.
- A pull request newly needs his review.

The review bot's list never notifies. The conversation list's menu shows a count of what waits on John at all times.

### 4. The phone

**Pull requests** joins Sessions in the conversation list's menu, with the count. It opens one screen with the pane's three lists, under the pane's own titles:

```
+--------------------------------------+
| <  Pull requests         read 2:32pm |
|                                      |
| Your pull requests (3)               |
|  = DM-21100   triage ready       4m  |
|     rpdmx #712, #713                 |
|  > DM-21248   L. Gass commented  2h  |
|     rpdmx #708         [Triage]      |
|  o CER-143    waiting on reviewers   |
|     cerebro #218                     |
|                                      |
| Pull requests to review (2)          |
|  rpdmx #720  Page the repository...  |
|     A. Example - pushed 25m ago      |
|                                      |
| Review bot (8)                     v |
+--------------------------------------+
```

John's own come first, since those are the rows he can act on. The review bot's list starts collapsed. Rows in the two review lists do nothing when tapped.

**A round** opens from its row. While the triage waits on him:

```
+--------------------------------------+
| <  DM-21100              triage ready|
| rpdmx #712 -> next-gen   3 comments  |
| pushes bugfix/DM-21100-x             |
| holds #712 in draft          [Strike]|
|                                      |
| Q1 Should 10.1.3 get this too?       |
|    Recommended: yes, same code       |
|    [As recommended]  [Answer...]     |
|                                      |
| T1 null check before the cast    fix |
| T2 rename the helper       push back |
|  +----------------------------------+|
|  | L. Gass: "..."                   ||
|  | Why: ...                         ||
|  | Plan: ...                        ||
|  | [fix][refuted][push back][defer] ||
|  | [Ask about this]                 ||
|  +----------------------------------+|
|                                      |
| [ Approve: 2 fixes, pushes 1 branch ]|
+--------------------------------------+
```

Once the replies are ready, the same screen lists each reply under its comment, editable, with the tasks it resolves, its commits, its tests, the approvals it resets (each can be struck) and the tickets it files. Once sent, it shows the report and, when offered, Resolve. Earlier rounds are not shown.

**The bottom button** is whichever press the round waits for. Its text is the label cerebro computed. When the press cannot be made, the button is off and shows cerebro's reason. Tapping it asks once:

```
+--------------------------------------+
| Resolve DM-21100?                    |
|  Merges DM/rpdmx #712 into next-gen, |
|  DM/rpdmx #713 into release/10.1.3.  |
|  This cannot be undone from here.    |
|                 [Cancel]  [Resolve]  |
+--------------------------------------+
```

The press then shows where it is: sending, recorded and waiting for a session in WSL, delivered, or refused with the reason. If no cerebro session is open in that environment, the confirmation says so before he presses. If the round changed after the phone drew it, the press is refused and the screen shows the round as it now stands.

A question that still comes back from the relay (allow background edits in a checkout, say) appears on this screen with a yes button.

**A failed or stalled round** shows the step and the reason, with Retry and Drop. Drop is confirmed, since it ends the round and its triage; without it a dead round would block a new triage of the ticket until John is at his desk.

**Start triage** is offered on the rows where the pane offers it. For a ticket with no recorded session, the confirmation asks whether to start a new one on Windows or in WSL, offering only an environment where a cerebro session is open to do it. One with no checkout there is refused with the reason.

### 5. John's standing rules

His global CLAUDE.md, and cerebro's skill text where it says so, count a press in the findings pane as his yes. A press from the phone is recorded by the same tool in the same way, so `granted` answers it alike. The global file needs one line saying a phone press counts. John approves the wording before it goes in.

## Stages

Both stages need CER-117 in the cerebro clone the bridge reads, which John's Windows clone has now and master does not. Switching that clone to master before CER-117 merges would stop the lists, and the phone would say why.

- **A: the lists.** Bridge, service, the three lists with each round's state, and the notifications for pull requests that newly wait on John. A round's own notifications come with B, when he can act on them.
- **B: triage.** Before any phone work, a spike makes one relay request from a plain program for a throwaway ticket, once for each environment, and confirms the work session wakes. If it does not, the design comes back to John.

- **C: act on findings.** Start a review, read its findings, rule on them, send them. Needs its own design.
- **D: the usage and Team boxes.** Needs its own design.

Order (John, 2026-12-22): A, B, D, C. Each stage gets its own plan and is usable by itself.

## Left to the builder

File layout inside `bridge/`, the exact JSON of a snapshot, how the phone splits its screens into components, and the wording of errors that cerebro does not word itself.

## Checks

- **Bridge:** unit tests against recorded tool output, for every row of the press table and every refusal, and the automatic send: Respond on, off, and turned off between the approval and the replies. A contract test bundles the cerebro clone on disk and checks the row fields the phone uses, so a cerebro change that breaks the phone fails a test here.
- **Service:** the 60 s limit, no repeat after a restart, callers from other machines refused, notifications once each and only in away mode.
- **Phone:** pure rules (which button, what the confirmation says, staleness, parsing a round) in unit tests; the screens on the emulator.
- **Live:** the three lists against the pane at the same moment. A whole round on a throwaway ticket and pull request, from Start triage to Resolve, once with the work session in WSL and once on Windows. An Approve with Respond on and no pane open, whose replies then go by themselves. A press on a round changed meanwhile, a press with no session open, and a press made offline.
- **Live, closed session:** the same press with the work session closed, which starts it in the background.
- **Who presses in the live checks:** an agent may press Approve, Send and Resolve, only on a throwaway ticket and pull request made for the test (John, 2026-12-22). The store records those presses as his.

## As built, stage A

- **The bridge is Node throughout** and bundles eight more of the pane's functions than the four files named above hold: the list is `EXPORTS` in `bridge/cerebro.js`.
- **Each read has its own time.** Your two lists come from one read and the review bot's from another, so a list whose read failed keeps its rows and says since when.
- **The pane's `3/2` in STATUS is spelled "3 findings, 2 open tasks"**, and each pull request carries its verdict as a tick or a cross, since the phone has no column headings.
- **A rebuild after a round change never announces.** The pull request data is older than the round then, and a pull request John had just answered would read as newly waiting.
- **The review section is titled "Asked of you"**, the pane's current name for it.
- **A service start gives the bridge 2 minutes** before the phone is told it is not running.
- **The count is what the lists mark as John's,** as the pane's own titles count it. A pull request he reviewed without being asked sits in the review bot's list: it is announced, as in the pane, and not counted.
- **Each list can show its hidden rows** (John, 2026-12-23): drafts, claimed pull requests and the like, in the places the pane gives them, behind a Show and Hide button. The snapshot carries such a list twice, as `lists` and `all`. The menu's count never includes them, and each visit to the screen starts with them hidden.
- **An announcement carries an id,** so one the service took but could not answer in time is not pushed twice, and the bridge keeps the last lists across its own restarts.
- **Live, 2026-12-23** (Windows, cerebro on CER-143, the app on the emulator): the lists against the raw answers; a refresh in 19 s; a round change in a scratch store in about 1 s with no Bitbucket read; a service restart, after which the lists came back with nothing announced; the task registered without elevation. Not checked live: a push in away mode, which the tests cover.

## Notes for stage B's plan

**Base this work on cerebro's CER-117 branch,** `feature/CER-117-findings-pane-answer-a-review-of-your-own-pr-from-the-pane-triage-approve-send` (John, 2026-12-23). CER-143 has merged into it (`5dc46b56`), so wherever this document names the CER-143 branch, `respond-switch` included, read CER-117. The Windows clone is on it; master does not have it yet.

What stage A's work found out about cerebro, as of that commit. Check the names below against the clone before planning.

- **What to imitate**, in `hooks/mods/register.tsx`: `pressTriage` (start a triage), `pressRound` (Approve, Send, Resolve), `afterAnswer` (wake only once no question is open), `retryTriage` (failed against stalled), `putRelay` and `relayResume` (a relay request, and one again with a yes), `markUnwoken`. The store's contract is `tools/triage-store-tool/TOOL.md`.
- **A relay request** is `relay-put <KEY> --env WIN|WSL --what "<wake>" --round N --phase P --manual`, with `--session` and `--cwd` for a known target, `--pr` for each pull request, `--may-resume` when John has said yes to starting a closed session, and `--allow-edits <checkout>` for that question. For a triage request the phase is `requested`. The wakes are `triage requested`, `triage approved`, `send pressed`, `resolve pressed`, `question answered`, `asked about a row` and `retry`.
- **The receiver works out the target again** from the round's owner, else the ticket's recorded session. With no target it starts a new session in the ticket's lead workspace, and refuses when there is no checkout there. It refuses a request whose round has moved on.
- **Settled by the wake test below**, until then only read in the code: a request made for the same environment it was made in, and one with no `--by-session`. A pane also reads the relay folder and draws a request made in its own environment as its own, so look at what an open pane does with one of ours.
- **Clearing.** The presser clears a `delivered` result with `relay-clear --expect-id`. A `refused` triage request leaves its round `requested`; the presser drops it, pinned to the round it read.
- **The automatic send** in the pane (`autoSendReplies`) also leaves a batch for John once he has touched it or Respond was off when it landed, and does not look at it again until the session writes another.
- **Two things stage A left ready:** each item in the snapshot carries `round_key`, and the bridge already keeps merge checks for sent rounds that offer Resolve (`merges` in `bridge/reads.js`). `GET /pr/commands` answers `refresh` only, and there is no result route yet.
- **A round without John's data:** with `TRIAGE_STORE_DIR` set to a scratch folder, the store tool and a second bridge work on rounds of their own. No session watches that folder, so it tests everything but the wake.

## Wake test, 2026-12-23

A Python script with no Claude session behind it, run on Windows, requested a triage and made one relay request for each environment, on two throwaway pull requests in `DM/scratch` (75 and 76, since declined, their branches deleted). cerebro was at `5dc46b56` on Windows and at `6c057efe` (CER-150) in WSL.

| Work session | Claimed | Delivered | Round taken up |
|---|---|---|---|
| Windows | 1.9 s | 3.9 s | 12.2 s |
| WSL | 2.6 s | 2.9 s | 7.9 s |

- **Both sessions woke,** each told by another open cerebro session. A request for the environment it was made in works, and so does one with no `--by-session`.
- **Both rounds ran to `sent` by themselves,** since neither pull request had feedback. Nothing was posted or pushed.
- **What an open pane does with our requests** (read in the code, not watched): it says nothing about them, clears one whose round is over, and drops the round of a refused triage request. The bridge has to clear its own delivered ones.
- **A round keyed by a pull request needs a recorded session.** With no ticket and no session recorded, the receiver refuses and asks for a pane, so the phone cannot start one there.
- **Not tested:** a work session that is closed, one in the other permission mode, and any press but Start triage. Stage B's live checks cover them.

## Live rounds, stage B, 2026-12-23

Two rounds on a throwaway ticket (CER-198), each on one pull request in `DM/scratch` (77 and 78) merging into a throwaway branch, with three comments by the review bot's account. Pressed on the emulator, through Firebase, the service, the bridge and cerebro's real store.

| | WSL | Windows |
|---|---|---|
| Start triage, until the session took it up | 10 s | about 9 s after the request; the checkout check before it takes 10 s |
| Ask about a row | answered on the phone | not repeated |
| Approve, until the replies were ready | 32 s | held up by away mode, below |
| The automatic send | by the pane's auto mode, 0.4 s after the replies; the bridge did nothing more | by the bridge, 2 s after the replies, with no pane open |
| Resolve | session closed: said before the press, started in the background, merged in 29 s | session open, merged |

- **Found: in away mode the work session's own turn end holds its round up.** When it has written the triage or the replies it ends its turn, and the away-mode check tells it to ask John through `ask_human`. The next press then waits behind that question until Claude Code moves it to the background, up to two minutes, and John gets a question that needs no answer.
  Fixed the same day: the bridge names the sessions whose round goes on with a press, and the inbox answers `pending_ask` for them, so the check lets them stop.
- **The fix, seen live the same day** (a third round, `DM/scratch` 79, Windows, away mode on): the session ended its turn within 7 s of the triage being ready, with no redirect and no question. Approve was taken up in 9 s, the replies were ready 39 s after it and sent 34 s later, and Resolve merged. The automatic send came 2.5 s after the replies, most likely from a pane John had open in WSL, since the bridge found it already made. No redirect came after the replies either. The known weak point, a session that ends its turn within about 2 s of writing its phase, did not come up.
- **Notifications** reached John's own phone in away mode, for the pull request and for the triage. The emulator showed none.

## As built, stage B

- **A press carries its round.** The store's row and batch ids and their revisions start again with each round, so pins alone let an Approve drawn on one round through on a later one. Every action names the round it was drawn on, and the bridge compares it before writing. A small gap is left between that read and the press, which has no `--expect-round`.
- **A press whose session could not be told** is kept by the bridge (`untold`) until one reaches it, and its round shows Retry whatever its phase. Retry is pinned to the round and revision too.
- **A press whose tool answer was lost** (a timeout) is looked up in the round, never repeated.
- **Nothing at all is written while the phone is offline,** not only the four presses.
- **Resolved rounds stay a day,** so John sees how his Resolve ended.
- **Why a triage was refused** stays on its line in the list, since the refused round is dropped.
- **An older cerebro's dead round in a chat** is refused with a word to start at the desk, where the pane drops it.
- **A round keyed by a pull request with no recorded session** cannot be started from the phone: the receiver would ask for a pane.
- **The pane says "in the pane" of a phone press.** The store has no word of its own for it.
- **The bundle of cerebro's code is named by what the bridge asks of it,** not by cerebro's fingerprint alone. Otherwise a bridge that asks for more reuses an older bundle and loads nothing.
- **The automatic send cannot see an edit nobody has saved,** in the pane's editor or on the phone.
- **The top-level comment is shown as it posts** (2026-12-27): from cerebro 8.18.0 the pane can edit it as it edits a reply, and the bridge sends the edit's text while the store's view calls the edit current, else the session's. The phone does not say whose words they are, and cannot edit it. Checked on a scratch round through cerebro's store tool (8.20.0): written, edited, rewritten by the session, cleared, edited again, and what a Send then froze to post.
- **A round's screen at parity with the pane's triage page** (2026-12-30): the round goes to `v: 2` with the page's own state lines, ways out and next triage, its presses are named Approve, Respond and Merge & Resolve, and three more things can be asked of it (`decline`, `end_handoff`, `earlier`). As built, in full: [`docs/phone.md`](../../phone.md), Pull requests. This replaces the line above on the top-level comment: the phone now says whose words post and edits it.
