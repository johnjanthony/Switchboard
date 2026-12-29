# The test rig in the repo, and a test that boots the server (T-336)

Approved by John on 2026-12-29, from his phone.

## Why

The rig runs the real server and the real mod with a real Claude Code session, over a stand-in for Firebase. Most of the real defects since 2026-12-26 were found with it. It lay in several scratch folders, in no version control, with absolute paths and a Python environment that belongs to another probe. And `_run` in `server/main.py`, where every route, loop and listener is wired, was run by no test at all.

## Goals

- Any session can run the rig from a clone, with one command.
- Every pytest run starts the real server once and notices a route, a tool, a loop or a listener that is not wired.
- The rig can never open a terminal tab, use the network or reach John's phone.

Not goals: replacing the live smoke run after a deploy, since the stand-in is a second model of Firebase and can drift from the real one; running the session cases on every commit, since they cost usage.

## Approaches

- **All cases that report PASS or FAIL, and the boot test** (John's pick).
- **Four or five cases, as the ticket had it:** less code, but the others stay in scratch and go stale.
- **The boot test alone:** cheapest, but the rig stays unversioned.

## Design

### `scripts/rig/`

| File | What it is |
|---|---|
| `fakedb.py` | the stand-in for `firebase_admin.db`: a tree in memory, kept in one JSON file |
| `rigserver.py` | the real `server.main` over it, with a second port that reads and writes the tree, which is how a test plays the phone |
| `guard.py` | keeps that server to itself |
| `rig.py` | starts and stops a rig server and a session, and reads what became of them |
| `driver.py` | an interactive session in a pseudo console, its screen in a file |
| `fake_api.py` | a stand-in for the Messages API, for a turn that has to fail |
| `relay/` | a second plugin whose own code calls a tool, for the `relay` case (added 2026-12-29) |
| `cases.py` | the 20 cases, and the command that runs one, some or all of them |

- Each run picks free ports and has a folder of its own under the temp folder, so its sessions load no `CLAUDE.md` of a workspace.
- **The guard** is a Python audit hook in the server's process, and a check in asyncio's own connect on Windows, which no audit event tells of. It refuses every new process and every connection that leaves this machine, and writes down what it refused. The launcher of terminal tabs and the push function are replaced by ones that only write down what they were asked.
- **The stand-in refuses what the real client refuses:** writing None, an empty update, a path with an illegal character. A test runs the same calls against both.
- **A stop goes the service's way.** Ctrl+Break ended the old rig with exit code 3, past everything `_run` does on its way out. The rig hands it on as the Ctrl+C that NSSM sends.

### `tests/test_boot.py`

One server for the file, on the stand-in:

- `/healthz` is healthy, with every listener live and every loop without a crash.
- Every route answers. The list is held against the `add_route` calls in `server/main.py`, so a new route without a line here fails.
- The MCP tools over a real connection: the list, a notice, and a question answered from the phone.
- Each kind of phone command has its effect.
- The guard refuses a network call, and a phone spawn stops at the launcher.
- After a stop, with exit code 0, and a start on the same data, away mode is on and an open question can still be answered.

### Around it

- `pywinpty` (Windows only) and `pyte` join the `dev` extra and `constraints.txt`.
- `scripts/test-all.sh` runs the whole pytest suite in parallel parts.
- The originals in `C:\Work\Claude-Scratch` stay.

## Order

1. `fakedb.py` with its test, `rigserver.py`, `rig.py`, then the boot test.
2. The driver and the cases, run live.
3. `test-all.sh`, the docs, then one review by a fresh reviewer.

## As built

Built on 2026-12-29, with one review by a fresh reviewer. What came out differently, or was found on the way:

- **The review's ten findings** were confirmed by running them, and all are fixed. The worst: a failing boot test could leave pytest waiting for ever, and `restart-service.ps1` runs pytest while the service is stopped. Everything the test waits for now has a limit or ends with the server.
- **It tried 161 breaks of the wiring,** one at a time, and the boot test missed 56, some of them harmless. The ones that matter have a check now: a handoff taken over, the result of a press, held replies and their restart, approvals when away mode goes off and when the service stops. Not covered: the later rounds of the sweeps, which take minutes, and the token gate, since a caller on this machine needs no token.
- **A rig server ends with whoever started it,** through a pipe on its standard input. A killed run used to leave it behind.
- **The old rig lost a write now and then:** on Windows a virus scanner can hold `db.json` for a moment while it is replaced. The stand-in tries again.
- **Cases must be able to fail.** Three of them were run against the mod from before the change they test, and failed at the right place. `RIG_PLUGIN` and `RIG_REPO` refuse a folder that holds no mod or no server; before, such a run quietly compared a tree with itself.
- **Cost, measured:** 1.7 million weighted tokens and about four minutes for all 19 cases. The boot test takes 20 s alone, five of them at its stop, which waits for the timer of a handoff; the whole suite takes about 40 s in parallel parts.
