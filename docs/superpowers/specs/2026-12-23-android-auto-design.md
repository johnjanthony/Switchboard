# Switchboard in the car: Android Auto (design)

**Date:** 2026-12-23
**Status:** approved by John 2026-12-23, after a reviewer agent read it against the code. The delivery mechanism under Replies and Server, and how a long section starts quickly, were changed with the build plans the same day.
**Built:** stages 1 and 2, on 2026-12-23 (see As built, at the end). The player of stage 2 has been checked in the car simulator, its notifications on the emulator only. Stages 3 and 4 are open.
**Backlog:** T-013 (Android Auto messaging-style integration). Its voice-spawn stretch stays out.
**Replaces for this surface:** `docs/Multi-Surface Voice and Summary Integration.md`, SB-04 to SB-08.
**Evidence:** a throwaway app run on John's phone (Pixel 11 Pro Fold, Android 17, Android Auto 18.3) against Google's Desktop Head Unit 2.1 on 2026-12-23. Source and simulator: `C:\Work\Claude-Scratch\T-013-auto-spike`. "Measured" below means seen there.

## Intent

John drives with time to think. He wants to hear what his agents send, answer by voice, and above all have a design document read to him so he can ponder it, then say what he thinks while it is fresh.

In the car Switchboard should feel like Teams for messages and like a podcast player for documents, and offer nothing else.

## Decisions (John, 2026-12-23)

1. Messages and questions are heard and answered by voice, as in a messaging app.
2. Longer text, design documents above all, is read to him.
3. A thought about a document goes out as a reply to that document's message. Talking it through with the agent grows from there (stage 4).
4. One phone app does both, with speech made on the phone (approach A below).
5. The phone's default text-to-speech voice is good enough. He prefers the car assistant's voice, but heard the alternatives and chose the default.
6. A thought for an agent that is gone is held for it. The car says so, and nothing is resumed by itself.
7. A thought about a document goes only to the agent that sent it, and interrupts it if it is waiting on a question.
8. Permission requests can be approved by voice in the car.

## Goals

- A question or message that arrives while driving is announced, can be played aloud in full, and can be answered by voice.
- Any markdown or text document an agent sent, before or during the drive, can be played, paused, skipped by section and resumed later.
- A spoken thought reaches the agent with the document and section it was about.
- It works with the phone locked and the Switchboard app not open.

## Non-goals

- Starting, stopping or handing off sessions by voice; pull requests; the usage page; browsing conversations.
- PDFs and images. They stay on the phone as now.
- A choice of voice in the app. Android's own setting changes it.
- Turning away mode on or off because a car is connected. John manages it.
- Android Automotive (cars that run Android themselves).

## Anti-goals

- **A thought that is lost without John knowing.** He cannot check a screen while driving.
- **A message that seems complete and is not.** Text that is cut says so.
- **Reading symbols aloud.** Markdown marks, tables and code are never spelled out.
- **Work text leaving the phone for a speech service, or entering Google's app backup.**

## What was measured

| Finding | Consequence |
|---|---|
| Android Auto accepts one sideloaded app as both audio app and messaging app, once "Unknown sources" is on in its developer settings | One app, no Play Store |
| 16 minutes of audio took the phone 36 s to make, at about 48 KB per second of audio | Make audio when it is played, not when the document arrives |
| A 3,037-character message stopped being read after about 85 s, and John did not hear its end | Long text goes to the audio list, not into a message |
| A message posted by the app when playback starts can be answered, and stays in the car's list after an answer, even though the app cancelled it | A document sent before the drive can be answered, several times over |
| About 20 s of dictation was transcribed almost word for word. A 1.5 s pause then ended the reply, and the rest was lost | A train of thought arrives as several replies |
| The assistant shows a draft and sends it on "Send". Playback pauses throughout and resumes at the same spot | No pause handling of our own is needed |
| An arriving message pauses the document for 1 to 2.5 s | Acceptable as it is |

**Agents' real messages** (691 sent in the last 150 conversation logs): median 366 characters, three quarters under 911, 29% over 800.

**Not known yet:** how his car's microphone and wheel buttons behave; whether a notification posted before the phone connects shows in the car. Neither changes the design. The first car test covers both.

## Approaches

- **A. An audio player and messages, both in the phone app, with the phone's voice. Chosen.** Pause, section skipping and a known position, at no running cost. The most work on the phone.
- **B. The same with a cloud voice.** Closer to the assistant's voice, but with a cost per document and work documents sent to another company. A voice model running on John's PC would avoid both and is the fallback if the phone's voice wears thin; the player does not care where its audio comes from.
- **C. Messages only, one per section.** Smallest, but it has no pause, and the car stops reading long messages.

## Messages

Every push that carries a conversation (question, update, document, agent-to-agent message) becomes a messaging notification: `MessagingStyle`, a reply action with one `RemoteInput`, and a mark-as-read action, as Android Auto requires. These rules hold:

- **Who is speaking:** the sender's name with the conversation's title, since two conversations can both have a "Claude Win". The server adds the title to the push.
- **What is read:** the message as plain speech, through the same markdown rules as the document player. Up to 800 characters are read whole. A longer one is read to the end of a sentence within its first 300 characters, followed by "The full message is in the Switchboard audio list."
- **The push carries the text.** Today it holds 100 characters. The server sends up to 1,000 with the format and whether it was cut, bounded in bytes so that the payload stays under FCM's 4 KB limit. The notification must not wait on a database read.
- **Suggested answers** are read after a question: "Suggested answers: yes, no, or later."
- **One notification per message** (replaced the same day, after John's first drive, by one per session: `2026-12-23-notifications-by-session-design.md`), under the id it has today, so a question that ends still clears its own.
- **Marking as read** changes nothing on the server and does not remove a question's notification, which is its only visible signal on the phone.
- **Pull request notices** have nothing to reply to and stay ordinary phone notifications.
- **Permission requests** are announced and answered like questions, under the rules in Permission requests below.

The phone's notification shade and a paired watch show the same notifications, so both gain a direct reply.

## Replies

| Reply to | Goes to |
|---|---|
| A question still open | that question, as its answer |
| A question already answered or ended | the agent that asked it, as a message in the conversation |
| A permission request still open | that request's decision, as said, with nothing added |
| An update or agent message | the agent that sent it, as a message in the conversation |
| A document | the agent that sent it, as a message naming the document and section |

**One agent, not the room.** A message typed in the app goes to every agent in the conversation and ends any question they are waiting on. A reply to a notification goes only to the agent whose message it answers. If that agent is waiting on a question, the reply reaches it at once and closes the question, as a typed message does today, and the agent is told to ask again if it still needs the answer. The other agents' questions stay open.

The second row matters because of the pause rule: the first part of a long answer resolves the question, and what follows still has to reach the agent. The phone sends every reply to one queue, `message_commands/`, and the server decides where it goes, since only it knows whether a question is still open and which session is running.

**The agent is told what it is reading.** While the phone is connected to a car, a reply starts with a short bracketed note:

> [Dictated in the car while listening to "Usage page design", section "Goals". More may follow. Keep any answer to a few plain spoken sentences.] I think the weekly limit should come first.

Without a document it reads "Dictated in the car." Replies typed in the shade or on the watch carry no note about the car, but a reply to a document always names the document. The section is the one last played from that document; with none played, no section is named.

**A reply must leave the phone without the app being opened,** including after a dead zone: it is stored on the phone first and sent by background work.

**Parts arrive in order.** The phone sends replies oldest first, and the server handles those of one conversation one at a time. With answers and messages in separate queues, the second part of an answer could be handled first, end the question as an interjection, and have the real answer discarded.

**Sent means the server has it.** The server writes a receipt for each reply, `reply_results/<id>`, saying whether it was delivered, held, too late for its permission request, or failed. The phone treats a reply as dealt with only once it has read the receipt. Until then it keeps the words and keeps trying.

**No thought is dropped for being late.** The server drops a queued command older than 10 minutes, a rule made for commands that would surprise John at his desk. A reply from a notification is text, so it is exempt for 24 hours. If it arrives more than 2 minutes after it was spoken, the note says when it was spoken.

**An answer that comes too late becomes a message.** Today the server logs or withdraws an answer whose question has ended, and the agent never sees the words. For a reply from a notification it delivers them as a conversation message instead.

**An agent that is gone gets the thought later.** If the session is not running, John hears "Claude Win is not running. Your thought is saved and it will get it if you resume the session." The words are shown in the conversation at once, and held for that session through a service restart until it runs again, for at most 14 days. A reply to an ended conversation is held the same way. Today a session that closed normally is skipped in silence, and a message to an ended conversation is dropped.

**A failed reply is announced.** When a reply cannot be delivered, or has waited 10 minutes for the server, the phone posts a message notification, audible in the car, that says so and repeats his words. Answering it tries again. The notices the server writes today make no sound and leave the words out, so they do not count.

## Permission requests

A request is read as the tool, what the agent says it is for, and the start of what it would run: "Claude Win wants to run a command: delete the old build folder. The command is: rm -rf build. Say allow or deny."

- **What is not read is said.** At most 300 characters of the command, path or address are read. If there is more, it ends "There are 14 more lines that were not read."
- **Only a clear yes allows.** The whole reply must be one of the words that allow today (allow, yes, approve, ok and the like) or a short phrase added for speech ("go ahead", "yes, allow it"). Anything else denies, with John's words passed on as the reason, as today. So a misheard sentence denies.
- **"Okay" is no yes from a notification** (as built, 2026-12-23): Android Auto shows an Okay button of its own under a request it has read out, which the app cannot remove. The request stays open and the car says to say allow or deny.
- **He confirms it before it counts.** Android Auto shows the transcript and waits for Send.
- **The reply is sent bare.** The note about the car would turn a yes into a denial.
- **A yes counts only for the request it answers,** and only while that request is open. A late one is never applied to another request or passed on as a message. John is told that the request had ended.

## Documents

**The audio list** has two tabs, newest first:

- **Documents:** every `.md`, `.markdown` and `.txt` document pushed to the phone.
- **Messages:** every message over 800 characters.

Each entry shows its title (the document's file name in words, or the message's title or opening words), who sent it, and its length in minutes, estimated from the text at the rate measured (about 15 characters a second).

**How it fills.** When a push arrives, the phone records the entry and background work fetches the full text (the document's file, or the message from the database). Text only: audio is made when played. The list keeps the newest 30 entries, for at most 14 days, whether or not their conversation still exists. Entries sent before this version is installed are not added.

**Where it is kept.** App-private storage. Android's backup is turned off for the whole app: it is on today with no exclusions, and by Android's default rules that takes in Firebase's on-disk cache of conversations. Audio is deleted once the player has moved well past it or stopped.

**Playing one:**

- Each heading is a track. Text before the first heading is an opening track named after the document. Next and previous move by section. A document with no headings is split into parts of about two minutes at paragraph breaks.
- The heading is spoken first, then its text. A code block is announced as "Code block, 12 lines, not read" and a table as "Table, 5 rows, not read". Links are read as their text.
- Audio is made a section at a time, with the next one ready before the current one ends. A long section is made in parts of about 90 seconds, which next and previous skip over, so that it starts quickly. Playback should begin within about 3 seconds of being picked.
- The place is remembered per document. Picking it again resumes there, and a finished one starts over.
- A document that ends does not run on into the next.
- "Play <name> on Switchboard" plays the best match by title, or the newest document for a request that names nothing.
- If the voice engine fails, the player shows an error that says so.

**The reply thread.** Pressing play posts the document's message again, silently on the phone, reading "You are listening to <title>. Reply to send a thought about it." If the car needs an audible notification to show it, one sound at the start is acceptable. It is posted once per document per drive.

**Questions waiting when he sets off.** When Android Auto opens Switchboard's audio app, every question still open is posted again, so that it can be heard and answered.

## On the phone

- The same player works outside the car: a document's row in a conversation gets a **Listen** action, and Android's own media controls show it. The current long-press read-aloud on messages is unchanged.
- Nothing else in the phone app's screens changes.

## Server

- `_send_fcm` sends the longer body, its format, whether it was cut, the conversation's title, a question's suggestions, and for documents the file name.
- Replies arrive in `message_commands/` with added fields: that they came from a notification, the note, and which message they answer. The server's handling changes as set out under Replies.
- Two new database nodes: `reply_results/` for receipts and `held_replies/` for thoughts held for a session.
- No new routes or tools.
- An older phone build must keep working with the new push, and the new build with an older server: a missing field falls back to today's behaviour.

## Stages

1. **Messages, questions, permission requests and replies,** with the server's delivery changes. Useful on its own, on the phone and watch as well.
2. **The audio player** and document replies.
3. **Car test** by John, with fixes from it.
4. **Talking it through.** Designed after the car test, from what the replies are like in practice. Expected to cover how the agent gathers several dictated parts before it answers, and how its answer returns John to the document.

## Testing

- Pure logic in the shared module with unit tests: sections, what is read aloud, the 800 and 300 character rules, where a reply goes, the note's wording, what a permission request says and which replies allow it, the list's limits, title matching.
- Server tests for the push payload, with a byte-limit case in a multi-byte script.
- Emulator: notifications, replies from the shade, the player, all with the app closed and the phone locked.
- Desktop Head Unit with John's phone: the checks the spike ran, repeated on the real app. This needs his OK and his phone each time.
- Dead zone: airplane mode on, two replies to one question, airplane mode off after 12 minutes, and both arrive in order.
- Service stopped, reply, service started after 12 minutes: John is told at 10 minutes, and the reply still arrives.
- John's car: the last word on microphone, buttons and voice.

## Left to the builder

Class layout, the storage format of the list, library versions (the spike used Media3 1.11.2), wording of errors, icons, and how read-ahead is scheduled.

## Calls made by Claude

Shown to John on 2026-12-23 and approved with the design.

1. Messages up to 800 characters are read whole.
2. The list keeps 30 entries for 14 days.
3. The Listen action on the phone.
4. The note that asks agents for short spoken answers.
5. Every reply to a notification goes to one agent, not only replies to documents.
6. The wording and limits under Permission requests.
7. Android's backup is turned off for the whole app. Reinstalling on a new phone then starts from a fresh sign-in, with the conversations still in Firebase.

## As built: stage 1 (2026-12-23)

What differs from the design above, or was learned. The mechanics are in `CLAUDE.md`, "Replies from notifications".

- **An agent is there only if it checks in.** The roster says "idle" for minutes after a crash or a reboot, so a reply waits up to 35 seconds for the session's next inbox poll, and is held when none comes.
- **A relaunched agent counts as the one he answered,** also when joining gave it a number ("Claude Win 2"), if it came after the first one's last sign of life and is the only one.
- **What he adds to his own permission answer** is not passed on, and he is told that he had already answered.
- **"Okay" from a notification allows nothing** (see Permission requests).
- **Everything is announced in the car** through a high-importance channel used only there. Android Auto merely counts anything lower.
- **The notice about an unconfirmed reply** comes 10 minutes after it was spoken, or up to about 17 while the phone dozes.
- **Checked** on the emulator, and in the Desktop Head Unit with John's phone. The car's voice itself, a watch, and a real car were not.

## As built: stage 2 (2026-12-23)

What differs from the design above, or was learned. The mechanics are in `CLAUDE.md`, "Listening to documents".

- **Checked in the car simulator with John's phone:** the list, playing, next and previous by section, pause. His phone makes 1,227 characters in 2.6 seconds. **On the emulator only:** the notifications, since Do Not Disturb hid them from the car that evening. Open: whether the "You are listening to" message shows in the car from a silent channel, and whether questions come back when Android Auto opens the player.
- **What stands before the first heading** is shown under the document's name, but the name is not spoken: a long message is called by its own opening words.
- **A document picked before its text has arrived** says so, and starts by itself if the text comes within 20 seconds. Later it only stands ready.
- **Play with nothing loaded** goes on with what he last listened to.
- **The check of open questions** may take up to 15 seconds: 10 to reach the server, since a cold app needed more than 3 once, and 5 to be sure that a question is gone.
- **A document without headings** is moved through by its parts, since it has no sections to go to.
- **A document that could not be downloaded** is tried again when he picks it.
- **The message to answer** stays when the car marks it as read, and comes with the next track if the car is connected while a document already plays.
- **Only Android Auto, Google's assistants, the system and what it trusts** may open the player, since its lists show what agents wrote.
- **Not handled:** a block of settings at the top of a markdown file (front matter) is read out as a heading.
