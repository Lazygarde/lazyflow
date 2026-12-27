// State machine. Pure: no clock, no I/O, the input entry is never changed. SPEC section 4.
// entry = the stored form: { v, run, meta: { requests, gateIds, removedIds, delivered } }.
import {
  AGENT_ACTIONS, COMMANDS, COUNTS, DIFF_SOURCE, ENV, EVENTS_MAX, EXIT, FILES_MAX, FILE_SOURCES, GATE_RE, LIMITS, MAX_FREE_TRIES, PERMIT_KINDS, PERMIT_OPTIONS,
  PERMIT_WHY, PROOF_KINDS, PROTOCOL, STEP_ID_RE, WfError, checkText, clip, deriveSteps, filesOf, formatRef, hasRoom, parseRef, plural, permitQuestion,
  proofGap, reopenReason,
} from './contract.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => clip(typeof v === 'string' ? v : JSON.stringify(v), 40) || '(empty)';
const isClosed = (s) => s.status === 'done' || s.status === 'skipped';
const isPermit = (d) => PERMIT_KINDS.includes(d.kind);
const isApproved = (d) => isPermit(d) && d.status === 'answered' && d.answer.option === 0;
const optional = (field, value) => (value == null ? null : checkText(field, value));
const refOf = (run, step) => formatRef({ run: run.id, step: step.id, try: step.try });
const stepOf = (run, id) => run.steps.find((s) => s.id === id);

export const readyRefs = (run) => {
  const derived = deriveSteps(run);
  return run.steps.filter((s) => derived.get(s.id).ready).map((s) => refOf(run, s));
};

// ---- input ----

function checkCount(field, list, { min, max }) {
  if (!Array.isArray(list)) throw new WfError('E_TYPE', { field, need: 'a list' });
  if (list.length < min || list.length > max) throw new WfError('E_COUNT', { field, length: list.length, min, max });
}

/** Runs every check, then throws the first text error with the others in `more`. */
export function textCollector() {
  const errors = [];
  return {
    text(field, value, at) {
      try { return checkText(field, value, at); } catch (err) {
        if (!(err instanceof WfError)) throw err;
        errors.push(err);
        return null;
      }
    },
    finish() {
      const [first, ...rest] = errors;
      if (!first) return;
      throw rest.length ? new WfError(first.code, { ...first.params, more: rest.map((x) => x.message) }) : first;
    },
  };
}

function findCycle(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const finished = new Set();
  const visit = (id, path) => {
    if (path.includes(id)) return [...path.slice(path.indexOf(id)), id];
    if (finished.has(id)) return null;
    for (const dep of byId.get(id).deps) {
      const cycle = visit(dep, [...path, id]);
      if (cycle) return cycle;
    }
    finished.add(id);
    return null;
  };
  for (const s of steps) {
    const cycle = visit(s.id, []);
    if (cycle) return cycle;
  }
  return null;
}

/** Order: counts, texts, ids, deps, cycle. Returns [{id, title, deps, gate, accept, proof}]; `gateIds` stay gates forever. */
export function parseSteps(input, texts, gateIds = []) {
  checkCount('steps', input, COUNTS.steps);
  input.forEach((s, i) => {
    if (!isObject(s)) throw new WfError('E_TYPE', { field: `steps[${i}]`, need: '{id, title, deps, gate, accept, proof}' });
  });
  const nameOf = (s, i) => (typeof s.id === 'string' && STEP_ID_RE.test(s.id) ? s.id : `steps[${i}]`);
  const titles = input.map((s, i) => texts.text('title', s.title, nameOf(s, i)));
  const accepts = input.map((s, i) => (s.accept == null ? null : texts.text('accept', s.accept, nameOf(s, i))));
  texts.finish();
  const ids = new Set();
  for (const { id } of input) {
    if (typeof id !== 'string' || !STEP_ID_RE.test(id)) throw new WfError('E_ID', { what: show(id) });
    if (ids.has(id)) throw new WfError('E_DUP', { what: id });
    ids.add(id);
  }
  const steps = input.map((s, i) => {
    const deps = s.deps ?? [];
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string')) {
      throw new WfError('E_TYPE', { field: 'deps', need: 'a list of ids', at: s.id });
    }
    if (s.gate != null && typeof s.gate !== 'boolean') throw new WfError('E_TYPE', { field: 'gate', need: 'true or false', at: s.id });
    if (s.proof != null && !(Array.isArray(s.proof) && s.proof.every((kind) => PROOF_KINDS.includes(kind)))) {
      throw new WfError('E_TYPE', { field: 'proof', need: `a list of ${PROOF_KINDS.join(', ')}`, at: s.id });
    }
    const gate = s.gate === true || GATE_RE.test(titles[i]) || gateIds.includes(s.id);
    return { id: s.id, title: titles[i], deps: [...new Set(deps)], gate, accept: accepts[i], proof: PROOF_KINDS.filter((kind) => s.proof?.includes(kind)) };
  });
  for (const s of steps) for (const dep of s.deps) if (!ids.has(dep)) throw new WfError('E_DEP', { step: s.id, dep: show(dep) });
  const cycle = findCycle(steps);
  if (cycle) throw new WfError('E_CYCLE', { what: cycle.join(' > ') });
  return steps;
}

/** A step that says nothing about `accept` or `proof` keeps what it had; `null` removes it. */
export function inheritProof(steps, input, old = []) {
  return steps.map((s, i) => {
    const had = old.find((x) => x.id === s.id);
    if (!had) return s;
    return { ...s, accept: input[i].accept === undefined ? had.accept : s.accept, proof: input[i].proof === undefined ? had.proof : s.proof };
  });
}

// ---- changes on a draft. A draft is a private clone, so a rejected command leaves nothing behind. ----

const newStep = (s, now) => ({
  ...s, status: 'pending', try: 1, actor: null, note: null, evidence: null, reason: null, startedAt: null, endedAt: null, updatedAt: now,
});

function addEvent(run, now, type, step, fields = {}) {
  run.events.push({
    seq: run.seq + 1, at: now, type, step: step?.id ?? null, try: step?.try ?? null, actor: step?.actor ?? null,
    text: null, evidence: null, decision: null, ...fields,
  });
}

function finalize(entry, now) {
  const { run } = entry;
  run.seq += 1;
  run.updatedAt = now;
  if (run.events.length > EVENTS_MAX) run.events.splice(0, run.events.length - EVENTS_MAX);
  return entry;
}

/** Voids the decisions that match and marks their steps as changed. */
function voidDecisions(run, now, match) {
  for (const d of run.decisions) {
    if (d.status === 'void' || !match(d)) continue;
    d.status = 'void';
    const step = stepOf(run, d.step);
    if (step) step.updatedAt = now;
  }
}
const voidOpen = (run, now, id) => voidDecisions(run, now, (d) => d.step === id && d.status === 'open');
/** Open decisions, and approvals that would still count for the step's current try. */
const voidOpenAndApproved = (run, now, step) => voidDecisions(run, now, (d) => d.step === step.id
  && (d.status === 'open' || (d.try === step.try && isApproved(d))));

function closeCards(run, now, status, match = () => true) {
  for (const card of run.agents) if (card.status === 'running' && match(card)) Object.assign(card, { status, updatedAt: now, endedAt: now });
}

function openDecision(run, now, step, { kind, q, why, options, rec }) {
  const decision = {
    id: `${run.id}-d${run.decisions.length + 1}`, step: step.id, try: step.try, kind, q, why,
    options: options.map(({ label, effect }) => ({ label, effect })), rec,
    answer: null, status: 'open', askedAt: now, answeredAt: null,
  };
  run.decisions.push(decision);
  step.updatedAt = now;
  addEvent(run, now, kind === 'ask' ? 'ask' : 'gate', step, { text: q, decision: decision.id });
  return decision;
}

/** The one rule for gate, skip and retry. Returns null when approved, else the exit 3 reply. */
function permit({ run, meta, now, codeState }, step, kind, text) {
  const mine = run.decisions.filter((d) => d.step === step.id && d.try === step.try && d.kind === kind);
  const last = mine.findLast((d) => d.status !== 'void');
  if (last && isApproved(last)) return null;
  const what = last ? undefined : meta.stale?.[mine.at(-1)?.id];
  if (what && (text === null || text === mine.at(-1).why)) throw new WfError('E_STALE', { ref: refOf(run, step), what });
  let decision = last;
  const wrote = last?.status !== 'open';
  if (wrote) {
    if (last && (text === null || text === last.why)) {
      throw new WfError('E_NEED_NOTE', { ref: refOf(run, step), decision: last.id, flag: kind === 'gate' ? '--note' : '--reason' });
    }
    voidDecisions(run, now, (d) => d.step === step.id && d.status === 'open' && isPermit(d));
    decision = openDecision(run, now, step, {
      kind, q: permitQuestion(kind, step.title, step.try + 1),
      why: text ?? (kind === 'retry' ? step.reason : null) ?? PERMIT_WHY[kind],
      options: PERMIT_OPTIONS[kind], rec: null,
    });
    if (kind === 'gate' && codeState) meta.gateStates = { ...meta.gateStates, [decision.id]: codeState };
  }
  return {
    exit: EXIT.waiting, wrote, data: { ref: refOf(run, step), decision: decision.id },
    lines: [`waiting for the owner: ${decision.id}: ${decision.q}`, `run: wf wait ${decision.id}, once approved run the same command again`],
  };
}

function downstream(run, id) {
  const found = new Set([id]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const s of run.steps) if (s.deps.some((d) => found.has(d))) found.add(s.id);
  }
  found.delete(id);
  return run.steps.filter((s) => found.has(s.id));
}

function resetStep(run, now, step, isTarget, reason, by = null) {
  const { actor, status } = step;
  if (isTarget || step.startedAt !== null) step.try += 1;
  if (isTarget || status !== 'pending') {
    Object.assign(step, { status: 'pending', actor: null, note: null, evidence: null, reason: null, startedAt: null, endedAt: null, updatedAt: now });
    addEvent(run, now, isTarget ? (by ? 'reopen' : 'retry') : 'reset', step, { actor: (isTarget && by) || actor, text: reason });
  }
  closeCards(run, now, 'lost', (a) => a.step === step.id);
  voidOpenAndApproved(run, now, step);
}

function startCard(run, now, step, { name, kind = 'cli', toolUseId = null }) {
  const same = run.agents.find((a) => a.step === step.id && a.try === step.try && a.name === name && a.status === 'running');
  if (same) return same;
  const card = {
    id: `a${run.agents.length + 1}`, step: step.id, try: step.try, name, kind, status: 'running', doing: null,
    toolUseId, agentId: null, startedAt: now, updatedAt: now, endedAt: null,
  };
  run.agents.push(card);
  return card;
}

// ---- commands ----

const planLines = (run, ready) => {
  const gates = run.steps.filter((s) => s.gate).map((s) => s.id);
  return [`${run.id} rev ${run.rev}, ${plural(run.steps.length, 'step')}`, gates.length && `gates: ${gates.join(', ')}`, readyLine(ready)].filter(Boolean);
};
const readyLine = (ready) => (ready.length ? `ready: ${ready.join(', ')}` : null);
/** Last line of `done` and `skip`. */
const nextLine = (run, ready) => (run.steps.every(isClosed) ? `no steps left: wf finish ${run.id}` : readyLine(ready));
const reply = (lines, data = {}) => ({ exit: EXIT.ok, wrote: true, lines: lines.filter(Boolean), data });

/** Step of `args.ref`, with a current try. */
function target({ run }, args, needTry) {
  const ref = parseRef(args.ref);
  const step = stepOf(run, ref.step);
  if (!step) throw new WfError('E_NO_STEP', { ref: args.ref, run: run.id });
  if (ref.try === null && needTry) throw new WfError('E_NEED_TRY', { ref: args.ref, current: refOf(run, step) });
  if (ref.try !== null && ref.try !== step.try) throw new WfError('E_OLD_TRY', { ref: args.ref, current: refOf(run, step) });
  return step;
}
function need(run, step, ...statuses) {
  if (!statuses.includes(step.status)) throw new WfError('E_STATE', { ref: refOf(run, step), status: step.status, need: statuses.join(', ') });
}

const HANDLERS = {
  plan(ctx, args) {
    const { run, meta, now } = ctx;
    const steps = inheritProof(parseSteps(args.steps, textCollector(), meta.gateIds), args.steps, run.steps);
    if (!Number.isInteger(args.rev)) throw new WfError('E_TYPE', { field: 'rev', need: 'a number' });
    if (args.rev !== run.rev) throw new WfError('E_REV', { run: run.id, rev: run.rev });
    const input = new Map(steps.map((s) => [s.id, s]));
    const same = (a, b) => a.title === b.title && a.gate === b.gate && a.accept === b.accept && a.proof.join() === b.proof.join()
      && a.deps.length === b.deps.length && a.deps.every((d) => b.deps.includes(d));
    for (const old of run.steps) {
      const next = input.get(old.id);
      if (old.status !== 'pending' && !(next && same(old, next))) throw new WfError('E_LOCKED', { step: old.id });
      if (!next && old.gate) throw new WfError('E_GATE_KEPT', { step: old.id });
    }
    for (const s of steps) if (meta.removedIds.includes(s.id)) throw new WfError('E_ID_USED', { step: s.id });

    const before = new Map(run.steps.map((s) => [s.id, s]));
    const removed = run.steps.filter((s) => !input.has(s.id)).map((s) => s.id);
    for (const id of removed) voidOpen(run, now, id);
    run.steps = steps.map((s) => {
      const old = before.get(s.id);
      if (!old) return newStep(s, now);
      if (same(old, s)) return old;
      return { ...old, ...s, updatedAt: now };
    });
    for (const s of run.steps) if (before.has(s.id) && s !== before.get(s.id)) voidOpenAndApproved(run, now, s);
    meta.removedIds.push(...removed);
    rememberGates(ctx);
    run.rev += 1;
    addEvent(run, now, 'plan', null, { text: `rev ${run.rev}` });
    const ready = readyRefs(run);
    return reply(planLines(run, ready), { rev: run.rev, ready });
  },

  take({ run, session }) {
    if (session === null) throw new WfError('E_USAGE', { what: `wf take: missing ${ENV.session}` });
    const wrote = run.session !== session;
    run.session = session;
    return { ...reply([`${run.id} taken`]), wrote };
  },

  start(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args);
    need(run, step, 'pending');
    const note = optional('note', args.note);
    const actor = optional('agentName', args.as) ?? 'main';
    const missing = step.deps.filter((id) => !isClosed(stepOf(run, id)));
    if (missing.length) throw new WfError('E_DEPS', { ref: refOf(run, step), deps: missing.join(', ') });
    const wait = step.gate ? permit(ctx, step, 'gate', note) : null;
    if (wait) return wait;
    Object.assign(step, { status: 'running', actor, note, startedAt: now, updatedAt: now });
    addEvent(run, now, 'start', step, { text: note });
    const ref = refOf(run, step);
    const again = reopenReason(run, step);
    return reply([
      `${ref} started: ${step.title}`, step.accept && `done when: ${step.accept}`,
      step.proof.length && `needs: ${proofGap(run, step)}`, again && `the owner reopened it: ${again}`,
    ], { ref });
  },

  note(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args, true);
    need(run, step, 'running');
    const actor = optional('agentName', args.as) ?? step.actor;
    Object.assign(step, { note: checkText('note', args.note), updatedAt: now });
    addEvent(run, now, 'note', step, { text: step.note, actor });
    const ref = refOf(run, step);
    return reply([`${ref} noted`], { ref });
  },

  done(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args, true);
    need(run, step, 'running');
    const note = checkText('note', args.note);
    const evidence = checkText('evidence', args.evidence);
    const ref = refOf(run, step);
    const open = run.decisions.find((d) => d.step === step.id && d.status === 'open');
    if (open) throw new WfError('E_OPEN', { ref, decision: open.id });
    const missing = proofGap(run, step);
    if (missing) throw new WfError('E_PROOF', { ref, missing });
    Object.assign(step, { status: 'done', note, evidence, endedAt: now, updatedAt: now });
    addEvent(run, now, 'done', step, { text: note, evidence });
    const ready = readyRefs(run);
    return reply([`${ref} done`, nextLine(run, ready)], { ref, ready });
  },

  fail(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args, true);
    need(run, step, 'running');
    Object.assign(step, { status: 'failed', reason: checkText('reason', args.reason), endedAt: now, updatedAt: now });
    voidOpen(run, now, step.id);
    addEvent(run, now, 'fail', step, { text: step.reason });
    const ref = refOf(run, step);
    return reply([`${ref} failed: wf retry, wf skip or wf ask`], { ref });
  },

  skip(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args);
    need(run, step, 'pending', 'failed');
    const reason = checkText('reason', args.reason);
    const wait = step.gate ? permit(ctx, step, 'skip', reason) : null;
    if (wait) return wait;
    Object.assign(step, { status: 'skipped', reason, endedAt: now, updatedAt: now });
    voidOpen(run, now, step.id);
    closeCards(run, now, 'lost', (a) => a.step === step.id);
    addEvent(run, now, 'skip', step, { text: reason });
    const ref = refOf(run, step);
    const ready = readyRefs(run);
    return reply([`${ref} skipped`, nextLine(run, ready)], { ref, ready });
  },

  retry(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args);
    need(run, step, 'failed', 'done', 'running');
    const reason = optional('reason', args.reason);
    const after = downstream(run, step.id);
    const busy = after.find((s) => s.status === 'running');
    if (busy) throw new WfError('E_BUSY', { ref: refOf(run, step), step: busy.id });
    const wait = step.try >= MAX_FREE_TRIES ? permit(ctx, step, 'retry', reason) : null;
    if (wait) return wait;
    resetStep(run, now, step, true, reason);
    for (const s of after) resetStep(run, now, s, false, null);
    const ref = refOf(run, step);
    const ready = readyRefs(run);
    return reply([`${ref} again`, readyLine(ready)], { ref, ready });
  },

  agent(ctx, args) {
    const { run, now } = ctx;
    if (!AGENT_ACTIONS.includes(args.action)) throw new WfError('E_CMD', { what: `agent ${show(args.action)}` });
    if (args.card != null) throw new WfError('E_CMD', { what: 'agent card' });
    const step = target(ctx, args, true);
    const ref = refOf(run, step);
    if (args.action === 'start') need(run, step, 'running');
    const name = checkText('agentName', args.name);
    let card;
    if (args.action === 'start') card = startCard(run, now, step, { name });
    else {
      card = run.agents.find((a) => a.step === step.id && a.try === step.try && a.name === name && a.status === 'running');
      if (!card) throw new WfError('E_NO_AGENT', { ref, agent: name });
      if (args.action === 'doing') Object.assign(card, { doing: checkText('doing', args.doing), updatedAt: now });
      else closeCards(run, now, args.action === 'done' ? 'done' : 'failed', (a) => a === card);
    }
    return reply([`${name}: ${args.action}`], { ref, card: { ...card } });
  },

  ask(ctx, args) {
    const { run, now } = ctx;
    const step = target(ctx, args, true);
    need(run, step, 'running', 'failed');
    const q = checkText('question', args.q);
    const why = checkText('why', args.why);
    checkCount('options', args.options, COUNTS.options);
    const options = args.options.map((o, i) => {
      if (!isObject(o)) throw new WfError('E_TYPE', { field: `options[${i}]`, need: '{label, effect}' });
      return { label: checkText('optionLabel', o.label, `options[${i}]`), effect: checkText('optionEffect', o.effect, `options[${i}]`) };
    });
    const rec = args.rec ?? null;
    if (rec !== null) checkOption('rec', rec, options);
    const decision = openDecision(run, now, step, { kind: 'ask', q, why, options, rec });
    return reply([`asked ${decision.id}`, `run: wf wait ${decision.id}`], { ref: refOf(run, step), decision: decision.id });
  },

  finish({ run, now, finishFlow }, args) {
    const left = run.steps.filter((s) => !isClosed(s));
    if (left.length) throw new WfError('E_UNFINISHED', { run: run.id, steps: left.map((s) => s.id).join(', ') });
    const open = run.decisions.find((d) => d.status === 'open');
    if (open) throw new WfError('E_OPEN', { ref: run.id, decision: open.id });
    if (run.flow) run.flow = finishFlow(run, args);
    run.status = 'done';
    closeCards(run, now, 'done');
    addEvent(run, now, 'finish', null);
    return reply([`${run.id} done`]);
  },

  cancel({ run, now }, args) {
    const reason = checkText('reason', args.reason);
    run.status = 'cancelled';
    for (const s of run.steps) if (s.status === 'running') Object.assign(s, { status: 'failed', reason, endedAt: now, updatedAt: now });
    voidDecisions(run, now, (d) => d.status === 'open');
    closeCards(run, now, 'lost');
    addEvent(run, now, 'cancel', null, { text: reason });
    return reply([`${run.id} cancelled`]);
  },
};

function rememberGates({ run, meta }) {
  for (const s of run.steps) if (s.gate && !meta.gateIds.includes(s.id)) meta.gateIds.push(s.id);
}

function checkOption(what, option, options) {
  const max = options.length - 1;
  if (!Number.isInteger(option) || option < 0 || option > max) throw new WfError('E_OPTION', { what, max });
}

const body = (run, { exit, lines, data }) => ({ ok: true, exit, lines, data: { run: run.id, seq: run.seq, ...data } });

/** The run id a command is about, or null for `new`. Throws for unknown commands and bad refs. */
export function runIdOf(cmd, args) {
  if (!COMMANDS.includes(cmd)) throw new WfError('E_CMD', { what: show(cmd) });
  if (!isObject(args)) throw new WfError('E_TYPE', { field: 'args', need: '{...}' });
  if (cmd === 'new') return null;
  if (!['plan', 'take', 'finish', 'cancel', 'flow'].includes(cmd)) return parseRef(args.ref).run;
  if (typeof args.run !== 'string') throw new WfError('E_TYPE', { field: 'run', need: 'text' });
  return args.run;
}

/** `wf new`. ctx: {now, session, cwd, url, flow, codeState, project}; flow = {link, version} of pickFlow, project = lines of projectLines. Returns {entry, body}. */
export function createRun(id, args, { now, session = null, cwd, url, flow = null, codeState = null, project = [] }) {
  if (typeof cwd !== 'string' || !cwd) throw new WfError('E_TYPE', { field: 'cwd', need: 'text' });
  checkCount('steps', args.steps, COUNTS.steps);
  const texts = textCollector();
  const goal = texts.text('goal', args.goal);
  const kind = texts.text('kind', args.kind);
  const base = flow?.version?.steps ?? [];
  const steps = inheritProof(parseSteps(args.steps, texts, base.filter((s) => s.gate).map((s) => s.id)), args.steps, base).map((s) => newStep(s, now));
  const run = {
    id, goal, kind, cwd, session, rev: 1, seq: 0, status: 'active',
    flow: flow?.link ?? null, steps, decisions: [], agents: [], files: [], events: [], createdAt: now, updatedAt: now,
  };
  const entry = { v: PROTOCOL, run, meta: { requests: [], gateIds: [], removedIds: [], delivered: [], base: codeState } };
  rememberGates(entry);
  addEvent(run, now, 'new', null, { text: goal });
  finalize(entry, now);
  const ready = readyRefs(run);
  return { entry, body: body(run, reply([...planLines(run, ready), run.flow?.base && `from flow ${kind} v${run.flow.base}`, `see: ${url}/?run=${id}`, ...project], { rev: 1, ready })) };
}

/** Every command except `new`. ctx: {now, session, codeState, finishFlow}; only `take` uses the session, only a new gate the codeState, only `finish` the finishFlow. Returns {entry, body, wrote}; entry is the old one when nothing was written. */
export function runCommand(entry, cmd, args, { now, session = null, codeState = null, finishFlow = null }) {
  if (entry.run.status !== 'active') throw new WfError('E_RUN_CLOSED', { run: entry.run.id });
  const draft = structuredClone(entry);
  const { wrote, ...result } = HANDLERS[cmd]({ run: draft.run, meta: draft.meta, now, session, codeState, finishFlow }, args);
  if (!wrote) return { entry, wrote, body: body(entry.run, result) };
  finalize(draft, now);
  return { entry: draft, wrote, body: body(draft.run, result) };
}

/** One evidence file for a running step. The same content sent again is the same file. Returns {entry, file, wrote}. */
export function addFile(entry, { ref: text, source, name, mtime = null, cmd = null, exit = null, ms = null, head = null, dirty = null, sha, size, type, tail }, now) {
  if (entry.run.status !== 'active') throw new WfError('E_RUN_CLOSED', { run: entry.run.id });
  const draft = structuredClone(entry);
  const { run } = draft;
  const step = target({ run }, { ref: text });
  need(run, step, 'running');
  if (!FILE_SOURCES.includes(source)) throw new WfError('E_TYPE', { field: 'source', need: FILE_SOURCES.join(', ') });
  if (source === 'run' && (!Number.isInteger(exit) || !Number.isInteger(ms) || !cmd)) throw new WfError('E_TYPE', { field: 'exit', need: 'a number' });
  if (mtime !== null && Number.isNaN(Date.parse(mtime))) throw new WfError('E_TYPE', { field: 'mtime', need: 'an ISO time' });
  const same = filesOf(run, step).find((f) => f.sha === sha && f.source === source && f.cmd === (cmd && clip(cmd, 200)) && f.ms === ms);
  if (same) return { entry, file: same, wrote: false };
  if (!hasRoom(run, step, { source, type })) throw new WfError('E_FILES', { ref: refOf(run, step), max: FILES_MAX });
  const file = {
    id: `f${run.files.length + 1}`, step: step.id, try: step.try, source, name: clip(name, 60) || 'file', type, size, sha, tail,
    old: mtime !== null && mtime < step.startedAt, cmd: cmd && clip(cmd, 200), exit, ms, head: head && clip(head, 40), dirty, at: now, gone: false,
  };
  run.files.push(file);
  step.updatedAt = now;
  return { entry: finalize(draft, now), file, wrote: true };
}

/** Adds what changed in the code to the gate that was just asked, as part of the same write. `file`: {name, size, sha, tail}. Returns {entry, file}. */
export function attachDiff(entry, decisionId, { name, size, sha, tail }) {
  const draft = structuredClone(entry);
  const { run } = draft;
  const { step, try: number, askedAt } = run.decisions.find((d) => d.id === decisionId);
  const file = {
    id: `f${run.files.length + 1}`, step, try: number, source: DIFF_SOURCE, name, type: 'text/plain', size, sha, tail,
    old: false, cmd: null, exit: null, ms: null, head: null, dirty: null, at: askedAt, gone: false,
  };
  run.files.push(file);
  return { entry: draft, file };
}

/** The run a flow was saved from. Works on a finished run too. Returns {entry, body}. */
export function linkFlow(entry, { id, project, version, name }, now) {
  const draft = structuredClone(entry);
  const { run } = draft;
  run.flow = { base: null, ...run.flow, id, project, saved: version.n, verdict: 'saved', why: version.why };
  finalize(draft, now);
  const next = run.status === 'active' ? `close the run: wf finish ${run.id}` : null;
  return { entry: draft, body: body(run, reply([`saved flow ${name}: ${version.why}`, next], { flow: id, n: version.n })) };
}

/** `wf flow save` needs the whole job behind it: an active run with every step closed, or a finished one. */
export function checkSavable(run) {
  if (run.status === 'cancelled') throw new WfError('E_RUN_CLOSED', { run: run.id });
  const left = run.steps.filter((s) => !isClosed(s));
  if (left.length) throw new WfError('E_UNFINISHED', { run: run.id, steps: left.map((s) => s.id).join(', ') });
}

/** The gate decision that still counts for this step and try, with the code it was asked for: {decision, state} or null. */
export function gateState({ run, meta }, stepId) {
  const step = stepOf(run, stepId);
  if (run.status !== 'active' || step?.status !== 'pending') return null;
  const decision = run.decisions.findLast((d) => d.step === step.id && d.try === step.try && d.kind === 'gate' && d.status !== 'void');
  const state = decision && (decision.status === 'open' || isApproved(decision)) ? meta.gateStates?.[decision.id] : null;
  return state ? { decision, state } : null;
}

/** The code is not the one the owner was asked about: the question or approval no longer counts. Returns {entry, error}. */
export function staleGate(entry, id, files, now) {
  const draft = structuredClone(entry);
  const { run, meta } = draft;
  const decision = run.decisions.find((d) => d.id === id);
  const step = stepOf(run, decision.step);
  const rest = files.length > 1 ? ` and ${files.length - 1} more` : '';
  const what = `${clip(files[0], LIMITS.reason - 20 - rest.length)}${rest}`;
  Object.assign(decision, { status: 'void' });
  step.updatedAt = now;
  delete meta.gateStates[id];
  meta.stale = { ...meta.stale, [id]: what };
  addEvent(run, now, 'stale', step, { text: `The code changed: ${what}`, decision: id });
  return { entry: finalize(draft, now), error: new WfError('E_STALE', { ref: refOf(run, step), what }) };
}

/** The owner's answer. Returns {entry, body}. */
export function answerDecision(entry, id, { option = null, note = null }, now) {
  const draft = structuredClone(entry);
  const { run } = draft;
  const decision = run.decisions.find((d) => d.id === id);
  if (!decision) throw new WfError('E_NO_DECISION', { decision: id });
  if (decision.status === 'answered') throw new WfError('E_ANSWERED', { decision: id });
  if (decision.status === 'void') throw new WfError('E_VOID', { decision: id, run: run.id });
  const text = optional('ownerNote', note);
  if (option !== null || isPermit(decision) || text === null) checkOption(id, option, decision.options);
  if (isPermit(decision) && option === 1 && text === null) throw new WfError('E_REASON', { decision: id });
  Object.assign(decision, { answer: { option, note: text }, status: 'answered', answeredAt: now });
  const step = stepOf(run, decision.step);
  if (step) step.updatedAt = now;
  addEvent(run, now, 'answer', null, {
    step: decision.step, try: decision.try, actor: 'owner', text: text ?? decision.options[option].label, decision: id,
  });
  finalize(draft, now);
  return { entry: draft, body: { ok: true, data: { decision } } };
}

/** The owner sends a closed step back, in an active or a finished run. Later steps run again, also one that is running now. Returns {entry, body}. */
export function reopenStep(entry, { step: id, reason }, now) {
  if (entry.run.status === 'cancelled') throw new WfError('E_RUN_CLOSED', { run: entry.run.id });
  const draft = structuredClone(entry);
  const { run } = draft;
  const step = stepOf(run, id);
  if (!step) throw new WfError('E_NO_STEP', { ref: `${run.id}/${show(id)}`, run: run.id });
  need(run, step, 'done', 'skipped');
  const text = checkText('ownerNote', reason);
  if (run.status === 'done') {
    run.status = 'active';
    if (run.flow) Object.assign(run.flow, { verdict: null, why: null });
  }
  resetStep(run, now, step, true, text, 'owner');
  for (const s of downstream(run, step.id)) resetStep(run, now, s, false, null);
  finalize(draft, now);
  return { entry: draft, body: { ok: true, data: { run: run.id, ref: refOf(run, step) } } };
}

/** Commands of handleHook. A target that is gone or closed is ignored. */
function applyHook({ run, meta }, now, cmd, args) {
  if (cmd === 'delivered') {
    const fresh = run.decisions.filter((d) => d.status === 'answered' && args.decisions.includes(d.id) && !meta.delivered.includes(d.id));
    meta.delivered.push(...fresh.map((d) => d.id));
    return fresh.length > 0;
  }
  if (run.status !== 'active') return false;
  if (cmd === 'touch') {
    const steps = run.steps.filter((s) => s.status === 'running' && args.steps.includes(s.id));
    for (const s of steps) s.updatedAt = now;
    return steps.length > 0;
  }
  if (cmd !== 'agent') throw new TypeError(`unknown hook command ${cmd}`);
  if (args.action === 'start') {
    const step = target({ run }, args);
    need(run, step, 'running');
    const kind = clip(args.kind, LIMITS.agentName) || 'general-purpose';
    const count = run.agents.length;
    startCard(run, now, step, { name: checkText('agentName', args.name), kind, toolUseId: args.toolUseId ?? null });
    return run.agents.length > count;
  }
  const card = run.agents.find((a) => a.id === args.card && a.status === 'running');
  if (!card) return false;
  if (args.action === 'link') Object.assign(card, { agentId: args.agentId ?? null, updatedAt: now });
  else if (args.action === 'doing') Object.assign(card, { doing: clip(args.doing, LIMITS.doing) || null, updatedAt: now });
  else {
    const status = { done: 'done', fail: 'failed', lost: 'lost' }[args.action];
    if (!status) throw new TypeError(`unknown agent action ${args.action}`);
    closeCards(run, now, status, (a) => a === card);
  }
  return true;
}

/** All hook commands for one run become one write. Returns the new entry, or null when nothing changed. */
export function runHookCommands(entry, commands, now) {
  const draft = structuredClone(entry);
  let changed = false;
  for (const { cmd, args } of commands) {
    try { changed = applyHook(draft, now, cmd, args) || changed; } catch (err) {
      if (!(err instanceof WfError)) throw err;
    }
  }
  return changed ? finalize(draft, now) : null;
}
