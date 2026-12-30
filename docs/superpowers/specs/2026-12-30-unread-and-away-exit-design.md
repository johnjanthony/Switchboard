# The unread count follows away mode, and leaving it closes every question (T-355)

Approved by John on 2026-12-30, at his desk.

## Why

The phone's Chats tab counts conversations with unread messages or an open question (T-352). On John's data it read "9+": ten conversations carried unread marks one to two weeks old. The server raises a conversation's unread count for every message that is not John's, at the desk too, and only the phone ever clears it, when a conversation is opened or its notification swiped. He reads at his terminal, so the marks stay.

Over the 14 days to 2026-12-30, 95 messages raised a mark at the desk: 59 system notes, 28 notices, 4 documents and 4 parting words. In away mode 425 did. Away mode went off 34 times.

He also expects a question to be over once he is back, and "Skip" in the exit dialog leaves every one open: the asking agent stays blocked until an answer from the phone, Esc at its terminal, or the 24 hour timeout.

## Goals

- When away mode goes off, every conversation's unread count is 0.
- At the desk the count rises only for a message that also buzzes the phone.
- When away mode goes off, no question stays open, whichever button or tool turned it off.

Not goals:

- Clearing the notifications in the phone's shade. They are not tied to the count; that needs a push of a new kind and a change in the app.
- Changing what the phone counts or shows. It reads both counts live.

Must not happen: a sweep, or a closed question, when the exit was cancelled and away mode stayed on.

## Approaches

1. **The sweep at the two places an exit commits** (the phone's and Operator's command, and the `set_away_mode` tool). Picked.
2. **An observer of the away flag** (`Registry.add_away_observer`). The command path turns the flag off before it knows whether the exit commits and turns it back on when it does not, with awaits in between on two of the refused paths, so an observer would sweep for an exit that never happened.
3. **A sweep on the phone.** Operator and the tool would then not sweep.

## Design

### The sweep

`FirebaseBackend.clear_unread_counts()` sets `conversations/<id>/unread_count` to 0 for every conversation, in one update, as `reset_all_pending_responses` does for the other count. It runs after an exit has committed and the flag is persisted, in the background, and a failure is logged as a surface error and stops nothing. One helper holds the call, so that the two exits cannot drift apart.

A message written in the same instant may land on either side of the sweep. Both orders are right enough: it is marked, or it is not.

### What raises the count

In `write_conversation_message` the count rises for a message that is not `human` when away mode is on, or when its type is one the at-desk gate lets through to the phone (`question`, `notify`, `document`). The same condition already decides the push, and it is computed once for both. A message whose push was only held back by the rate limit still counts, as today. With no away-mode provider set, every message that is not `human` counts, as today.

### Leaving away mode closes every question

The decision `skip` now does what the tool's exit does: every open question is resolved with "John is back at his desk; your question was not answered remotely. Re-ask in the terminal.", a parked one through the parked path, and the reply is written under its question. The text lives in one constant, used by the tool and by `skip`. The wire value stays `skip`, so a phone or an Operator page from before this change does the new thing under its old label.

The buttons say what they do: "Close them" on the phone, "Close them (re-ask at the desk)" in Operator. "Send to all" and "Cancel" are unchanged, as is a missing decision with questions open, which is refused.

The open-question count needs no clearing of its own: it follows the questions.

## Checks

- Unit tests: the count's rule at the desk and away, by type; the sweep's one update; the sweep after each kind of committed exit and none after a refused one; `skip` resolving a live, a parked and a held question.
- The whole suite and the boot test.
- After the deploy, at the desk: an agent message in a throwaway conversation raises no count. The sweep is confirmed from the log and the database at John's next return from away mode; nobody flips his flag for it.

## Docs

`docs/switchboard-design-spec-comprehensive.md` (the at-desk gate, the unread count, the exit decisions), and the as-built here.

## As built (2026-12-30)

- **Commits:** `876340d` (the three changes and the two labels), `54452f6` (two comments), and the docs commit after them. Deployed the same day.
- **As designed.** `skip` and `send_default` choose a text and share one drain. The count's condition is computed once for the bump and the push. The sweep runs in the background after the persist, from one helper, and not at all when the persist failed.
- **Checked:** 2,191 Python and mod tests, Operator's 246, the phone's build. One fresh reviewer, who also drove the four refused exits through the real dispatcher with a question open: away mode stayed on, the question stayed, nothing was swept. At the desk on the live service, one agent message in a throwaway conversation took its unread count from 0 to 1 before the deploy and left it at 0 after.
- **Not yet seen live:** the sweep and the new `skip`, which need a real exit from away mode. After the next one: `away_mode_exit_global ... committed=True` in the log with no `unread_sweep_failed` after it, and every `conversations/*/unread_count` at 0. The two labels were not looked at on a screen; the phone's is in the release build `1.0-0a24b32`, installed that day.
- **Left as they are,** both narrow:
  - A question closed while its own write is still in flight keeps a card that looks open, and its notification is not dismissed. The tool's exit already did this; under `skip` it is new. It needs an exit within the length of one question write.
  - A conversation that the retention sweep deletes between the unread sweep's read and its write comes back as a row holding only a count, which nothing removes.
- **A side effect to know:** a full smoke run ends its away-mode round trip with the tool's exit, so it clears the unread counts too.
- **Added after it, at John's word:** Operator's exit dialog opens with the tool's text as its default reply, where it was blank (`4393bff`). A test holds the page's text and the server's in step, since the page cannot import it. The phone's default is its own sentence, unchanged.
