// Runs on every hook event of Claude Code, or of Antigravity (translated by antigravity.mjs): trims the payload, asks the server, prints its reply.
// Always exits 0. Mode "event" fails open (no output; SessionStart: the fixed rules), mode "guard" fails closed (prints a deny).
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, ENV, GUARD_FILES, HEADER, HOOK_DEADLINE_MS, HOST, WF_ONLY_RE, WfError } from './contract.mjs';

const INPUT_KEYS = ['description', 'subagent_type', 'command', 'file_path', 'pattern', 'url', 'query', 'task_id'];
const INPUT_MAX = 300;

function trimPayload(p) {
  const input = p.tool_input ?? {};
  const response = p.tool_response ?? {};
  const pick = (key) => p[key] ?? null;
  return {
    session_id: pick('session_id'),
    cwd: pick('cwd'),
    hook_event_name: pick('hook_event_name'),
    source: pick('source'),
    tool_name: pick('tool_name'),
    tool_use_id: pick('tool_use_id'),
    agent_id: pick('agent_id'),
    agent_type: pick('agent_type'),
    stop_hook_active: pick('stop_hook_active'),
    background_tasks: pick('background_tasks'),
    tool_input: Object.fromEntries(INPUT_KEYS.map((k) => [k, typeof input[k] === 'string' ? input[k].slice(0, INPUT_MAX) : null])),
    tool_response: { status: response.status ?? null, agentId: response.agentId ?? null },
  };
}

/** The `guard` list of the guard file in <dir> as [{source, re, step}]; step = which gate opens it, null = any; [] when there is none. Throws E_GUARD_CONFIG. */
export function readGuard(dir) {
  let file;
  let text = null;
  const bad = (what) => new WfError('E_GUARD_CONFIG', { file, what });
  for (file of GUARD_FILES) {
    try { text = readFileSync(join(dir, file), 'utf8'); break; } catch (err) {
      if (err.code !== 'ENOENT') throw bad(`cannot be read (${err.code})`);
    }
  }
  if (text === null) return [];
  let config;
  try { config = JSON.parse(text); } catch { throw bad('not JSON'); }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw bad('needs {"guard": [...]}');
  if (config.guard === undefined) return [];
  const isText = (s) => typeof s === 'string' && s !== '';
  const rules = Array.isArray(config.guard) ? config.guard.map((g) => (typeof g === 'string' ? { match: g } : g)) : [null];
  // An unknown key is an error: a misspelled "step" would let any gate open the command.
  const known = (g) => g !== null && typeof g === 'object' && Object.keys(g).every((k) => k === 'match' || k === 'step');
  if (!rules.every((g) => known(g) && isText(g.match) && (g.step === undefined || isText(g.step)))) {
    throw bad('guard needs a list of regex or {"match": regex, "step": regex}');
  }
  const compile = (source) => { try { return new RegExp(source, 'i'); } catch { throw bad(`bad regex: ${source}`); } };
  return rules.map(({ match, step = null }) => {
    if (step !== null) compile(step);
    return { source: match, re: compile(match), step };
  });
}

async function readJson(stream, signal) {
  signal.addEventListener('abort', () => stream.destroy?.(), { once: true });
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** POST /api/hook. Resolves to the reply (object or null); anything unexpected rejects. */
async function askServer(body, env, signal) {
  const { request } = await import('node:http'); // loaded late: most calls never need it
  const data = JSON.stringify(body);
  const text = await new Promise((resolve, reject) => {
    const req = request({
      host: HOST,
      port: Number(env[ENV.port] || DEFAULT_PORT),
      path: '/api/hook',
      method: 'POST',
      agent: false,
      signal,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), [HEADER]: '1' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`HTTP ${res.statusCode}`))));
    });
    req.on('error', reject);
    req.end(data);
  });
  const { ok, reply } = JSON.parse(text);
  if (ok !== true || typeof reply !== 'object') throw new Error('bad reply');
  return reply;
}

async function onEvent({ read, env, signal }) {
  const p = await read();
  if (p === null) return null;
  if (p.hook_event_name === 'PreToolUse' && !p.agent_id && p.tool_name !== 'Agent') return null;
  try {
    return await askServer({ mode: 'event', payload: trimPayload(p), pattern: null }, env, signal);
  } catch (err) {
    if (p.hook_event_name !== 'SessionStart') throw err;
    return (await import('./hook-server.mjs')).offlineStart(); // loaded late: only this case needs it
  }
}

async function onGuard({ read, env, project, signal }) {
  let p = null;
  try { p = await read(); } catch { /* handled below */ }
  const command = p?.tool_input?.command;
  if (typeof command === 'string' && WF_ONLY_RE.test(command)) return null;
  const dir = project || env[ENV.project] || p?.cwd;
  const guards = dir ? readGuard(dir) : null;
  if (guards?.length === 0) return null;
  if (!guards || typeof command !== 'string') throw new WfError('E_JSON', { what: 'hook payload' });
  // The full command, before any trimming, also as the shell reads it: backslash + newline joins the lines.
  const joined = command.replace(/\\\r?\n/g, '');
  const hits = guards.filter(({ re }) => re.test(command) || re.test(joined));
  for (const { source, step } of hits) { // every rule must be open
    let reply;
    try { reply = await askServer({ mode: 'guard', payload: trimPayload(p), pattern: source, step }, env, signal); } catch {
      throw new WfError('E_GUARD_DOWN', { pattern: source });
    }
    if (reply !== null) return reply;
  }
  return null;
}

const deny = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

/** `agent` 'antigravity' also gives the `project` folder: its hooks run in .agents and its cwd may be anywhere. */
export async function runHook({ mode, agent = 'claude', project = null, stdin = process.stdin, stdout = process.stdout, env = process.env }) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), HOOK_DEADLINE_MS);
  const signal = deadline.signal;
  let reply = null;
  const other = agent === 'antigravity' ? await import('./antigravity.mjs') : null; // loaded late: Claude Code never needs it
  const read = async () => {
    const payload = await readJson(stdin, signal);
    return other ? other.fromAntigravity(payload) : payload;
  };
  try {
    reply = mode === 'guard' ? await onGuard({ read, env, project, signal }) : await onEvent({ read, env, signal });
  } catch (err) {
    if (mode === 'guard') reply = deny((err instanceof WfError ? err : new WfError('E_GUARD_DOWN', { pattern: '?' })).message);
  } finally {
    clearTimeout(timer);
  }
  if (other) reply = other.toAntigravity(reply);
  if (reply !== null) {
    await new Promise((resolve) => {
      stdout.once?.('error', resolve);
      try { stdout.write(JSON.stringify(reply), () => resolve()); } catch { resolve(); }
    });
  }
  return 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isMain()) process.exit(await runHook({ mode: process.argv[2], agent: process.argv[3], project: process.argv[4] }));
