# Flows

A flow is the workflow of one kind of job (`bug`, `release`) in one project. The agent still writes the steps of each run; the flow is where it starts from, and where it leaves what it learned. Part of the contract, next to `SPEC.md`. Code: `src/flows.mjs` (pure), `src/server.mjs`, `src/store.mjs`.

```
Flow     id project kind versions[]             last version = current
Version  n steps[{id,title,deps,gate,accept,proof}] why run|null at by (agent, owner)
run.flow id project base|null saved|null verdict|null why|null      null: a run from before flows
```

- **Project**: the git common dir without `/.git`, so worktrees and subfolders share flows (`projectOf`); outside git the real path.
- **Kind**: compared by `flowKey` (letters and digits, lower case). Flow id: hash of project and key. File: `flows/<id>.json`, at most `FLOW_VERSIONS_MAX` versions.
- **accept** ("done when"): what must be true to close the step. Optional. Shown by `wf start`, `wf brief` and the page. Left out for a step id that already had one: kept; `null`: removed.

## Use: `wf new`

`flow` in the input is the version number the agent has read. Checked before anything else:

| Case | Reply |
|---|---|
| The kind has a flow, `flow` is not its current number | `E_FLOW`, with the flow as input of `wf new`, ready to adapt |
| The project has flows, none of this kind | `E_FLOW_KIND`, with the kinds. A new kind needs `"flow": "new"` |
| No flow at all | go on; a number: `E_NO_FLOW` |

The agent may add, drop and rename steps, and keeps the ids, since deviations are found by id. A gate of the flow must be there (`E_FLOW_GATE`) and stays a gate; not needed this time: `wf skip`, which asks the owner. `wf flow [kind]` lists or shows; SessionStart names the flows of the project.

## Learn: `wf finish`

A run with `run.flow` closes only with a verdict, else `E_FLOW_END`: the deviations (steps added or dropped, fails, retries, skips, what the owner said, stale approvals; at most 20 lines) and the ways to go on.

| Verdict | Call | When |
|---|---|---|
| `keep` | `wf finish <run> --keep` | default; the kind must have a flow by now (`E_NO_FLOW`), also when a parallel run made it |
| `saved` | `wf flow save <run> -f <file>`, then `wf finish <run>` | first run of a kind, or a lesson that holds for every later job |
| `none` | `wf finish <run> --no-flow "reason"` | a job that will not come back |

`wf flow save` takes `{why, steps, base?}`:
- Every step of the run is closed (`E_UNFINISHED`). A finished run works too, also one from before flows; a cancelled one does not.
- The current version must be the one the run started from, or `base` (`E_FLOW_BASE`, with the current flow). So two runs never overwrite each other.
- The same run saving again replaces its own version. The flow is written before the run, so after a crash the same call completes the job.
- Gates of the version before cannot be dropped (`E_FLOW_GATE`). Titles and accepts must not hold facts of one job: version, commit, issue number, `file:line`, test counts (`FLOW_DETAIL_RE`, `E_FLOW_DETAIL`). No change: `E_FLOW_SAME`. `why` is required from v2 on.

## Owner

The page has a project menu and a `Flow` tab: every flow of every project, its steps, versions, runs and numbers, also when no run is open. Saving asks nothing. A run shows `Flow release v3 → v4` and the reason; a click shows the steps, what changed per version, and `Go back to v3`. That adds a version with the old steps whose `why` names what was dropped, so the next agent does not add it again. Only the owner can remove a gate this way.

| Route | |
|---|---|
| GET `/api/flows?cwd=` | `{now, flows}` of the project of that folder; all without `cwd` |
| GET `/api/flows/:id` | the flow |
| GET `/api/flows/:id/stats` | `{used, steps: [{id, n, workMs, waitMs, redo, refused, skipped}], runs}` |
| POST `/api/flows/:id/revert` | `{id, to}`, needs `Origin` like an answer (`E_OWNER`); unknown or current version: `E_NO_VERSION` |

**Stats** (`flowStats`) come from the runs that started from the flow (`base` set) and were not cancelled; the run that made it had its own step ids. Per step of the current version: median time from `start` to `done` without the time a question waited for the owner, median time gates and questions waited, and in how many runs it was done again, refused or skipped. One step is called the slowest from `STATS_MIN` runs on.

Limit: lazyflow does not check that `accept` is true. The agent says so in the evidence, the owner sees both.
