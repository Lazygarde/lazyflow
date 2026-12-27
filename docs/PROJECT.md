# Rules and memos

What a project knows across jobs. Part of the contract, next to `SPEC.md`. Code: `src/projects.mjs` (pure), `src/server.mjs`, `src/store.mjs`. File: `projects/<id>.json`, id = hash of the project path (`FLOWS.md`, Project).

```
Project   id project next rules[] proposals[] memos[]          last version of rules = current
Version   n rules[{id,text}] why run|null at by (agent, owner)  at most FLOW_VERSIONS_MAX
Proposal  id action (add, change, drop) rule|null text|null was|null why run at status (open, accepted, refused) note closedAt
Memo      id title text run at readAt|null reads
```

| | Flow | Rule | Memo |
|---|---|---|---|
| Holds | the order of one kind of job | what is true for every job | a fact that cost time to find and may get old |
| Written by | agent | agent proposes, owner approves | agent |
| Ends | never | owner | nobody opened it for `MEMO_DAYS` |

Neither can loosen a gate or the guard: both are checked by code that never reads them.

## Rules

- `wf rule` lists rules, open proposals and the last refused ones. `wf rule add <run> "T" --why T`, `change <run> <id> "T" --why T`, `drop <run> <id> --why T`: a proposal, with the run where it was learned. The project is the one of the run.
- A proposal changes nothing, blocks nothing and sends no notification. The owner approves or refuses on the page; to refuse needs a reason. The same open proposal again is the same one; a refused one: `E_RULE_REFUSED` with the reason.
- At most `RULES_MAX` rules (`E_RULE_FULL`) and `PROPOSALS_OPEN_MAX` open proposals (`E_RULE_WAIT`): a long list is not followed. Same text as a rule: `E_RULE_SAME`. Facts of one job: `E_FLOW_DETAIL`. Unknown: `E_NO_RULE`, `E_NO_PROPOSAL`.
- The owner also adds, changes, drops and goes back to an older version (`E_NO_VERSION`), at once.

## Memos

- `wf memo` lists the titles, last used first. `wf memo <id>` opens one: only that counts as a read. `wf memo add <run> "title" "T"`: the same title replaces the text. `wf memo drop <run> <id>`. Unknown: `E_NO_MEMO`.
- A memo expires `MEMO_DAYS` after it was written or last opened. Agents no longer see it; the owner still does for twice that time, and may keep it. At most `MEMOS_MAX` live ones (`E_MEMO_FULL`).
- A text with a secret is refused (`E_SECRET`), since every later session reads it. Same for rules.

## Who is told

SessionStart, `wf new` and `wf brief` give the rules in full, and the titles of the memos with the warning that nobody approved them. Session start without a server gives neither: `wf new` does.

| Route | |
|---|---|
| GET `/api/projects?run=` or `?cwd=` | `{now, projects: [one], lines}`, `lines` = what an agent is told; all projects without a query |
| POST `/api/projects` | `{id, project, action, ...}`, needs `Origin` like an answer (`E_OWNER`). `accept {proposal}`, `refuse {proposal, note}`, `add {text}`, `change {rule, text}`, `drop {rule}`, `revert {to}`, `memo-drop {memo}`, `memo-keep {memo}`. Out `{ok: true, data: {project}}` |

SSE: `data: {"project":id}` after a write.
