# Model and Effort controls for a running session (design)

**Date:** 2026-12-22
**Status:** approved by John 2026-12-22 and implemented the same day; the As built section records the differences.
**Backlog:** T-306. Follows T-305 (`2026-12-21-phone-slash-command-autocomplete-design.md`), whose approach C asked for these controls.
**Evidence:** probe mod, driver and logs in `C:\Work\Claude-Scratch\T-306-probe\` (Claude Code 2.1.355, Windows terminal, haiku sessions).

## Goal

From the phone, John changes the model or effort of a session that is already running, including while it waits on a question. Nothing opens a dialog on the desktop, and his saved defaults stay as they are.

## Facts the design rests on (probed 2026-12-22)

- A `turn.step` hook returning `next({ ...e, model, effort })` changes the request being sent. A haiku session at low effort answered its next request from Sonnet 5.6 at high effort; its transcript records `claude-sonnet-5-6`, `high`. No dialog appeared and `settings.json` did not change.
- The engine does not learn of the change: the next step's input, the status line and `$.session.model()` still name the session's own model. `turn.complete`'s `usage.model` names the one that answered.
- `$.command.run('/model sonnet')` stopped at a "Switch model?" confirmation in a session with history, and held every later prompt until Esc. `$.command.run('/effort high')` works, but saves the level as the default for new sessions on that model.
- The declarations say a step's effort can also be set by the turn itself, and its model by an automatic fallback. So a changed step input does not prove that somebody at the desk changed it.
- Haiku 5.5 requests carry an effort level. `server/spawn_catalog.py` still says haiku takes none.
- Every session on the roster that reported a context window reported 1,000,000 tokens (opus, haiku, fable). None had run on sonnet.

## Decisions (John, 2026-12-22)

1. A pick lasts until it is changed or the session ends. A resumed session starts on its own model.
2. A `/model` or `/effort` typed at the desk wins and clears the pick.
3. A switch to a model whose window the conversation does not fit is refused, with the reason on the phone.

## Design

**Phone.** The session detail sheet's Model row and the conversation's info popover get a **Change** button, shown for a session that is not ended or lost and whose mod supports it. It opens a sheet with the spawn dialog's Model and Effort lists plus "Session's own" in each, and a note: "A new model re-reads the whole conversation, which uses more of your plan." Apply writes `session_control_commands/<push>` with `{ session_id, model, effort, issued_at }`; null means the session's own.

```
+--------------------------------------+
| Model and effort                     |
|  Model   ( Session's own ) (Opus)    |
|          [Sonnet] (Haiku) (Fable)    |
|  Effort  ( Session's own ) (low)     |
|          (medium) [high] (xhigh)     |
|  A new model re-reads the whole      |
|  conversation, which uses more of    |
|  your plan.                          |
|                    [Cancel] [Apply]  |
+--------------------------------------+
```

**Server.** A dispatch loop like the other phone command loops, with the same 10-minute freshness gate. It validates the pick against the catalog and runs the size check: the latest window reported by a live or past session of that model family on the roster, against this session's `context_tokens`. With no window known it allows the switch. A refusal goes to the phone as text. An accepted pick is held for the session with an id and returned by every inbox poll as `control` until the mod confirms that id, so a lost response only costs one poll. It is dropped after 10 minutes unconfirmed, with a notice to the phone. The record carries `control_pending` meanwhile, and the phone shows "Switching...".

**Mod.** The pick lives in a `$.state` atom with the session id it belongs to, so it survives a plugin reload and ends at `/clear`. `turn.step` applies it to the main loop only; subagents keep their own model. It takes effect on the next request, mid-turn included. The mod reports the pick, and support for it, through the telemetry route. The model it reports for the chip is the one actually sent, corrected to the full id from `usage.model` when the turn ends.

**The desk wins.** A `command.run` hook clears the pick after a `/effort` with a level, and after a `/model` that changed `$.session.model()`. A change of `$.session.model()` seen at any later step, as from a keyboard picker, clears it too. A clear is reported, so the phone follows.

**A pick that fails.** If the first turn run on a new pick ends in an error, the mod drops the pick and sends John one notice. The session is then usable on its own model.

**Catalog.** Haiku gets the effort levels, for spawns too, once `--effort` on haiku is confirmed live.

## As built

- **Any `/model` or `/effort` run at the desk clears the pick, cancelled or not.** `command.run` resolves with nothing that tells a cancelled picker from a completed one.
- **An automatic fallback is left alone.** When the engine names another model for a request while the session's own is unchanged, that request goes out as the engine made it, and the pick returns with the next normal one.
- The size check uses only sessions that are not on a pick, since the engine reports the window of the session's own model.
- An unconfirmed pick survives a server restart and a plugin reload, not a new process. A cleared pick is reported at each poll until the server answers.
- Haiku honors `--effort` (`max` and `medium` checked with `claude -p`), so the catalog gives it all five levels.
- **Known limit:** an effort changed in the Alt+P picker without changing the model raises no event, so the pick stays.
- **Live, 2026-12-22:** from the emulator, a haiku session blocked on a slow tool was switched to sonnet at high effort; the same turn went on as `claude-sonnet-5-6`, `high`, and `settings.json` did not change.

## Approaches considered

- **Change each request (picked).** No dialog, nothing saved, works mid-turn. The terminal's status line keeps showing the old model.
- **Run `/model` and `/effort`.** The status line would be right, but `/model` blocks on its confirmation and `/effort` changes the saved default.
- **Restart the session with `claude --resume --model`.** Everything would be right, but it cuts off the running turn and the open question.

## Not in scope

Operator, a pick that survives a resume, fast mode, and changing a subagent's model.

## Checks

- Unit tests for validation, the size check, redelivery and expiry (server); applying, clearing, reload, `/clear` and the failure drop (mod); the picker's rules (phone).
- Live: a haiku session switched mid-turn and while a backgrounded question is open, with `settings.json` compared before and after; `/effort` and `/model` typed at the desk clearing the pick; an effort change made without a command (a keyboard shortcut or `/config`), which this design may miss; the emulator for the sheet.
