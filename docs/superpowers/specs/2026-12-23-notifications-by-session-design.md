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
- **Swiping it away** clears all of it, on the phone and in the car, an open question included, and clears the conversation's unread mark in the app when nothing else of that conversation is showing. The question stays in the app.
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

## Open until the car

**Built** 2026-12-23, reviewed, and checked on the emulator. Do Not Disturb hid all notifications from the car simulator on the evening this was built. To check there: that all messages are read, how long the car reads, that a reply takes the last, that a swipe clears both screens, and whether playing one still hides the others.
