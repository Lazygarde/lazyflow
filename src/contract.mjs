// Shared contract: constants and pure helpers only. Also loaded by the browser, so no Node APIs.
// docs/SPEC.md explains how each value is used.

export const APP = 'lazyflow';
export const OLD_APP = 'stepgate'; // the name before: projects set up then keep their guard, and install cleans up
export const PROTOCOL = 1; // /health.v, storage file .v
export const HOST = '127.0.0.1';
export const DEFAULT_PORT = 4517;
export const ENV = Object.freeze({
  home: 'WF_HOME',
  port: 'WF_PORT',
  session: 'CLAUDE_CODE_SESSION_ID',
  conversation: 'ANTIGRAVITY_CONVERSATION_ID',
  project: 'CLAUDE_PROJECT_DIR',
});
/** Session of the agent that runs `wf`. Antigravity first: started from Claude Code, it inherits the other one. */
export const sessionOf = (env) => env[ENV.conversation] || env[ENV.session] || null;
export const HEADER = 'X-Lazyflow'; // must be '1' on every POST

// Text limits, in graphemes. Keys are the `field` argument of checkText.
export const LIMITS = Object.freeze({
  goal: 80,
  kind: 12,
  title: 32,
  accept: 80,
  note: 80,
  reason: 80,
  evidence: 200,
  question: 100,
  why: 80,
  optionLabel: 24,
  optionEffect: 60,
  agentName: 24,
  doing: 60,
  ownerNote: 200,
  rule: 120,
  memoTitle: 40,
  memo: 300,
});
// checkText field -> where the value lives in the schema.
export const FIELD_PATHS = Object.freeze({
  goal: ['run.goal'],
  kind: ['run.kind'],
  title: ['step.title'],
  accept: ['step.accept'],
  note: ['step.note'],
  reason: ['step.reason'],
  evidence: ['step.evidence'],
  question: ['decision.q'],
  why: ['decision.why', 'flow.versions[].why', 'project.proposals[].why'],
  optionLabel: ['decision.options[].label'],
  optionEffect: ['decision.options[].effect'],
  agentName: ['agent.name', 'step.actor'],
  doing: ['agent.doing'],
  ownerNote: ['decision.answer.note', 'project.proposals[].note'],
  rule: ['project.rules[].rules[].text', 'project.proposals[].text'],
  memoTitle: ['project.memos[].title'],
  memo: ['project.memos[].text'],
});
export const COUNTS = Object.freeze({
  steps: Object.freeze({ min: 1, max: 20 }),
  options: Object.freeze({ min: 2, max: 4 }),
});

export const MAX_FREE_TRIES = 3; // `retry` that would create try 4 or more needs the owner
export const EVENTS_MAX = 500; // per run, oldest dropped
export const FLOW_VERSIONS_MAX = 50; // per flow, oldest dropped
export const RULES_MAX = 12; // per project: a longer list is not followed
export const PROPOSALS_OPEN_MAX = 5; // waiting for the owner, per project
export const PROPOSALS_KEPT = 50; // closed ones
export const MEMOS_MAX = 40; // live ones per project
export const MEMO_DAYS = 14; // a memo nobody opens is gone after this
export const REQUESTS_MAX = 200; // remembered request ids per run
export const CLOSED_RUNS_MAX = 50; // closed runs in GET /api/runs
export const BODY_MAX = 262144; // bytes
export const FILE_MAX = 10485760; // bytes of one evidence file
export const FILES_MAX = 30; // evidence files per try of a step: a full one always has what `done` needs
export const LOG_HEAD = 200000; // characters kept of the output of `wf run`
export const LOG_TAIL = 800000;
export const DIFF_MAX = 1000000; // characters of the diff shown with a gate
export const DIFF_FILE_MAX = 100000; // of one file in it
export const TAIL_LINES = 6; // last lines of a text file, shown on the page
export const WAIT_MAX_S = 25; // one long poll
export const SSE_PING_MS = 15000;
export const START_WAIT_MS = 5000; // CLI waits this long for a server it started
export const SILENT_MS = 300000; // UI shows "quiet for N min"
export const HOOK_TIMEOUT_S = 3; // in settings.local.json
export const HOOK_DEADLINE_MS = 2000; // the client's own limit, below HOOK_TIMEOUT_S
export const HELD_MS = 300000; // unknown agent ids are kept this long
export const GATE_CHECK_MS = 10000; // open gates are compared with the code this often
export const SIGNAL_MS = 30000; // same `doing` again is written only after this

export const RUN_STATUS = Object.freeze(['active', 'done', 'cancelled']);
export const STEP_STATUS = Object.freeze(['pending', 'running', 'done', 'failed', 'skipped']);
export const DECISION_STATUS = Object.freeze(['open', 'answered', 'void']);
export const DECISION_KINDS = Object.freeze(['ask', 'gate', 'skip', 'retry']);
export const PERMIT_KINDS = Object.freeze(['gate', 'skip', 'retry']); // option 0 = approved
export const AGENT_STATUS = Object.freeze(['running', 'done', 'failed', 'lost']);
export const EVENT_TYPES = Object.freeze([
  'new', 'plan', 'start', 'note', 'done', 'fail', 'skip', 'retry', 'reset',
  'ask', 'gate', 'stale', 'answer', 'finish', 'cancel', 'reopen',
]);
export const COMMANDS = Object.freeze([
  'new', 'plan', 'take', 'start', 'note', 'done', 'fail', 'skip', 'retry', 'agent', 'ask', 'finish', 'cancel', 'flow',
]);
export const PROJECT_COMMANDS = Object.freeze(['rule', 'memo']); // about a project, not one run
export const HOOK_COMMANDS = Object.freeze(['agent', 'touch', 'delivered']); // what handleHook may return
export const AGENT_ACTIONS = Object.freeze(['start', 'doing', 'done', 'fail']); // wf agent, /api/cmd
export const HOOK_AGENT_ACTIONS = Object.freeze(['start', 'link', 'doing', 'done', 'fail', 'lost']); // handleHook only
export const SKILL_MARKS = Object.freeze([APP, OLD_APP].map((name) => `<!-- ${name} -->`)); // a line of skill/SKILL.md: this file is ours
export const GUARD_FILES = Object.freeze([APP, OLD_APP].map((name) => `.${name}.json`)); // the first one that exists counts
export const HOOK_FILE = 'src/hook-client.mjs'; // a settings hook is ours when args[0] ends with '/' + this

export const LABELS = Object.freeze({
  run: Object.freeze({ active: 'Running', done: 'Done', cancelled: 'Cancelled' }),
  step: Object.freeze({ pending: 'Upcoming', running: 'Working', done: 'Done', failed: 'Failed', skipped: 'Skipped' }),
  ready: 'Ready',
  waiting: 'Waiting for you',
  agent: Object.freeze({ running: 'Working', done: 'Done', failed: 'Failed', lost: 'Lost' }),
  proof: Object.freeze({ log: 'Command log', image: 'Screenshot' }),
});

const permit = (yes, yesEffect, no, noEffect) => Object.freeze([
  Object.freeze({ label: yes, effect: yesEffect }),
  Object.freeze({ label: no, effect: noEffect }),
]);
export const PERMIT_OPTIONS = Object.freeze({
  gate: permit('Approve', 'The agent may do this step', 'Decline', 'The agent fixes it and asks again'),
  skip: permit('Allow skip', 'This step is not done', 'Decline', 'The agent must do this step'),
  retry: permit('Allow retry', 'One more try', 'Decline', 'The agent finds another way'),
});
export const permitQuestion = (kind, title, nextTry) => ({
  gate: `Allow "${title}"?`,
  skip: `Skip "${title}"?`,
  retry: `Try "${title}" again, try ${nextTry}?`,
})[kind];
export const PERMIT_WHY = Object.freeze({
  gate: 'This step needs your approval first',
  retry: `Tried ${MAX_FREE_TRIES} times or more`,
}); // used when the agent gave no text; skip always has a reason

export const FLOW_VERDICTS = Object.freeze(['saved', 'keep', 'none']); // run.flow.verdict, null while undecided
export const PROOF_KINDS = Object.freeze(['log', 'image']); // step.proof: recorded by `wf run`; a picture
export const PROOF_LABELS = Object.freeze({ log: 'a command log (wf run)', image: 'a screenshot (--file)' });
export const FILE_SOURCES = Object.freeze(['run', 'file']); // recorded by `wf run`, or handed in by the agent
export const DIFF_SOURCE = 'diff'; // taken by the server when a gate is asked; not evidence of the agent
export const RUN_ID_RE = /^r[0-9a-z]{3,5}$/;
export const STEP_ID_RE = /^[a-z][a-z0-9_-]{0,15}$/;
export const DECISION_ID_RE = /^(r[0-9a-z]{3,5})-d([1-9]\d*)$/; // group 1 = run id
export const AGENT_ID_RE = /^a[1-9]\d*$/; // unique inside one run
export const FILE_ID_RE = /^f[1-9]\d*$/; // unique inside one run
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// Titles that force gate: true. Test only on NFC text. \b does not work next to "á". Both languages: a gate must not depend on the language of the title.
export const GATE_RE = /(?<![\p{L}\p{N}])(?:prod|production|publish|release|migrate|delete|xoá|xóa|phát\s+hành)(?![\p{L}\p{N}])/iu;
/** `Fix bug`, `fix-bug` and `fixbug` are one kind of job. */
export const flowKey = (kind) => {
  const text = String(kind).normalize('NFC').toLowerCase();
  return text.replace(/[^\p{L}\p{N}]/gu, '') || text.trim();
};
// Facts of one job that must not enter a flow: versions, issue numbers, commits, file:line, test counts.
export const FLOW_DETAIL_RE = /(?<![\p{L}\p{N}.])(?:v\d+(?:\.\d+)+|v\d{2,}|\d+\.\d+\.\d+|(?:alpha|beta|rc)[.-]?\d+|(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,40}|\d{2,}\/\d{2,}|[\w./-]+\.\w+:\d+)(?![\p{L}\p{N}])|#\d+/iu;
// Agent tool description: "[r7k2/s3.2] Short name" -> group 1 = ref, group 2 = agent name.
export const AGENT_REF_RE = /^\[([^\]\s]+)\]\s*(.*)$/u;
// One plain wf command that only reports: never blocked by the Bash guard. `wf run` is not one, it runs what follows.
export const WF_ONLY_RE = /^[ \t]*wf[ \t]+(?:new|plan|take|start|note|done|fail|skip|retry|agent|ask|wait|status|brief|finish|cancel|flow|rule|memo|ui|guide)(?:[ \t][^;&|`$<>()\n\r]*)?$/;

export const EXIT = Object.freeze({ ok: 0, rule: 2, waiting: 3, server: 4 });

const e = (exit, http, message) => Object.freeze({ exit, http, message });
// {name} is filled from the params of WfError.
export const ERRORS = Object.freeze({
  // input
  E_USAGE: e(2, 400, '{what}: wrong call, see wf --help'),
  E_JSON: e(2, 400, 'bad JSON: {what}'),
  E_CMD: e(2, 400, '{what}: no such command'),
  E_TYPE: e(2, 400, '{field}: wrong type, needs {need}'),
  E_EMPTY: e(2, 400, '{field}: is empty, write it'),
  E_LINE: e(2, 400, '{field}: one line only, no control characters'),
  E_LONG: e(2, 400, '{field} {length}/{limit}: rewrite it shorter'),
  E_COUNT: e(2, 400, '{field}: has {length}, needs {min}-{max}'),
  E_ID: e(2, 400, '{what}: bad id, start with a-z, only a-z 0-9 _ -, at most 16'),
  E_REF: e(2, 400, '{what}: bad ref, write it like r7k2/s3.2'),
  E_NEED_TRY: e(2, 400, '{ref}: the try is missing, use {current}'),
  E_OPTION: e(2, 400, '{what}: choose a number from 0 to {max}'),
  E_DUP: e(2, 400, '{what}: duplicate id, change it'),
  E_DEP: e(2, 400, '{step}: there is no step {dep}'),
  E_CYCLE: e(2, 400, '{what}: the steps wait in a circle, drop one of the deps'),
  // not found
  E_NO_RUN: e(2, 404, '{run}: no such run, see wf status'),
  E_NO_STEP: e(2, 404, '{ref}: no such step, see wf status {run}'),
  E_NO_DECISION: e(2, 404, '{decision}: no such question'),
  E_NO_AGENT: e(2, 404, '{ref}: no agent "{agent}" is running'),
  E_NO_FLOW: e(2, 404, '{kind}: no flow yet, see wf flow'),
  E_NO_VERSION: e(2, 404, '{kind}: cannot go back to v{n}'),
  E_NO_FILE: e(2, 404, '{file}: no such file, or it was cleaned up'),
  E_ROUTE: e(2, 404, '{what}: no such path'),
  // rules
  E_RUN_CLOSED: e(2, 409, '{run}: is closed, make a new run with wf new'),
  E_OLD_TRY: e(2, 409, '{ref}: old try, the step is at {current}'),
  E_STATE: e(2, 409, '{ref}: is {status}, needs {need}'),
  E_DEPS: e(2, 409, '{ref}: finish {deps} first'),
  E_OPEN: e(2, 409, '{ref}: {decision} is not answered yet, run wf wait {decision}'),
  E_NEED_NOTE: e(2, 409, '{ref}: the owner declined {decision}, add {flag} and say what changed'),
  E_STALE: e(2, 409, '{ref}: the approval expired, the code changed after you asked ({what}). wf retry the step that is no longer true, or check the new version and wf start with a new --note'),
  E_PROOF: e(2, 409, '{ref}: still needs {missing}. Command: wf run {ref} -- <command>. A picture or log you have: wf done ... --file <file>'),
  E_FILES: e(2, 409, '{ref}: has all {max} evidence files, wf done works now'),
  E_BUSY: e(2, 409, '{ref}: later step {step} is running, wait for it or wf fail it first'),
  E_UNFINISHED: e(2, 409, '{run}: {steps} left, finish them or wf cancel'),
  E_REV: e(2, 409, '{run}: the plan is at rev {rev}, see wf status {run} and edit again'),
  E_LOCKED: e(2, 409, '{step}: has run, it cannot be changed or dropped'),
  E_GATE_KEPT: e(2, 409, '{step}: is a gate, it cannot be dropped'),
  E_ID_USED: e(2, 409, '{step}: this id was dropped, use a new one'),
  E_REASON: e(2, 400, '{decision}: declining needs a reason, the agent works from it'),
  E_ANSWERED: e(2, 409, '{decision}: already answered'),
  E_VOID: e(2, 409, '{decision}: no longer asked, see wf status {run}'),
  E_FLOW: e(2, 409, '{kind}: has flow v{n}. Adapt the JSON below to this job, keep the step ids, then wf new again'),
  E_FLOW_KIND: e(2, 409, '{kind}: no flow yet. There are: {kinds}. Same kind of job: use that kind. A new kind: add "flow": "new"'),
  E_FLOW_GATE: e(2, 409, '{steps}: gate of the flow, keep it. Not needed this time: wf skip, the owner decides'),
  E_FLOW_BASE: e(2, 409, '{kind}: the flow is at v{n}. Merge into the JSON below, then save with "base": {n}'),
  E_FLOW_SAME: e(2, 409, '{kind}: same as v{n}, use wf finish {run} --keep'),
  E_FLOW_DETAIL: e(2, 400, '{field}: "{what}" is a detail of one job, write it for every time'),
  E_FLOW_END: e(2, 409, '{run}: settle flow {kind} before you close'),
  E_NO_RULE: e(2, 404, '{rule}: no such rule, see wf rule'),
  E_RULE_SAME: e(2, 409, '{rule}: this rule exists already'),
  E_RULE_FULL: e(2, 409, '{max} rules is the limit: propose to change or drop an old one'),
  E_RULE_WAIT: e(2, 409, '{count} proposals wait for the owner: propose more after they are answered'),
  E_RULE_REFUSED: e(2, 409, '{proposal}: the owner declined the same proposal ({note})'),
  E_NO_PROPOSAL: e(2, 404, '{proposal}: no such proposal, or it is answered'),
  E_NO_MEMO: e(2, 404, '{memo}: no such memo, see wf memo'),
  E_MEMO_FULL: e(2, 409, '{max} memos is the limit: merge some, or drop what is no longer true with wf memo drop'),
  E_SECRET: e(2, 400, '{field}: holds a key or password, write it without'),
  // hooks and install
  E_AGENT_REF: e(2, 409, 'the agent description must be "[{ref}] Short name"'),
  E_AGENT_NAME: e(2, 409, '{ref}: agent "{agent}" is running, choose another name'),
  E_GUARD: e(2, 409, 'command blocked by /{pattern}/: first run wf start <gate step> as its own command (new session: wf take <run> before that)'),
  E_GUARD_STEP: e(2, 409, 'command blocked by /{pattern}/: opens only while a gate step whose title matches /{step}/ runs. At that step, first wf start it as its own command (new session: wf take <run> before that)'),
  E_GUARD_DOWN: e(2, 503, 'command blocked by /{pattern}/: the server does not answer, run wf status and try again'),
  E_GUARD_CONFIG: e(2, 409, '{file} is broken: {what}. Fix the file and try again'),
  E_SETTINGS: e(2, 409, '{file}: bad JSON, fix it by hand and run again'),
  E_SKILL: e(2, 409, '{file}: another skill is named wf, rename it first'),
  E_CONFIRM: e(2, 409, 'nothing written: check it, then add --yes'),
  // HTTP
  E_HOST: e(2, 403, 'unknown Host'),
  E_ORIGIN: e(2, 403, 'unknown Origin'),
  E_HEADER: e(2, 403, 'needs Content-Type application/json and X-Lazyflow: 1'),
  E_OWNER: e(2, 403, 'only the owner can do this, on the page'),
  E_FILE_BIG: e(2, 413, '{file}: over {max} MB, hand in a smaller one'),
  E_BODY: e(2, 413, 'the body is too large'),
  // server
  E_DOWN: e(4, 503, 'cannot start the server: run wf serve in a terminal outside the sandbox, see {log}'),
  E_SANDBOX: e(4, 503, 'the sandbox blocks the network. Codex: add -c sandbox_workspace_write.network_access=true (opens the whole network)'),
  E_PORT: e(4, 503, 'another program holds port {port}: set another WF_PORT'),
  E_HOME: e(4, 503, 'the server uses {home}: set WF_HOME to the same or change WF_PORT'),
  E_OTHER_PORT: e(4, 503, 'the server of {home} is on port {port}: set WF_PORT={port}'),
  E_VERSION: e(4, 503, 'old server: run wf stop and try again'),
  E_INTERNAL: e(4, 500, 'error in the server, see {log}'),
});

/** message is always "<code> <text>". Every param is also a property of the error. */
export class WfError extends Error {
  constructor(code, params = {}) {
    const def = ERRORS[code];
    if (!def) throw new TypeError(`unknown error code ${code}`);
    const shown = params.at && params.field ? { ...params, field: `${params.at}.${params.field}` } : params;
    const text = def.message.replace(/\{(\w+)\}/g, (_, key) => String(shown[key] ?? '?'));
    super(`${code} ${text}`);
    this.name = 'WfError';
    this.params = { ...params };
    Object.assign(this, params);
    this.code = code;
    this.exit = def.exit;
    this.http = def.http;
  }

  /** The `error` object of an HTTP reply. */
  toJSON() {
    return { ...this.params, code: this.code, message: this.message };
  }
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
export const graphemes = (text) => Array.from(segmenter.segment(text), (s) => s.segment);

// Control characters, line/paragraph separators, bidi overrides.
const BAD_CHARS_RE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/**
 * Text written by an agent or the owner. Returns the trimmed NFC string, throws WfError otherwise.
 * Never shortens. `at` names the item in a list ("s3", "options[1]") and only changes the message.
 */
export function checkText(field, value, at) {
  const limit = LIMITS[field];
  if (limit === undefined) throw new TypeError(`unknown text field ${field}`);
  const where = at === undefined ? {} : { at };
  if (typeof value !== 'string') throw new WfError('E_TYPE', { field, need: 'text', ...where });
  const text = value.normalize('NFC').trim();
  const length = graphemes(text).length;
  const params = { field, length, limit, ...where };
  if (length === 0) throw new WfError('E_EMPTY', params);
  if (BAD_CHARS_RE.test(text) || !text.isWellFormed()) throw new WfError('E_LINE', params);
  if (length > limit) throw new WfError('E_LONG', params);
  return text;
}

/** Machine-made text only (agent.doing from hooks, agent.kind): one line, cut to the limit with "…". */
export function clip(text, limit) {
  const clean = String(text ?? '').toWellFormed().normalize('NFC')
    .replace(new RegExp(BAD_CHARS_RE.source, 'gu'), ' ').replace(/\s+/gu, ' ').trim();
  const parts = graphemes(clean);
  return parts.length <= limit ? clean : `${parts.slice(0, limit - 1).join('').trimEnd()}…`;
}

/** "r7k2/s3.2" -> {run:'r7k2', step:'s3', try:2}; "r7k2/s3" -> try null. Throws E_REF. */
export function parseRef(text) {
  const [run, rest, ...extra] = typeof text === 'string' ? text.split('/') : [];
  const [step, number, ...more] = (rest ?? '').split('.');
  const ok = !extra.length && !more.length && RUN_ID_RE.test(run ?? '') && STEP_ID_RE.test(step)
    && (number === undefined || /^[1-9]\d{0,3}$/.test(number));
  if (!ok) throw new WfError('E_REF', { what: clip(text, 40) || '(empty)' });
  return { run, step, try: number === undefined ? null : Number(number) };
}

/** Inverse of parseRef; a missing or null try is left out. */
export function formatRef({ run, step, try: number }) {
  const text = number == null ? `${run}/${step}` : `${run}/${step}.${number}`;
  parseRef(text);
  return text;
}

const closed = (step) => step.status === 'done' || step.status === 'skipped';
const latest = (times) => times.reduce((a, b) => (b > a ? b : a));

/** Derived step fields, never stored. Returns Map(step id -> {layer, ready, waiting, signalAt}). Needs an acyclic run. */
export function deriveSteps(run) {
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  const layers = new Map();
  const layerOf = (id) => {
    if (!layers.has(id)) {
      const { deps } = byId.get(id);
      layers.set(id, deps.length ? 1 + Math.max(...deps.map(layerOf)) : 0);
    }
    return layers.get(id);
  };
  const live = run.status === 'active';
  return new Map(run.steps.map((s) => {
    const waiting = live && run.decisions.some((d) => d.step === s.id && d.status === 'open');
    const cards = run.agents.filter((a) => a.step === s.id && a.try === s.try);
    return [s.id, {
      layer: layerOf(s.id),
      ready: live && !waiting && s.status === 'pending' && s.deps.every((id) => closed(byId.get(id))),
      waiting,
      signalAt: s.status === 'running' ? latest([s.updatedAt, ...cards.map((a) => a.updatedAt)]) : null,
    }];
  }));
}

/** Evidence of a step in its current try. */
export const filesOf = (run, step) => run.files.filter((f) => f.step === step.id && f.try === step.try && f.source !== DIFF_SOURCE);
/** What changed in the code since the run began, taken when this gate was asked; or null. */
export const diffOf = (run, d) => run.files.find((f) => f.source === DIFF_SOURCE && f.step === d.step && f.try === d.try && f.at === d.askedAt) ?? null;

/** Files of a git diff: [{path, kind: 'new'|'deleted'|'changed', binary, add, del, lines}]. `lines` start at the first hunk. */
export function parseDiff(text) {
  const files = [];
  let file = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { // no renames, so both names are the same
      const names = line.slice('diff --git '.length);
      file = { path: names.startsWith('a/') ? names.slice(2, (names.length - 1) / 2) : names, kind: 'changed', binary: false, add: 0, del: 0, lines: [] };
      files.push(file);
    } else if (!file) continue;
    else if (file.lines.length || line.startsWith('@@')) {
      file.lines.push(line);
      if (line[0] === '+') file.add += 1;
      if (line[0] === '-') file.del += 1;
    } else if (line.startsWith('new file')) file.kind = 'new';
    else if (line.startsWith('deleted file')) file.kind = 'deleted';
    else if (line.startsWith('Binary files')) file.binary = true;
  }
  for (const f of files) if (f.lines.at(-1) === '') f.lines.pop();
  return files;
}

const PROOF_IS = { log: (f) => f.source === 'run', image: (f) => f.type.startsWith('image/') };
/** Kinds of evidence the step asks for and does not have in its current try. */
export const missingProof = (run, step) => step.proof.filter((kind) => !filesOf(run, step).some(PROOF_IS[kind]));
/** What still keeps a step from closing, in words; null when nothing does. */
export function proofGap(run, step) {
  const missing = missingProof(run, step).map((kind) => PROOF_LABELS[kind]);
  if (missing.length) return missing.join(', ');
  return step.accept && !filesOf(run, step).length ? 'evidence for "done when"' : null;
}
/** A full step still takes a file of a kind it lacks, so it can always close. */
export const hasRoom = (run, step, file) => filesOf(run, step).length < FILES_MAX || missingProof(run, step).some((kind) => PROOF_IS[kind](file));

/** Why the owner reopened this step, until it is closed again; else null. */
export function reopenReason(run, step) {
  const last = run.events.findLast((ev) => ev.step === step.id && ['reopen', 'done', 'skip'].includes(ev.type));
  return last?.type === 'reopen' ? last.text : null;
}

/** `1 step`, `2 steps`. */
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const progressOf = (run) => ({ done: run.steps.filter(closed).length, total: run.steps.length });
export const openCount = (run) => run.decisions.filter((d) => d.status === 'open').length;

/** Body of GET /api/runs/:id. `now` is an ISO string. */
export function toSnapshot(run, now) {
  const derived = deriveSteps(run);
  return {
    ...run,
    steps: run.steps.map((s) => ({ ...s, ...derived.get(s.id) })),
    now,
    progress: progressOf(run),
    open: openCount(run),
  };
}

/** One item of GET /api/runs. */
export function toListItem(run) {
  const { id, goal, kind, status, cwd, session, rev, seq, createdAt, updatedAt } = run;
  return {
    id, goal, kind, status, cwd, project: run.flow?.project ?? cwd, session, rev, seq, createdAt, updatedAt,
    progress: progressOf(run),
    open: openCount(run),
    running: run.steps.filter((s) => s.status === 'running').length,
  };
}
