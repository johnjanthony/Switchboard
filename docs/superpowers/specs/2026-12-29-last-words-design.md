# What each session last said (T-333)

Approved by John on 2026-12-29, from his phone: every session, customer work included, at the desk too. He added the button for the pull requests.

## Why

The phone shows a session's name, state and model, never what it last said. One that stopped at the desk can only be read at its terminal, and answered only there. Away mode has it since T-331; this is the desk half.

## What he sees

- **Phone, Sessions board:** a line under each session with the end of what it last said, usually where the question is. A tap on the line opens the session's details, whether or not it has a conversation: the full text with its time, and a reply box. A tap on the rest of the row works as before.
- **Phone, conversation list:** two buttons in the top bar, Sessions and Pull requests, each with its count of what waits. The menu keeps both entries.
- **Operator:** the same line under each session row. A click opens the full text and a reply box in place.
- No push, not even for the answer to such a reply: it takes the old text's place. Away mode stays what sends pushes.

## How it works

- **The mod** posts the closing text of each main-loop turn, or why the turn died, to `POST /sessions/{sid}/last_words`. At once, and again with each answered inbox poll until the server takes it; a newer text replaces one still waiting. Nothing is sent for a turn that was stopped, that handed off, or whose text is empty or "nothing new", and a `claude -p` run sends nothing.
- **The server** keeps the latest only, by the time it was said: the text (the last 10,000 characters) in `session_last/<sid>`, a node of its own, since every client loads all of `sessions/`; the line (up to 140 characters, plain text) and the time on the session record. Both go with the record, 72 hours after the session ends. The report is no event of the session: it must not move `last_event_at`, which would mark a session John has already looked at.
- **A reply** goes to that one session, by the path of the notification replies: kept on the phone until its receipt is there, delivered into the running session, or held until it is resumed. The server accepts one for a session that has no conversation.

## Approaches

- **Store the latest text at each turn's end** (John's pick).
- **Fetch it when he taps:** more private, but no line on the board and nothing from an ended session.
- **Claude Code's own recap:** 85 for 954 turns in a week, in a format it does not document.
- **`/sessions/{sid}/notify`:** makes a conversation and a push for each session.

Limits: the week's closing texts had a median of 234 characters and a 99th percentile of 4,915; one of 954 was over 10,000. Firebase downloads were 3 to 85 MB a day in the 30 days before, of 360 free, and the line adds at most some 15%.

## As built (2026-12-29)

- **The line** is the last line of the text that reads as words: no table, no code block, no markdown signs. Too long, it loses its start. A text that is all table or code shows "(a table or code)", and a turn that died "Stopped: " with the reason.
- **Both clients open the text at its end,** and the phone holds it there while a table is still laying out.
- **The reply box says when the session gets it:** at once, during its turn, once its terminal dialog is settled, or when it is resumed. Operator shows the receipt; the phone tells only of a reply that did not arrive.
- **Checked live** on the rig (`C:/Work/Claude-Scratch/T-333-last-words/words.py`) with real sessions: a text with a table and a question, a reply to a session without a conversation and the answer that took the text's place, no push and no conversation, a service that was down when the turn ended, a reply held for a session that had quit, and a turn that died on a refused connection.
- **One write at a time for a session.** The review found that a write to Firebase that stalled across two turns could put the old text over the new one, since the mod sends its report again while the first write is still under way.
- **On the live service** a reply typed on the emulator reached a scripted session without a conversation, and its next words took the old ones' place on the open screen.
