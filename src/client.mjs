// CLI side: HTTP client, server start, and the text of the read commands. SPEC section 7.
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APP, DEFAULT_PORT, ENV, ERRORS, EXIT, FILES_MAX, HEADER, HOST, LIMITS, PROTOCOL, START_WAIT_MS, WAIT_MAX_S, WfError,
  checkText, deriveSteps, formatRef, hasRoom, parseRef, proofGap, reopenReason, sessionOf,
} from './contract.mjs';
import { homeFromEnv, logPath, makeHome } from './store.mjs';

const BIN = fileURLToPath(new URL('../bin/wf.mjs', import.meta.url));
const HEALTH_MS = 2000;
const REPLY_MS = 30000; // more than any write needs

/** One request on its own connection. Rejects with the socket error (`code`). */
function http({ port, method = 'GET', path, body, timeout = REPLY_MS }) {
  return new Promise((resolve, reject) => {
    const raw = Buffer.isBuffer(body);
    const data = body === undefined ? null : raw ? body : Buffer.from(JSON.stringify(body));
    const headers = data ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', 'Content-Length': data.length, [HEADER]: '1' } : {};
    const req = httpRequest({ host: HOST, port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeout);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(data);
  });
}

/** Body of /health; null when something else answers; throws the socket error when nothing listens. */
export async function getHealth(port, timeout = HEALTH_MS) {
  try {
    const body = JSON.parse((await http({ port, path: '/health', timeout })).text);
    return body?.app === APP ? body : null;
  } catch (err) {
    if (['ECONNREFUSED', 'EPERM', 'EACCES', 'ECONNRESET'].includes(err.code)) throw err;
    return null;
  }
}

/** {home, port, log} of this environment. */
export function settings(env) {
  const text = env[ENV.port] || String(DEFAULT_PORT);
  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  if (port < 1 || port > 65535) throw new WfError('E_USAGE', { what: `${ENV.port}=${text}` });
  const home = homeFromEnv(env);
  return { home, port, log: logPath(home) };
}

/** Throws E_OTHER_PORT when a live server of this home listens on another port than ours. */
async function checkOtherPort({ home, port }) {
  let lock;
  try { lock = JSON.parse(readFileSync(join(home, 'server.lock'), 'utf8')); } catch { return; }
  if (!Number.isInteger(lock?.port) || lock.port < 1 || lock.port > 65535 || lock.port === port) return;
  const health = await getHealth(lock.port).catch(() => null);
  if (health && health.pid === lock.pid && health.home === home) throw new WfError('E_OTHER_PORT', { home, port: lock.port });
}

/** Our server's /health, or null when nothing listens. Throws E_SANDBOX, E_PORT, E_HOME, E_OTHER_PORT. Does not look at `v`. */
export async function findServer({ home, port }) {
  let health;
  try { health = await getHealth(port); } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') throw new WfError('E_SANDBOX');
    await checkOtherPort({ home, port });
    return null; // refused, or a server that is closing
  }
  if (!health) throw new WfError('E_PORT', { port });
  if (health.home !== home) throw new WfError('E_HOME', { home: health.home });
  return health;
}
async function isReady(config) {
  const health = await findServer(config);
  if (health && health.v !== PROTOCOL) throw new WfError('E_VERSION');
  return health !== null;
}

function spawnServer({ home, port, log }, env) {
  makeHome(home);
  const out = openSync(log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [BIN, 'serve'], {
      cwd: home, detached: true, stdio: ['ignore', out, out], env: { ...env, [ENV.home]: home, [ENV.port]: String(port) },
    });
    child.on('error', () => {}); // seen as E_DOWN by the poll
    child.unref();
  } finally {
    closeSync(out);
  }
}

export async function ensureServer(config, env) {
  if (await isReady(config)) return;
  try { spawnServer(config, env); } catch { throw new WfError('E_DOWN', { log: config.log }); }
  const until = Date.now() + START_WAIT_MS;
  while (Date.now() < until) {
    await sleep(50);
    if (await isReady(config)) return;
  }
  throw new WfError('E_DOWN', { log: config.log });
}

/** Client for one CLI call. Every method returns {status, text, body}. */
export async function connect(env) {
  const config = settings(env);
  await ensureServer(config, env);

  /** A lost connection: start the server when needed and send the same bytes once more. */
  async function send(options) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const reply = await http({ port: config.port, ...options });
        return { ...reply, body: JSON.parse(reply.text) };
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES') throw new WfError('E_SANDBOX');
        if (attempt > 0) throw new WfError('E_DOWN', { log: config.log });
        await ensureServer(config, env);
      }
    }
  }

  return {
    url: `http://${HOST}:${config.port}`,
    get: (path) => send({ path }),
    command: (cmd, args) => send({
      method: 'POST', path: '/api/cmd',
      body: { id: randomUUID(), cmd, args, session: sessionOf(env), cwd: process.cwd() },
    }),
    upload: (ref, { bytes, meta }) => send({ method: 'POST', path: `/api/files?meta=${encodeURIComponent(JSON.stringify({ ref, ...meta }))}`, body: bytes }),
    /** Long polls until the decision is closed or `max` seconds are over (null = no limit). */
    async wait(id, max) {
      const until = max === null ? Infinity : Date.now() + max * 1000;
      for (;;) {
        const left = Math.max(0, Math.min(WAIT_MAX_S, (until - Date.now()) / 1000));
        let reply = null;
        try {
          reply = await http({ port: config.port, path: `/api/decisions/${encodeURIComponent(id)}?wait=${left}`, timeout: left * 1000 + 10000 });
          reply.body = JSON.parse(reply.text);
        } catch {
          await sleep(200);
          await ensureServer(config, env);
          continue;
        }
        if (reply.status !== 200 || reply.body.decision.status !== 'open' || Date.now() >= until) return reply;
      }
    },
  };
}

/** Exit code of an HTTP error body. */
export const exitOf = (error) => ERRORS[error?.code]?.exit ?? EXIT.server;

// ---- text ----

export const statusHead = (r) => `${r.id} ${r.status} ${r.progress.done}/${r.progress.total} rev ${r.rev}: ${r.goal}`;

export function statusLines(run) {
  const derived = deriveSteps(run);
  return [
    statusHead(run),
    ...run.steps.map((s) => {
      const { ready, waiting } = derived.get(s.id);
      const state = s.status === 'pending' ? (waiting && 'waiting') || (ready && 'ready') || s.status : s.status;
      const again = reopenReason(run, s);
      return `${s.id}.${s.try} ${state} "${s.title}"${s.status === 'failed' ? `: ${s.reason}` : ''}${again ? `, chủ mở lại vì: ${again}` : ''}`;
    }),
    ...run.decisions.filter((d) => d.status === 'open').map((d) => `chờ chốt: ${d.id} ${d.q}`),
  ];
}

/** All a worker needs, also one that never saw the skill. `text` is the ref as typed, `as` the worker's name or undefined, `known` the lines of the project. */
export function briefLines(run, text, as, known = []) {
  const ref = parseRef(text);
  const step = run.steps.find((s) => s.id === ref.step);
  if (!step) throw new WfError('E_NO_STEP', { ref: text, run: run.id });
  const full = formatRef({ run: run.id, step: step.id, try: step.try });
  if (ref.try !== null && ref.try !== step.try) throw new WfError('E_OLD_TRY', { ref: text, current: full });
  const name = as === undefined ? '<tên>' : `"${checkText('agentName', as)}"`;
  const deps = step.deps.map((id) => run.steps.find((s) => s.id === id));
  const near = [step.id, ...step.deps];
  const said = ({ answer, options }) => [options[answer.option]?.label, answer.note].filter(Boolean).join(', dặn: ');
  return [
    `Việc: ${full} ${step.title}`,
    ...(step.accept ? [`Đạt khi: ${step.accept}`] : []),
    ...(step.proof.length && proofGap(run, step) ? [`Cần: ${proofGap(run, step)}`] : []),
    ...(reopenReason(run, step) ? [`Chủ mở lại vì: ${reopenReason(run, step)}`] : []),
    `Mục tiêu: ${run.goal}`,
    ...deps.filter((d) => d.status === 'done').map((d) => `Đã có ${d.id}: ${d.note} (${d.evidence})`),
    ...run.decisions.filter((d) => d.kind === 'ask' && d.status === 'answered' && near.includes(d.step)).map((d) => `Đã chốt: ${d.q} ${said(d)}`),
    ...known,
    'Làm bước này tới khi xong, không làm bước khác. Báo cho chủ xem:',
    `- nhận việc: wf agent ${full} start --as ${name}`,
    `- mỗi khi đổi việc: wf agent ${full} doing "đang làm gì" --as ${name}`,
    `- có kết quả: wf note ${full} "kết quả, số đo" --as ${name}`,
    `- bằng chứng: wf run ${full} -- <lệnh kiểm>; ảnh, log: wf note ${full} "..." --file <file>`,
    `- xong: wf agent ${full} done --as ${name} (hỏng: fail)`,
    `Cần chủ chọn: wf ask ${full} -f <file>. Không gọi wf done: người giao kiểm rồi đóng bước.`,
    `Giới hạn: doing ${LIMITS.doing}, note ${LIMITS.note} ký tự, một dòng.`,
  ];
}

/** Step of a ref that must be running, before `wf run` starts anything. Returns the full ref. */
export function runningRef(run, text) {
  const ref = parseRef(text);
  const step = run.steps.find((s) => s.id === ref.step);
  if (!step) throw new WfError('E_NO_STEP', { ref: text, run: run.id });
  if (run.status !== 'active') throw new WfError('E_RUN_CLOSED', { run: run.id });
  const full = formatRef({ run: run.id, step: step.id, try: step.try });
  if (ref.try !== null && ref.try !== step.try) throw new WfError('E_OLD_TRY', { ref: text, current: full });
  if (step.status !== 'running') throw new WfError('E_STATE', { ref: full, status: step.status, need: 'running' });
  if (!hasRoom(run, step, { source: 'run', type: 'text/plain' })) throw new WfError('E_FILES', { ref: full, max: FILES_MAX });
  return full;
}

export const fileLine = (f) => (f.source === 'run'
  ? `đã ghi ${f.id}: ${f.cmd}, thoát ${f.exit}, ${Math.round(f.ms / 1000)} s`
  : `đã nộp ${f.id}: ${f.name}${f.old ? ', cảnh báo: file có trước khi bước bắt đầu' : ''}`);

export function waitLines({ decision: { id, status, answer, options } }) {
  if (status === 'open') return [`${id} chưa chốt`];
  if (answer.option === null) return [`${id} chủ trả lời: ${answer.note}`];
  return [`${id} chủ chọn ${answer.option}: ${options[answer.option].label}`, ...(answer.note ? [`dặn: ${answer.note}`] : [])];
}
