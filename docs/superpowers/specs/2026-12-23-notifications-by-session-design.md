# One notification per session (design)

**Date:** 2026-12-23
**Status:** approved by John 2026-12-23, in chat. It replaces "One notification per message" in `2026-12-23-android-auto-design.md`.
**Backlog:** T-013.

## Intent

After a drive with stage 1, John wants to pick a session, hear everything it has sent that he has not heard, and answer once. He also wants to clear it with one swipe. Until now every message was a notification of its own.

## What he gets

- **One notification per agent and conversation.** Two agents in one conversation have one each. A session he hands off keeps its notification, since it keeps its name.
- **Playing it** reads the messages he has not heard, oldest first. What arrives later starts fresh and does not repeat what he heard.
- **His reply** goes to the last message that was showing when he answered, even if another arrives while he speaks. If that is an update and an earlier question is still open, the agent gets his words. A question it is waiting on closes, as for a message typed in the app; one it asked in the background stays open, and stays in the notification.
- **A question that ends** takes only itself out of the notification.
- **Swiping it away on the phone** clears all of it, an open question included, and clears the conversation's unread mark in the app when nothing else of that conversation is showing. The question stays in the app.
- **Opening the conversation in the app** clears its notifications, so that the car does not read out what he has already read.

## Kept apart

- **Permission requests:** a "yes" must only ever count for the one he heard.
- **"You are listening to ..."** and Switchboard's own notices about a reply: their answer belongs to a document, or to the earlier message.

## Limits

- **In the car at most 1,800 characters are read in one go** (Android Auto was seen to stop, without a word, near 3,000). The newest messages are read; the notification begins "3 earlier messages are in the app", and says if a question is among them. A group from before the drive is cut the same way when the car connects.
- **On the phone** the newest 25 messages show, Android's own limit.
- An open question he has heard stays in the notification on the phone, its only sign there, but is not read again with the next message.

## Approaches

- **One notification per session with all its messages. Chosen.** One playback, one reply, one swipe.
- **Separate notifications, bundled by Android.** One swipe on the phone, but still one playback and one reply per message.

## Left to the builder

How the waiting messages are stored, wording, and what happens to a notification when its last message goes.

## In the car simulator (2026-12-23, John's phone)

- **One entry per session,** with the number of unheard messages. All of them are read, oldest first: 1,650 characters in three messages took 111 seconds, so the limit of 1,800 holds.
- **A spoken reply** answers the last message and clears the group.
- **Messages from before the drive** are in the car's list when it connects, cut to the car's limit without being announced. Questions still open are announced.
- **"You are listening to ..."** shows from its silent channel, and took two answers that named the two sections.
- **Android Auto keeps a list of its own.** An entry stays there after it was played, answered, or taken down by the app, and "Clear all" in the car empties only the car's list: the phone keeps its notifications and gets no word of it. So a clearing in the car cannot reach the phone. This also fits what John saw on his first drive, when the others were gone from the car and still on the phone; what emptied the list then is not known.
- **Found and fixed:** the car announced a message again when its group was only rebuilt, and open questions did not come back, since Android Auto opens the player before it says that a car is connected.

**Still open:** whether a swipe on the phone takes the entry out of the car's list. An entry the app itself takes down stays there.
