// Evidence files and `wf run`. docs/EVIDENCE.md.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CLOSED_RUNS_MAX, FILES_MAX, FILE_MAX } from '../src/contract.mjs';
import { handleHook } from '../src/hook-server.mjs';
import { logKeeper, plain } from '../src/recorder.mjs';
import { startServer } from '../src/server.mjs';
import { fileFacts, proofBefore } from '../web/app.js';

const BIN = fileURLToPath(new URL('../bin/wf.mjs', import.meta.url));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-ev-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function world(home = temp()) {
  const server = await startServer({ home, port: 0 });
  cleanups.push(() => server.close());
  const dir = temp();
  const { CLAUDE_CODE_SESSION_ID, ...base } = process.env;
  const env = { ...base, WF_HOME: home, WF_PORT: String(server.port) };
  const w = {
    ...server, home, dir,
    async wf(args, { input, signal } = {}) {
      const child = spawn(process.execPath, [BIN, ...args], { cwd: dir, env, stdio: 'pipe' });
      child.stdin.end(input && JSON.stringify(input));
      let [out, err] = ['', ''];
      child.stdout.setEncoding('utf8').on('data', (c) => { out += c; if (signal && out.includes('sẵn sàng')) { child.kill(signal); signal = null; } });
      child.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
      const [exit] = await once(child, 'close');
      return { exit, out, err };
    },
    get: async (path) => (await fetch(server.url + path)).json(),
    async run(steps = [{ id: 'a', title: 'Sửa', accept: 'Test xanh' }, { id: 'b', title: 'Ghi', deps: ['a'] }]) {
      const { out, err } = await w.wf(['new'], { input: { goal: 'Việc', kind: 'bug', flow: undefined, steps } });
      assert.equal(err, '');
      const id = out.split(' ')[0];
      await w.wf(['start', `${id}/a`]);
      return id;
    },
    done: (ref, ...more) => w.wf(['done', ref, '--note', 'x', '--evidence', 'y', ...more]),
    path: (name, content = 'x') => { writeFileSync(join(dir, name), content); return name; },
    upload: (meta, body, headers = {}) => fetch(`${server.url}/api/files?meta=${encodeURIComponent(JSON.stringify(meta))}`, {
      method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream', 'X-Stepgate': '1', ...headers },
    }),
  };
  return w;
}

test('accept needs a file of this try; wf run gives one, also when the command fails', async () => {
  const w = await world();
  const r = await w.run();
  const refused = await w.done(`${r}/a.1`);
  assert.deepEqual([refused.exit, refused.out], [2, '']);
  assert.match(refused.err, /^E_PROOF .*wf run .*--file/);
  const ran = await w.wf(['run', `${r}/a`, '--', process.execPath, '-e', 'console.log("một"); console.error("đỏ"); process.exit(7)', '--', '--json', '--help']);
  assert.equal(ran.exit, 7);
  assert.match(ran.out, /^một\nrecorded f1: .*--json --help, exit 7, \d+ s\n$/);
  assert.equal(ran.err, 'đỏ\n');
  assert.equal((await w.done(`${r}/a.1`)).exit, 0);
  await w.wf(['retry', `${r}/a`, '--reason', 'sót']);
  await w.wf(['start', `${r}/a`]);
  assert.match((await w.done(`${r}/a.2`)).err, /^E_PROOF/, 'evidence of the old try does not count');
  const { files } = await w.get(`/api/runs/${r}`);
  assert.deepEqual([files.length, files[0].try, files[0].exit, files[0].source, files[0].old], [1, 1, 7, 'run', false]);
  assert.deepEqual([...files[0].tail].sort(), ['một', 'đỏ'].sort());
  await w.wf(['start', `${r}/b`]);
});

test('wf run starts nothing when the step cannot take evidence', async () => {
  const w = await world();
  const r = await w.run();
  const touch = (ref) => w.wf(['run', ref, '--', 'touch', 'ran']);
  for (const [ref, code] of [[`${r}/b`, 'E_STATE'], [`${r}/z`, 'E_NO_STEP'], [`${r}/a.4`, 'E_OLD_TRY'], ['rzzz/a', 'E_NO_RUN'], ['x', 'E_REF']]) {
    const { exit, err } = await touch(ref);
    assert.equal(exit, 2);
    assert.ok(err.startsWith(code), err);
  }
  assert.ok(!existsSync(join(w.dir, 'ran')));
  for (const args of [['run', `${r}/a`], ['run', `${r}/a`, '--'], ['run', `${r}/a`, 'true']]) assert.match((await w.wf(args)).err, /^E_USAGE/);
  assert.match((await w.wf(['run', `${r}/a`, '--', 'no-such-command'])).err, /^E_USAGE wf run: cannot run no-such-command \(ENOENT\)/);
  assert.equal((await w.get(`/api/runs/${r}`)).files.length, 0);
});

test('a signal reaches the command and is recorded; a daemon does not hold the call', async () => {
  const w = await world();
  const r = await w.run();
  const stopped = await w.wf(['run', `${r}/a`, '--', process.execPath, '-e', 'console.log("sẵn sàng"); setInterval(() => {}, 1000)'], { signal: 'SIGTERM' });
  assert.equal(stopped.exit, 143);
  const from = Date.now();
  assert.equal((await w.wf(['run', `${r}/a`, '--', 'sh', '-c', 'sleep 20 & echo xong'])).exit, 0);
  assert.ok(Date.now() - from < 8000);
  assert.deepEqual((await w.get(`/api/runs/${r}`)).files.map((f) => f.exit), [143, 0]);
});

test('--file: several, copied at once, same content once, old files are marked', async () => {
  const w = await world();
  const r = await w.run();
  const [one, two] = [w.path('một.png', PNG), w.path('../../x'.replaceAll('/', '_'), 'log')];
  utimesSync(join(w.dir, two), new Date(0), new Date(0));
  const noted = await w.wf(['note', `${r}/a.1`, 'đã chụp', '--file', one, `--file=${two}`]);
  assert.deepEqual(noted, { exit: 0, err: '', out: `handed in f1: một.png\nhanded in f2: ${two}, warning: the file is older than the start of the step\n${r}/a.1 noted\n` });
  assert.equal((await w.done(`${r}/a.1`, '--file', one)).exit, 0);
  rmSync(join(w.dir, one));
  const { files } = await w.get(`/api/runs/${r}`);
  assert.deepEqual(files.map((f) => [f.type, f.old]), [['image/png', false], ['text/plain', true]]);
  assert.deepEqual(readFileSync(join(w.home, 'files', r, 'f1')), PNG);
  assert.deepEqual([statSync(join(w.home, 'files', r)).mode & 0o777, statSync(join(w.home, 'files', r, 'f1')).mode & 0o777], [0o700, 0o600]);
  for (const bad of ['missing', '.', w.path('empty', '')]) assert.match((await w.wf(['note', `${r}/a.1`, 'x', '--file', bad])).err, /^E_USAGE/);
});

test('files are never served as something that can run', async () => {
  const w = await world();
  const r = await w.run();
  for (const [name, body] of [['a.html', '<script>x</script>'], ['b.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="x"/>'], ['fake.png', '<html>'], ['../../etc/x', 'x'], ['ok.png', PNG]]) {
    assert.equal((await w.upload({ ref: `${r}/a`, source: 'file', name }, body)).status, 200);
  }
  const types = [];
  for (const id of ['f1', 'f2', 'f3', 'f4', 'f5']) {
    const res = await fetch(`${w.url}/api/files/${r}/${id}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    types.push(res.headers.get('content-type'));
  }
  assert.deepEqual(types, [...Array(4).fill('text/plain; charset=utf-8'), 'image/png']);
  assert.deepEqual(readdirSync(join(w.home, 'files', r)).sort(), ['f1', 'f2', 'f3', 'f4', 'f5']);
  for (const id of ['f9', '..%2f..%2fserver.log', `..%2f${r}%2ff1`]) assert.equal((await fetch(`${w.url}/api/files/${r}/${id}`)).status, 404, id);
});

test('upload rules: header, size, count, closed run', async () => {
  const w = await world();
  const r = await w.run();
  const meta = { ref: `${r}/a`, source: 'file', name: 'x' };
  const code = async (res) => (await (await res).json()).error?.code;
  assert.equal(await code(w.upload(meta, 'x', { 'X-Stepgate': '0' })), 'E_HEADER');
  assert.equal(await code(w.upload(meta, 'x', { 'Content-Type': 'text/plain' })), 'E_HEADER');
  assert.equal(await code(w.upload(meta, 'x', { Origin: 'http://evil.test' })), 'E_ORIGIN');
  assert.equal(await code(w.upload(null, 'x')), 'E_TYPE');
  assert.equal(await code(w.upload(meta, '')), 'E_EMPTY');
  assert.equal(await code(w.upload({ ...meta, source: 'z' }, 'x')), 'E_TYPE');
  assert.equal(await code(w.upload(meta, Buffer.alloc(FILE_MAX + 1))), 'E_FILE_BIG');
  for (let i = 0; i < FILES_MAX; i += 1) assert.equal(await code(w.upload(meta, `x${i}`)), undefined);
  assert.equal(await code(w.upload(meta, 'nữa')), 'E_FILES');
  assert.equal(await code(w.upload(meta, 'x0')), undefined, 'the same content is still fine');
  assert.match((await w.wf(['run', `${r}/a`, '--', 'touch', 'ran'])).err, /^E_FILES/);
  assert.ok(!existsSync(join(w.dir, 'ran')), 'refused before the command starts');
  assert.equal((await w.done(`${r}/a.1`)).exit, 0, 'a full step can close');
  await w.wf(['retry', `${r}/a`, '--reason', 'sót']);
  await w.wf(['start', `${r}/a`]);
  assert.equal(await code(w.upload(meta, 'x0')), undefined, 'the next try has room again');
  await w.wf(['cancel', r, '--reason', 'thôi']);
  assert.equal(await code(w.upload(meta, 'x')), 'E_RUN_CLOSED');
});

test('old runs load; files of old closed runs are cleaned, active ones stay', async () => {
  const home = temp();
  const w = await world(home);
  const make = async () => { const r = await w.run(); await w.upload({ ref: `${r}/a`, source: 'file', name: 'x' }, 'x'); return r; };
  const [active, old, last] = [await make(), await make(), await make()];
  for (const r of [old, last]) await w.wf(['cancel', r, '--reason', 'thôi']);
  await w.close();
  const file = (r) => join(home, 'runs', `${r}.json`);
  const entry = JSON.parse(readFileSync(file(last), 'utf8'));
  for (let i = 0; i < CLOSED_RUNS_MAX - 1; i += 1) {
    const id = `rz${String(i).padStart(2, '0')}`;
    const { files, ...run } = entry.run; // a run from before evidence files
    writeFileSync(file(id), JSON.stringify({ ...entry, run: { ...run, id }, meta: { ...entry.meta, requests: [] } }));
  }
  const again = await world(home);
  for (let i = 0; i < 100 && existsSync(join(home, 'files', old)); i += 1) await sleep(20);
  assert.deepEqual([active, old, last].map((r) => existsSync(join(home, 'files', r))), [true, false, true]);
  assert.equal((await again.get(`/api/runs/${old}`)).files[0].gone, true);
  assert.equal((await fetch(`${again.url}/api/files/${old}/f1`)).status, 404);
  assert.deepEqual((await again.get('/api/runs/rz00')).files, []);
});

test('a secret in the output, the command or a file never reaches the disk', async () => {
  const w = await world();
  const r = await w.run();
  const [a, b, c] = ['ghp_', 'hunter2-', 'xoxb-1234567890-'].map((p) => p + 'a1B2'.repeat(9));
  const ran = await w.wf(['run', `${r}/a`, '--', 'sh', '-c', `echo "token ${a}"; echo "PASSWORD=${b}" >&2; git rev-parse HEAD 2>/dev/null; echo 24b26cc; exit 3`, '--token', c]);
  assert.equal(ran.exit, 3);
  assert.ok(ran.out.startsWith(`token ${a}\n`) && ran.err === `PASSWORD=${b}\n`, 'the terminal shows the output as it is');
  assert.ok(!ran.out.split('recorded f1')[1].includes(a));
  assert.equal((await w.wf(['note', `${r}/a.1`, `đang thử ${b.replace(/^/, 'PASSWORD=')}`])).exit, 0);
  assert.equal((await w.done(`${r}/a.1`, '--file', w.path('app.log', `Authorization: Bearer ${a}\nslack ${c}\ncommit 24b26cc\n`))).exit, 0);
  await w.close();
  const kept = readdirSync(w.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'utf8'));
  for (const text of kept) for (const s of [a, b, c, 'a1B2a1B2']) assert.ok(!text.includes(s));
  const [log, file] = ['f1', 'f2'].map((id) => readFileSync(join(w.home, 'files', r, id), 'utf8'));
  assert.deepEqual(log.split('\n').sort(), ['', '24b26cc', 'PASSWORD=[secret hidden]', 'token [secret hidden]']);
  assert.equal(file, 'Authorization: Bearer [secret hidden]\nslack [secret hidden]\ncommit 24b26cc\n');
});

test('a huge line and a huge command keep their evidence', { timeout: 20000 }, async () => {
  const w = await world();
  const r = await w.run();
  assert.equal(plain(`${'x'.repeat(1e6)}\rxong`), 'xong');
  assert.equal(plain('x'.repeat(1e6)).length, 1e6);
  const wide = await w.wf(['run', `${r}/a`, '--', process.execPath, '-e', 'process.stdout.write("x".repeat(1e6))']);
  assert.match(wide.out, /recorded f1: /);
  const long = await w.wf(['run', `${r}/a`, '--', 'sh', '-c', `: '${'ế'.repeat(20000)}'; echo done`]);
  assert.deepEqual([long.exit, long.err], [0, '']);
  assert.match(long.out, /recorded f2: /);
});

test('log text: no colours, last state of a progress line, start and end kept', () => {
  assert.equal(plain('\x1b[31mđỏ\x1b[0m\r\n10%\r50%\r100%\nxong\x07'), 'đỏ\n100%\nxong');
  const log = logKeeper(10, 10);
  for (let i = 0; i < 100; i += 1) log.add(`${i % 10}`);
  assert.equal(log.text(), '0123456789\n[cut 80 characters]\n0123456789');
  const small = logKeeper(10, 10);
  small.add('abc'); small.add('defghijkl');
  assert.equal(small.text(), 'abcdefghijkl');
});

test('page: what stands before a gate, and who made a file', () => {
  const f = (id, step, over) => ({ id, step, try: 1, source: 'file', gone: false, head: null, ...over });
  const s = (id, deps, status = 'done') => ({ id, title: `Bước ${id}`, deps, status, try: 1 });
  const run = { steps: [s('a', []), s('b', ['a']), s('c', ['a'], 'skipped'), s('g', ['b', 'c'], 'pending'), s('x', [])], files: [f('f1', 'a'), f('f2', 'x'), f('f3', 'b', { try: 0 })] };
  const proof = proofBefore(run, 'g');
  assert.deepEqual([proof.files, proof.steps.map((x) => x.step.id), proof.bare], [1, ['a'], ['Bước b']]);
  assert.equal(fileFacts(f('f', 'a')), 'handed in by the agent');
  assert.equal(fileFacts(f('f', 'a', { source: 'run', head: 'a1b2c3d', dirty: true, ms: 65000 })), 'recorded by wf · a1b2c3d + uncommitted · 1 min');
});

test('the card of a subagent shows the command inside wf run', () => {
  const run = { id: 'r7k2', session: 's', steps: [], decisions: [], agents: [{ id: 'a1', step: 's1', try: 1, status: 'running', agentId: 'ag', doing: null, updatedAt: '2026-01-01T00:00:00.000Z' }] };
  const doing = (command) => handleHook({
    mode: 'event', active: [{ run, delivered: [] }], mem: null, now: '2026-01-01T00:00:01.000Z',
    payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', agent_id: 'ag', session_id: 's', tool_input: { command } },
  }).commands[0]?.args.doing;
  assert.equal(doing('wf run r7k2/s1.1 -- npm test'), 'Bash npm test');
  assert.equal(doing('cd app && wf run r7k2/s1.1 -- npm test'), 'Bash npm test');
});

test('each kind of proof must be there; a full step still takes the kind it lacks', async () => {
  const w = await world();
  const r = await w.run([{ id: 'a', title: 'Sửa', proof: ['log', 'image'] }]);
  const ref = `${r}/a.1`;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  for (let i = 0; i < FILES_MAX; i += 1) assert.equal((await w.upload({ ref, source: 'file', name: 'a.log' }, `log ${i}`)).status, 200);
  assert.match((await w.done(ref)).err, /^E_PROOF .*still needs a command log \(wf run\), a screenshot \(--file\)/);
  assert.equal((await w.upload({ ref, source: 'file', name: 'b.log' }, 'nữa')).status, 409);
  assert.equal((await w.wf(['run', ref, '--', 'true'])).exit, 0);
  assert.match((await w.done(ref)).err, /still needs a screenshot \(--file\)\./);
  assert.match((await w.wf(['brief', ref])).out, /^Needs: a screenshot \(--file\)$/m);
  w.path('man.png', png);
  assert.equal((await w.done(ref, '--file', 'man.png')).exit, 0);
});
