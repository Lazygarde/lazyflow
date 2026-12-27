// Text of `wf guide`: everything an agent without the skill (codex, pi) needs. Numbers come from the contract.
import { COUNTS, LIMITS, MAX_FREE_TRIES } from './contract.mjs';

const L = LIMITS;

/** Shared by the guide and skill/SKILL.md (test/guide.test.mjs compares them). */
export const LIMITS_LINE = `Character limits: goal ${L.goal}, kind ${L.kind}, title ${L.title}, accept ${L.accept}, note ${L.note}, reason ${L.reason}, `
  + `evidence ${L.evidence}, q ${L.question}, why ${L.why}, label ${L.optionLabel}, effect ${L.optionEffect}, `
  + `agent name ${L.agentName}, doing ${L.doing}, rule ${L.rule}, memo title ${L.memoTitle}, memo ${L.memo}. One line. Too long: rewrite it, never cut it.`;

const NEW = {
  goal: 'Fix the cart losing items at login',
  kind: 'bug',
  steps: [
    { id: 's1', title: 'Find where items get lost' },
    { id: 's2', title: 'Fix the cart merge', deps: ['s1'] },
    { id: 's3', title: 'Write a cart merge test', deps: ['s1'], accept: 'The test fails before the fix and passes after it', proof: ['log'] },
    { id: 's4', title: 'Run all tests', deps: ['s2', 's3'] },
    { id: 's5', title: 'Deploy to prod', deps: ['s4'], gate: true },
  ],
};
const ASK = {
  q: 'Same item in both carts: add the numbers or keep the larger one?',
  why: '12% of customers have the same item in both carts',
  options: [
    { label: 'Add the numbers', effect: 'No item is lost, there may be too many' },
    { label: 'Keep the larger one', effect: 'Never too many, a new item may be missing' },
  ],
  rec: 0,
};

export function guideText() {
  return `wf: write your own workflow and follow it step by step; the owner watches and decides on the page.
A job of 1-2 steps: just do it, no wf. Write all wf texts in English.

THE LOOP
1. Write JSON to a file, then: wf new -f <file> (${COUNTS.steps.min}-${COUNTS.steps.max} steps)
${JSON.stringify(NEW)}
2. wf start <run/step> before the first command and the first file of that step.
3. wf note <run/step.try> "what you do, how far you are" when there is progress.
4. wf done <run/step.try> --note "result" --evidence "file:line, command + result, link".
   Real evidence, required for a step with accept (done when) or proof (log: from wf run, image: a picture):
   - test, build, check: wf run <run/step.try> -- <command>. Records output, exit code and commit. With | or &&: -- sh -c "...".
   - picture, log: add --file <file> to wf done or wf note. Keep pictures outside the repo.
   Its own command, after you read the real result. Never start and done of one step in one command.
5. No steps left: wf finish <run>. It lists what differed from the flow and asks for a verdict, see FLOW.

FLOW: the workflow of one kind of job in the project, used again next time
- Before wf new: wf flow lists the kinds, wf flow <kind> prints ready JSON. Adapt it to this job, keep the step ids, keep "flow": the version number. A new kind: "flow": "new".
- At the end, choose one:
  wf finish <run> --keep: nothing new learned. This is the default.
  wf flow save <run> -f <file> with {"why": "...", "steps": [...]}, then wf finish <run>: the first time, or a lesson that holds for every later time.
  wf finish <run> --no-flow "reason": a job that will not come back.
- Write the flow for the next job, not the story of this one. A word from the owner, a step done again: usually one accept line on a step that exists, rarely a new step.

RULES AND MEMOS of the project
- wf rule add <run> "rule" --why "...": true for every job. It counts once the owner approves; do not wait for it.
- wf memo add <run> "title" "text": a fact that took work to find. Memos of earlier sessions: check before you trust one.

HOW TO WORK
- One step = one result that can be checked. Steps that run in parallel: same deps.
- gate: true for a step that touches prod, data or other people. Exit code 3 = waiting for the owner.
- Open a gate: wf start <ref> --note "which version, what was checked". Approved: run wf start again as its own command, and only then deploy. An approval holds only for the code at that moment: ask when all checks are done, ask again when the code changes.
- Broken: wf fail <ref> --reason "...", then wf retry (from try ${MAX_FREE_TRIES + 1} on the owner must allow it), wf skip or wf ask.
- The workflow always matches reality: when there is news, compare first, act later. A done step that is no longer true: wf retry the earliest step it touches.
- The owner reopened a done step (E_OLD_TRY, "the owner reopened it"): stop what you do, wf status <run>, fix it by the reason, do the later steps again.
- Change the plan: wf status <run> for the rev, then wf plan <run> --rev N -f <file> with the full list of steps.
- A new session that goes on with an old run: wf take <run>.
- A prompt with "wf brief": you are a worker, do only that brief, no wf new, no wf take.
- Never answer for the owner. The owner decides only on the page: wf ui.
- JSON: write a file and pass -f, no heredoc (the guard may block it).
- ${LIMITS_LINE}

ASK THE OWNER
q: one question, ends with ?. why: a number or a consequence. effect: what the owner gains and loses.
wf ask <run/step.try> -f <file>, then in the background: wf wait <decision>
${JSON.stringify(ASK)}
Claude Code: Bash with run_in_background. Other agents: wf wait <decision> --max 60, exit code 3: call it again.
A gate, skip or retry that waits for approval: wf wait, once approved run the same command again.

CLAUDE SUBAGENT
description: [r7k2/s3.1] Short name
First line of the prompt: Run wf brief r7k2/s3.1, report with --as "Short name"

WORKER IN ANOTHER TERMINAL (codex, pi, claude)
Whoever gives the task has run wf start. The worker runs these, then does the brief until it is done:
wf brief <ref> --as <name>
wf agent <ref> start --as <name>
wf agent <ref> doing "what you are doing" --as <name>
wf agent <ref> done --as <name> (broken: fail)
Codex in a sandbox: -c sandbox_workspace_write.network_access=true
The worker reports its result: wf note <ref> "..." --as <name>. Whoever gave the task checks it, then runs wf done.
`;
}
