// The only writer. One process per home folder. SPEC sections 5 and 6.
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APP, BODY_MAX, CLOSED_RUNS_MAX, DECISION_ID_RE, FILE_MAX, GATE_CHECK_MS, HEADER, HOST, PROTOCOL, REQUEST_ID_RE, SSE_PING_MS, WAIT_MAX_S,
  PROJECT_COMMANDS, WfError, clip, formatRef, parseRef, toListItem, toSnapshot,
} from './contract.mjs';
import { addFile, answerDecision, attachDiff, checkSavable, createRun, gateState, linkFlow, reopenStep, runCommand, runHookCommands, runIdOf, staleGate } from './core.mjs';
import { diffFile, dropFiles, filePath, makeFilesDir, readEvidence, shaOf, tailOf, typeOf } from './evidence.mjs';
import { currentOf, finishFlow, flowId, flowName, flowStats, pickFlow, revertFlow, saveFlow } from './flows.mjs';
import { changedSince, diffSince, projectOf, readState } from './gitstate.mjs';
import { getHealth } from './client.mjs';
import { dropMemo, emptyProject, memoLines, ownerAct, projectId, projectLines, projectView, proposeRule, proposedLine, readMemo, ruleLines, saveMemo } from './projects.mjs';
import { hideInArgs } from './secrets.mjs';
import { logPath, makeHome, openStore, writeAtomic } from './store.mjs';

const STALE_MS = 2000; // a live server answers /health within this time
const CLOSE_MS = 1000; // a client that never ends its request is cut after this
const ROOT = new URL('../', import.meta.url);
const STATIC = new Map([
  ['/', ['web/index.html', 'text/html']],
  ['/app.js', ['web/app.js', 'text/javascript']],
  ['/style.css', ['web/style.css', 'text/css']],
  ['/src/contract.mjs', ['src/contract.mjs', 'text/javascript']],
]);
const STATIC_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Another server already serves this home. Not a failure: use that one. */
export class LostRace extends Error {}

// ---- lock ----

const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const parseLock = (text) => {
  try {
    const lock = JSON.parse(text);
    return Number.isInteger(lock.pid) && lock.pid > 0 ? lock : null;
  } catch { return null; }
};
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}
const pidOn = async (port) => { try { return (await getHealth(port, 500))?.pid; } catch { return null; } };

/** Creates the lock or throws LostRace. A lock without content belongs to a server that is starting. */
async function takeLock(file, text) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const until = Date.now() + STALE_MS;
    let seen;
    while (Date.now() < until) {
      seen = readText(file);
      if (seen === null) break; // removed meanwhile
      const lock = parseLock(seen);
      if (lock && !isAlive(lock.pid)) break;
      if (lock?.port && await pidOn(lock.port) === lock.pid) throw new LostRace(`pid ${lock.pid}`);
      await sleep(50);
    }
    // Same tick for check and removal: never remove a newer lock.
    if (seen !== null && readText(file) === seen) unlinkSync(file);
  }
  throw new LostRace('lock taken again');
}
function dropLock(file, text) {
  if (readText(file) === text) unlinkSync(file);
}

// ---- requests ----

async function readBytes(req, max, error) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw error;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  const bytes = await readBytes(req, BODY_MAX, new WfError('E_BODY'));
  let body;
  try { body = JSON.parse(bytes.toString('utf8')); } catch (err) {
    throw new WfError('E_JSON', { what: clip(err.message, 80) });
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new WfError('E_TYPE', { field: 'body', need: '{...}' });
  return body;
}

/** Reads and drops the rest of the body: a client that is still sending would lose the error reply. */
async function drain(req) {
  if (req.complete || req.destroyed) return;
  const end = new Promise((resolve) => { req.on('end', resolve).on('close', resolve); });
  req.resume();
  await Promise.race([end, sleep(CLOSE_MS, null, { ref: false })]);
}

function sendJson(res, status, body) {
  const text = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': text.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

const nullOr = (value, type, field, need) => {
  if (value != null && typeof value !== type) throw new WfError('E_TYPE', { field, need });
  return value ?? null;
};

/**
 * port 0 = any free port. Throws LostRace when a live server already owns `home`.
 * Installs no signal handler. `handleHook` replaces src/hook-server.mjs in tests.
 */
export async function startServer({ home: homeInput, port: wanted, handleHook = null, gateCheckMs = GATE_CHECK_MS }) {
  const home = makeHome(homeInput);
  const startedAt = new Date().toISOString();
  const lockFile = join(home, 'server.lock');
  const lockText = (port) => JSON.stringify({ pid: process.pid, port, startedAt });
  const log = (text) => {
    try { appendFileSync(logPath(home), `${new Date().toISOString()} ${text}\n`, { mode: 0o600 }); } catch { /* no place left to report */ }
  };

  let lock = lockText(wanted);
  await takeLock(lockFile, lock);

  const streams = new Set(); // SSE responses
  const waiters = new Set(); // {run, check()} of held polls
  const working = new Set(); // requests being answered
  let port;
  let url;
  let hookMemory = { held: {} };
  let closing = null;
  let store;
  const now = () => new Date().toISOString();

  function onWrite(run) {
    for (const res of streams) res.write(`data: ${JSON.stringify({ seq: run.seq, run: run.id })}\n\n`);
    for (const w of [...waiters]) if (w.run === run.id) w.check();
  }

  function onFlow(flow) {
    for (const res of streams) res.write(`data: ${JSON.stringify({ flow: flow.id, n: currentOf(flow).n })}\n\n`);
  }

  function onProject(project) {
    for (const res of streams) res.write(`data: ${JSON.stringify({ project: project.id })}\n\n`);
  }

  const entryOf = (id) => {
    const entry = typeof id === 'string' ? store.get(id) : undefined;
    if (!entry) throw new WfError('E_NO_RUN', { run: clip(id, 40) || '(empty)' });
    return entry;
  };
  const requestId = (id) => {
    if (typeof id !== 'string' || !REQUEST_ID_RE.test(id)) throw new WfError('E_TYPE', { field: 'id', need: '8-64 characters A-Z a-z 0-9 _ -' });
    return id;
  };

  /** Inside a job. Throws E_STALE, stored, when the code changed since this gate was asked. */
  async function checkGate(entry, gate) {
    const files = gate ? await changedSince(gate.state) : [];
    if (!files.length) return;
    const { entry: next, error } = staleGate(entry, gate.decision.id, files, now());
    await store.commit(next);
    throw error;
  }

  /** Open gates: a change seen twice in a row withdraws the question, so a short-lived file does not. */
  const suspects = new Set();
  let checking = false;
  async function checkOpenGates() {
    if (checking || closing) return;
    checking = true;
    try {
      for (const { run } of store.all().filter((e) => e.run.status === 'active')) {
        for (const { id, step } of run.decisions.filter((d) => d.kind === 'gate' && d.status === 'open')) {
          const gate = gateState(store.get(run.id), step);
          if (gate?.decision.id !== id) continue;
          const changed = (await changedSince(gate.state)).length > 0;
          if (!changed) suspects.delete(id);
          else if (!suspects.has(id)) suspects.add(id);
          else {
            suspects.delete(id);
            await store.enqueue(async () => {
              const entry = store.get(run.id);
              const current = gateState(entry, step);
              if (current?.decision.id === id && current.decision.status === 'open') await checkGate(entry, current);
            }).catch((err) => { if (err.code !== 'E_STALE') throw err; });
          }
        }
      }
    } catch (err) { log(`gate check: ${err.message}`); } finally { checking = false; }
  }

  /**
   * The slow git work of a command, done before the queue: hooks wait there. `new`: the code the run starts from.
   * `start` of a gate that will ask: the code it is asked for, and what changed since the run began. A change after this moment makes the gate stale.
   */
  async function codeFor(cmd, args, cwd) {
    const at = (dir) => (typeof dir === 'string' && dir ? readState(dir) : null);
    try {
      if (cmd === 'new') return { state: await at(cwd) };
      if (cmd !== 'start') return null;
      const ref = parseRef(args.ref);
      const { run, meta } = store.get(ref.run);
      const step = run.steps.find((s) => s.id === ref.step);
      const last = run.decisions.findLast((d) => d.step === step.id && d.try === step.try && d.kind === 'gate' && d.status !== 'void');
      if (!step.gate || step.status !== 'pending' || (last && last.answer?.option !== 1)) return null;
      const dir = await at(cwd) ? cwd : run.cwd;
      const diff = await diffSince(meta.base, dir).catch((err) => { log(`diff ${args.ref}: ${err.message}`); return null; });
      return { state: diff?.state ?? await at(dir), diff };
    } catch (err) {
      if (!(err instanceof WfError || err instanceof TypeError)) log(`code for ${cmd}: ${err.message}`); // a bad call is refused later
      return null;
    }
  }

  const projectFile = (path) => store.project(projectId(path)) ?? emptyProject(path);
  const projectOfRun = async ({ run }) => run.flow?.project ?? projectAt(run.cwd);

  /** `wf rule`, `wf memo`. A change names the run it was learned in; the same call twice changes nothing more. */
  async function projectCommand(cmd, args, cwd) {
    if (args === null || typeof args !== 'object') throw new WfError('E_TYPE', { field: 'args', need: '{...}' });
    const { action = null } = args;
    const change = !(action === null || (cmd === 'memo' && action === 'read'));
    const path = change ? await projectOfRun(entryOf(args.run)) : typeof cwd === 'string' && cwd ? await projectAt(cwd) : null;
    if (path === null) throw new WfError('E_TYPE', { field: 'cwd', need: 'text' });
    return store.enqueue(async () => {
      const at = now();
      const old = projectFile(path);
      let lines;
      let next = old;
      let data = {};
      if (action === null) lines = cmd === 'rule' ? ruleLines(old) : memoLines(old, at);
      else if (cmd === 'rule') {
        const { project, proposal } = proposeRule(old, args, at);
        [next, lines, data] = [project, [proposedLine(proposal)], { proposal: proposal.id }];
      } else if (action === 'read') {
        const { project, memo } = readMemo(old, args.memo, at);
        [next, lines, data] = [project, [`${memo.title}: ${memo.text}`, `written ${memo.at.slice(0, 10)}, run ${memo.run}`], { memo }];
      } else if (action === 'add') {
        const { project, memo } = saveMemo(old, args, at);
        [next, lines, data] = [project, [`saved ${memo.id} ${memo.title}`], { memo }];
      } else if (action === 'drop') [next, lines] = [dropMemo(old, args.memo), [`dropped ${args.memo}`]];
      else throw new WfError('E_CMD', { what: `memo ${clip(action, 20)}` });
      if (next !== old) await store.commitProject(next);
      return { ok: true, exit: 0, lines, data: { project: path, ...data } };
    });
  }

  /** From the page only, like an answer. The project must be one that exists here. */
  async function actOnProject({ id, project, ...args }) {
    requestId(id);
    nullOr(project, 'string', 'project', 'text');
    const known = store.project(projectId(project ?? '')) || store.flows(project).length > 0
      || (await Promise.all(store.all().map(projectOfRun))).includes(project);
    if (!project || !known) throw new WfError('E_TYPE', { field: 'project', need: 'a project with runs' });
    return store.enqueue(async () => {
      const next = ownerAct(projectFile(project), args, now());
      await store.commitProject(next);
      return { ok: true, data: { project: projectView(next) } };
    });
  }

  async function listProjects(query) {
    const [run, cwd] = [query.get('run'), query.get('cwd')];
    const path = run ? await projectOfRun(entryOf(run)) : cwd ? await projectAt(cwd) : null;
    const at = now();
    if (path === null) return { now: at, projects: store.projects().map(projectView) };
    return { now: at, projects: [projectView(projectFile(path))], lines: projectLines(projectFile(path), at) };
  }

  async function command({ id, cmd, args: given, session, cwd }) {
    requestId(id);
    const args = hideInArgs(given);
    if (PROJECT_COMMANDS.includes(cmd)) return projectCommand(cmd, args, cwd);
    nullOr(session, 'string', 'session', 'text');
    const code = await codeFor(cmd, args, cwd);
    return store.enqueue(async () => {
      const old = store.replyOf(id);
      if (old) return old;
      const runId = runIdOf(cmd, args);
      const ctx = { now: now(), session: session || null, cwd, url, codeState: code?.state ?? null };
      if (runId === null) {
        if (typeof args.kind === 'string' && typeof cwd === 'string' && cwd) {
          const project = await projectOf(cwd);
          ctx.flow = pickFlow({ project, flows: store.flows(project), kind: args.kind, flow: args.flow, steps: args.steps });
          ctx.project = projectLines(projectFile(project), ctx.now);
        }
        const { entry, body } = createRun(store.newRunId(), args, ctx);
        await store.commit(entry, { id, body });
        return body;
      }
      if (cmd === 'flow') {
        // The flow first: after a crash in between, the same call replaces its own version and links the run.
        const entry = entryOf(runId);
        checkSavable(entry.run);
        const project = entry.run.flow?.project ?? await projectOf(entry.run.cwd);
        const flow = saveFlow(store.flow(flowId(project, entry.run.kind)) ?? null, { run: entry.run, project, args, now: ctx.now });
        await store.commitFlow(flow);
        const linked = linkFlow(entry, { id: flow.id, project, version: currentOf(flow), name: flowName(flow) }, ctx.now);
        await store.commit(linked.entry, { id, body: linked.body });
        return linked.body;
      }
      if (cmd === 'finish') {
        ctx.finishFlow = (run, given) => finishFlow(run, store.flow(run.flow.id) ?? null, given);
      }
      if (cmd === 'start') {
        const entry = entryOf(runId);
        const step = entry.run.steps.find((s) => s.id === parseRef(args.ref).step);
        if (step?.gate && step.status === 'pending') {
          await checkGate(entry, gateState(entry, step.id));
          ctx.codeState ??= (typeof cwd === 'string' && cwd && await readState(cwd)) || await readState(entry.run.cwd);
        }
      }
      let { entry, body, wrote } = runCommand(entryOf(runId), cmd, args, ctx);
      if (wrote && cmd === 'start' && body.data.decision && code?.diff) {
        const { bytes, name, tail } = diffFile(code.diff);
        const added = attachDiff(entry, body.data.decision, { name, tail, size: bytes.length, sha: shaOf(bytes) });
        await makeFilesDir(home, runId);
        await writeAtomic(filePath(home, runId, added.file.id), bytes);
        entry = added.entry;
      }
      if (wrote) await store.commit(entry, { id, body });
      if (cmd === 'finish' || cmd === 'cancel') sweepFiles();
      return body;
    });
  }

  const decisionEntry = (id) => {
    const entry = store.get(DECISION_ID_RE.exec(id)?.[1]);
    const decision = entry?.run.decisions.find((d) => d.id === id);
    if (!decision) throw new WfError('E_NO_DECISION', { decision: clip(id, 40) });
    return { entry, decision };
  };

  function answer(decisionId, { id, option, note }) {
    requestId(id);
    nullOr(note, 'string', 'ownerNote', 'text');
    return store.enqueue(async () => {
      const old = store.replyOf(id);
      if (old) return old;
      const asked = decisionEntry(decisionId);
      if (option === 0 && asked.decision.kind === 'gate' && asked.decision.status === 'open') {
        await checkGate(asked.entry, gateState(asked.entry, asked.decision.step));
      }
      const { entry, body } = answerDecision(asked.entry, decisionId, { option: option ?? null, note: note ?? null }, now());
      await store.commit(entry, { id, body });
      return body;
    });
  }

  /** The file first: a crash in between leaves bytes that the next upload with this id replaces. */
  function upload(meta, bytes) {
    return store.enqueue(async () => {
      const id = parseRef(meta.ref).run;
      const type = typeOf(bytes);
      const added = addFile(entryOf(id), { ...meta, type, size: bytes.length, sha: shaOf(bytes), tail: type === 'text/plain' ? tailOf(bytes) : [] }, now());
      if (added.wrote) {
        await makeFilesDir(home, id);
        await writeAtomic(filePath(home, id, added.file.id), bytes);
        await store.commit(added.entry);
      }
      return { ok: true, data: { run: id, file: added.file } };
    });
  }

  /** Evidence is large: only the newest closed runs keep theirs. The record stays, marked as gone. */
  function sweepFiles() {
    return store.enqueue(async () => {
      const closed = store.all().filter((e) => e.run.status !== 'active').sort((a, b) => (a.run.updatedAt < b.run.updatedAt ? 1 : -1));
      for (const entry of closed.slice(CLOSED_RUNS_MAX)) {
        if (!entry.run.files.some((f) => !f.gone)) continue;
        await store.commit({ ...entry, run: { ...entry.run, files: entry.run.files.map((f) => ({ ...f, gone: true })) } });
        await dropFiles(home, entry.run.id);
      }
    }).catch((err) => log(`sweep: ${err.stack}`));
  }

  async function sendFile(res, runId, id) {
    const file = entryOf(runId).run.files.find((f) => f.id === id);
    if (!file || file.gone) throw new WfError('E_NO_FILE', { file: clip(id, 20) });
    let bytes;
    try { bytes = await readEvidence(home, runId, file.id); } catch { throw new WfError('E_NO_FILE', { file: file.name }); }
    res.writeHead(200, {
      'Content-Type': file.type === 'text/plain' ? 'text/plain; charset=utf-8' : file.type, 'Content-Length': bytes.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.end(bytes);
  }

  /** From the page only, like an answer. */
  function revert(flow, { id, to }) {
    requestId(id);
    return store.enqueue(async () => {
      const old = store.flow(flow);
      if (!old) throw new WfError('E_NO_FLOW', { kind: clip(flow, 40) });
      const next = revertFlow(old, to, now());
      await store.commitFlow(next);
      return { ok: true, data: { flow: next } };
    });
  }

  /** From the page only, like an answer. */
  function reopen(runId, { id, step, reason }) {
    requestId(id);
    return store.enqueue(async () => {
      const old = store.replyOf(id);
      if (old) return old;
      const { entry, body } = reopenStep(entryOf(runId), { step, reason }, now());
      await store.commit(entry, { id, body });
      return body;
    });
  }

  /** One write per run. Order inside a run is kept. */
  async function applyHookCommands(commands) {
    const byRun = new Map();
    for (const c of commands) {
      const id = c.args.run ?? parseRef(c.args.ref).run;
      byRun.set(id, [...(byRun.get(id) ?? []), c]);
    }
    for (const [id, list] of byRun) {
      const entry = store.get(id) && runHookCommands(store.get(id), list, now());
      if (entry) await store.commit(entry);
    }
  }

  async function hook({ mode, payload, pattern, step }) {
    if (mode !== 'event' && mode !== 'guard') throw new WfError('E_TYPE', { field: 'mode', need: 'event or guard' });
    if (payload === null || typeof payload !== 'object') throw new WfError('E_TYPE', { field: 'payload', need: '{...}' });
    nullOr(pattern, 'string', 'pattern', 'text');
    nullOr(step, 'string', 'step', 'text');
    handleHook ??= (await import('./hook-server.mjs')).handleHook;
    const project = payload.hook_event_name === 'SessionStart' && typeof payload.cwd === 'string' && payload.cwd ? await projectOf(payload.cwd) : null;
    return store.enqueue(async () => {
      const flows = project === null ? [] : store.flows(project).map(flowName);
      const known = project === null ? [] : projectLines(projectFile(project), now());
      const active = store.all().filter((e) => e.run.status === 'active').map((e) => ({ run: e.run, delivered: e.meta.delivered }));
      const result = handleHook({ mode, payload, pattern: pattern ?? null, step: step ?? null, active, flows, known, mem: hookMemory, now: now() });
      await applyHookCommands(result.commands);
      hookMemory = result.mem;
      return { ok: true, reply: result.reply };
    });
  }

  /** Runs from before flows do not know their project. */
  const projects = new Map(); // cwd -> promise of the project
  const projectAt = (cwd) => {
    if (!projects.has(cwd)) projects.set(cwd, projectOf(cwd));
    return projects.get(cwd);
  };

  async function listRuns() {
    const runs = await Promise.all(store.all().map(async ({ run }) => ({ ...toListItem(run), project: run.flow?.project ?? await projectAt(run.cwd) })));
    runs.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    const closed = new Map(); // per project, so a busy one never hides another
    const isShown = (r) => {
      if (r.status === 'active') return true;
      closed.set(r.project, (closed.get(r.project) ?? 0) + 1);
      return closed.get(r.project) <= CLOSED_RUNS_MAX;
    };
    return { now: now(), runs: runs.filter(isShown) };
  }

  /** Resolves when the decision is closed, the time is over or the client is gone. */
  function untilClosed(id, runId, ms, res) {
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        waiters.delete(waiter);
        res.off('close', end);
        resolve();
      };
      const waiter = { run: runId, end, check: () => decisionEntry(id).decision.status !== 'open' && end() };
      const timer = setTimeout(end, ms);
      waiters.add(waiter);
      res.on('close', end);
    });
  }

  async function sendDecision(res, id, wait) {
    let { entry, decision } = decisionEntry(id);
    const ms = Math.min(Math.max(Number(wait) || 0, 0), WAIT_MAX_S) * 1000;
    if (decision.status === 'open' && ms > 0 && !closing) {
      await untilClosed(id, entry.run.id, ms, res);
      ({ entry, decision } = decisionEntry(id));
    }
    if (res.destroyed) return;
    const { run } = entry;
    if (closing && decision.status === 'open') { res.destroy(); return; } // the client asks the next server
    if (decision.status === 'answered' && !entry.meta.delivered.includes(id)) {
      // 'finish' = handed to a live connection. A client that is gone only gives 'close'.
      res.on('finish', () => {
        store.enqueue(async () => {
          const next = runHookCommands(store.get(run.id), [{ cmd: 'delivered', args: { run: run.id, decisions: [id] } }], now());
          if (next) await store.commit(next);
        }).catch((err) => log(`delivered ${id}: ${err.stack}`));
      });
    }
    sendJson(res, 200, {
      now: now(), run: run.id, goal: run.goal, ref: formatRef({ run: run.id, step: decision.step, try: decision.try }),
      title: run.steps.find((s) => s.id === decision.step)?.title ?? null, decision,
      stale: entry.meta.stale?.[id] ?? null,
    });
  }

  function openStream(res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.write('retry: 1000\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
  }

  async function sendStatic(res, path) {
    const [file, type] = STATIC.get(path);
    let content;
    try { content = await readFile(new URL(file, ROOT)); } catch { throw new WfError('E_ROUTE', { what: path }); }
    res.writeHead(200, { ...STATIC_HEADERS, 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': content.length });
    res.end(content);
  }

  async function route(req, res) {
    const { host, origin } = req.headers;
    if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) throw new WfError('E_HOST');
    if (origin !== undefined && origin !== `http://${host}`) throw new WfError('E_ORIGIN');
    let path;
    let query;
    try {
      const parsed = new URL(req.url, url);
      path = decodeURIComponent(parsed.pathname);
      query = parsed.searchParams;
    } catch { path = ''; }
    const unknown = () => new WfError('E_ROUTE', { what: `${req.method} ${clip(path, 60)}` });
    const part = (re) => re.exec(path)?.[1];

    if (req.method === 'GET') {
      if (path === '/health') return sendJson(res, 200, { app: APP, v: PROTOCOL, pid: process.pid, home, port, startedAt });
      if (path === '/api/runs') return sendJson(res, 200, await listRuns());
      if (path === '/api/flows') {
        const cwd = query.get('cwd');
        return sendJson(res, 200, { now: now(), flows: store.flows(cwd ? await projectOf(cwd) : null) });
      }
      if (path === '/api/projects') return sendJson(res, 200, await listProjects(query));
      if (path === '/api/events') return openStream(res);
      if (path === '/favicon.ico') return res.writeHead(204).end();
      if (STATIC.has(path)) return sendStatic(res, path);
      const run = part(/^\/api\/runs\/([^/]+)$/);
      if (run) return sendJson(res, 200, toSnapshot(entryOf(run).run, now()));
      const flow = part(/^\/api\/flows\/([^/]+)$/);
      if (flow) {
        if (!store.flow(flow)) throw new WfError('E_NO_FLOW', { kind: clip(flow, 40) });
        return sendJson(res, 200, store.flow(flow));
      }
      const stats = part(/^\/api\/flows\/([^/]+)\/stats$/);
      if (stats) {
        if (!store.flow(stats)) throw new WfError('E_NO_FLOW', { kind: clip(stats, 40) });
        return sendJson(res, 200, flowStats(store.flow(stats), store.all().map((e) => e.run)));
      }
      const [, fileRun, file] = /^\/api\/files\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
      if (file) return sendFile(res, fileRun, file);
      const decision = part(/^\/api\/decisions\/([^/]+)$/);
      if (decision) return sendDecision(res, decision, query.get('wait'));
      throw unknown();
    }
    const decision = part(/^\/api\/decisions\/([^/]+)\/answer$/);
    if (req.method === 'POST' && path === '/api/files') {
      if (req.headers[HEADER.toLowerCase()] !== '1' || req.headers['content-type'] !== 'application/octet-stream') throw new WfError('E_HEADER');
      let meta;
      try { meta = JSON.parse(query.get('meta')); } catch { throw new WfError('E_JSON', { what: 'meta' }); }
      if (meta === null || typeof meta !== 'object') throw new WfError('E_TYPE', { field: 'meta', need: '{...}' });
      const bytes = await readBytes(req, FILE_MAX, new WfError('E_FILE_BIG', { file: clip(meta.name, 60), max: FILE_MAX / 1048576 }));
      if (!bytes.length) throw new WfError('E_EMPTY', { field: 'file' });
      return sendJson(res, 200, await upload(meta, bytes));
    }
    const reverted = part(/^\/api\/flows\/([^/]+)\/revert$/);
    const reopened = part(/^\/api\/runs\/([^/]+)\/reopen$/);
    const act = path === '/api/projects';
    if (req.method !== 'POST' || !(decision || reverted || reopened || act || path === '/api/cmd' || path === '/api/hook')) throw unknown();
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json' || req.headers[HEADER.toLowerCase()] !== '1') throw new WfError('E_HEADER');
    if ((decision || reverted || reopened || act) && origin === undefined) throw new WfError('E_OWNER');
    const body = await readBody(req);
    if (decision) return sendJson(res, 200, await answer(decision, body));
    if (reverted) return sendJson(res, 200, await revert(reverted, body));
    if (reopened) return sendJson(res, 200, await reopen(reopened, body));
    if (act) return sendJson(res, 200, await actOnProject(body));
    return sendJson(res, 200, await (path === '/api/cmd' ? command(body) : hook(body)));
  }

  async function handle(req, res) {
    res.on('error', () => {});
    try { await route(req, res); } catch (err) {
      await drain(req);
      if (res.destroyed) return;
      let error = err;
      if (!(err instanceof WfError)) {
        log(`${req.method} ${req.url}: ${err.stack}`);
        error = new WfError('E_INTERNAL', { log: logPath(home) });
      }
      if (res.headersSent) res.destroy();
      else sendJson(res, error.http, { ok: false, error });
    }
  }

  const server = createServer((req, res) => {
    const job = handle(req, res).finally(() => working.delete(job));
    working.add(job);
  });
  const ping = setInterval(() => { for (const res of streams) res.write(': ping\n\n'); }, SSE_PING_MS);
  ping.unref();
  const gateCheck = setInterval(checkOpenGates, gateCheckMs);
  gateCheck.unref();

  /** Finishes the queue, answers what is running, closes connections, removes the lock. */
  function close() {
    closing ??= (async () => {
      clearInterval(ping);
      clearInterval(gateCheck);
      const closed = new Promise((resolve) => { server.close(resolve); });
      for (const res of streams) res.end();
      for (const w of [...waiters]) w.end();
      await Promise.race([Promise.allSettled([...working]), sleep(CLOSE_MS, null, { ref: false })]);
      server.closeIdleConnections();
      await Promise.race([closed, sleep(100, null, { ref: false })]); // last bytes
      server.closeAllConnections();
      await closed;
      await store.idle();
      dropLock(lockFile, lock);
    })();
    return closing;
  }

  try {
    store = openStore({ home, log, onWrite, onFlow, onProject });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(wanted, HOST, () => {
        port = server.address().port;
        url = `http://${HOST}:${port}`;
        // Same tick as the check: nobody took the lock from us while we were starting.
        if (readText(lockFile) !== lock) { reject(new LostRace('lock replaced')); return; }
        if (port !== wanted) {
          lock = lockText(port);
          writeFileSync(lockFile, lock);
        }
        resolve();
      });
    });
    server.on('error', (err) => log(`server: ${err.stack}`));
    sweepFiles();
  } catch (err) {
    clearInterval(ping);
    clearInterval(gateCheck);
    server.close();
    server.closeAllConnections();
    dropLock(lockFile, lock);
    if (err.code === 'EPERM' || err.code === 'EACCES') throw new WfError('E_SANDBOX');
    if (err.code !== 'EADDRINUSE') throw err;
    const other = await getHealth(wanted, STALE_MS).catch(() => null);
    if (!other) throw new WfError('E_PORT', { port: wanted });
    if (other.home === home) throw new LostRace(`pid ${other.pid}`);
    throw new WfError('E_HOME', { home: other.home });
  }
  return { url, port, close };
}
