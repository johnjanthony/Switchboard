# Replies an agent offers with a message (T-347)

**Date:** 2026-12-29
**Status:** approved by John on 2026-12-29. Not built yet.
**Evidence:** `C:\Work\Claude-Scratch\T-347-offered-replies`: the scripts that read the session transcripts, and what they found.

## Why

Until 2026-12-28 every away-mode turn ended on a blocking `ask_human`, and nearly every one came with answer buttons. Since T-331 a turn that needs nothing ends on a plain closing message, which has no buttons. The agent's proposal for the next step now sits in its prose ("reply merge it"), and John types it back.

What the transcripts say:

- **Since the change** (one day, 12 closing messages from real sessions): 4 carried an offer in prose. John replied from his phone 4 times, and 3 of those typed the offered words back.
- **Before it** (December, 256 blocking questions): 92% carried suggestions. Of the 196 answered on the phone with suggestions offered, 95 used one (89 taps, 6 spoken in the car), and 81 of those 95 were the first one. Of the 101 answered in his own words, 44 were under 30 characters.
- **Questions that only held the session open** ("Anything else?", about 22): a button was tapped on 3.

So the buttons that earn their place are the agent's own next step, most of all the one it recommends.

## What John gets

A message that is no question can carry up to four replies. Each is a button, and a tap sends its words to the agent that offered them.

```
+- Claude Win ---------------------------------+
| The two items left don't depend on anything  |
| else. I'd take the test rig first.           |
+----------------------------------------------+
  [ Start the rig ] [ Start the trim ] [ Both ]
```

- **In the app:** the buttons sit under the message that offers them.
- **In the shade and on a paired watch:** the same replies, as the choices of the notification's Reply.
- **In Operator:** under the message, as in the app.
- **In the car:** nothing new is read out. The message itself says what the agent proposes, and he answers in his own words.
- **Nothing else changes for that message:** the quiet Updates channel, no question card, no count of things that wait on him. He can still type or say anything.

## Goals

- One tap accepts the step an agent proposes in a closing message or in a `notify_human`.
- An offer costs no model request beyond the closing message itself.
- The closing words still need no MCP connection.

## Anti-goals

- **An offer must never look like a question.** An open question on the phone means that he is needed (T-331). An offer waits on nobody.
- **No filler.** No "OK", "Thanks" or "No": saying nothing already means no. Buttons on most messages would be the old "Anything else?" cards again.
- **A tapped offer must never close a question.** A reply to an agent that has a blocking question open resolves that question with his words (`deliver_to_session`, `INSTEAD_PREFIX`). Typed or spoken, that is what he meant. A tap on an offer that the question has overtaken is not.
- **A closing message is never lost to a bad line.** Whatever the agent writes, the words reach him.

## Decisions

1. **Agents offer replies only for a real next step** (John's pick): one he can accept as it stands. A plain report carries none.
2. **The agent writes them as a last line of its closing message** (John's pick, approach A below), several on one line.
   The line begins `Reply buttons:`. John saw it as `Replies:`; the review changed the word (see The line).
3. **A tap is his reply to that one agent,** by the path of the notification replies: a receipt, held when the session is not running, shown in the conversation as his words.
4. **The buttons live on the agent's newest message only,** until he sends anything in that conversation, and never while that agent has a question open.
5. **The server has the last word on a tap.** The clients' rule decides what is shown; a tap can still arrive late (the phone keeps a reply for a day until it has a network, and the server waits up to 35 s for the session's next poll). So the server does not deliver a reply that takes an offer to an agent that has a blocking question open, and John is told.
6. **`notify_human` takes `suggestions`,** for a message sent during a turn.
7. **The field keeps its name, `suggestions`,** in the message row, the push and both clients, where questions already use it.

## How it works

### The agent

`AWAY_NOTE` (`plugin/hooks/turn-end.ts`) gains one paragraph after the one about the short message. Its content is fixed, its wording is the builder's to tune on the rig:

> If you propose a next step that he can accept as it stands, say so in the message, and end it with one line of the replies he could send you, the one you recommend first: `Reply buttons: Merge it | Leave the branch`. Each becomes a button on his phone. At most four, short, in his words to you. Offer none with a plain report, and never an "OK" or a "No": no reply already means no.

The skill (`plugin/skills/switchboard/SKILL.md`) says the same in "Ending a turn in away mode", and its "Suggestion buttons" part covers `notify_human` and this line beside `ask_human`.

### The line

A pure function in `plugin/hooks/turn-end.ts` takes the closing text and returns the text without the line, and the replies.

- **The marker is `Reply buttons:`,** and not `Replies:`, which ends many an honest report ("Replies: 3 posted, 1 deferred") and would turn it into a button.
- **Where:** the last line of the text that is not empty, in a turn whose prompt carried the note. Such a line anywhere else, or in any other turn, is prose.
- **Dressing is ignored,** as `isNothingNew` ignores it: a list or quote mark before it, bold or code marks around it or around a label, any case of the word.
- **Labels are split on `|`,** trimmed, without their quotes. An empty one and a repeated one are dropped. A comma is part of a label ("Yes, push and pull").
- **Limits:** the first four are kept, and a label over 64 characters is dropped, since cutting it would change his words.
- **No label left:** the line stays in the text, which goes out as it was written.
- **Nothing but the line:** a text that is empty or "nothing new" once the line is off sends nothing, as today.

### The mod

- `turnEndPlan`'s `tell` carries the replies beside the text, and the closing words' post to `/sessions/{sid}/notify` carries them as `suggestions` when there are any. The mod's other notices carry none.
- `lastWordsReport` (`plugin/hooks/last-words.ts`) takes the line off with the same function, so the sessions board and Operator never show it, but only for a turn whose prompt carried the note: it runs for every turn, at the desk too, where such a line is the agent's own prose. There are no buttons there.
- Nothing changes in the `tool.call` hook, the poller or the inbox.

### The server

- **`POST /sessions/{sid}/notify`** reads `suggestions`. It cleans them and never refuses the message for them: strings only, trimmed, at most four, none over 64 characters, and a wrong shape is logged and left out. A 400 here would end the mod's tries, and the closing words would be gone.
- **The `notify_human` tool** takes `suggestions: list[str] | None`. A shape that is not a list of strings is refused with `ask_human`'s error, before anything is sent, because the agent can call again. The same limits apply to what is kept.
- **`handlers.notify_human`** passes them to `write_conversation_message`, which already writes them to the row and puts them in the push (`push_data` drops them first when the push is too large).
- **`notify_sent`** in the audit log says how many replies were offered, so that their use can be counted later.
- **The server tells a reply that takes an offer by the message it answers.** In `_route` (`server/notification_replies.py`), where a reply to a `notify` message is about to go to a session that has a blocking question open, live or parked, the server reads that message's row. When the reply's words are one of its suggestions (case, spacing and a final full stop aside), nothing is delivered and no row is written. The receipt is a new state, `overtaken`, and the phone tells him, with his words, that the agent has asked something since and the reply was not sent. Any other reply is routed as today.
- **No client marks a tap.** The same words typed or spoken are the same acceptance, and the app already on his phone is covered before it is updated. The read is one, and only on that rare path.
- No new route and no new node.

### The phone

- **Which buttons show** is a pure rule in `android/shared` beside the other `*Policy.kt` rules, with unit tests. A message's replies are live when all of these hold:
  - its type is `notify` and it has suggestions;
  - no later row in the conversation has the same sender;
  - no later row is John's (`human`);
  - no reply or message of his to that conversation is still on its way;
  - that sender has no question open in the conversation, blocking or background (the phone cannot tell the two apart, and hiding an offer costs nothing);
  - the conversation is active.
- **`MessageBubble`** shows the live replies as a row of chips under the bubble, in the style of the question bar's.
- **A tap** stores a reply with `enqueueReply`, as a reply typed in the shade does: `reply_to` names the message, type `notify`, the sender, and the session of that name among the conversation's members when there is exactly one. The buttons are gone at once, before any receipt.
- **The notification** already offers a push's suggestions as the choices of its Reply, whatever the type (`MessageNotifier.kt`, `Buttons.reply`; no test holds that yet), and the car's text adds suggested answers only to a question (`PushMessageTest`). One thing is new there: a tap or a typed message in the app takes that conversation's messages out of the notification (through `MessageNotifier`), since a notification that came in while he was looking stays up until he leaves the conversation.
- Question messages keep their reply bar and get no chips under the bubble.

### Operator

The same rule in `dashboard/derive.js` with a `node --test` unit, the buttons under the message in `ConversationDetail.js`, and a click that writes the `message_commands` entry of a reply to one session (as `sessionReplyCmd` does), naming the message.

## Approaches

- **A. A last line in the closing message** (John's pick). No extra model request, no MCP connection needed. It is a text convention: a line the agent gets wrong reaches him as text.
- **B. The tool only:** the note tells the agent to send the message with `notify_human(suggestions=...)` and then answer "nothing new". Structured and checked, but one more model request for every closing message with an offer, a whole read of the session's context; two ways to end a turn, which invites a message sent twice; and it fails with the MCP connection. Its parameter is built anyway (decision 6), for messages during a turn.
- **C. A background question** (`ask_human(background=true)`): it exists, but it is an open question on the Questions channel, counted as waiting on him.
- **D. The phone picks quoted phrases out of the prose:** a wrong guess is a button that starts work he did not mean.

## Order of deployment

Each step is safe without the next:

1. **The server.** A mod from before sends no `suggestions`.
2. **The mod.** Sessions get it when they open, or with `/reload-plugins`; WSL after a pull. Against a server from before, the line is off and the buttons are lost, and the message still arrives.
3. **The app.** The installed one is expected to show the replies in the shade already; the buttons in the conversation need the new build. Check the shade on the emulator before saying so.

## Checks

- **Mod:** unit tests of the line (plain, dressed, five labels, a long label, no label, a line that is not last, the line alone, the line under "nothing new", a `Replies:` report that stays text), of `turnEndPlan`, of the last words in a turn with the note and without it, and that the note says what decision 1 asks. `claude plugin test plugin`, `scripts/mod-typecheck.sh`.
- **Server:** pytest for the route (clean replies, a wrong shape that still sends the message, a second try by id), for the tool (row and push carry them, a wrong shape refused), for the limits, and for the guard: an offer taken from a session with a live question and with a parked one (not delivered, the question still open, the new receipt), other words to the same message (delivered as today), an offer taken from a session with only a background question (delivered), and a message whose row is gone (delivered as today).
- **Phone:** unit tests of the rule and of the notice for the new receipt, and a test on the emulator of the notification's choices; on the emulator, with a throwaway conversation and a push to the emulator alone: the buttons under the newest message, gone after a tap, after a typed message and after a newer message of the agent; the reply delivered to a scripted session; the shade's choices.
- **Operator:** the unit test, and one look with headless Edge.
- **Rig:** a session that is told and has a step to propose (the row has the replies, the text has no line), one with a plain report (no replies), and a reply that starts the next turn.
- **Smoke** after the deploy.

## Known limits

- **The shade can show an offer that is over:** after a reply from Operator, which pushes nothing to the phone, or after a newer message of the agent that was not pushed. The server's guard keeps such a tap from closing a question; at worst the agent reads his words a second time.
- **An offer stays live while the agent or John carries on without a word in the conversation:** at the terminal, or in a turn that ends with "nothing new". The agent reads the reply with its own offer in context, and can say that things have changed.
- **A last line that begins `Reply buttons:` by chance,** in a turn that carried the note, becomes buttons.

## Left out

- Fixed default replies. The question bar keeps its own ("Yes", "No", ...).
- Buttons on documents, and on the sessions board's last words.
- Reading offers out in the car.
- An age limit on an offer, and a signal that ends one when work goes on elsewhere (see Known limits).
- `AskUserQuestion` and background questions, which stay as they are.

## Left to the builder

- The note's and the skill's exact wording, within decision 1.
- Names of the new function, type and policy file, and whether the route and the tool share one cleaning function.
- How the phone knows that a reply of his is on its way (the outbox, the queued entries, or the tap itself).
- Which member the phone names when two have the same sender, or none: it may leave the session out, and the server then looks for the one running agent of that name. Such a reply cannot be held for a session that is not running: it fails, and he is told.
- Whether Operator shows the reply's receipt.
- The notice's words for the new receipt.
- The as-built notes in `docs/mod.md`, `docs/phone.md`, `CLAUDE.md` and the comprehensive spec.
