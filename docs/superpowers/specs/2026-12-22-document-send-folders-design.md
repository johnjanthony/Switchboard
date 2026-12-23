# Which files an agent may send to the phone (design)

**Date:** 2026-12-22
**Status:** approved by John 2026-12-22.
**Backlog:** T-310.

## Goal

`send_document_human` accepts a file from the session's git repo or from a scratch folder, not only from the session's current folder. Agents are told to write throwaway files to scratch folders, and those are what gets refused today.

## The rule

A file may be sent when its real location, with links followed, is inside one of:

1. **The session's repo**: the nearest folder at or above the session's current folder that holds a `.git`. With none, the current folder alone, as today.
2. **A listed scratch folder**, from the new setting `SWITCHBOARD_DOCUMENT_ROOTS`.

| Side | Scratch folders |
|------|-----------------|
| Windows | `C:\Work\Claude-Scratch` and `C:\Users\JohnAnthony\AppData\Local\Temp\claude` |
| WSL | `~/work/Claude-Scratch` and `/tmp/claude-1000` |

Unchanged: the file type list, the refused names (`*token*`, `*secret*`, `.env` and the rest), the 5 MB cap, and the audit log entry for each file sent.

## Why a setting

- The service runs as LocalSystem, so it cannot work out John's temp folder by itself.
- The folder names are specific to this workstation. Without the setting, only the repo part applies.
- All of `Temp\claude` is listed rather than each session's own scratchpad. Claude Code has already changed the layout inside it (`<project>\<session>\scratchpad` became `s\<id>\scratchpad`), and a session that takes over from another needs to send the earlier one's files.

## Changes

- **Server** (`server/gateway/document.py`, `server/config.py`): the rule above for Windows sessions. The setting goes in `.env`, separated by `;`. An entry that is not an absolute path stops the service at startup with a clear error; a folder that does not exist is logged and matches nothing.
- **Mod** (`plugin/hooks/document.ts`, `switchboard.ts`): the same rule for WSL sessions, whose files the server cannot see. The setting is exported in the WSL login environment through chezmoi, beside `SWITCHBOARD_BASE_URL`, separated by `:`.
- **Refusal text**, the same on both sides, so the agent knows the way out: `ERROR: Outside this session's repo and the scratch folders: <path>. Copy the file into one of them and send that.`
- **Docs**: SKILL.md, CLAUDE.md, `.env.example`.

## What it fixes

The audit log since April holds 16 refusals. Five were tests or came from the retired Antigravity CLI. Of the 11 real ones, this allows 9: 6 from scratch folders and 3 from the same repo while the agent worked in a subfolder. The other 2 lay loose in a workspace folder (`C:\Work`, `~/work/rpdm`) and stay refused.

## What it does not cover

- A file in another repo, or in the main checkout when the session runs in a worktree.
- A Windows path passed from a WSL session. `/mnt/c/Work/Claude-Scratch` is not listed for WSL either; adding it later is a change to the setting only.
- **A home folder that is itself a git repo** would become sendable as a whole for a session inside it. Neither John's Windows nor his WSL home folder is one today.
- Any session can send another session's scratch files. The type and name checks still apply.

## Tests and rollout

- Unit tests on both sides, each written first: a file elsewhere in the repo, a scratch file, a worktree's `.git` file, no repo, a link that leads out of an allowed folder, a sibling folder whose name merely starts the same, and the short Windows form (`JOHNAN~1`).
- Live: one send from a scratch folder and one from a repo subfolder, on Windows and on WSL, plus one refusal on each. Each send pings the phone.
- Order: the server first (with a restart, when no question is open), then the mod. WSL gets the mod only after a push, which needs John's yes.
