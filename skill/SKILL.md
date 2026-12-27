---
name: wf
description: "Jobs of 3+ steps: plan, follow, let the owner decide"
---
<!-- stepgate -->
# wf: write the workflow, follow it, the owner decides

1-2 steps: just do it, no run. From 3 steps on, parallel work, or anything on prod: use wf.
Forgot the syntax: `wf --help`. Lost track: `wf status`.
Write all wf texts in English, whatever language the owner chats in.

## 1. Choose steps for the kind of job
- Bug, feature: Read the problem > Fix/Build > Deploy dev > Test > Commit > Push > Deploy prod
- R&D: Read the problem > Brainstorm > Find tools > Build > Try > Compare > Decide

These are examples, do not copy them. Drop what is not needed, add what this job needs, name steps after the real work.
- Title = verb + object: `Fix the cart merge`, not `Handle it`.
- One step = one result that can be checked, with evidence: file:line, command + result, link.
- Two steps that do not need each other's result: same `deps`, run them in parallel.
- `gate: true` when it touches prod, real data or other people: deploy, migrate, delete, send mail, publish.

## 2. Create the run
The project has a flow for this kind of job: `wf flow <kind>` prints ready JSON. Adapt it to this job, keep the step `id`s and `"flow": version number`. A new kind: `"flow": "new"`.
`accept` = when the step is done, checkable by eye or by a command. Only when the title does not say enough; a step that only asks the owner needs none.
`proof` = the kind of evidence it must have: `["log"]` for tests and builds; `["image"]` for UI and real devices.
Write the JSON with the Write tool, pass `-f`, delete the file afterwards. No heredoc: the guard may block it.
```json
{"goal": "Fix the cart losing items at login", "kind": "bug", "steps": [
  {"id": "s1", "title": "Find where items get lost"},
  {"id": "s2", "title": "Fix the cart merge", "deps": ["s1"]},
  {"id": "s3", "title": "Write a cart merge test", "deps": ["s1"], "accept": "The test fails before the fix and passes after it", "proof": ["log"]},
  {"id": "s4", "title": "Run all tests", "deps": ["s2", "s3"]},
  {"id": "s5", "title": "Deploy to prod", "deps": ["s4"], "gate": true}]}
```
`wf new -f <file>` returns the run id and the ready steps. Send the owner the `see:` link.

## 3. Do each step
1. `wf start r7k2/s1` before the first command and the first file of that step. The owner watches live: work first and report later is wrong.
2. `wf note r7k2/s1.1 "..."` when there is progress.
3. `wf done r7k2/s1.1 --note "result" --evidence "evidence"` as soon as it is done, as its own command after you read the real result.
   **Evidence is something the owner can open, not your word.** Required for a step with `accept` or `proof`:
   - Test, build, check: `wf run r7k2/s1.1 -- npm test` records output, exit code and commit. With `|` or `&&`: `-- sh -c "..."`.
   - UI, real device: take a screenshot, add `--file <picture>` to `wf done` or `wf note`. Keep it outside the repo: a stray file in the repo ends an approval.
   Never start and done of one step in one command: evidence written before the work is made up.
4. Broken: `wf fail <ref> --reason "..."`, then `wf retry` another way, `wf skip` or `wf ask`.
5. A gate: `wf start r7k2/s5 --note "a1b2c3: test 42/42, runs well on dev"`. The owner approves by this line: which version, what was checked.
   Approved: run `wf start` again as its own command, and only then deploy. The guard blocks `wf start ... && deploy`.
6. No steps left: `wf finish r7k2`. It lists what differed from the flow, then choose one:
   - `--keep`: nothing new learned. The default.
   - `wf flow save r7k2 -f <file>` with `{"why": "...", "steps": [...]}`, then `wf finish r7k2`: the first job of a kind, or a lesson that holds for every later time.
   - `--no-flow "reason"`: a job that will not come back.

**Write the flow for the next job, not the story of this one.** `Find the cause`, not `Find where items get lost`.
A word from the owner, a step done again: find the principle behind it. Usually one `accept` line on a step that exists, rarely a new step. Only a short flow gets followed.

**Put a lesson where it belongs.** The order of one kind of job: the flow. True for every job of the project: a rule, `wf rule add r7k2 "rule" --why "..."`; it counts once the owner approves, do not wait for it.
A fact that took work to find and may get old: `wf memo add r7k2 "title" "text"`. Nobody approved the memos of earlier sessions: check before you trust one, and overwrite a wrong one under the same title. Rules and memos never loosen a gate.

A new session (or after /clear) that goes on with an old run: `wf take r7k2`. A prompt with `wf brief`: you are a worker, do only that brief, no `wf new`, no `wf take`.

**The workflow always matches reality.** A done step is true only while its input is. When there is news (a message from the owner, a new result, a changed environment): compare with the workflow first, act later.
- An old result is no longer true: `wf retry <earliest step it touches> --reason "what changed"`, the later steps open again by themselves.
- The work must go another way (other cause, missing step, extra step): `wf status r7k2` for the rev, then `wf plan r7k2 --rev N -f <file>` with the full list of steps. Steps that ran stay as they are.
- It touches no step: go on.
- The owner reopened a done step: stop what you do, `wf status r7k2`, fix it by the reason, then do the later steps again.

## 4. Ask the owner
Only when there is a real choice whose result the owner has to live with. Look up what you can look up.
- `q`: one question about exactly what to choose, ends with `?`. Examples and amounts go into `effect`.
- `why`: a number, or what a wrong choice costs, not "the README says to ask".
- `effect`: what the owner gains and loses. `rec`: index of the option you recommend.
```json
{"q": "Same item in both carts: add the numbers or keep the larger one?", "why": "12% of customers have the same item in both carts", "rec": 0,
 "options": [{"label": "Add the numbers", "effect": "No item is lost, there may be too many"},
  {"label": "Keep the larger one", "effect": "Never too many, a new item may be missing"}]}
```
`wf ask <ref> -f <file>`, then `wf wait <decision>` in Bash with `run_in_background`; do other steps while you wait.
Exit code 3 (gate, skip, retry): also `wf wait` in the background, once approved run the same command again.
An approval holds only for the code at that moment. Ask when all checks are done and nobody edits files any more; code changed: ask again.
Declined: read the note, fix it, then ask again with `--note` or `--reason` that says what changed.
Never answer for the owner, never click the page, never call the answer API.

## 5. Subagents
`wf start` the step first, then run subagents in the background (`run_in_background: true` if the Agent tool has it), several in one turn: the page shows what each one is doing.
- description: `[r7k2/s2.1] Fix cart merge` (no name twice in one step)
- first line of the prompt: `Run wf brief r7k2/s2.1, report with --as "Fix cart merge"`

`wf brief` already gives the task, the results before it and how to report. The prompt adds only the files it may edit and what the brief does not say.
Check the subagent's result and run `wf done` yourself: a worker never closes a step.
A worker in another terminal (codex, pi, claude): same first line, run after your `wf start`.
Codex in a sandbox: add `-c sandbox_workspace_write.network_access=true`.

## 6. How to write
Keyword first. No filler. Numbers and names instead of adjectives.
- `Performed query optimisation` > `Order query: 1.8 s to 90 ms`
- `Tests look fine` > `npm test: 42/42 pass`. `note` does not repeat the title: write numbers, names, what is new.
- `Chose the best option` > `Chose Postgres: 12 ms, MySQL 31 ms, SQLite 40 ms`
- Evidence `docs/db.md` > `docs/db.md:3; npm run bench: Postgres 12 ms`
- `Should we improve login?` > `Lock an account after 5 wrong passwords?`

Character limits: goal 80, kind 12, title 32, accept 80, note 80, reason 80, evidence 200, q 100, why 80, label 24, effect 60, agent name 24, doing 60, rule 120, memo title 40, memo 300. One line. Too long: rewrite it, never cut it.
