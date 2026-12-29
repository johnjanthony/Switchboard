# Away mode: a turn may end without a question, and failures speak up (design)

**Date:** 2026-12-28
**Status:** implemented 2026-12-28. Plan: `docs/superpowers/plans/2026-12-28-away-turn-end.md` (disk-only, gitignored).
**Backlog:** T-331 (questions with nothing to ask), T-332 (failures nobody hears of).
**Evidence:** `C:\Work\Claude-Scratch\switchboard-review-2026-12-28\build-reference`: the worked example, the seven live cases (`cases.py`) and their runs, on Claude Code 2.1.358.

## Goal

An open question on John's phone means that he is needed, and a failure he should know of reaches him.

Until now every away-mode turn had to end on a blocking `ask_human`. An agent with nothing to ask therefore asked "Anything else?", and the questions that mattered sat among cards that did not. Meanwhile a turn that died on an API error told nobody, and notices such as "Cannot resume" were only a line in the app.

## What John gets

- An agent that waits on its own subagents ends its turn without a word.
- An agent with nothing to ask sends one short message on the Updates channel and stops. A real decision is still a question with answer buttons.
- His reply wakes the session either way, and the answer to it comes back in one step.
- A scheduled check with nothing new sends nothing.
- A turn that dies tells him why, and that his last message may not have been acted on.
- "Cannot resume", "not handed off" and the like are notifications again.
- A session whose mod did not load is told to him, at most once an hour.
- A task typed for an agent that joins an existing conversation reaches it.

## Decisions

1. **"Quiet" is the phone's Updates channel,** which makes its normal sound. A silent one needs a phone build.
2. **A dead turn is told once per run of failures,** and again whenever John's own words were in the turn that died.
3. **Notices about a failed tap push at the desk too,** since the server cannot tell the phone from Operator.
4. **Four notices stay in the app only:** the three about a recorded model that was dropped, and the stale away-mode command, which arrives with a spawn's own notice.
5. **`claude -p` runs are left alone.** They used to hang in away mode, because the mod told them to ask.
6. **This reverses the July rule** that nothing may let an agent go idle silently. It was made when an idle session could not be reached. Since October a phone message wakes one.

## How a turn ends

`turnEndPlan` in `plugin/hooks/turn-end.ts`, for a main-loop turn that ended with an answer while John is away and no question is live; the first that holds:

1. Messages of his that wait go in as the next prompt, with the note (`AWAY_NOTE`) below them.
2. A run that does not poll ends silently.
3. A turn whose prompt carried the note: its closing words go to his phone, or nothing when they say only "nothing new".
4. A subagent of the session is running: silence, since its report wakes the session, unless words of his reached the agent during the turn.
5. The agent is owed the note. The inbox poller gives it as the next prompt once the session has been idle for a second and has the switchboard tools.

The note asks for a decision through `ask_human`, or else for a short message that stands on its own, since he has seen nothing of the terminal.

The `told` atom says that the running turn's prompt carried the note. It is read from the turn's own text, so it holds for that turn alone, and a report written for the terminal is never sent later. The closing words go over HTTP, so they need no MCP connection, and again while the service restarts, with an id so that no second try shows as a second message.

## A version that was dropped

Sending every turn's final text to the phone, with no note at all. It needs no extra model request, but counted on John's own transcripts it comes to about 400 messages a month, 184 of them on one day, most written for the terminal.

## As built

Where the build differs from the worked example and the plan, and why:

- **A turn that was told sends its closing words even while a subagent works.** The plan had the subagent first. The note promises the agent that its words go to John, so a message he wrote to a session with a running subagent would have been answered into the void.
- **The same for a respond round that waits on his press.** The inbox answers `pending_ask` true for such a session, which ends its turns quietly. It now answers `round_waits` too, and the closing words of a turn that was told still go out.
- **The poller gives the note, not the turn's end, and `told` is read from the turn itself.** Submitted at the turn's end, the note queued behind any background report that had come in while the last answer streamed. The report's turn ended without the note and brought a second, and that one a third: three model requests more in 3 runs of 3, and a reply that could be lost. Now one note goes in, 1 to 3 s after the session is really idle.
- **Words of his that came during a turn count too.** A message on a tool result, or an answered question, carries no note. With a subagent running, such a turn would have ended in silence, and a later failure would not have been told to him.
- **The note's last line but one** reads "If he asked you nothing and knows all that already". Without the first half, "Anything new?" could be answered with silence.
- **Closing words carry an id.** A try that times out may still arrive, so after a network drop on this machine every try would have shown as a message of its own.
- **The mod's own redial of a lost MCP connection carries no session id.** The engine (2.1.358) keeps a mod's own calls from that mod's hooks, so the injector never sees it. Without an exception the new "mod did not load" notice would have gone out after every outage. The server knows the redial by its shape, `lookup_conversation_ids` with no filter, since open sessions keep the mod they loaded.
- **That notice names the agent,** which the worked example could not: the MCP wrappers pass the sender by position.
- **A stale away-mode command is dropped by the shared listener** (`server/firebase.py`) before the dispatcher sees it, so decision 4 is applied there as well.
- **Sessions started with nothing to do** (a spawn without a prompt, a resume) are told to report with `notify_human` and end their turn, where the prompt used to say "ask what's next".

## Left out

- Retrying a turn that died: the errors seen needed a repair, not another try.
- Removing the owed check for a lost connection (T-328). It may no longer be needed; look again once this has run for a while.
- Showing the last words at the desk (T-333), and the nudge when John leaves (T-334).
