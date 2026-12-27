# HANDOFF: lazyflow

Updated: 27 Dec 2026. Read this first, then `docs/SPEC.md` (contract) and `README.md` (use).

## State
The MVP works. An agent writes its workflow with `wf`, code makes it keep the order, the owner watches and decides on http://127.0.0.1:4517.
In real use in the project holysheet (main folder only, not in its worktrees).

## Context
- Called stepgate until 27 Dec 2026. `.stepgate.json`, the skill mark and the Antigravity key of that name still work (`OLD_APP`): without that the guard of an old project would turn off silently. `~/Desktop/stepgate` is a link to this folder for hooks installed before; delete it after `wf install` ran again in every project.
- First priority of the owner: texts extremely short, complete, exact keywords. Code enforces it (`LIMITS`): too long is an error, never cut.
- Language: everything in English, also what agents write (skill, guide and hooks say so). Runs, flows and rules stored before that stay in Vietnamese. `GATE_RE` knows both languages.
- Rules for agents must be general principles, not patches for one case.
- Only the server writes data; one JSON file per run in `~/.lazyflow/runs`.
- `src/contract.mjs` is the only source of constants, limits and error texts. A change of behaviour also changes `docs/SPEC.md` (a test stops it above 250 lines, it is at 250).
- A run belongs to the session that made it; another one takes it with `wf take`. A worker never does.
- Hooks do not report everything: `TaskStop` fires no `SubagentStop`, so the card is closed at `PostToolUse` of `TaskStop`.
- An approval holds only for the code at that moment (`src/gitstate.mjs`): when the code changes, the question or the approval ends by itself (`E_STALE`). Not checked once the step runs, nor outside git.
- Rules and memos (`docs/PROJECT.md`): per project, in `~/.lazyflow/projects`. An agent proposes a rule (`wf rule add`), it counts once the owner approves on the Rules tab. Memos (`wf memo add`) are written by agents and expire when unopened for 14 days. SessionStart, `wf new` and `wf brief` pass them on.
- Flow (`docs/FLOWS.md`): per project and kind of job one saved workflow with versions, in `~/.lazyflow/flows`. `wf new` makes the agent read the current version, `wf finish` asks to keep, improve or save none. Saved without asking; the owner can go back on the page.
- `accept` ("done when") is where a lesson goes on a step that exists, so flows do not grow. A step with `accept` closes only with a real file.
- Evidence (`docs/EVIDENCE.md`): `wf run` records output, exit code, commit; `--file` takes pictures and logs. Files are in `~/.lazyflow/files`. Only pictures are served as pictures, the rest as plain text, because this page has an Approve button. `wf run` is not exempt from the guard.
- Diff next to Approve: `codeFor` (server) works with git before the queue, because hooks wait there. `filesOf` leaves the diff out, so it never counts as evidence.
- The overview is the first page and lives only in `web/app.js` (`homeView`). `laneOf` is the one rule for tiles and columns. A decision card takes `run` as an argument, since this page shows many runs.
- Page (`web/`): runs on the left, decision cards, steps, `Activity`. The CSP forbids inline style and `url(`: icons are SVG in `ICONS`, the progress bar is made of segments. Approve is filled only when no command failed and there is a file.
- `proof` of a step: kinds of evidence it must have (`log`, `image`), kept in the flow like `accept`.
- The owner can reopen a done step (`reopenStep`), also in a closed run or while a later step runs. The reason stays in the `reopen` event until the step is done again. The agent hears it at its next turn, nothing wakes it.
- Flow stats (`flowStats`) count only runs with `base`: the run that made the flow has other step ids.
- The macOS app is a shell around the page, plus the count, notifications, and one reminder after 1 hour (`WF_REMIND_S` to try it). It must be in `~/Applications`: from `/tmp` macOS allows no notifications. WebKit does not draw a covered page, a screenshot of it is empty.
- Guard: a rule `{match, step}` opens only while a gate whose title matches `step` runs; a regex alone opens with any gate. On in holysheet.
- `UserPromptSubmit` reminds the agent to compare the workflow with reality when the owner writes or a background subagent reports.

| Part | File |
|---|---|
| Rules of runs, state | `src/core.mjs`, `src/contract.mjs` |
| Server, storage, CLI | `src/server.mjs`, `src/store.mjs`, `src/client.mjs`, `bin/wf.mjs` |
| Flow | `src/flows.mjs`, `docs/FLOWS.md` |
| Project rules, memos | `src/projects.mjs`, `docs/PROJECT.md` |
| Evidence, diff | `src/recorder.mjs`, `src/secrets.mjs`, `src/evidence.mjs`, `docs/EVIDENCE.md` |
| Page | `web/` |
| macOS app | `mac/main.swift`, `mac/build.sh` (`npm run app`) |
| Hooks, install | `src/hook-client.mjs`, `src/hook-server.mjs`, `src/install.mjs` |
| Antigravity | `src/antigravity.mjs`, `skill/antigravity.md`, `docs/ANTIGRAVITY.md` |
| Teaching agents | `skill/SKILL.md`, `src/guide.mjs` |

## Checked
- `npm test`: 233/233.
- With real Claude, all passed: fix a bug with a prod gate and a server that dies halfway (a), R&D (b), Codex as worker (c), a job that does not mention `wf` (d), a Claude worker in another tab (e), three bugs in a row on one flow, the last from a worktree (f).
- `TaskStop` and `UserPromptSubmit` came after that. Run again: a (with a prod gate); not b-e. `UserPromptSubmit` was tried for real in 2 situations, once each; `TaskStop` has only a unit test.
- After evidence was added, a and f ran again. f passed; a missed one item: two subagents did not overlap, because the step "ask the owner" had `accept` and got `E_PROOF`. The skill has a line about it now, not run again. A real agent used `wf run`; `--file` with a screenshot has only automatic tests.
- Antigravity: run for real with `agy` 1.6.4 in a temporary project: run, subagent, gate declined then approved, flow saved, guard against shortcuts, Stop hook. App and IDE not tried.
- All these runs were with the Vietnamese texts. The English skill, guide and hooks have only automatic tests.
- Not tried: hours of waiting for a decision, `pi`, Safari/Firefox, whether a job of 1-2 steps makes a needless run.
- Known limits:
  - A file proves that something was done, not that it was right: the agent still chooses which command and picture to hand in.
  - It is a process gate, not a security layer.
  - A foreground subagent does not show what it does, unless it calls `wf agent ... doing` itself.
  - On a phone the details cover the decision buttons, press "Close".
  - Hooks and the `wf` command point into this folder: after moving it, make the link again and run `wf install` again.

## Next
1. Run `npm run e2e -- a|b|c|d|e|f` again with the English texts (calls real models, costs money); add a case that stops a subagent with `TaskStop`.
2. See how real agents use rules and memos: only automatic tests so far.
3. Try a job of 1-2 steps and a session that waits for hours.

## Commands
```sh
npm test
wf install --project <project>   # again after a change in skill/ or in the list of hooks
wf stop && wf status             # load new server code, data stays
```
