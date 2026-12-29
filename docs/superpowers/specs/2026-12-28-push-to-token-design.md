# Push to the phone's own token (T-335)

Approved by John on 2026-12-28, from his phone.

## Why

Every push goes to one of two FCM topics, `questions` and `notifications`, with up to 1,000 characters of the message. The topic names, the project id and the API key are in the public repo, and Google keeps topics for public information. Whether an outsider can subscribe was not tested. A send to a topic also succeeds when no phone listens, so the server cannot tell that John is out of reach.

## Goals

- Message text goes only to devices that registered themselves in John's own database.
- The server knows how many phones are registered, and says so when there is none.
- No push is lost and none alerts twice while the change is under way, whichever half is deployed first.

Not a goal: hiding the text from Google, which also holds the database. Must not happen: a phone that goes silent without a sign of it.

## Design

### The record

`push_tokens/<device id>` in RTDB, one per installed app, written by the app:

| Field | Meaning |
|---|---|
| `token` | the FCM registration token; empty once FCM has called it dead |
| `updated_at` | when the app last wrote the record, epoch seconds |
| `build` | the app's version name, `1.0-<commit>`, with `-dirty` when `android/` had uncommitted changes |
| `notifications_allowed` | whether Android lets the app show notifications |
| `is_emulator` | whether the device is an emulator |

The device id is made once per installation, so a new token replaces the old one and a reinstall makes a new record. The database rules cover the node already: only John's account reads or writes.

### The phone

The app writes the record each time it is opened, when he signs in or answers the question about notifications, and when Google hands it a new token. The write is background work that waits for a connection and a signed-in user and tries again until it is through. While the topics are in use the app stays subscribed to them.

### The server

- It follows `push_tokens` and keeps the records in memory.
- All four sends (a message, a question's dismissal, an admin notice, a pull request notice) go through one function, which sends to every registered token.
- A token that FCM reports as unregistered, or as belonging to another project, is emptied out of its record, but only if the record still holds it: the app may have written a new one meanwhile. The Firebase library cannot delete under that condition, and a record without a token is passed over.
- Any other error is logged as today and kept as the last send error. It changes no record.
- **The topics are used only while no real phone is registered.** John's present app keeps getting its pushes until the new one is installed, and from then on nothing goes to a topic. An emulator does not count, or a test on it would silence his phone.
- `/healthz` gets a `push` block: phones and emulators registered, each one's build, last write and whether notifications are allowed, the last send error with its time, and whether the topics are in use. It never carries a token, since the route needs no sign-in. No token is logged.

### Order

1. Deploy the server. Nothing changes for the phone.
2. Check the new app on the emulator.
3. Install it on John's phone, when he is at his desk and says so.
4. About a week later, remove the topics on both sides. From then on "no phone registered" makes the health verdict false, which Operator and Watchtower show. Before that it would be a false alarm, so until then it is only listed.

## Approaches

- **Tokens** (John's pick, and the ticket's): the way Google names for one device, and the only one that tells the server whether anybody receives.
- **Topics with secret names:** less work, but still topics, and still blind.
- **Pushes without text, which the phone then fetches:** slower, and it fails in the car on a weak signal.
- **Both ways for one release, as the ticket had it:** the phone keeps one copy of a message but alerts for each push, so every message would sound twice.

## Left to the builder

How the device id is made, how the commit reaches the build, and how the record is kept in step on the server.

## As built (2026-12-28)

- **The device id is the Firebase installation id.** It is made once per installation and never restored from a backup, so two phones cannot write over each other.
- **The version name carries the commit** (`1.0-ea52193`), so Android's own app page shows it too.
- **The record is written each time the app comes to the front,** not only at the process start, which a push can cause as well.
- **Checked on the emulator, sending to its token only:** all four kinds of push arrived once each, and the dismissal cleared the question. Opened offline without a record, the app registered about 5 s after the connection was back. A token deleted on purpose was reported as unregistered, blanked in a scratch record, and the same message went to the topic; a record that had been given another token meanwhile was left alone.
- **A push judges by what it sent to, not by who is registered when it is done.** The review found that a phone which registered while a push was going out got it neither by token nor by topic. The push now looks again after each round of sends, never sends twice to a device that took it, and uses the topic unless a real phone took it. A dead token is blanked only after that, so the database cannot hold a message up.
- **A read of the records that failed is tried again by the next push,** which goes on with what was known if the database stays away.
- **What is left:** remove the topics, and count "no phone registered" as unhealthy, about a week after John's phone has the new build.
