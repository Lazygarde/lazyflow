import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { APP, BODY_MAX, CLOSED_RUNS_MAX, PROTOCOL, toListItem } from '../src/contract.mjs';
import { LostRace, startServer } from '../src/server.mjs';

const BIN = fileURLToPath(new URL('../bin/wf.mjs', import.meta.url));
const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
const tempHome = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'wf-server-')));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

/** Raw request, so tests can set Host and Origin. */
function http(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c)).on('error', reject).on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const JSON_HEADERS = { 'Content-Type': 'application/json', 'X-Stepgate': '1' };
const post = (port, path, body, headers = {}) => http(port, path, { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });
const cmd = (port, name, args, extra = {}) => post(port, '/api/cmd', { id: randomUUID(), cmd: name, args, session: null, cwd: '/tmp', ...extra });
const answer = (port, id, value, extra = {}) => post(port, `/api/decisions/${id}/answer`, { id: randomUUID(), option: null, note: null, ...value, ...extra }, { Origin: `http://127.0.0.1:${port}` });

async function boot(options = {}) {
  const home = options.home ?? tempHome();
  const server = await startServer({ home, port: 0, ...options });
  cleanups.push(() => server.close());
  return { ...server, home };
}
const PLAN = { goal: 'Thử máy chủ', kind: 'test', steps: [{ id: 'a', title: 'Làm' }, { id: 'g', title: 'Đưa lên prod', deps: ['a'] }] };
async function newRun(port, plan = PLAN) {
  const { status, body } = await cmd(port, 'new', plan);
  assert.equal(status, 200, JSON.stringify(body));
  return body.data.run;
}
const snapshot = async (port, id) => (await http(port, `/api/runs/${id}`)).body;
const isError = (reply, status, code) => {
  assert.deepEqual([reply.status, reply.body?.ok, reply.body?.error?.code], [status, false, code], reply.text);
  assert.ok(reply.body.error.message.startsWith(`${code} `));
};
async function askOwner(port) {
  const run = await newRun(port);
  await cmd(port, 'start', { ref: `${run}/a` });
  const { body } = await cmd(port, 'ask', { ref: `${run}/a.1`, q: 'Chọn?', why: 'Cần', options: [{ label: 'A', effect: 'x' }, { label: 'B', effect: 'y' }], rec: 0 });
  return { run, id: body.data.decision };
}

test('health, list, snapshot in the shape of the fixtures', async () => {
  const { port, home, url } = await boot();
  assert.equal(url, `http://127.0.0.1:${port}`);
  const { startedAt, ...health } = (await http(port, '/health')).body;
  assert.deepEqual(health, { app: APP, v: PROTOCOL, pid: process.pid, home, port });
  assert.match(startedAt, /Z$/);
  const { run } = await askOwner(port);
  await cmd(port, 'agent', { ref: `${run}/a.1`, action: 'start', name: 'Thợ' });
  const snap = await snapshot(port, run);
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/run-parallel.json', import.meta.url), 'utf8'));
  const keys = (o) => Object.keys(o).sort();
  assert.deepEqual(keys(snap), keys(fixture));
  for (const list of ['steps', 'decisions', 'agents', 'events']) assert.deepEqual(keys(snap[list][0]), keys(fixture[list][0]), list);
  assert.equal(snap.cwd, '/tmp');
  const list = (await http(port, '/api/runs')).body;
  assert.deepEqual(keys(list), ['now', 'runs']);
  assert.deepEqual(list.runs, [toListItem(snap)]);
  isError(await http(port, '/api/runs/rzzz'), 404, 'E_NO_RUN');
  isError(await http(port, '/api/decisions/rzzz-d1'), 404, 'E_NO_DECISION');
});

test('list: newest first, all active, only the last closed ones', async () => {
  const { port } = await boot();
  const first = await newRun(port);
  let last;
  for (let i = 0; i < CLOSED_RUNS_MAX + 2; i += 1) {
    last = await newRun(port);
    await cmd(port, 'cancel', { run: last, reason: 'thử' });
  }
  const { runs } = (await http(port, '/api/runs')).body;
  assert.equal(runs.length, CLOSED_RUNS_MAX + 1);
  assert.deepEqual([runs[0].id, runs.at(-1).id], [last, first]);
});

test('wrong Host and Origin are refused everywhere', async () => {
  const { port } = await boot();
  for (const host of ['evil.test', `evil.test:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `localhost.evil.test:${port}`]) {
    for (const path of ['/health', '/', '/api/runs', '/api/events']) isError(await http(port, path, { headers: { Host: host } }), 403, 'E_HOST');
  }
  for (const origin of ['http://evil.test', 'null', `https://127.0.0.1:${port}`, `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`]) {
    isError(await http(port, '/api/runs', { headers: { Origin: origin } }), 403, 'E_ORIGIN');
    isError(await post(port, '/api/cmd', {}, { Origin: origin }), 403, 'E_ORIGIN');
  }
  const local = { Host: `localhost:${port}`, Origin: `http://localhost:${port}` };
  const good = await http(port, '/api/runs', { headers: local });
  assert.equal(good.status, 200);
  assert.ok(!Object.keys(good.headers).some((h) => h.startsWith('access-control')));
});

test('answer without Origin is refused; the page can answer', async () => {
  const { port } = await boot();
  const { run, id } = await askOwner(port);
  isError(await post(port, `/api/decisions/${id}/answer`, { id: randomUUID(), option: 0, note: null }), 403, 'E_OWNER');
  assert.equal((await snapshot(port, run)).open, 1);
  const { status, body } = await answer(port, id, { option: 1, note: 'cẩn thận' });
  assert.equal(status, 200);
  assert.deepEqual([body.ok, body.data.decision.status, body.data.decision.answer], [true, 'answered', { option: 1, note: 'cẩn thận' }]);
  isError(await answer(port, id, { option: 0 }), 409, 'E_ANSWERED');
  isError(await answer(port, `${run}-d7`, { option: 0 }), 404, 'E_NO_DECISION');
});

test('bad requests', async () => {
  const { port } = await boot();
  const raw = (headers, body) => http(port, '/api/cmd', { method: 'POST', headers, body });
  isError(await raw({ 'Content-Type': 'text/plain', 'X-Stepgate': '1' }, '{}'), 403, 'E_HEADER');
  isError(await raw({ 'Content-Type': 'application/json' }, '{}'), 403, 'E_HEADER');
  isError(await raw(JSON_HEADERS, '{"a"'), 400, 'E_JSON');
  isError(await raw(JSON_HEADERS, '[]'), 400, 'E_TYPE');
  isError(await raw(JSON_HEADERS, 'x'.repeat(BODY_MAX + 1)), 413, 'E_BODY');
  isError(await raw(JSON_HEADERS, 'x'.repeat(BODY_MAX * 20)), 413, 'E_BODY');
  isError(await raw(JSON_HEADERS, 'x'.repeat(BODY_MAX)), 400, 'E_JSON');
  isError(await cmd(port, 'new', PLAN, { id: 'ngắn' }), 400, 'E_TYPE');
  isError(await cmd(port, 'new', PLAN, { cwd: null }), 400, 'E_TYPE');
  isError(await cmd(port, 'new', PLAN, { session: 5 }), 400, 'E_TYPE');
  for (const name of ['touch', 'delivered', 'link', 'constructor', null]) isError(await cmd(port, name, {}), 400, 'E_CMD');
  isError(await cmd(port, 'finish', { run: 'rzzz' }), 404, 'E_NO_RUN');
  isError(await cmd(port, 'finish', {}), 400, 'E_TYPE');
  for (const [method, path] of [['GET', '/nope'], ['GET', '/../package.json'], ['GET', '/web/app.js'], ['GET', '/%'], ['POST', '/health'], ['DELETE', '/api/runs'], ['GET', '/api/cmd']]) {
    isError(await http(port, path, { method, headers: JSON_HEADERS }), 404, 'E_ROUTE');
  }
  const more = await cmd(port, 'new', { goal: '', kind: 'k'.repeat(13), steps: [{ id: 'a', title: 'x' }] });
  isError(more, 400, 'E_EMPTY');
  assert.deepEqual(more.body.error.more, ['E_LONG kind 13/12: viết lại ngắn hơn']);
});

test('static files', async () => {
  const { port } = await boot();
  const contract = await http(port, '/src/contract.mjs');
  assert.equal(contract.status, 200);
  assert.equal(contract.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(contract.headers['cache-control'], 'no-store');
  assert.equal(contract.headers['x-content-type-options'], 'nosniff');
  assert.match(contract.headers['content-security-policy'], /^default-src 'none'; script-src 'self'; .*frame-ancestors 'none'$/);
  assert.equal(contract.text, readFileSync(new URL('../src/contract.mjs', import.meta.url), 'utf8'));
  assert.equal((await http(port, '/favicon.ico')).status, 204);
  const page = await http(port, '/?run=r7k2');
  const index = new URL('../web/index.html', import.meta.url);
  if (existsSync(index)) {
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(page.text, readFileSync(index, 'utf8'));
  } else isError(page, 404, 'E_ROUTE');
});

test('50 parallel commands: no lost write', async () => {
  const { port, home } = await boot();
  const run = await newRun(port, { ...PLAN, steps: Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, title: `Việc ${i}` })) });
  await cmd(port, 'start', { ref: `${run}/s0` });
  const replies = await Promise.all(Array.from({ length: 50 }, (_, i) => cmd(port, 'agent', { ref: `${run}/s0.1`, action: 'start', name: `Thợ ${i}` })));
  assert.deepEqual(replies.map((r) => r.body.data.seq).sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 3));
  const snap = await snapshot(port, run);
  assert.deepEqual([snap.seq, snap.agents.length, new Set(snap.agents.map((a) => a.id)).size], [52, 50, 50]);
  assert.equal(JSON.parse(readFileSync(join(home, `runs/${run}.json`), 'utf8')).run.agents.length, 50);
});

test('the same request id twice gives the same reply and one write', async () => {
  const { port, home, close } = await boot();
  const id = randomUUID();
  const [one, two] = await Promise.all([cmd(port, 'new', PLAN, { id }), cmd(port, 'new', PLAN, { id })]);
  assert.equal(one.text, two.text);
  assert.equal((await http(port, '/api/runs')).body.runs.length, 1);
  const { run } = one.body.data;
  await cmd(port, 'start', { ref: `${run}/a` });
  const done = () => cmd(port, 'done', { ref: `${run}/a.1`, note: 'x', evidence: 'y' }, { id: 'done-request' });
  const first = await done();
  assert.equal((await done()).text, first.text);
  const gate = await cmd(port, 'start', { ref: `${run}/g` }, { id: 'gate-request' });
  assert.equal(gate.body.exit, 3);
  const reply = await answer(port, `${run}-d1`, { option: 0 }, { id: 'answer-request' });
  assert.equal((await answer(port, `${run}-d1`, { option: 0 }, { id: 'answer-request' })).text, reply.text);
  assert.equal((await cmd(port, 'start', { ref: `${run}/g` }, { id: 'gate-request' })).text, gate.text);
  await cmd(port, 'start', { ref: `${run}/g` });
  await cmd(port, 'done', { ref: `${run}/g.1`, note: 'x', evidence: 'y' });
  const finish = await cmd(port, 'finish', { run, noFlow: 'thử' }, { id: 'finish-request' });
  assert.equal(finish.status, 200);
  await close();
  const again = await boot({ home });
  assert.equal((await cmd(again.port, 'finish', { run }, { id: 'finish-request' })).text, finish.text, 'also after a restart, on a closed run');
  // Rejected: not stored, so the same id may work later.
  isError(await cmd(again.port, 'finish', { run: 'rzzz' }, { id: 'later-request' }), 404, 'E_NO_RUN');
  assert.equal((await cmd(again.port, 'new', PLAN, { id: 'later-request' })).status, 200);
});

test('a failed write is E_INTERNAL and leaves the state as it was', async () => {
  const { port, home } = await boot();
  const run = await newRun(port);
  const before = await snapshot(port, run);
  chmodSync(join(home, 'runs'), 0o500);
  try { isError(await cmd(port, 'start', { ref: `${run}/a` }), 500, 'E_INTERNAL'); } finally { chmodSync(join(home, 'runs'), 0o700); }
  assert.deepEqual({ ...await snapshot(port, run), now: 0 }, { ...before, now: 0 });
  assert.match(readFileSync(join(home, 'server.log'), 'utf8'), /EACCES/);
  assert.equal((await cmd(port, 'start', { ref: `${run}/a` })).status, 200);
});

const deliveredIn = (home, run) => JSON.parse(readFileSync(join(home, `runs/${run}.json`), 'utf8')).meta.delivered;
async function until(check, what) {
  for (let i = 0; i < 200; i += 1) { if (await check()) return; await sleep(20); }
  assert.fail(`timeout: ${what}`);
}

test('long poll: open, time over, answered, delivered, void', async () => {
  const { port, home } = await boot();
  const { run, id } = await askOwner(port);
  const open = (await http(port, `/api/decisions/${id}`)).body;
  assert.deepEqual([open.run, open.goal, open.ref, open.title, open.decision.status], [run, PLAN.goal, `${run}/a.1`, 'Làm', 'open']);
  const t0 = Date.now();
  assert.equal((await http(port, `/api/decisions/${id}?wait=0.3`)).body.decision.status, 'open');
  assert.ok(Date.now() - t0 >= 290);

  const gone = request({ host: '127.0.0.1', port, path: `/api/decisions/${id}?wait=20`, agent: false });
  gone.on('error', () => {});
  gone.end();
  await sleep(100);
  gone.destroy();
  await sleep(100);
  await answer(port, id, { option: 0 });
  await sleep(100);
  assert.deepEqual(deliveredIn(home, run), [], 'a client that is gone received nothing');

  const second = await cmd(port, 'ask', { ref: `${run}/a.1`, q: 'Nữa?', why: 'Cần', options: [{ label: 'A', effect: 'x' }, { label: 'B', effect: 'y' }] });
  const held = http(port, `/api/decisions/${second.body.data.decision}?wait=20`);
  await sleep(50);
  await answer(port, second.body.data.decision, { note: 'để sau' });
  assert.equal((await held).body.decision.answer.note, 'để sau');
  await until(() => deliveredIn(home, run).length === 1, 'delivered');
  const { seq } = await snapshot(port, run);
  await http(port, `/api/decisions/${second.body.data.decision}`);
  await sleep(50);
  assert.equal((await snapshot(port, run)).seq, seq, 'marked once');

  const third = await cmd(port, 'ask', { ref: `${run}/a.1`, q: 'Lần ba?', why: 'Cần', options: [{ label: 'A', effect: 'x' }, { label: 'B', effect: 'y' }] });
  const voided = http(port, `/api/decisions/${third.body.data.decision}?wait=20`);
  await sleep(50);
  await cmd(port, 'cancel', { run, reason: 'thôi' });
  assert.equal((await voided).body.decision.status, 'void');
});

test('SSE sends one line per write', async () => {
  const { port, close } = await boot();
  const req = request({ host: '127.0.0.1', port, path: '/api/events', agent: false }).end();
  const [res] = await once(req, 'response');
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  let text = '';
  res.setEncoding('utf8').on('data', (c) => { text += c; });
  const run = await newRun(port);
  await cmd(port, 'start', { ref: `${run}/a` });
  await until(() => text.includes('"seq":2'), 'events');
  assert.equal(text, `retry: 1000\n\ndata: {"seq":1,"run":"${run}"}\n\ndata: {"seq":2,"run":"${run}"}\n\n`);
  await Promise.all([once(res, 'end'), close()]);
});

test('hook: applies commands in one write, keeps mem, no session change', async () => {
  const calls = [];
  const handleHook = (input) => {
    calls.push(structuredClone(input));
    const run = input.active[0].run.id;
    if (input.payload.boom) throw new Error('boom');
    return {
      commands: [
        { cmd: 'agent', args: { action: 'start', ref: `${run}/a.1`, name: 'Hook', kind: 'general-purpose', toolUseId: 't1' } },
        { cmd: 'agent', args: { action: 'done', run, card: 'a77' } },
      ],
      reply: { seen: input.payload.session_id }, mem: { held: { n: calls.length } },
    };
  };
  const { port } = await boot({ handleHook });
  const run = await newRun(port);
  await cmd(port, 'start', { ref: `${run}/a` });
  const send = (extra = {}) => post(port, '/api/hook', { mode: 'event', payload: { session_id: 's-9', ...extra }, pattern: null });
  assert.deepEqual((await send()).body, { ok: true, reply: { seen: 's-9' } });
  isError(await send({ boom: true }), 500, 'E_INTERNAL');
  await send();
  assert.deepEqual(calls.map((c) => c.mem), [{ held: {} }, { held: { n: 1 } }, { held: { n: 1 } }]);
  assert.deepEqual([calls[0].mode, calls[0].pattern, calls[0].active[0].delivered], ['event', null, []]);
  const snap = await snapshot(port, run);
  assert.deepEqual([snap.agents.length, snap.agents[0].toolUseId, snap.session, snap.seq], [1, 't1', null, 3]);
  isError(await post(port, '/api/hook', { mode: 'x', payload: {} }), 400, 'E_TYPE');
});

test('worker of another session: the run, its cards and the guard stay with the main session', async () => {
  const { port } = await boot(); // the real hook-server.mjs
  const main = { session: 'main-1' };
  const worker = { session: 'worker-1' };
  const steps = [{ id: 'g', title: 'Đưa lên prod' }];
  const run = (await cmd(port, 'new', { ...PLAN, steps }, main)).body.data.run;
  const ref = `${run}/g.1`;
  await cmd(port, 'start', { ref }, main);
  await answer(port, `${run}-d1`, { option: 0 });
  const hook = async (session, mode, payload) => (await post(port, '/api/hook', { mode, payload: { session_id: session, cwd: '/tmp', tool_input: {}, ...payload }, pattern: 'deploy' })).body.reply;
  const guard = async (session) => (await hook(session, 'guard', { hook_event_name: 'PreToolUse', tool_name: 'Bash' }))?.hookSpecificOutput.permissionDecision ?? 'open';
  assert.equal(await guard('main-1'), 'deny');
  await cmd(port, 'start', { ref }, main);
  await hook('main-1', 'event', { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 't1', tool_input: { description: `[${ref}] Con` } });
  for (const [name, args] of [['agent', { ref, action: 'start', name: 'Codex' }], ['note', { ref, note: 'tới đâu' }], ['agent', { ref, action: 'done', name: 'Codex' }]]) {
    assert.equal((await cmd(port, name, args, worker)).status, 200);
  }
  await hook('worker-1', 'event', { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] });
  const snap = await snapshot(port, run);
  assert.deepEqual([snap.session, snap.agents.find((a) => a.name === 'Con').status], ['main-1', 'running']);
  assert.deepEqual([await guard('main-1'), await guard('worker-1')], ['open', 'deny']);
  isError(await cmd(port, 'take', { run }), 400, 'E_USAGE');
  assert.deepEqual((await cmd(port, 'take', { run }, { session: 'main-2' })).body.lines, [`${run} đã nhận`]);
  assert.deepEqual([await guard('main-1'), await guard('main-2')], ['deny', 'open']);
});

test('lock: one server per home, stale locks are removed', async () => {
  const { port, home, close } = await boot();
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, 'server.lock'), 'utf8'))), ['pid', 'port', 'startedAt']);
  await assert.rejects(startServer({ home, port: 0 }), LostRace);
  await assert.rejects(startServer({ home: tempHome(), port }), { code: 'E_HOME' });
  await close();
  await close();
  assert.ok(!existsSync(join(home, 'server.lock')));

  const dead = spawn(process.execPath, ['-e', '']);
  await once(dead, 'exit');
  writeFileSync(join(home, 'server.lock'), JSON.stringify({ pid: dead.pid, port, startedAt: 'x' }));
  let t0 = Date.now();
  await (await boot({ home })).close();
  assert.ok(Date.now() - t0 < 1500, 'dead pid: at once');
  // A living pid that is not our server, and an empty lock: stale after 2 s.
  for (const text of [JSON.stringify({ pid: process.ppid, port: 1, startedAt: 'x' }), '']) {
    writeFileSync(join(home, 'server.lock'), text);
    t0 = Date.now();
    await (await boot({ home })).close();
    assert.ok(Date.now() - t0 >= 1900);
  }

  const foreign = createServer((s) => s.end('hello\n')).listen(0, '127.0.0.1');
  await once(foreign, 'listening');
  await assert.rejects(startServer({ home, port: foreign.address().port }), { code: 'E_PORT' });
  assert.ok(!existsSync(join(home, 'server.lock')));
  foreign.close();
});

test('close finishes the queued writes', async () => {
  const { port, home, close } = await boot();
  const run = await newRun(port);
  await cmd(port, 'start', { ref: `${run}/a` });
  const jobs = Array.from({ length: 20 }, (_, i) => cmd(port, 'note', { ref: `${run}/a.1`, note: `n${i}` }).then((r) => r.status === 200, () => false));
  await sleep(15);
  await close();
  const ok = (await Promise.all(jobs)).filter(Boolean).length;
  assert.ok(JSON.parse(readFileSync(join(home, `runs/${run}.json`), 'utf8')).run.events.filter((e) => e.type === 'note').length >= ok);
});

test('kill -9 during writes: every confirmed write is there after a restart', async () => {
  const home = tempHome();
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  let child;
  const serve = async () => {
    child = spawn(process.execPath, [BIN, 'serve'], { env: { ...process.env, WF_HOME: home, WF_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
    await once(child.stdout, 'data');
  };
  cleanups.push(() => child.kill('SIGKILL'));
  await serve();
  const run = await newRun(port);
  await cmd(port, 'start', { ref: `${run}/a` });
  const confirmed = [];
  for (let round = 0; round < 5; round += 1) {
    let stop = false;
    const before = confirmed.length;
    const writers = Array.from({ length: 8 }, async (_, w) => {
      for (let i = 0; !stop; i += 1) {
        const text = `v${round}-${w}-${i}`;
        try { if ((await cmd(port, 'note', { ref: `${run}/a.1`, note: text })).status === 200) confirmed.push(text); } catch { return; }
      }
    });
    while (confirmed.length < before + 5) await sleep(5); // a busy computer needs longer
    await sleep(round * 17);
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
    stop = true;
    await Promise.all(writers);
    await serve();
    const snap = await snapshot(port, run);
    const stored = new Set(snap.events.map((e) => e.text));
    const oldest = snap.events.length < 500 ? 0 : confirmed.length - 400;
    assert.deepEqual(confirmed.slice(Math.max(0, oldest)).filter((t) => !stored.has(t)), []);
    assert.equal(snap.events.at(-1).seq, snap.seq);
  }
  assert.ok(confirmed.length > 20, `only ${confirmed.length} writes`);
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
  assert.ok(!existsSync(join(home, 'server.lock')));
});
