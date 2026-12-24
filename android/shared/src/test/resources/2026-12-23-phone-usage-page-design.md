# The Usage page on the phone (design)

**Date:** 2026-12-23
**Status:** approved by John 2026-12-23, after a reviewer agent read it against cerebro's code. Decision 5 was added with the build plan the same day.
**Backlog:** T-314, stage D.
**Builds on:** `2026-12-22-phone-pull-requests-design.md` (the PR bridge, the service's `/pr/*` routes and the phone's Pull requests screen).
**Source of the behaviour:** the auto mode, the usage box and the Team box of cerebro's findings pane (`/pr-inbox`), read at cerebro `15b68c37`.

## Intent

The findings pane can review pull requests and triage feedback by itself. Four switches turn that on, and limits on the plan's 5-hour and 7-day usage windows hold it back. John sees and changes all of it only at his desk.

Away from it, he wants to know when his own automatic reviews and triages would next start, change the switches and limits, and see which teammates' automatic reviews are available.

## Decisions (John, 2026-12-23)

1. The page has the Review, Send, Triage and Respond switches, and the limits can be changed from it.
2. It shows when an automatic review or triage would next start for him. When, not which: the page names no pull request or ticket as the next one.
3. It shows when teammates' automatic reviews are available, as the pane's Team box does.
4. The PR bridge edits the pane's settings file itself, with cerebro's own rules (see Approaches).
5. The phone's usage bar stays. Tapping it opens this page, which replaces the "Service Quota" dialog.

## Goals

- One page that answers "when will the next one start, and if none will, why not?"
- A change made on the phone is the change the pane would have made, and the page says whether it held.

## Non-goals

- Starting a review or a triage from this page. Start triage exists already; starting a review is stage C.
- Running the auto mode with no pane open, or opening a pane from the phone.
- Taking the mode over from another session, which only a pane can do.
- Notifications about usage, the switches or the team.
- Operator, Watchtower, and the usage bar at the top of the phone's conversation list, but for what a tap on it opens.

## Anti-goals

- **A second copy of cerebro's rules.** What a window needs, when a hold ends, what may start and how a switch changes the settings are cerebro's functions, bundled as the lists' are.
- **A time that is a guess.** A time is shown only when a clock is what is being waited for. Otherwise the page gives the reason.
- **A change that looks made and is not.**

## Facts the design rests on

Checked 2026-12-23 on John's machine, or read in cerebro's code where marked.

- **One settings file serves both environments.** `C:\Users\JohnAnthony\.cache\findings-store-auto.json` holds the four switches, the limits, which session runs the mode, and whether the mode stopped itself. WSL's store folder points at the Windows one, and WSL has no such file of its own.
- **The usage readings are beside it,** in `findings-store-usage.json`: the newest any Claude session on the machine reported.
- **The file has no lock.** A pane reads it, changes it and renames a new file over it, which takes a few hundred ms (code). The pane that runs the mode also writes a beat to it every 5 minutes.
- **An open pane re-reads the file about every 2 s,** and looks for something to start with each read of its lists, every 5 minutes (code).
- **With no pane open nothing starts.** A pane that closes hands the mode back; the next open pane takes it (code). None was open on 2026-12-23 at 11:40.
- **The change functions work from outside a pane.** `withSwitch`, `withLevel`, `withRounds` and `withCushion` are pure. They make the session they are given the runner, at the time they are given. Given the runner and beat the file already has, they write the same ones back. Given none, nobody is the runner, and an open pane takes the mode at its next look (code).
- **There are two stops.** One covers Review and Send, the other Triage and Respond, and each has its own Resume. Turning Send on does not clear its stop, and a stopped mode sends nothing (code).
- **A limit is a cushion.** What a window needs falls steadily to its reset. The - and + move a cushion of -50 to +50 on top of that, 5 at a time, one set for reviews and one for triage (code).
- **The team is one command.** `findings-store-tool people` answered in 1.9 s with a row for John and each teammate. John's own row says whether a pane of his is open and what holds its reviews. It says nothing of what holds triage, and with Review and Send off it reads only "off" (code).
- **The tests for what may start can be called from outside** (`needsReview`, `candidates`, `keptShared`, `triageCandidates`, `roundsHold`). The code that gathers the rows for them and picks one is private to the pane.

## Approaches

1. **The bridge edits the settings file, with cerebro's functions (picked by John).** Needs no cerebro change and works with or without a pane. Its cost: the bridge and a pane saving in the same split second can lose one change. The bridge checks and says so.
2. **A cerebro command with a lock the pane uses too.** No change can be lost, but the phone would wait for a cerebro ticket, a review and an updated pane everywhere. It can replace 1 later without changing the phone.
3. **The phone hands each change to an open pane.** Only panes write the file, but nothing can be changed with none open.

## Design

### 1. The page

The usage bar above the conversation list opens it, and so does a **Usage** button in the top bar of the Pull requests screen. The values here are invented:

```
+------------------------------------------+
| <  Usage                    read 2:32pm  |
|                                          |
| No findings pane is open on your PC, so  |
| nothing will start until one is.         |
|                                          |
| 5-hour   10% used, 90% left              |
|          38% of the time gone            |
|          resets 2:40pm                   |
| 7-day    8% used, 92% left               |
|          13% of the time gone            |
|          resets Dec 29 12:00pm           |
| as of 2m ago                             |
|                                          |
| REVIEWS                                  |
|  Review  [on]            Send  [on]      |
|  Next: 2:44pm at the earliest            |
|  5-hour needs 62%        [-]   0  [+]    |
|  7-day  needs 91%        [-]  +5  [+]    |
|                                          |
| TRIAGE                                   |
|  Triage  [on]            Respond [on]    |
|  Next: held until 3:05pm (7-day floor)   |
|  5-hour needs 57%        [-]  -5  [+]    |
|  7-day  needs 81%        [-]  -5  [+]    |
|                                          |
| TEAM                                     |
|  Chris Leonardi                          |
|    available · sends automatically       |
|  John Lilley                             |
|    held until 8:03pm (5-hour floor)      |
+------------------------------------------+
```

- The figures at the top are the ones the bar draws and the dialog showed: Switchboard's own `quota` reading. So they agree with the bar, and they show with the bridge down. The limits are judged by the pane's readings, which the pane itself goes by; the two can differ by a point for a few minutes.
- With no reading yet the page says so. The bar opens it all the same.
- What a window needs is drawn in the warning color when less than that is left. The limits show whether or not their switch is on, so they can be set first.
- The team lists the teammates, not John, whose own state is the page above it. When none is free, the first line says who is next and when. Tapping a teammate shows the box's detail: windows, machines and cerebro version. The words are the Team box's own.
- Each switch has one line under it saying what it does: Review reviews pull requests waiting on you; Send posts the review bot's finished reviews; Triage starts a triage of new feedback; Respond posts approved replies.

### 2. What "Next" says

One line for reviews and one for triage. The first of these that applies:

| Situation | Reviews | Triage |
|---|---|---|
| This pair's stop is set, and either of its switches is on | Why it stopped, with **Resume** | The same, with its own **Resume** |
| The switch is off | Off | Off |
| Something in the open pane holds it | A review is running, a question waits on your reply, a reload is needed, the shared store is not set up | A round is already at work, since one triage runs at a time |
| A usage limit holds it | Held until the time it frees, and which window; or that there is no reading | The same, by triage's own limits |
| Something is ready | "At the pane's next look, within 5 minutes" | The same |
| Something waits, but has not been quiet for long enough | The earliest time one of them will have been quiet for 10 minutes | The same, for 5 minutes |
| Something waits, but cannot start | Jira could not read the ticket | The ticket's session is busy, being handed off, or recorded in the other environment |
| Nothing waits | Nothing waiting | Nothing waiting |

- With no pane open, the notice at the top says nothing will start, "at the pane's next look" becomes "once a pane is open", and times stay, since they still say when the limit frees.
- **Whether anything waits, and when the first of it is ready,** the bridge finds by putting the rows it already joins for the lists through cerebro's own tests. For reviews: John's rows that do not also list the review bot, and the bot's rows while Send is on, never his own pull request; then `needsReview`, `keptShared`, Jira's failures and `candidates`. For triage: `roundsHold`, `triageCandidates` and the ticket's recorded session. For something not quiet yet, the same tests are asked about the moment it will be.
- **Which rows go in is the one thing repeated from the pane.** If cerebro changes it, the line can be wrong until the bridge follows. Nothing starts or stops by it. How the pane chooses among them is not repeated, since the page does not say which.
- A pane that holds reviews says so in John's own `people` row; the usage limits are worked out by the bridge (`floorHeld`, `floorEnd`), since the file and the readings are all they need.
- A time is "at the earliest", never a promise: some things only the pane knows, such as a ticket it was refused a minute ago.

### 3. Changing something

- **A switch** changes at a tap. Turning **Send** or **Respond** on asks first, since both post to Bitbucket without another press: Send as the review bot, Respond under John's name.
- **Turning Send on from the phone covers reviews that finish from then on.** The pane offers to send the ones already finished only when Send is ticked there. So the question says that those stay unsent until he sends each from its row at his desk, or unticks Send there and ticks it again.
- **Turning Review on clears the reviews' stop, and Triage or Respond on clears theirs,** as in the pane. Turning Send on, or anything off, does not. The stop and its Resume stay in view then, so Send never looks on while it does nothing.
- **- and +** move a cushion by 5, and stop at -50 and +50. The phone sends the value wanted, not the step, so a repeat cannot move it twice. Several taps in a row are sent as one change, about a second after the last.
- **Resume** clears its own pair's stop and leaves the switches as they are.
- While a change is on its way the control shows it as pending and takes no other tap. Then it shows what the file holds. A change that was refused or did not hold goes back, with the reason beside it.
- With the phone offline or the bridge not running, the controls are off and the page says why. Nothing is queued.

### 4. The bridge

- **Reading.** The usage readings, the settings and the people list are read with each cycle of the lists. Opening the page, or pulling it down, asks for those three alone, about 2 s. The bridge also watches the settings file, so a switch changed at the desk shows on the phone within seconds.
- **Each read fails alone.** A people list that cannot be read keeps its last rows and says so. A settings file that is there but cannot be read shows its error and turns the controls off. It is never drawn as "off".
- **cerebro's constants.** The bundle's check takes anything that is not a function for missing, and this page needs a few constants (`DEFAULT_AUTO`, `QUIET_MS`, `TRIAGE_QUIET_MS`). That comes first, or the lists stop loading.
- **Writing.** Read the file, apply cerebro's function, write a file beside it and rename it over, as a pane does. Read it again a second later. If the change is not there, apply it once more; if it is still not there, say it did not hold.
- **The read and the rename come straight after each other,** with nothing awaited between them that is not needed, so the moment in which a pane's own write could be lost is as short as it can be.
- **Nothing else in the file may change.** The session that runs the mode keeps running it, with its beat as it was, unless the change leaves nothing for it to run: the change is made in that session's name and at that beat's time. A file the bridge cannot read, or of a version it does not know, is never written over. With no file at all, the defaults are where a change starts, as in the pane.

### 5. The service

- The snapshot gains one part for this page, mirrored to Firebase at its own path, so clients that only want the lists do not load it.
- The changes are three more presses on the existing command path: set a switch, set a limit, resume. They are refused when over 60 s old, come only from what the phone writes under John's sign-in, and are never run twice.
- The page's own refresh is one more action. It needs no confirmation and expires like the lists' refresh.

## Left to the builder

- Names, the shape of the data, and how the page is split into composables.
- Whether "Next" is made in `lists.js` or a file of its own.
- The exact wording, where cerebro has none.

## Known limits

- Times inside cerebro's own words are in the PC's time zone.
- A pane that saves in the same split second as the bridge's second try can still win. The page then shows the change as not held.
- The other way round, the bridge can overwrite what a pane saved in that split second, and nothing says so. The worst case is a stop the pane had just written: the mode would go on until it fails again.
- A reload that holds triage in the pane is not published anywhere, so with Review and Send off the page can call a triage ready while the pane holds it.
- A teammate's state is as old as their pane's last report, and the page's as old as its last read, at most 5 minutes while it is open.
- What a window needs falls between reads, by under 2 points of the 5-hour window in 5 minutes.

## Checks

- **Bridge, unit:** each cell of the table in section 2, a stop with only one of its switches on among them; each change against cerebro's real functions, with a beating runner kept; a lost write, a second lost write, an unreadable file, a missing file, a file of another version.
- **The real clone:** as for the lists, the test that loads cerebro's code fails when a function this page needs is gone.
- **Service:** the 60 s limit, no repeat after a restart, callers from other machines refused.
- **Phone, unit:** taps merged into one change, pending and refused states, controls off when offline.
- **Live, reading:** the page beside an open pane at the same moment: the same figures, holds and team, and the next review or triage starts no earlier than the page said.
- **Live, writing:** first on a copy of the file in a scratch folder. Then, with John's go, one limit moved and moved back with a pane open, and each switch turned off and on again. Turning a switch on can start real work, so that waits for his go.

## As built, 2026-12-23

- **The page has a bundle of cerebro's code of its own** (`AUTO_EXPORTS`), so a cerebro change that breaks it leaves the lists and rounds working.
- **"Next:" stands only before a start.** A limit, a stop or a reason is said without it. A page older than 15 minutes says since when what comes next is not known.
- **A read that failed promises nothing.** The bridge keeps the last good lists, but the pane starts nothing from a read that failed, so the page says which read it was. The same goes for a Jira that answers for no ticket.
- **A review that failed in the running pane's queue** is not started again until its Retry there, so it does not count as waiting to start. The bridge reads that session's queue file for it.
- **Resume names the stop it was shown.** One made since is not cleared, and the phone says why it stopped again. A change made a second time keeps a stop that landed between.
- **What this copy of cerebro does not know in the settings file is kept,** since a pane may run a newer one.
- **A switch keeps its old position, with "Sending...", until the file has the change,** about 3 s. A limit shows the tapped value at once.
- **The lists are written to Firebase only when they changed,** since a snapshot can now bring news of the usage page alone.
- **Not marked:** a teammate whose pane is behind master's cerebro. The pane learns master's version from its update check, which the bridge does not run.

## Checked live, 2026-12-23

On the emulator, through Firebase, the service and the bridge, on a scratch copy of the settings: three quick taps on a limit went out as one change; a second round of taps showed at once; Review's pair stopped and resumed; Triage and Send turned off and on, Send after its question; a change to the file at the desk showed within 5 s; a tap followed at once by leaving the page still went out. Each change was in the file within 3 s. The real settings file was not touched. With the bridge stopped, the page kept the usage figures and said why nothing could be changed.

Then, with a pane of John's open and running the mode: he compared the page with the pane's boxes and they agreed. On his go, on the real settings, one limit was moved and moved back and each switch turned off and on. Every change held in about 2 s, the running session kept the mode, and the file ended as it began.
