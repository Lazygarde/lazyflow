// Flows: the workflow of one kind of job in one project, kept and improved run after run. Pure, like core.mjs. docs/FLOWS.md.
// flow = the stored form: { v, id, project, kind, versions: [{ n, steps, why, run, at, by }] }; the last version is the current one.
import { createHash } from 'node:crypto';
import { FLOW_DETAIL_RE, FLOW_VERSIONS_MAX, LIMITS, PROTOCOL, WfError, checkText, clip, flowKey } from './contract.mjs';
import { inheritProof, parseSteps, textCollector } from './core.mjs';

export const flowId = (project, kind) => createHash('sha256').update(`${project}\0${flowKey(kind)}`).digest('hex').slice(0, 12);
export const currentOf = (flow) => flow.versions.at(-1);
export const flowName = (flow) => `${flow.kind} v${currentOf(flow).n}`;
const gatesOf = (steps) => steps.filter((s) => s.gate).map((s) => s.id);
const find = (flows, kind) => flows.find((f) => flowKey(f.kind) === flowKey(kind));

/** Input of `wf new` for a job like this one: the agent fills the goal and adapts the steps. */
export const flowInput = (flow) => JSON.stringify({
  goal: '', kind: flow.kind, flow: currentOf(flow).n,
  steps: currentOf(flow).steps.map(({ id, title, deps, gate, accept, proof }) => ({
    id, title, ...(deps.length && { deps }), ...(gate && { gate }), ...(accept && { accept }), ...(proof.length && { proof }),
  })),
});
export const flowLines = (flow) => [`${flowName(flow)}: ${currentOf(flow).why}`, flowInput(flow)];

/** `wf new`: which flow this job follows. `flows` = all flows of the project. Returns {link, version|null}; the link goes to run.flow. */
export function pickFlow({ project, flows, kind, flow: wanted = null, steps }) {
  const flow = find(flows, kind);
  if (!flow) {
    if (wanted !== 'new' && flows.length) {
      throw new WfError('E_FLOW_KIND', { kind: clip(kind, LIMITS.kind), kinds: flows.map(flowName).join(', ') });
    }
    if (wanted !== null && wanted !== 'new') throw new WfError('E_NO_FLOW', { kind: clip(kind, LIMITS.kind) });
    return { link: { id: flowId(project, kind), project, base: null, saved: null, verdict: null, why: null }, version: null };
  }
  const version = currentOf(flow);
  if (wanted !== version.n) throw new WfError('E_FLOW', { kind: flow.kind, n: version.n, more: flowLines(flow) });
  checkGates(version, steps);
  return { link: { id: flow.id, project, base: version.n, saved: null, verdict: null, why: null }, version };
}

function checkGates(version, steps) {
  if (!version || !Array.isArray(steps)) return; // a wrong type is reported by parseSteps
  const missing = gatesOf(version.steps).filter((id) => !steps.some((s) => s?.id === id));
  if (missing.length) throw new WfError('E_FLOW_GATE', { steps: missing.join(', ') });
}

/**
 * `wf flow save`. `flow` = the stored flow or null, `run` = the run it was learned from.
 * The same run saving again replaces its own version, so a lost reply or a crash never makes two.
 */
export function saveFlow(flow, { run, project, args, now }) {
  const current = flow && currentOf(flow);
  const again = current?.run === run.id;
  const base = args.base ?? run.flow?.saved ?? run.flow?.base ?? null;
  if (current && !again && base !== current.n) {
    throw new WfError('E_FLOW_BASE', { kind: flow.kind, n: current.n, more: flowLines(flow) });
  }
  const before = (again ? flow.versions.at(-2) : current) ?? null;
  checkGates(before, args.steps);
  const texts = textCollector();
  const why = before || args.why != null ? texts.text('why', args.why) : 'First version';
  const steps = inheritProof(parseSteps(args.steps, texts, before ? gatesOf(before.steps) : []), args.steps, before?.steps);
  for (const s of steps) {
    for (const [field, text] of [['title', s.title], ['accept', s.accept]]) {
      const [what] = FLOW_DETAIL_RE.exec(text ?? '') ?? [];
      if (what) throw new WfError('E_FLOW_DETAIL', { at: s.id, field, what });
    }
  }
  if (before && JSON.stringify(before.steps) === JSON.stringify(steps)) {
    throw new WfError('E_FLOW_SAME', { kind: flow.kind, n: before.n, run: run.id });
  }
  const version = { n: (before?.n ?? 0) + 1, steps, why, run: run.id, at: now, by: 'agent' };
  const kept = flow ? (again ? flow.versions.slice(0, -1) : flow.versions) : [];
  return {
    v: PROTOCOL, id: flowId(project, run.kind), project, kind: flow?.kind ?? run.kind,
    versions: [...kept, version].slice(-FLOW_VERSIONS_MAX),
  };
}

/** The owner goes back to version `to`. History stays; the reason tells the next agent what the owner did not want. */
export function revertFlow(flow, to, now) {
  const current = currentOf(flow);
  const old = flow.versions.find((v) => v.n === to);
  if (!old || old === current) throw new WfError('E_NO_VERSION', { kind: flow.kind, n: clip(to, 10) });
  const why = clip(`The owner went back to v${to}, dropped v${current.n}: ${current.why}`, LIMITS.why);
  const version = { n: current.n + 1, steps: old.steps, why, run: null, at: now, by: 'owner' };
  return { ...flow, versions: [...flow.versions, version].slice(-FLOW_VERSIONS_MAX) };
}

const DEVIATIONS_MAX = 20;

/** What really happened, compared with the flow: the only ground for an improvement. Machine-made from the events. */
export function deviations(run, version) {
  const out = [];
  const title = (id) => run.steps.find((s) => s.id === id)?.title ?? id;
  if (version) {
    const known = new Set(version.steps.map((s) => s.id));
    const used = new Set(run.steps.map((s) => s.id));
    for (const s of run.steps) if (!known.has(s.id)) out.push(`added ${s.id} "${s.title}"`);
    for (const s of version.steps) {
      if (!used.has(s.id)) out.push(`dropped ${s.id} "${s.title}"`);
      else {
        const did = run.steps.find((x) => x.id === s.id);
        const lost = s.proof.filter((kind) => !did.proof.includes(kind));
        if (s.accept && !did.accept) out.push(`dropped "done when" of ${s.id}: ${s.accept}`);
        if (lost.length) out.push(`dropped evidence of ${s.id}: ${lost.join(', ')}`);
      }
    }
  }
  const said = { fail: 'failed', skip: 'skipped', retry: 'done again', stale: 'approval expired', reopen: 'reopened by the owner' };
  for (const ev of run.events) {
    if (said[ev.type]) out.push(`${said[ev.type]} ${ev.step} "${title(ev.step)}"${ev.text ? `: ${ev.text}` : ''}`);
    if (ev.type !== 'answer') continue;
    const d = run.decisions.find((x) => x.id === ev.decision);
    const label = d.options[d.answer.option]?.label;
    // A plain approval is the normal way of a gate, not a deviation.
    if (d.kind === 'ask' || d.answer.option !== 0 || d.answer.note) {
      out.push(`the owner decided ${ev.step}: ${d.q} ${[label, d.answer.note].filter(Boolean).join(', note: ')}`);
    }
  }
  if (out.length <= DEVIATIONS_MAX) return out;
  return [...out.slice(0, DEVIATIONS_MAX - 1), `and ${out.length - DEVIATIONS_MAX + 1} more, see the page`];
}

/** `wf finish` without a verdict: the facts and the ways to go on. `flow` = the stored flow now; a parallel run may have made it. */
function verdictError(run, version, flow) {
  const facts = deviations(run, version);
  const file = '-f <file>, JSON {why, steps}';
  const { kind } = run;
  return new WfError('E_FLOW_END', {
    run: run.id, kind,
    more: [
      ...(facts.length ? ['Different this time:', ...facts.map((x) => `- ${x}`)] : ['Nothing was different this time.']),
      ...(flow ? [
        `Keep it as it is (default): wf finish ${run.id} --keep`,
        `A lesson that holds for every later time: wf flow "${kind}" shows the current version, then wf flow save ${run.id} ${file}`,
      ] : [
        `Save it for next time: wf flow save ${run.id} ${file}`,
        `A job that will not come back: wf finish ${run.id} --no-flow "reason"`,
      ]),
      'Write the steps for every job of this kind: keep the ids, leave out the bug name, version and commits of this job.',
      `True for every kind of job: wf rule add ${run.id} "rule" --why "..." (the owner approves). A fact that took work to find: wf memo add ${run.id} "title" "text".`,
    ],
  });
}

/** Checks the verdict of `wf finish` and returns what goes to run.flow. `flow` = the stored flow of this kind, or null. */
export function finishFlow(run, flow, { keep = null, noFlow = null }) {
  if (run.flow.verdict) return run.flow; // saved
  if (noFlow !== null) return { ...run.flow, verdict: 'none', why: checkText('reason', noFlow) };
  if (keep !== true) throw verdictError(run, flow?.versions.find((v) => v.n === run.flow.base) ?? null, flow);
  if (!flow) throw new WfError('E_NO_FLOW', { kind: run.kind });
  return { ...run.flow, verdict: 'keep' };
}

const median = (list) => (list.length ? list.sort((a, b) => a - b)[Math.floor((list.length - 1) / 2)] : null);
const msBetween = (a, b) => Date.parse(b) - Date.parse(a);
const REDO = ['fail', 'retry', 'reopen'];

/** Total length of the [from, to] pairs in ms, overlaps counted once. */
function covered(pairs) {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of pairs.map((p) => p.map(Date.parse)).sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

/**
 * How the jobs that followed this flow went. A run that only made the flow used its own step ids, so it does not count.
 * Per step of the current version: `n` finished tries, median `workMs` per try and `waitMs` per run (gates and questions that
 * waited for the owner; that time is not work),
 * and the number of runs that did it again, had it refused, or skipped it.
 */
export function flowStats(flow, runs) {
  const linked = runs.filter((r) => r.flow?.id === flow.id);
  const used = linked.filter((r) => r.flow.base !== null && r.status !== 'cancelled');
  const steps = currentOf(flow).steps.map(({ id }) => {
    const work = [];
    const wait = [];
    const count = { redo: 0, refused: 0, skipped: 0 };
    for (const run of used) {
      const events = run.events.filter((ev) => ev.step === id);
      const answered = run.decisions.filter((d) => d.step === id && d.status === 'answered');
      for (const end of events.filter((ev) => ev.type === 'done')) {
        const start = events.find((ev) => ev.type === 'start' && ev.try === end.try);
        const asked = answered.filter((d) => d.kind === 'ask' && d.try === end.try);
        if (start) work.push(msBetween(start.at, end.at) - covered(asked.map((d) => [d.askedAt, d.answeredAt])));
      }
      const gates = answered.filter((d) => d.kind === 'gate');
      const waited = answered.filter((d) => d.kind === 'gate' || d.kind === 'ask');
      if (waited.length) wait.push(covered(waited.map((d) => [d.askedAt, d.answeredAt])));
      count.redo += events.some((ev) => REDO.includes(ev.type));
      count.refused += gates.some((d) => d.answer.option === 1);
      count.skipped += events.some((ev) => ev.type === 'skip');
    }
    return { id, n: work.length, workMs: median(work), waitMs: median(wait), ...count };
  });
  return {
    used: used.length, steps,
    runs: linked.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map(({ id, goal, status, updatedAt, flow: { base, saved } }) => ({ id, goal, status, updatedAt, base, saved })),
  };
}
