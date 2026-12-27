# stepgate

An AI agent writes the workflow for its own job. Code makes it follow that workflow. You watch every step and every subagent live on one local page, and decide where a decision is needed.

Needs Node >= 24. No dependencies.

## Install: 3 commands

```sh
ln -s "$PWD/bin/wf.mjs" ~/.local/bin/wf
wf install --project ~/code/shop
wf ui
```

- Run the first one in the stepgate folder; `~/.local/bin` must be in your `PATH`.
- `wf install` shows the change before it asks to write. It adds hooks to `.claude/settings.local.json` and the skill to `.claude/skills/wf/` of the project. It never touches `~/.claude`.
- Antigravity: add `--agent antigravity`, see below. One project can have both.
- Afterwards: open a new `claude` session in the project.

## Every day

1. Give work as usual. From 3 steps on, the agent makes a run by itself. To be sure: add "use wf".
2. The agent sends a link. The page shows which step runs, what each subagent does, and the evidence of each step.
3. `wf status`: a quick look in the terminal. `wf stop`: stops the server; the next `wf` command starts it again, and so does the app: quit the app first.
4. The page opens on the **Overview**: every run of every project in the columns Waiting for you, Running, Stuck / failed, Done today; approve right there. Away for more than 5 minutes: **Since your last visit** says what is done, failed or waiting. On the left: choose a project, tabs **Run**, **Flow** and **Rules**.

Agents write in English. Data is in `~/.stepgate` (change with `WF_HOME`), port 4517 (change with `WF_PORT`).

## macOS app

`npm run app` builds it into `~/Applications/stepgate.app` (needs the Xcode command line tools). Run it again after you move the stepgate folder or edit `mac/`.
- The window is the page above. Menu bar and Dock show how many decisions wait for you.
- Something to decide: you get a notification, a click opens the run. After 1 hour of waiting you get one more. Notifications must be allowed; refused by mistake: menu bar > **Turn on notifications…**.
- macOS asks for access to the Desktop when stepgate is there: choose Allow. It asks again after every build.
- Close the window: the app stays in the menu bar. Quit the app: the server goes on.
- The app is not signed by Apple, it is only for the computer that built it.

## Decide

**Needs your decision** is at the top. Answers are possible only on the page.
- A question: choose an option, or write another answer.
- A gate: the agent cannot start that step before you approve. A step with prod, release, migrate, delete... in its title is always a gate.
- To decline you write a reason in **Note**: the agent fixes it and asks again.
- Not happy with a done step: click it, **Reopen this step**, write why. The later steps run again. This also works on a closed run.
- An agent that stopped does not wake up by itself: press **Copy message** on a stuck run or a reopened step and paste it into its session.
- No deadline, no automatic approval.

## Evidence

A step with "done when" closes only with a real file, shown on the page and next to Approve.
- A step can ask for a kind: **Command log**, **Screenshot**. It cannot close without it, and the page says what is missing.
- `recorded by wf`: the agent ran the command with `wf run`; the tool kept output, exit code and commit.
- At a gate the page shows **Code changed since the job began**: every file, click for the lines. The tool takes it, the agent cannot edit it.
- `handed in by the agent`: pictures and logs it sent. Weaker; a file older than the step is marked.
- Files are in `~/.stepgate/files`, up to 10 MB each, removed when their closed run leaves the newest 50. Tokens, passwords and API keys in logs become `[secret hidden]`; keys of unknown form and keys in pictures do not.
- Do not allow `Bash(wf *)` in advance: `wf run` can run any command.

## Flow: better every time

Each kind of job (`bug`, `release`...) of a project has a flow. The agent starts from it, adapts it, and at the end keeps it or saves a better version.
- The page shows `Flow release v3 → v4` and why. Click to see every version, **Go back to v3** if you do not like it.
- Tab **Flow**: the flows of all projects, which step is slow, which is often done again, which runs used it.
- An agent cannot drop a gate of a flow by itself.
- `wf flow`: see them in the terminal. Worktrees of one repo share flows, rules and memos.
- Tab **Rules**: agents propose rules for the project; they count once you approve (no notification), or add, edit and drop them yourself. **Memos** are notes of agents for later sessions; they expire when unopened for 14 days.

## Guard: block Bash commands

Write `.stepgate.json` in the project root, then run `wf install` again:

```json
{"guard": [{"match": "npm publish", "step": "publish"}, "deploy.*prod"]}
```

- A command that matches `match` runs only while a gate step whose title matches `step` is running. A regex alone: any gate opens it, so with several gates write `step`.
- Server down or file broken: the command is blocked, never let through.
- Turn it off: delete `guard` from the file, run `wf install` again.
- Moved the stepgate folder: run `wf install` again. Otherwise a project with a guard has every Bash command blocked.

## Antigravity

`wf install --agent antigravity --project ~/code/shop`, then open a new conversation. All of it works as in Claude Code: runs, gates, guard, subagents, no stopping halfway.
- The files are in `.agents/` of the project and hold paths of this computer: do not commit them. Other hooks there stay.
- Changed `.stepgate.json` or moved stepgate: run the command again.

## Codex, pi, other agents

- Paste the output of `wf guide` into the prompt, or tell the agent to run `wf guide`.
- Give one step: the first line of the prompt is `Run wf brief r7k2/s3.1, report with --as "codex"`.
- Codex in a sandbox needs `-c sandbox_workspace_write.network_access=true` (opens the whole network).
- Hooks and guard exist only for Claude Code (>= 2.1.295) and Antigravity. Other agents are bound only when they call `wf`.

## Remove

Quit the app. `wf uninstall --project ~/code/shop`, `wf stop`, then delete `~/Applications/stepgate.app`, `~/.local/bin/wf` and `~/.stepgate`.

## Limits

This is a process gate, not a security layer. It stops an agent that cuts corners, not one that wants to break it: any local program can fake an answer or edit the files, and the guard only compares the text of a command.
