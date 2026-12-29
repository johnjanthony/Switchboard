# Replies an agent offers with a message (T-347)

**Date:** 2026-12-29
**Status:** approved by John and built on 2026-12-29, not pushed. The text below says what was built; where that differs from the first design, see As built.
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
4. **The buttons live on the agent's newest message only,** until he sends anything in that conversation, and never while that agent has a question open that a message to it would close. A background question is none.
5. **The server has the last word on a tap.** The clients' rule decides what is shown; a tap can still arrive late (the phone keeps a reply for a day until it has a network, and the server waits up to 35 s for the session's next poll). So the server does not deliver a reply that takes an offer to an agent that has such a question open, and John is told. That is a live blocking question, or one of the AskUserQuestion bridge, live or parked. An agent's own `ask_human` that a restart has parked is none: a message to the agent leaves it open, so the tap is delivered.
6. **`notify_human` takes `suggestions`,** for a message sent during a turn.
7. **The field keeps its name, `suggestions`,** in the message row, the push and both clients, where questions already use it.

## How it works

### The agent

`AWAY_NOTE` (`plugin/hooks/turn-end.ts`) asks for it after the paragraph about the short message (its wording in full is under As built): if the agent proposes a next step that he can accept as it stands, it says so in the message, and ends it with one line of the replies he could send, the one it recommends first, such as `Reply buttons: Merge it | Run the full suite first`. At most four, each 64 characters or fewer, in his words to the agent, never an "OK" or a "No". A plain report leaves the line out, and what the agent cannot go on without is a question for `ask_human`.

The skill (`plugin/skills/switchboard/SKILL.md`) says the same under "Replies you offer without asking", which covers `notify_human` and this line, and adds that nothing is offered while a blocking question of the agent's own is still live. "Ending a turn in away mode" points there.

### The line

A pure function in `plugin/hooks/turn-end.ts` takes the closing text and returns the text without the line, and the replies.

- **The marker is `Reply buttons:`,** and not `Replies:`, which ends many an honest report ("Replies: 3 posted, 1 deferred") and would turn it into a button.
- **Where:** the last line of the text that is not empty, in a turn whose prompt carried the note. Such a line anywhere else, or in any other turn, is prose.
- **Dressing is ignored,** as `isNothingNew` ignores it: a list or quote mark before it, bold or code marks around it or around a label, any case of the word.
- **Labels are split on `|`,** trimmed, without their quotes and marks, unless such a mark also stands inside the label (`Run "npm test"`). An empty one and a repeated one go without a word. A comma is part of a label ("Yes, push and pull"), and an emoji alone is a label.
- **Limits:** the first four are kept, and a label over 64 characters is dropped, since cutting it would change his words. When either happens, the line also stays in the text, beside the buttons there are: he can read what became no button.
- **A line that says there are none** ("none", "n/a", a dash, or nothing after the colon) comes off the text and offers nothing.
- **Nothing but the line:** a text that is empty or "nothing new" once the line is off sends nothing, as today.

### The mod

- `turnEndPlan`'s `tell` carries the replies beside the text, and the closing words' post to `/sessions/{sid}/notify` carries them as `suggestions` when there are any. The mod's other notices carry none.
- `lastWordsReport` (`plugin/hooks/last-words.ts`) takes the line off with the same function, so the sessions board and Operator never show it, but only for a turn whose prompt carried the note: it runs for every turn, at the desk too, where such a line is the agent's own prose. There are no buttons there.
- Nothing changes in the `tool.call` hook, the poller or the inbox.

### The server

- **`POST /sessions/{sid}/notify`** reads `suggestions`. It cleans them and never refuses the message for them: strings only, trimmed, at most four, none over 64 characters, and a wrong shape is logged and left out. A 400 here would end the mod's tries, and the closing words would be gone.
- **The `notify_human` tool** takes `suggestions: list[str] | None`. A shape that is not a list of strings is refused with `ask_human`'s error, before anything is sent, because the agent can call again. So are more than four replies, or one over 64 characters, with an error that names both limits: dropping one without a word could cost the reply the agent recommends.
- **`handlers.notify_human`** passes them to `write_conversation_message`, which already writes them to the row and puts them in the push (`push_data` drops them first when the push is too large).
- **`notify_sent`** in the audit log says how many replies were offered, so that their use can be counted later.
- **The server tells a reply that takes an offer by the message it answers.** In `_route` (`server/notification_replies.py`), where a reply to a `notify` message is about to go to a session with a question open that it would close (decision 5), the server reads that message's row. When the reply's words are one of its suggestions (case and punctuation aside), nothing is delivered and no row is written. The receipt is a new state, `overtaken`, and the phone tells him, with his words, that the agent has a question open, that the reply was not sent, and that an answer belongs in that question's own message. Any other reply is routed as before. After the read the server looks again whether the session may still be running: one that ended meanwhile gets the reply held.
- **No client marks a tap.** The same words typed or spoken are the same acceptance, and the app already on his phone is covered before it is updated. The read is one, and only on that rare path.
- No new route and no new node.

### The phone

- **Which buttons show** is a pure rule in `android/shared` beside the other `*Policy.kt` rules, with unit tests. A message's replies are live when all of these hold:
  - its type is `notify` and it has suggestions;
  - no later row in the conversation has the same sender;
  - no later row is John's (`human`);
  - no reply or message of his to that conversation is still on its way: a message that neither expired nor failed, or a queued reply to one agent;
  - that sender has no question open in the conversation that a message to it would close (`askingSenders`): the record of a background one carries `background: true`, and it hides nothing. A permission request hides the offer;
  - the conversation is active.
- **`MessageBubble`** shows the live replies as chips under the bubble, in the style of the question bar's, on as many lines as they need.
- **A tap** stores a reply with `enqueueReply`, as a reply typed in the shade does: `reply_to` names the message, type `notify`, the sender, and the session of that name among the conversation's members when there is exactly one. The buttons are gone at once, before any receipt.
- **The notification** already offers a push's suggestions as the choices of its Reply, whatever the type (`MessageNotifier.kt`, `Buttons.reply`; `GroupedNotificationTest` holds it), and the car's text adds suggested answers only to a question (`PushMessageTest`). One thing is new there: a tap or a typed message in the app takes that conversation's messages out of the notification (through `MessageNotifier`), since a notification that came in while he was looking stays up until he leaves the conversation.
- Question messages keep their reply bar and get no chips under the bubble.

### Operator

The same rule in `dashboard/derive.js` with a `node --test` unit, the buttons under the message in `ConversationDetail.js`, and a click that writes the `message_commands` entry of a reply to one session (as `sessionReplyCmd` does), naming the message. It waits for the reply's receipt, and anything but `delivered` is a notice in the banner above the panes, which names the agent.

## Approaches

- **A. A last line in the closing message** (John's pick). No extra model request, no MCP connection needed. It is a text convention: a line the agent gets wrong reaches him as text.
- **B. The tool only:** the note tells the agent to send the message with `notify_human(suggestions=...)` and then answer "nothing new". Structured and checked, but one more model request for every closing message with an offer, a whole read of the session's context; two ways to end a turn, which invites a message sent twice; and it fails with the MCP connection. Its parameter is built anyway (decision 6), for messages during a turn.
- **C. A background question** (`ask_human(background=true)`): it exists, but it is an open question on the Questions channel, counted as waiting on him.
- **D. The phone picks quoted phrases out of the prose:** a wrong guess is a button that starts work he did not mean.

## Order of deployment

Each step is safe without the next:

1. **The server.** A mod from before sends no `suggestions`.
2. **The mod.** Sessions get it when they open, or with `/reload-plugins`; WSL after a pull. Against a server from before, the line is off and the buttons are lost, and the message still arrives.
3. **The app.** The shade needed no change (`MessageNotifier.kt` is as it was, and its choices never depended on the message's type), so an installed one should show the replies there already; the buttons in the conversation need the new build.

## Checks

- **Mod:** unit tests of the line (plain, dressed, five labels, a long label, no label, one that says none, a line that is not last, the line alone, the line under "nothing new", a `Replies:` report that stays text), of `turnEndPlan`, of the last words in a turn with the note and without it, and that the note says what decision 1 asks. `claude plugin test plugin`, `scripts/mod-typecheck.sh`.
- **Server:** pytest for the route (clean replies, a wrong shape that still sends the message, a second try by id), for the tool (row and push carry them, a wrong shape, a fifth reply and a long one refused), for the limits, and for the guard: an offer taken from a session with a live question and with a parked one (not delivered, the question still open, the new receipt), other words to the same message (delivered as today), an offer taken from a session with only a background question (delivered), a message whose row is gone (delivered as today), and a session that ends during the read (held).
- **Phone:** unit tests of the rule and of the notice for the new receipt, and a test on the emulator of the notification's choices; on the emulator, with a throwaway conversation and a push to the emulator alone: the buttons under the newest message, gone after a tap, after a typed message and after a newer message of the agent; the reply delivered to a scripted session; the shade's choices.
- **Operator:** the unit test, and one look with headless Edge.
- **Rig:** a session that is told and has a step to propose (the row has the replies, the text has no line), one with a plain report (no replies), and a reply that starts the next turn.
- **Smoke** after the deploy.

## Known limits

- **The shade can show an offer that is over:** after a reply from Operator, which pushes nothing to the phone; after a newer message of the agent that was not pushed; or when the agent's newer question is answered or cancelled elsewhere, which builds the notification anew from what is left, the older offer's choices included. The server's guard keeps such a tap from closing a question; at worst the agent reads his words a second time.
- **An offer stays live while the agent or John carries on without a word in the conversation:** at the terminal, or in a turn that ends with "nothing new". The agent reads the reply with its own offer in context, and can say that things have changed.
- **An agent that never made the offer can get the reply:** one relaunched after a crash under a numbered name ("Claude Win 2") reads only his bare words. A handoff is safe, since its summary is a newer message.
- **A last line that begins `Reply buttons:` by chance,** in a turn that carried the note, becomes buttons, and leaves the message.
- **A reply still in the phone's outbox does not hide the buttons.** A tap in the shade is on the phone's disk only until there is a network and the reply before it has its receipt. Tapped again in the app, the agent reads his words twice.
- **A question that opens while a delivery waits for the conversation's lock is closed by the tap.** Made to happen in a test only; the window is older than this change, and of all that hold that lock only Combine waits on the network meanwhile.
- **A label that begins or ends with a meaningful `*` or `_` loses it** (`*.ts only`), and a line that is bold as a whole can leave its marks on the last label.
- **The buttons stay when the agent has left the conversation** for another one. A tap then names no session, it fails, and he is told.
- **Operator tells of a tap that was not delivered only while the page that sent it is open.**

## Left out

- Fixed default replies. The question bar keeps its own ("Yes", "No", ...).
- Buttons on documents, and on the sessions board's last words.
- Reading offers out in the car.
- An age limit on an offer, and a signal that ends one when work goes on elsewhere (see Known limits).
- `AskUserQuestion` and background questions, which stay as they are.

## As built

Built on 2026-12-29 by two implementers in turn. A fresh reviewer read the whole change (no blocker, 1 major, 10 minor): six fixes came of it, and the rest are named under Known limits.

**The note's final wording:**

> John is away, on his phone, and sees nothing of this terminal.
> If you need a decision or an answer from him, call ask_human() now, with suggestions where they fit.
> If you need nothing from him, do not ask. Write him a short message that stands on its own: what is done, or what you are waiting for. He has seen nothing you wrote here, your last message included, so if it answered him, give the answer itself. The message goes to his phone quietly, and your turn ends.
> If you propose a next step that he can accept as it stands, say so in the message, and end it with one line of the replies he could send you, the one you recommend first, like this:
> Reply buttons: Merge it | Run the full suite first
> Each becomes a button on his phone. At most four, each 64 characters or fewer, in his words to you, and never an "OK" or a "No": no reply already means no. With a plain report, leave the line out. If you cannot go on without his answer, that is a question: ask it with ask_human().
> If he asked you nothing and knows all that already, reply with only: nothing new
> His reply, or your own background work, wakes you again. Only call set_away_mode(False) if John has explicitly told you he is back.

**What differs from the first design, and why:**

- **The example has two real steps.** The first one's second reply, "Leave the branch", was a "No" in other words, and agents copy examples.
- **The note says when a step is a question.** An agent whose work stops until he agrees fitted both of its paragraphs, and an offer would have left it waiting with nothing on his phone to say so.
- **No reply vanishes.** The first build dropped a reply that was too long, or a fifth one, without a trace, and it could be the recommended one. Now the line stays in the text, and the tool refuses.
- **"Reply buttons: none" is no button.** It was one, and the note's old words, "Offer none with a plain report", invited it.
- **A background question hides nothing.** The first design hid the offer because the phone could not tell it from a blocking one. The record says which it is, and hiding it cost the whole offer: his answer to the question is a newer row of his, which ends the offer.
- **The `overtaken` notice says where to answer.** It is a notification with a Reply of its own, and what he says there goes to the agent as words and closes the question. The first wording, "Answer its question", led him to do just that. It also said "since", which is not true of a question that came first.
- **A session that ends while the server reads the offer gets the reply held.** Before, the words went to a session that was gone, with the receipt `delivered`.
- **Words are compared without case and punctuation,** since speech comes without the punctuation, or with its own. Words of punctuation or emoji alone must be the same.
- **On the phone the chips wrap** rather than scroll, so that none is hidden. A second tap on the same message does nothing, and the buttons come back only when the reply could not be stored.
- **In Operator** `takeOffer` and `replyToSession` wait for a receipt through one function, `awaitReceipt`, so `replyToSession` changed too, with the same behaviour. The members of the open conversation say which session an offer belongs to, as on the phone: the record of an ended session keeps its conversation, so the session list can name two.
- **Which member a reply names:** the one of that name, if there is exactly one. Else the server looks for the running agent of that name.

**What was checked live.** The evidence is in `C:\Work\Claude-Scratch\T-347-offered-replies`, unless it says otherwise:

- **The phone, on the emulator** (`phone-look\`), with a throwaway conversation and a scripted session: the buttons under a message, the choices in the shade, long labels, no buttons while a question is open, and three replies delivered to the session (the audit log). The 30 instrumented tests pass, and one of them holds the shade's choices.
- **Operator,** with its real store over a made-up database in headless Edge (`operator-look\`): the buttons, gone after a click, beside a background question and not beside a blocking one, and the notices.
- **The rig,** Opus, one run each: `plain` (a plain report offers nothing) and `offer` (the replies are offered, and a tap starts the next turn) with the first wording, and both again with the final one. The agent wrote the line plain, last and unfenced each time (`Reply buttons: Add the fig | Suggest a different fruit`). On the mod from before, `offer` fails at its first check, and the message ends: `If you want it in, just reply "add the fig".` The runs are in `switchboard-rig\runs` in the temp folder: `plain-20261229-153519-54748`, `offer-20261229-153519-46344`, `offer-20261229-153552-65116` (the old mod), `plain-20261229-160604-47236` and `offer-20261229-160604-61168`.
- **The reviewer's probes** (`review\`, and `wave1\` for the same against the fixes), and the scripts that break the code one way at a time (`mutate_*.py`): a test catches each.

**What was not seen live:**

- the `overtaken` notice, which needs a real open question in away mode;
- a click in Operator against the real database and service;
- the phone's part of the fixes (the new notice, the background question) on the emulator: unit tests only;
- any model but Opus, and any prompt but the one made to lead to a proposal. How often agents offer in real work, and how good the offers are, is for the count of `notify_sent`'s `offered` after two weeks.
