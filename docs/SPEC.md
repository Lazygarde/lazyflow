# lazyflow: contract

An AI agent writes its own workflow for a job. Code makes it follow that workflow. The owner watches live on a local page and makes the decisions.
Top priority: every text is very short, complete, with exact keywords. Code, comments, docs: English. UI and agent-facing messages: Vietnamese with full diacritics.

`src/contract.mjs` holds every constant, limit, regex, label and error message named here in `CAPS` or `code()`. Import them, never copy them. If this file and contract.mjs disagree on a value, contract.mjs wins. Flows (the saved workflow per kind of job): `docs/FLOWS.md`. Evidence files, `wf run`: `docs/EVIDENCE.md`. Rules and memos of a project: `docs/PROJECT.md`.
Stack: macOS, Node >= 24, ESM, no dependencies, no build step.

## 1. Parts and owners

CLI, hooks and UI talk HTTP to one server on `HOST:DEFAULT_PORT` (`WF_PORT`). Only the server writes, through one queue.

| Worker | Files |
|---|---|
| A core+CLI | `src/core.mjs` `src/store.mjs` `src/server.mjs` `src/client.mjs` `bin/wf.mjs` `test/{core,store,server,cli}.test.mjs` |
| B web | `web/index.html` `web/app.js` `web/style.css` `test/web.test.mjs` |
| C agent | `src/hook-client.mjs` `src/hook-server.mjs` `src/install.mjs` `src/guide.mjs` `skill/SKILL.md` `README.md` `test/{hook,install,guide}.test.mjs` |

Functions that cross borders (exact names, all named exports):

```js
// A, src/server.mjs. port 0 = any free port. Tests of B and C may use it with a temporary home.
startServer({ home, port }) -> Promise<{ url, port, close(): Promise<void> }>
// C, src/hook-server.mjs. Pure and synchronous: no clock, no I/O. Section 8.
handleHook({ mode, payload, pattern, step, active, flows, known, mem, now }) -> { commands, reply, mem }
// C, src/hook-client.mjs. Never throws, always resolves to exit code 0. mode: 'event' | 'guard'.
runHook({ mode, stdin, stdout, env }) -> Promise<0>
// C, src/install.mjs. project: absolute path. Prints by itself, resolves to an exit code, throws WfError.
install({ project, yes, stdin, stdout, env }) -> Promise<number>
uninstall({ project, yes, stdin, stdout, env }) -> Promise<number>
// C, src/guide.mjs. The text of `wf guide`, ends with "\n".
guideText() -> string
```

A loads C's modules with `await import()` at first use, so A runs before C is finished. C needs no code from A.

## 2. Ids, refs, time

- Run `RUN_ID_RE`: `r` + 3 random chars, drawn again when taken. Step `STEP_ID_RE`: chosen by the agent, unique in the run.
- Decision `DECISION_ID_RE`: `<run>-d<n>`, n counts from 1 in the run, so the id alone finds the run. Agent card `AGENT_ID_RE`: `a<n>`, unique in the run.
- Ref: `r7k2/s3.2` = run/step.try. `parseRef`, `formatRef`. Tries start at 1.
- Time: ISO 8601 UTC with milliseconds (`toISOString()`), set by the server. `null` means "not yet"; no key is ever missing.

## 3. Schema

```
Run      id goal kind cwd session|null rev seq status flow|null steps[] decisions[] agents[] files[] events[] createdAt updatedAt
Step     id title deps[] gate accept|null proof[] status try actor|null note|null evidence|null reason|null startedAt|null endedAt|null updatedAt
Decision id step try kind q why options[{label,effect}] rec|null answer|null{option|null,note|null} status askedAt answeredAt|null
Agent    id step try name kind status doing|null toolUseId|null agentId|null startedAt updatedAt endedAt|null
Event    seq at type step|null try|null actor|null text|null evidence|null decision|null
```

- Statuses, kinds and event types: `RUN_STATUS` `STEP_STATUS` `DECISION_STATUS` `DECISION_KINDS` `AGENT_STATUS` `EVENT_TYPES`.
- `rev` starts at 1, +1 only on `plan`. `seq` +1 on every stored write. Events of one write share its `seq`.
- `run.updatedAt` changes on every write. `step.updatedAt` changes on every command, decision, answer or reset of that step, and on `touch`; never on a card update.
- `run.cwd` is set by `new` only. `run.session`: Claude session id. Set by `new` and `take` only, so a worker in another terminal never takes the run over. A new session (or `/clear`) that continues a run calls `wf take`.
- `step.actor`: `--as` of `start`, else `main`. `rec` is an option index. A `cancel` or `skip` reason is in the event text.
- Steps hold the current try only; earlier tries live in `events`. Oldest events are dropped above `EVENTS_MAX`.
- Events: `text` is the note or reason; `new`: goal; `plan`: `rev N`; `ask`/`gate`: the question; `answer`: owner note, else option label. `actor`: `step.actor` (`note`: its `--as`, when given), `owner` for `answer` and `reopen`, `null` for run events. `decision` is set for `ask` `gate` `answer`. A permit question of any kind (gate, skip, retry) is event type `gate`. Agent cards, `touch` and `delivered` write no event. `retry` and `reset` carry the actor from before the reset.

Derived, never stored, added by `toSnapshot(run, now)`: step `layer` (longest path from a step without deps), `ready` (pending, deps closed, not waiting), `waiting` (has an open decision), `signalAt` (last sign of life of a running step, else null); run `now` `progress{done,total}` (done + skipped) `open` (open decisions). List items: `toListItem(run)`.

Text rules: every human or agent text goes through `checkText(field, value, at)` (`LIMITS`, `FIELD_PATHS`), which returns the text to store. Nothing is ever shortened, except machine-made `agent.doing` and `agent.kind` through `clip()`. Counts: `COUNTS`.

## 4. State machine

`closed` = done or skipped. Every command needs an active run (`E_RUN_CLOSED`). A try given in a ref must be the current one (`E_OLD_TRY`); it is required for note, done, fail, agent, ask (`E_NEED_TRY`), optional for start, skip, retry.

| Command | From | Checks, in order | Effect |
|---|---|---|---|
| new | | flow (`docs/FLOWS.md`), counts, texts, ids unique, deps exist, acyclic | rev 1, every step pending, try 1 |
| take | | envelope `session` not null (`E_USAGE`) | `run.session`, no event; already that session: exit 0, no write |
| start | pending | deps closed; gated: permit `gate` | running, `actor`, `startedAt`, `note` = `--note` or null |
| note | running | | `note` |
| done | running | note, evidence, no open decision on the step, `accept`: a file in this try (`E_PROOF`) | done, `note`, `evidence`, `endedAt` |
| fail | running | reason | failed, `reason`, `endedAt`, its open decisions void |
| skip | pending, failed | reason; gated: permit `skip` | skipped, `reason`, `endedAt`, its open decisions void, running cards lost |
| retry | failed, done, running | no downstream step running (`E_BUSY`); `try >= MAX_FREE_TRIES`: permit `retry` | reset, below |
| ask | running, failed | q, why, 2-4 options, rec | decision kind `ask`; several may be open |
| agent start | running | name | new card, `kind` `cli`, `toolUseId`, `agentId`, `doing` null; same name already running on this try: that card is returned |
| agent doing, done, fail | card running | card found by ref + name (`E_NO_AGENT`) | card updated |
| finish | | every step closed (`E_UNFINISHED`), no open decision (`E_OPEN`), a flow verdict (`E_FLOW_END`) | run done, running cards done |
| cancel | | reason | run cancelled, running steps failed with that reason, open decisions void, running cards lost |

Wrong status: `E_STATE`. Deps not closed: `E_DEPS`. `done` and `fail` do not touch cards: the worker that calls them is still running. Closed cards never reopen.

**Reset (retry).** The target gets try+1. Each downstream step (transitive) gets try+1 only when its `startedAt` is not null. All of them become pending with actor, note, evidence, reason, startedAt, endedAt null; their running cards become lost. For every reset step: open decisions become void, and so do approved permits whose try equals the step's try after the reset (an approval never survives a change upstream). Events: `retry` on the target (new try, text = reason), `reset` on each downstream step that was not pending. Only the target's try is compared with `MAX_FREE_TRIES`.

**Permit (gate, skip, retry): one rule.** Look at the last non-void decision of that kind for this step and try:
1. none: open one, reply exit 3. 2. open: reply exit 3 with the same decision, no write.
3. approved (`option` 0): do the command. 4. rejected (`option` 1): the agent text (`--note` for start, `--reason` for skip and retry) is required and must differ from the rejected `why` (`E_NEED_NOTE`), then a new decision is opened.
Opening a permit voids other open permits of the same step. All other checks run before the permit check. After approval the agent runs the same command again.
Decision: `q` = `permitQuestion(kind, title, try + 1)`, `why` = the agent text, else for retry the step's `reason`, else `PERMIT_WHY[kind]`; `options` = `PERMIT_OPTIONS[kind]`; `rec` null.

**Code state.** An approval counts only for the code it was asked for. A new gate stores `meta.gateStates[id]` = `readState(cwd)` (`src/gitstate.mjs`: HEAD + blob ids of changed and untracked files; null outside git = no check). `changedSince` compares content, so a commit of the same content is no change. Checked on `start`, on approval, and each `GATE_CHECK_MS` while open (two hits in a row). Changed: the decision becomes void, `meta.stale[id]` = the files, event `stale`, `E_STALE`; the next `start` needs a `--note` that differs. Not checked once the step runs.
**Gate.** `gate = input.gate === true || GATE_RE.test(title) || id was ever a gate`. `gate: false` cannot switch it off; the reply line lists the gates.

**Plan (replan).** Input is the full new step list; its order is stored. `--rev` must equal `run.rev` (`E_REV`).
- A step that is not pending must be present with the same title, deps, gate, accept and proof (these two left out: kept) (`E_LOCKED`). A missing pending step is removed; a gate never (`E_GATE_KEPT`). A removed id is never used again (`E_ID_USED`).
- A pending step whose title, deps, gate, accept or proof changed keeps its try; its open decisions and approved permits become void. Removed steps: their open decisions become void; old decisions, cards and events stay, so readers must accept an unknown step id. A new step starts pending, try 1.

**Answer.** Only from the page. Permit: `option` 0 or 1 is required; refusing (1) needs a note (`E_REASON`). `ask`: an option, a note ("Other answer"), or both. Closed already: `E_ANSWERED`; void: `E_VOID`. No timeout answer, no automatic answer, no CLI answer. **Reopen.** Only from the page, in an active or finished run: a `done` or `skipped` step goes back with a reason (`ownerNote`). It and every later step that has started get a new try, also one that is running (the owner has no `wf fail`), and their approvals end. A finished run is active again and its flow needs a new verdict. The reason, `reopenReason`, is shown until the step is done or skipped: `wf start`, `wf brief`, `wf status`, and the SessionStart, UserPromptSubmit and Stop hooks. An idle session hears it at its next turn.

## 5. Storage (A)

- `WF_HOME`, default `~/.lazyflow` (dir 0700, files 0600): `runs/<id>.json`, `flows/<id>.json`, `projects/<id>.json`, `files/<run>/<file>`, `server.lock`, `server.log`.
- Run file: `{ v: PROTOCOL, run, meta: { requests: [{id, body}], gateIds: [stepId], removedIds: [stepId], delivered: [decisionId], gateStates?, stale? } }`. `meta` never leaves the server. `delivered` = answers the agent has received.
- Write: temp file in `runs/`, fsync, rename, then reply and SSE. A failed write changes nothing in memory (`E_INTERNAL`).
- Request ids: an accepted write stores `{id, body}` (body = the HTTP reply, exit 3 replies too), last `REQUESTS_MAX` per run. The same id again returns the stored body. Looked up across all runs, so a resent `new` makes no second run. Rejected commands and exit 3 replies without a write are not stored.
- A run file that cannot be read is logged, left alone and not listed.
- `server.lock` `{pid, port, startedAt}`, created with flag `wx` before the port is bound. It is stale when the pid is dead, or `/health` on that port does not answer with that pid within 2 s. Stale: remove, try again once. Lost race: exit 0; the CLI polls `/health` and uses the winner. SIGTERM and SIGINT: finish the queue, close connections, remove the lock.

## 6. HTTP (A)

This is a process gate, not a security boundary. Any local program can forge `Origin` and answer, or edit the files. It stops an agent that skips steps, not one that attacks.

- Every request: `Host` is `127.0.0.1:<port>` or `localhost:<port>` (`E_HOST`). `Origin`, when present, equals `http://<Host>` (`E_ORIGIN`). No CORS headers.
- POST: `Content-Type: application/json` and `X-Lazyflow: 1` (`E_HEADER`); body at most `BODY_MAX` (`E_BODY`). `answer` also needs `Origin` present (`E_OWNER`). Unknown path: `E_ROUTE`.
- Error body: `{ok: false, error: {code, message, ...params, more?: [message]}}` = `WfError.toJSON()`, status = `ERRORS[code].http`. `new` and `plan` check all texts first and put the messages of the 2nd and later text errors in `more`.

| Route | Reply |
|---|---|
| GET `/health` | `{app: APP, v: PROTOCOL, pid, home, port, startedAt}` |
| GET `/api/runs` | `{now, runs: [listItem]}`, newest `updatedAt` first, all active + last `CLOSED_RUNS_MAX` closed of each project. `project`: as in `FLOWS.md` |
| GET `/api/runs/:id` | the snapshot itself, as in `test/fixtures/run-*.json` |
| GET `/api/decisions/:id?wait=s` | `{now, run, goal, ref, title, decision, stale}`: `run` is the id, `ref` has the decision's try, `title` is null for a removed step. Open: held until it changes or `s` (max `WAIT_MAX_S`, default 0) is over. Writing an answered decision to a live connection marks it delivered |
| GET `/api/events` | SSE. `data: {"seq":42,"run":"r7k2"}` after every write, `{"flow":id,"n":4}` after a flow write; comment `: ping` each `SSE_PING_MS`; `retry: 1000`. No replay: refetch on every `open` |
| POST `/api/cmd` | in `{id, cmd, args, session, cwd}`, out `{ok: true, exit: 0 or 3, lines: [string], data}` |
| POST `/api/decisions/:id/answer` | in `{id, option, note}` (int or null, string or null), out `{ok: true, data: {decision}}` |
| POST `/api/runs/:id/reopen` | in `{id, step, reason}`, out `{ok: true, data: {run, ref}}`, needs `Origin` like an answer |
| POST `/api/hook` | in `{mode, payload, pattern, step?}`, out `{ok: true, reply}` |
| GET `/` `/app.js` `/style.css` `/src/contract.mjs` | `web/index.html`, `web/app.js`, `web/style.css`, the contract module. `/favicon.ico`: 204 |

`id` is a request id (`REQUEST_ID_RE`, `crypto.randomUUID()`), a new one per user action, the same one on resend.
Static files: `text/html`, `text/css`, `text/javascript` (also `.mjs`), all `; charset=utf-8`. Static headers: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.

Commands (`COMMANDS`). Optional args may be missing or null. `data` always has `run` and `seq`:

| cmd | args | extra `data` |
|---|---|---|
| new | `goal kind flow? steps[{id,title,deps?,gate?,accept?,proof?}]` | `rev`, `ready: [ref]` |
| plan | `run rev steps` | `rev`, `ready` |
| take | `run` | |
| start | `ref note? as?` | `ref`, or on exit 3 `ref decision` |
| note / done / fail | `ref note as?` / `ref note evidence` / `ref reason` | `ref`; done also `ready` |
| skip / retry | `ref reason` / `ref reason?` | `ref` (retry: new try), `ready`, or on exit 3 `ref decision` |
| agent | `ref action name doing?` (`AGENT_ACTIONS`) | `ref`, `card` |
| ask | `ref q why options rec?` | `ref`, `decision` |
| finish / cancel / flow | `run keep? noFlow?` / `run reason` / `run steps why? base?` | flow: `flow`, `n` |

`data.decision` is a decision id. Refs in replies always carry the try.

## 7. CLI (A)

Exit codes `EXIT`: 0 ok, 2 rule or input, 3 waiting for the owner, 4 server. Results go to stdout, errors to stderr (`message`, then each `more`, one per line). `--json` prints the raw HTTP body on stdout in both cases. Exit = reply `exit`, or `ERRORS[code].exit`. JSON input comes from stdin or `-f file`.

| Call | Lines on stdout |
|---|---|
| `wf new` `{goal, kind, steps}` | `r7k2 rev 1, 7 steps` / `gates: s7` / `ready: r7k2/s1.1` / `see: <url>/?run=r7k2` |
| `wf plan <run> --rev N` `{steps}` | the first three lines of `new` |
| `wf take <run>` | `r7k2 taken` |
| `wf start <ref> [--note T] [--as N]` | `r7k2/s3.1 started: <title>` / `done when: <accept>` / `needs: <proof>` / `the owner reopened it: <reason>` |
| the same, exit 3 (also skip, retry) | `waiting for the owner: r7k2-d1: <q>` / `run: wf wait r7k2-d1, once approved run the same command again` |
| `wf note <ref> "T" [--as N] [--file F]...` | `r7k2/s3.1 noted` |
| `wf done <ref> --note T --evidence T [--file F]...` | `r7k2/s3.1 done` / `ready: ...`, or `no steps left: wf finish r7k2` when all are closed |
| `wf fail <ref> --reason T` | `r7k2/s3.1 failed: wf retry, wf skip or wf ask` |
| `wf skip <ref> --reason T` | `r7k2/s3.1 skipped` / `ready: ...` or `no steps left: ...`, as `done` |
| `wf retry <ref> [--reason T]` | `r7k2/s3.2 again` / `ready: ...` |
| `wf agent <ref> start\|done\|fail --as N`, `wf agent <ref> doing "T" --as N` | `N: start` (the action) |
| `wf ask <ref>` `{q, why, options, rec}` | `asked r7k2-d1` / `run: wf wait r7k2-d1`; exit 0 |
| `wf wait <decision> [--max S]` | answered, exit 0: `r7k2-d1 the owner chose 0: <label>` / `note: <note>`; note only: `r7k2-d1 the owner answered: <note>`; `--max` over, exit 3: `r7k2-d1 not answered yet`; void, exit 2: `E_VOID`, or `E_STALE` when the code changed |
| `wf status [run]` | `r7k2 active 2/7 rev 1: <goal>`, one line per step `s2.1 running "<title>"` (`ready` and `waiting` replace `pending`; `failed` adds the reason), then `open question: r7k2-d1 <q>`. No run: this session's active runs, else first line of every active run, else `no runs yet` |
| `wf brief <ref> [--as N]` | `Task: <ref> <title>` / `Done when: <accept>` / `Goal: <goal>` / `Done before, s1: <note> (<evidence>)` per dep / `Decided: <q> <answer>` per answered ask of the step and its deps / rules and memo titles of the project / an order to do this step only, until it is finished, then the `wf agent start, doing, done`, `wf note` and `wf ask` calls with the full ref and the name (`<name>` without `--as`), `LIMITS` of `doing` and `note`. A worker never calls `wf done`: the one who started the step checks and closes it |
| `wf finish <run> [--keep \| --no-flow T]`, `wf cancel <run> --reason T` | `r7k2 done`, `r7k2 cancelled` |
| `wf ui [run]`, `wf serve`, `wf stop`, `wf guide` | opens and prints the url; runs in the foreground; SIGTERM to the `/health` pid; `guideText()` |
| `wf install\|uninstall [--agent claude\|antigravity] [--project dir] [--yes]` | section 9. Default dir: the current one |

- Lines without content are left out. Several refs are joined with `, `. Without a try, `brief` uses the current one.
- `bin/wf.mjs` starts with `#!/usr/bin/env node`, has mode 0755 and works through a symlink. Bad call: `E_USAGE`. Broken JSON: `E_JSON`. `wf --help`: usage, exit 0. `wf hook [guard]` calls `runHook` (for tests by hand). CLI envelope: `session` = `sessionOf(env)`: `ANTIGRAVITY_CONVERSATION_ID`, else `CLAUDE_CODE_SESSION_ID`, else null, `cwd` = `process.cwd()`.
- Start: every command except serve, stop, guide, install, uninstall, hook, --help first asks `/health`. Refused: spawn `process.execPath bin/wf.mjs serve` detached, output to `server.log`, poll for `START_WAIT_MS`, else `E_DOWN`. `EPERM` or `EACCES` on connect: `E_SANDBOX`, start nothing. Not our app: `E_PORT`. Other `home`: `E_HOME`. Refused, but the pid of `server.lock` answers for this home on another port: `E_OTHER_PORT` (also `stop`). Other `v`: `E_VERSION`.
- A lost connection resends the same request id once. `wait` loops over long polls without limit, starts the server again when it is gone, and may be called again at any time.

Error codes (messages in `ERRORS`). Input: `E_USAGE E_JSON E_CMD E_TYPE E_EMPTY E_LINE E_LONG E_COUNT E_ID E_REF E_NEED_TRY E_OPTION E_DUP E_DEP E_CYCLE`. Missing: `E_NO_RUN E_NO_STEP E_NO_DECISION E_NO_AGENT E_ROUTE`. Rules: `E_RUN_CLOSED E_OLD_TRY E_STATE E_DEPS E_OPEN E_NEED_NOTE E_STALE E_BUSY E_UNFINISHED E_REV E_LOCKED E_GATE_KEPT E_ID_USED E_ANSWERED E_VOID`. Hooks, install: `E_AGENT_REF E_AGENT_NAME E_GUARD E_GUARD_STEP E_GUARD_DOWN E_GUARD_CONFIG E_SETTINGS E_SKILL E_CONFIRM`. HTTP: `E_HOST E_ORIGIN E_HEADER E_OWNER E_BODY`. Server: `E_DOWN E_SANDBOX E_PORT E_HOME E_OTHER_PORT E_VERSION E_INTERNAL`.

## 8. Claude Code hooks (C)

Field names checked against the hooks reference (code.claude.com/docs/en/hooks) for 2.1.358; behaviour marked (tested) comes from two earlier workers.

**hook-client.** Reads the payload from stdin, builds the trimmed payload, posts to `/api/hook`, prints `JSON.stringify(reply)` when `reply` is not null. Own deadline `HOOK_DEADLINE_MS`. Never starts the server. Mode `event`: any error means no output, except SessionStart: the fixed rule lines plus one that names `wf status` (`offlineStart`), since the server is often down when a session starts. A `PreToolUse` without `agent_id` whose tool is not `Agent` ends at once, without HTTP.
Trimmed payload (missing = null): `{session_id, cwd, hook_event_name, source, tool_name, tool_use_id, agent_id, agent_type, stop_hook_active, background_tasks, tool_input: {description, subagent_type, command, file_path, pattern, url, query, task_id}, tool_response: {status, agentId}}`; each `tool_input` text is cut to 300 characters.

**Guard (mode `guard`, PreToolUse of Bash).** Reads `.lazyflow.json` (when missing: `.stepgate.json`, the name before; `GUARD_FILES`) in `CLAUDE_PROJECT_DIR`, else payload `cwd`: `{"guard": ["regex" or {"match": "regex", "step": "regex"}, ...]}` (other keys: `E_GUARD_CONFIG`), compiled with flag `i`, tested on the full command.
- No file, no `guard` key, or no match: no output. Command matches `WF_ONLY_RE` (reporting commands, never `wf run`): no output. Broken JSON or regex: deny every command, `E_GUARD_CONFIG`.
- Tested as written and with `\` + newline removed, as the shell reads it. Match: ask the server for each matching rule, with `pattern` and `step`; every one must be open. With `step`, only a running gate whose title matches opens it (`E_GUARD_STEP`): the title is what the owner approved. Any error or deadline: deny, `E_GUARD_DOWN`. `handleHook` returns null when an active run of this session has a step with `gate` true and status running (a gated step only runs after approval), else deny, `E_GUARD`.

**handleHook.** Called inside the server's write queue, so `active` cannot be stale.
- `active`: `[{run, delivered}]`, all active runs (stored form). `now`: ISO string. `pattern`: string or null. `mem`: starts as `{held: {}}`, kept in server memory only; `held[agent_id] = {stopped: boolean, doing: string|null, at}`; entries older than `HELD_MS` are dropped on every call.
- `commands`: `[{cmd, args}]`, applied in order by the server without session, cwd or request id; a target that is gone or closed is ignored:
  `agent {action: 'start', ref, name, kind, toolUseId}`; `agent {action: 'link', run, card, agentId}`; `agent {action: 'doing', run, card, doing}`; `agent {action: 'done'|'fail'|'lost', run, card}`; `touch {run, steps: [id]}` (sets `step.updatedAt`); `delivered {run, decisions: [id]}`. `/api/cmd` refuses `card`, `link`, `lost`, `touch`, `delivered` (`E_CMD`).
- `reply`: the JSON for Claude Code or null. Deny = `{hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: <WfError message>}}`. Never `allow`, so the normal permission flow stays.
- "Session runs" = active runs with `run.session === session_id`, the session that called `new` or the last `take`. A card is found by `toolUseId` or `agentId` in all active runs, never by order.

| Event | Behaviour |
|---|---|
| SessionStart | `additionalContext`: at most 3 rule lines (a prompt with `wf brief` = worker: no `wf new`, no `wf take`; `wf guide` for agents without the Skill tool), one line per session run (`status` first line), the flows, rules and memo titles of the project, then `r7k2-d1 the owner chose: ...` for each answered, not delivered decision, with a `delivered` command. No session run: a rule line that names `wf take <run>` and one line for each active run with the same `cwd`, without its answers. `source` `resume`: running cards of session runs with a `toolUseId` become lost |
| PreToolUse Agent | `description` must match `AGENT_REF_RE`. Ref: an active run, current try (missing = current), step running. Name: `checkText('agentName')`, not used by a running card of that try (`E_AGENT_NAME`). Good: `agent start`, `kind` = `clip(subagent_type or 'general-purpose')`. No valid ref: deny (`E_AGENT_REF`, its `ref` = first running step of the session runs, else first ready one, else `<run>/<step>`) only when a session run exists. Valid ref but wrong step, try or name: always deny with its own code |
| PreToolUse, other tool with `agent_id` | `doing` = `clip("<tool> <short target>")` on that card (a command without its leading `cd` and `wf` calls, of `wf run` the inner command; a pure `wf` call keeps the old text), when the text changed or `updatedAt` is older than `SIGNAL_MS`. Unknown id: into `held`, and `touch` the running steps that have a running card with `toolUseId` but no `agentId` |
| PostToolUse Agent | `status` `async_launched`: `link`, then apply what `held` has (`doing`; `stopped`: `done`). `completed`: `link` and `done`. Other status: `link` when `agentId` exists |
| PostToolUse, other tool | With `agent_id`: as PreToolUse. Without: `touch` the running steps that have no running card. Every `touch`: session runs only, and only steps whose `updatedAt` is older than `SIGNAL_MS` |
| UserPromptSubmit | Also fires when a background subagent reports. One context line for the session runs: progress, running refs, and the rule: a done step is true only while its inputs are; compare first, then `wf retry` the earliest affected step, `wf plan`, or go on. No session run: nothing |
| PostToolUseFailure Agent; PostToolUse TaskStop | card `fail`; card `lost` by `agentId` = `tool_input.task_id`, since a stopped subagent sends no SubagentStop |
| SubagentStart | context line when a session run exists: `See your task: wf brief <the ref at the top of the prompt>. Running: <running refs of the session runs>`. A subagent sees its prompt, never its description. No card change (may come before or after PostToolUse, tested) |
| SubagentStop | card `done` by `agent_id`; never a step. Unknown id: `held` with `stopped` true |
| Stop | `{decision: 'block', reason: <one line>}` when `stop_hook_active` is false, `background_tasks` is empty or null, and a session run has a ready or running step, or only closed steps, and no open decision. Always, when `background_tasks` is an empty array (not null): running cards of session runs with a `toolUseId` become lost, since a denied or cancelled Agent call sends no other event |

Known limit: a foreground subagent's id is only known when it ends, so its `doing` stays empty unless it calls `wf agent <ref> doing`.

## 9. Install, skill, guide (C)

Below: Claude Code. `--agent antigravity`: `ANTIGRAVITY.md`. `install` prints the change as a diff, asks `Write? (y/N)` on a TTY or needs `--yes` (`E_CONFIRM`), then writes `<project>/.claude/settings.local.json` (temp + rename, 2 spaces) and copies `skill/SKILL.md` to `<project>/.claude/skills/wf/SKILL.md`. Broken JSON: `E_SETTINGS`, nothing written. Second run: `already installed`, no change. Project equal to the home folder: `E_USAGE`, because that is `~/.claude`.
Merged entries, `<root>` = absolute lazyflow folder. The guard entry (`onFailure`) is installed only when `<project>/.lazyflow.json` has a non-empty `guard` list at install time; otherwise install prints one line saying how to turn it on (write the file, run `wf install` again). Each install adds or removes the guard entry to match the file; a broken file: `E_GUARD_CONFIG`, nothing written. Reason: a broken guard must not block Bash in a project that never asked for one.

```json
{"hooks": {
  "PreToolUse": [
    {"matcher": "*", "hooks": [{"type": "command", "command": "node", "args": ["<root>/src/hook-client.mjs", "event"], "timeout": 3}]},
    {"matcher": "Bash", "hooks": [{"type": "command", "command": "node", "args": ["<root>/src/hook-client.mjs", "guard"], "timeout": 3, "onFailure": "block"}]}]
}}
```

The `event` hook is also set for PostToolUse (`*`), PostToolUseFailure (`Agent`), SessionStart, UserPromptSubmit, SubagentStart, SubagentStop and Stop (no matcher). `onFailure: "block"` (Claude Code >= 2.1.295) makes the guard fail closed even when Node or the file is missing; then every Bash call in a project with the guard entry is blocked until reinstall or uninstall. `hook-client.mjs` runs `runHook` with its first argument when it is the main module.
A hook is ours when `args[0]` ends with `/` + `HOOK_FILE`; install replaces ours, uninstall removes only ours and then empty containers. `SKILL.md` contains one of the lines `SKILL_MARKS`; a `wf` skill without it is not ours (`E_SKILL`; uninstall leaves it).
`wf` not on `PATH`: install prints `ln -s <root>/bin/wf.mjs ~/.local/bin/wf` and does not run it. `~/.claude` is never touched.
Skill and guide must say: all wf texts in English; LIMITS in one line; JSON of `new` and `ask`; one step = one checkable result; spawn agents with description `[run/step.try] Short name` and a prompt whose first line is `Run wf brief <run/step.try>, report with --as "Short name"` (same name as the card); write JSON with the Write tool and pass `-f` (a heredoc can hit the guard); `wf wait` runs in the background (`run_in_background`), because a foreground Bash call ends after minutes; last step: `wf finish`; the owner answers only on the page; a prompt with `wf brief` makes a worker, which never calls `wf new` or `wf take`.

## 10. Web page (B)

One page, no framework, no inline script or style, `textContent` only. `web/app.js` imports `../src/contract.mjs` (works in the browser and in Node tests), touches the DOM only from a start function, and exports its pure functions. No query, or only `?project=`: the overview. `?run=<id>` selects a run; empty: newest with `open > 0`, else newest active, else newest.
Overview (`LANES`, `laneOf`): four tiles that filter, the decision cards of all runs, one column per lane (waiting; at work; stuck = a failed step, a silent one, or nothing running for `SILENT_MS`; finished today) with live subagents, and the events of all these runs. A stuck run or a step sent back offers `Copy message` (`nudgeText`): one message for the agent's session, since an idle agent does not wake up. Above them one line on what happened since the last visit (`visit`, `missed`; kept in `localStorage`, so per browser and app; an absence under `AWAY_MS` is the same visit). It loads the snapshot of every active run and of those closed today or since that visit. Data: fetch list + selected snapshot on load, on every SSE `open`, and when an event names a run with a higher `seq`. Ages use `now` of the snapshot plus local time passed.

Top to bottom, understood within 3 seconds:
1. Project, run id, `goal`, `kind` or the flow (`Flow release v3 → v4`, its reason; click: steps, versions, revert), `4/7` (`progress`), `LABELS.run`, time spent, one bar segment per step.
2. **Needs your decision** (only with open decisions; oldest first): `q`, `why`, option buttons with `label` and `effect`, `Recommended` on `rec`, `waiting N min`, field `Note` (max `LIMITS.ownerNote`, counter). `ask` adds `Other answer` = note only. Buttons are disabled while sending; an error shows its message and keeps the text. A gate lists the files behind it; `Approve` is the filled button only when no recorded command ended in failure (latest run of each) and at least one file exists.
3. Steps in columns by `layer`, steps of one layer stacked. Label: `LABELS.waiting`, else `LABELS.ready`, else `LABELS.step`; `Try 2` when try > 1; mark for `gate`. Running step: time, `note`, and each running card of that try: name, `doing`, time. `note` only on running, `reason` only on failed steps. A waiting gate whose last request went stale shows `Approval expired` and the files. Narrow screens: columns become rows.
4. Click a step: evidence (link only for `http://` and `https://`), tries and history from `events`, its decisions and cards. Below the steps, `Activity`: the events of the run, newest first.

Also: runs on the left in groups `Waiting for you`, `Running`, `Closed` (a menu under 960 px; `open` as a badge); the event stream closes on `pagehide`; `Connection lost` while SSE is not open, with the last data still shown; `quiet for N min` on a running step that is not waiting when `now - signalAt >= SILENT_MS`; tab title `(1) Needs your decision` and favicon badge when any run has `open > 0`; empty state `No runs yet`; light and dark by `prefers-color-scheme`; keyboard and focus work; a cancelled run shows the text of its `cancel` event. Times stop when the run is not active.

Fixtures (API replies): `run-parallel.json` 2 running steps, 3 subagents, 1 question; `run-loop.json` try 2, a failed step, a silent step; `run-gate.json` rejected once, waits for the prod gate; `run-done.json` finished; `runs.json` the list.
