# Handoff from the phone (design)

**Date:** 2026-12-22
**Status:** approved by John 2026-12-22.
**Backlog:** T-312.
**Evidence:** probe mod, runners and logs in `C:\Work\Claude-Scratch\T-312-handoff-probe\` (Claude Code 2.1.355, Windows terminal, haiku sessions).

## Goal

From the phone, John hands a session over to a fresh one and keeps talking in the same thread. He copies nothing and does not need the desk.

## Facts the design rests on (probed 2026-12-22)

- A mod can run `$.command.run({ command: 'clear' })` once the session is idle and then submit a prompt. The process goes on under a new session id about 130 ms later, and its first turn started within a second. It knew the summary it was given and nothing from before.
- The mod's module variables survive `/clear`. Every `$.state` value is reset.
- `/clear` raises `session.end` with reason `clear`. The server then marks the conversation member as permanently gone, and the new session id belongs to no conversation. That is why the thread breaks today.
- Background work survives `/clear`: a subagent and a background command kept running, and a finished one woke the new session, which did not know what it was.
- `$.prompt.submit` refuses text that starts with `/`, so a take line has to sit inside a sentence.

## Decisions (John, 2026-12-22)

1. The fresh session runs in the same terminal and the same phone conversation.
2. It carries on by itself if John had already approved the work; otherwise it asks him.
3. Ticket handoffs keep using cerebro's routine.

## Design

**Phone and Operator.** A **Hand off** button sits beside Stop in the session's details, the conversation's info popover and Operator's session row, for a live terminal session whose mod supports it. It asks once:

```
+--------------------------------------+
| Hand off this session?               |
|  It saves its notes, then a fresh    |
|  session takes over here. You keep   |
|  this conversation.                  |
|                [Cancel]  [Hand off]  |
+--------------------------------------+
```

The session then reads "Handing off..." until the new one has taken over. Replying `/handoff` or asking for a handoff in words does the same.

What John sees in the conversation:

```
Claude Win   Handoff summary
             Done: ...   In progress: ...
             Open questions: ...
             Next: ...
<system>     Claude Win handed off to a fresh session.
Claude Win   I've taken over. Carrying on with <next step>.
        or   I've taken over. Next would be <next step>. Go ahead?
```

**The request.** The clients write `handoff_commands/<push>` with `{ session_id, issued_at }`. The server refuses it with a reason on the phone (session gone, older mod, not a terminal session), or delivers a message to the agent by the route a phone message takes. The message says: finish the current step, run the `/handoff` routine, do not start a successor by its own means, wait for or stop background agents, name in the summary any command left running, and end by calling `hand_off`.

**A new tool, `hand_off(sender, summary, next_prompt, approved)`.** The agent calls it last. The server posts the summary to the conversation, keeps the handoff for that session and answers "End your turn now." `approved` is true only when John has already approved the next step; the skill says so, and that anything less is false. On a ticket, `next_prompt` is cerebro's take line.

**The switch.** The mod sees that call succeed. When the turn ends it skips the away-mode redirect, clears the session, checks that the id changed, tells the server the new id, and submits the first prompt the server returns. That prompt holds the summary, the next step, the name to use, and whether to carry on or to ask John first.

**The conversation.** With a handoff kept for a session, its end by `clear` does not mark the member gone. The new id takes over the member: same name, same thread, and messages John sends meanwhile wait for the new session. The board shows the old session as ended and the new one under the old one's name until it has its own.

**When something goes wrong.** If the session was not cleared, or the new one has not reported within 60 s, John gets a message saying so, with the next-session prompt in it. Nothing is lost: the summary is in the conversation and the old transcript is on disk for `/resume`. "Handing off..." ends by itself after 30 minutes, also with a message.

## As built

- **A message already waiting now answers a question.** Found live: in away mode the request could arrive just before the agent asked John something, and then waited behind that question. A waiting phone message, a handoff request included, is now returned as the question's answer, and the question is not sent. This holds for every phone message.
- **Stop until the last moment.** The mod looks at the inbox once more before the clear, and a Stop then cancels the handoff. A cancelled or failed one can be asked for again at once.
- A turn that ends in an API error, such as a full context, is still handed off.
- A turn that slips in between the summary and the clear is passed on to the fresh session as something the summary leaves out.
- Peers' messages the old session had not read are unread for the fresh one too.
- After a service restart in the middle of a switch that then also fails, the 60 s notice is not sent; the fresh session joins the conversation by itself.
- The mod keeps the summary and the next step itself, so a service restart in the middle loses nothing; the server keeps only the next step, for its notice.
- A phone message that arrives with the `hand_off` call goes to the fresh session, not the one being cleared.
- In the conversation's info popover the agent's name, its model and the buttons now have a line each.
- **Live, 2026-12-22, away mode on:** Windows sessions and one in WSL, approved and not approved, one with a phone message sent during the switch, which the fresh session acted on, and one through the phone app's own button on the emulator while a question was open. The fresh session took over 5 to 11 s after the request. Not checked then: a ticket handoff through cerebro (see the next point).
- **A ticket handoff, checked 2026-12-27 (T-313)** on the rig (`C:\Work\Claude-Scratch\T-313-ticket-handoff\case.py`: the real server and mod, a fake Firebase, a scratch triage store, sonnet sessions told their ticket key, away mode on), once with an open round at `triage-ready` and once between rounds. The session ran `/handoff <KEY>`, which loads `cerebro:handoff-ticket`; it handed the round off, marked the ticket, neither asked about nor called `start_successor`, and called `hand_off` with the take line 28 to 38 s after the press. The fresh session ran the take 9 to 13 s after the switch: the round's owner and the ticket's session record then named it, and the mark was gone.
- **A take line is run whatever `approved` says.** Found by that check: the old session passed `approved` false, since the triage was not approved, and the fresh one, told to change nothing, asked John whether to run the take. Until his answer the round was nobody's and the ticket stayed marked as handing off. The first prompt now says to run the take line first and to ask only about what comes after it.
- **The take line's token is in the conversation,** as part of the summary message, where cerebro wants it nowhere but the take line. It ends with the take, seconds later; when the fresh session does not start, the conversation is where John needs it.
- **Desktop app, checked 2026-12-22 (T-313), so the button shows there too.** The clear worked in place: the window shows it and then the fresh session, the app's own record moved to the new session id, and a later phone message reached it. Other surfaces, such as VS Code, are untested and get no button.

## Approaches considered

- **Clear in place (picked).** Same terminal, same thread, no new tab. Terminal sessions only until the desktop app is checked.
- **Spawn a new session into the conversation.** Uses the existing spawn path and would suit a desktop session, but leaves the old session open and needs John logged in on the PC.
- **`/compact`.** Keeps the session, but John's notes routine would not run and the result is a summary he does not see.
- **cerebro's `start_successor`.** Does the same clear, but only for tickets, and it does not know the phone conversation.

## Not in scope

Handing off to another project, machine or model, an automatic handoff when the context fills up, and changes to cerebro.

## Checks

- Unit tests: refusals, the tool, the member taking over, messages sent during the switch, a clear that fails, the 60 s and 30 min limits (server); the switch after the turn, no redirect, an ordinary `/clear` unchanged, a slash-first prompt (mod); when the button shows (phone and Operator).
- Live: away mode on and off, approved and not approved, a phone message sent during the switch, a background command left running, WSL, the emulator, Operator, and one ticket handoff.
- To find out in the build: whether the desktop app allows the clear. If it does, the button shows there too.
