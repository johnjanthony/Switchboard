# The phone's three tabs (T-352)

Approved by John on 2026-12-30, at his desk.

## Why

The conversation list, the Sessions board and the pull requests are peers, but the app treats the last two as pages under the first: each is opened by a button of the list's top bar and left by a back arrow, so going from the board to the pull requests takes two steps, and only the list shows the pills and the quota bars.

## Goals

- One header on all three, the conversation list's: the menu, the pills and the quota bars.
- One tap from any of the three to any other.
- Back leaves the app from each of the three.

Not goals:

- Removing Convene and Combine from the server, Operator and the skill. That is T-353 and T-340, in one later server deploy. The server keeps both listeners until then, and Operator keeps both controls.
- A swipe between the tabs. The conversation rows already take a swipe each way, to hide and to end.
- Remembering the tab over a cold start. The app opens on Chats.

Must not happen: a tab that loses its scroll position or its open sections when John looks at another one and comes back.

## Approaches

1. **One home page that holds the header and the selected tab, with the three lists as its body.** Picked. Back exits from every tab with no handling of its own, since the home page is the start of the back stack. The header stays still while the list under it changes.
2. **Three pages that each draw a shared header.** Every switch would be a page change that redraws the header, and back would need a rule per page to keep the tabs from stacking.
3. **A pager.** Ruled out by the swipes the conversation rows already use.

## Design

### The header

```
[⋮] [Chats 2] [Sessions 1] [PRs 3]        [SWITCHBOARD] [AWAY]
▓▓▓▓▓▓░░░░ 5h              ▓▓▓▓▓▓▓▓░░ 7d
```

- **The tabs** are icons with a count, where the Sessions and pull request buttons are today. The selected one is drawn in the theme's brass with a line under it; the others in the muted colour. A tap on the selected tab does nothing.
- **The counts:** Sessions and pull requests as today (`sessionBadgeCount`, `prInbox.waiting`). Chats is new: the number of conversations in the list, hidden ones not, whose own count (`displayCount`, the larger of unread messages and open questions) is above zero.
- **The pills** (stale, Claude's status, AWAY) and **the quota bars** are the list's own, unchanged. A tap on the bars opens Usage.
- **The menu:** Check status, Stop status watch (while one runs), then under the divider Spawn new session and Usage. Sessions and Pull requests leave it.
- The `+` button goes. The button on an empty conversation list stays.

### The three bodies

- **Chats:** the list as it is, without "Combine into…" in a row's menu.
- **Sessions:** the board without its own bar, and without Convene: no "Convene into…" in a row's menu, no selection mode, no target sheet. Details and Resume stay in the menu.
- **PRs:** the three lists without their own bar, so without the back arrow and the Usage link. Pull to refresh stays.

Each tab keeps its scroll position and its open sections (Recently ended, the bot's list, the rows behind Show) while another is shown, and when a page opened from it is closed.

### Navigation

- The home page is the start of the back stack, so system back leaves the app from any tab.
- A conversation, a round, Usage, Admin and the document viewer open over it as today, with their own bars and back arrows, and return to the tab they were opened from.
- A pull request notification selects the PRs tab and opens its round over it. A conversation notification opens the conversation, and leaves the tab under it as it was.

### What is deleted on the phone

- `ui/ConveneTargetSheet.kt` and `ui/CombineDialog.kt`.
- `conveneSessions` and `combineConversations` in `MainViewModel.kt`, with what only they use.
- `isSessionSelectable` and `prMenuLabel`, with their tests.
- The selection parts of `SessionsBoardScreen.kt` and `RegistrySessionRow.kt`.

## Calls made in the writing

- The Admin row never adds to the Chats number: the phone builds it without a count, and nothing records which notices John has read.
- A tab restored after Android has killed the app in the background may be the one John left; only a cold start is held to Chats.
- The route keeps its name, `list`.
- The stale clock, which wakes the screen when the server's heartbeat goes stale, moves from the conversation list to the home page, so the pills and bars go grey on every tab.

## Checks

- A unit test for the Chats count.
- The phone's unit tests and both builds.
- On the emulator, never John's phone: each tab and its count, the menu, a switch away and back with a scrolled list and an open section, back from each tab, a conversation opened from the board and closed, and a pull request notification's target. Then the instrumented tests.

## Docs

`CLAUDE.md` (List-based UI), `docs/phone.md`, `docs/layout.md`, and the as-built into `docs/switchboard-design-spec-comprehensive.md`.
