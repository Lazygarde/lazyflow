// The only writer. One process per home folder. SPEC sections 5 and 6.
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APP, BODY_MAX, CLOSED_RUNS_MAX, DECISION_ID_RE, HEADER, HOST, PROTOCOL, REQUEST_ID_RE, SSE_PING_MS, WAIT_MAX_S,
  WfError, clip, formatRef, parseRef, toListItem, toSnapshot,
} from './contract.mjs';
import { answerDecision, createRun, runCommand, runHookCommands, runIdOf } from './core.mjs';
import { getHealth } from './client.mjs';
import { logPath, makeHome, openStore } from './store.mjs';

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

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_MAX) throw new WfError('E_BODY');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (err) {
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
export async function startServer({ home: homeInput, port: wanted, handleHook = null }) {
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

  const entryOf = (id) => {
    const entry = typeof id === 'string' ? store.get(id) : undefined;
    if (!entry) throw new WfError('E_NO_RUN', { run: clip(id, 40) || '(trống)' });
    return entry;
  };
  const requestId = (id) => {
    if (typeof id !== 'string' || !REQUEST_ID_RE.test(id)) throw new WfError('E_TYPE', { field: 'id', need: 'mã 8-64 ký tự A-Z a-z 0-9 _ -' });
    return id;
  };

  function command({ id, cmd, args, session, cwd }) {
    requestId(id);
    nullOr(session, 'string', 'session', 'chữ');
    return store.enqueue(async () => {
      const old = store.replyOf(id);
      if (old) return old;
      const runId = runIdOf(cmd, args);
      const ctx = { now: now(), session: session || null, cwd, url };
      if (runId === null) {
        const { entry, body } = createRun(store.newRunId(), args, ctx);
        await store.commit(entry, { id, body });
        return body;
      }
      const { entry, body, wrote } = runCommand(entryOf(runId), cmd, args, ctx);
      if (wrote) await store.commit(entry, { id, body });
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
    nullOr(note, 'string', 'ownerNote', 'chữ');
    return store.enqueue(async () => {
      const old = store.replyOf(id);
      if (old) return old;
      const { entry, body } = answerDecision(decisionEntry(decisionId).entry, decisionId, { option: option ?? null, note: note ?? null }, now());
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

  async function hook({ mode, payload, pattern }) {
    if (mode !== 'event' && mode !== 'guard') throw new WfError('E_TYPE', { field: 'mode', need: 'event hoặc guard' });
    if (payload === null || typeof payload !== 'object') throw new WfError('E_TYPE', { field: 'payload', need: '{...}' });
    nullOr(pattern, 'string', 'pattern', 'chữ');
    handleHook ??= (await import('./hook-server.mjs')).handleHook;
    return store.enqueue(async () => {
      const active = store.all().filter((e) => e.run.status === 'active').map((e) => ({ run: e.run, delivered: e.meta.delivered }));
      const result = handleHook({ mode, payload, pattern: pattern ?? null, active, mem: hookMemory, now: now() });
      await applyHookCommands(result.commands);
      hookMemory = result.mem;
      return { ok: true, reply: result.reply };
    });
  }

  function listRuns() {
    const runs = store.all().map((e) => toListItem(e.run)).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    let closed = 0;
    return { now: now(), runs: runs.filter((r) => r.status === 'active' || (closed += 1) <= CLOSED_RUNS_MAX) };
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
      if (path === '/api/runs') return sendJson(res, 200, listRuns());
      if (path === '/api/events') return openStream(res);
      if (path === '/favicon.ico') return res.writeHead(204).end();
      if (STATIC.has(path)) return sendStatic(res, path);
      const run = part(/^\/api\/runs\/([^/]+)$/);
      if (run) return sendJson(res, 200, toSnapshot(entryOf(run).run, now()));
      const decision = part(/^\/api\/decisions\/([^/]+)$/);
      if (decision) return sendDecision(res, decision, query.get('wait'));
      throw unknown();
    }
    const decision = part(/^\/api\/decisions\/([^/]+)\/answer$/);
    if (req.method !== 'POST' || !(decision || path === '/api/cmd' || path === '/api/hook')) throw unknown();
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json' || req.headers[HEADER.toLowerCase()] !== '1') throw new WfError('E_HEADER');
    if (decision && origin === undefined) throw new WfError('E_OWNER');
    const body = await readBody(req);
    if (decision) return sendJson(res, 200, await answer(decision, body));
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

  /** Finishes the queue, answers what is running, closes connections, removes the lock. */
  function close() {
    closing ??= (async () => {
      clearInterval(ping);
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
    store = openStore({ home, log, onWrite });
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
  } catch (err) {
    clearInterval(ping);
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
