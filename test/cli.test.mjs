import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttp, request } from 'node:http';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { APP, ERRORS, PROTOCOL } from '../src/contract.mjs';

const BIN = fileURLToPath(new URL('../bin/wf.mjs', import.meta.url));
const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}
async function health(port) {
  try { return JSON.parse((await http(port, 'GET', '/health')).text); } catch { return null; }
}
function http(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c) => { text += c; }).on('end', () => resolve({ status: res.statusCode, text })).on('error', reject);
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

/** One temporary home with its own port. The server is stopped after the tests, also when they fail. */
async function world() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-cli-')));
  const port = await freePort();
  const { CLAUDE_CODE_SESSION_ID, ...base } = process.env; // tests may run inside Claude Code
  const env = { ...base, WF_HOME: join(dir, 'home'), WF_PORT: String(port) };
  const w = {
    dir, port, env, home: env.WF_HOME,
    spawn(args, { input, env: extra, bin = BIN } = {}) {
      const child = spawn(process.execPath, [bin, ...args], { cwd: dir, env: { ...env, ...extra }, stdio: 'pipe' });
      child.stdin.on('error', () => {});
      if (input === undefined) child.stdin.end(); else child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
      const out = { child, stdout: '', stderr: '' };
      child.stdout.setEncoding('utf8').on('data', (c) => { out.stdout += c; });
      child.stderr.setEncoding('utf8').on('data', (c) => { out.stderr += c; });
      out.end = once(child, 'close').then(([exit]) => ({ exit, out: out.stdout, err: out.stderr }));
      return out;
    },
    wf: (args, options) => w.spawn(args, options).end,
    /** Exact stdout lines, empty stderr, exit code. */
    async ok(args, lines, { exit = 0, ...options } = {}) {
      assert.deepEqual(await w.wf(args, options), { exit, out: lines.map((l) => `${l}\n`).join(''), err: '' }, args.join(' '));
    },
    /** Exact stderr lines, empty stdout, exit code from the contract. */
    async bad(args, lines, options) {
      const code = lines[0].split(' ')[0];
      assert.deepEqual(await w.wf(args, options), { exit: ERRORS[code].exit, out: '', err: lines.map((l) => `${l}\n`).join('') }, args.join(' '));
    },
    async create(plan) {
      const { exit, out, err } = await w.wf(['new'], { input: plan });
      assert.equal(exit, 0, err);
      return out.split(' ')[0];
    },
    answer: async (id, value) => {
      const reply = await http(port, 'POST', `/api/decisions/${id}/answer`, { id: randomUUID(), option: null, note: null, ...value },
        { 'Content-Type': 'application/json', 'X-Stepgate': '1', Origin: `http://127.0.0.1:${port}` });
      assert.equal(reply.status, 200, reply.text);
    },
    async kill(signal = 'SIGKILL') {
      const h = await health(port);
      if (h?.app !== APP || h.home !== w.home || h.pid === process.pid) return;
      process.kill(h.pid, signal);
      for (let i = 0; i < 200 && await health(port); i += 1) await sleep(20);
    },
  };
  cleanups.push(async () => { await w.kill(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}
const ask = { q: 'Dùng thư viện nào?', why: 'Hai cái đều được', options: [{ label: 'Có sẵn', effect: 'Ít việc' }, { label: 'Tự viết', effect: 'Lâu hơn' }], rec: 0 };

test('the whole story: exact lines and exit codes', async () => {
  const w = await world();
  await w.ok(['status'], ['chưa có run nào']);
  const steps = [
    { id: 's1', title: 'Đọc code' }, { id: 's2', title: 'Viết API', deps: ['s1'] }, { id: 's3', title: 'Viết trang', deps: ['s1'] },
    { id: 's4', title: 'Đưa lên prod', deps: ['s2', 's3'] },
  ];
  const made = await w.wf(['new'], { input: { goal: 'Thêm đăng nhập', kind: 'feature', steps } });
  const r = made.out.split(' ')[0];
  assert.deepEqual(made, {
    exit: 0, err: '',
    out: `${r} rev 1, 4 bước\ncổng duyệt: s4\nlàm được: ${r}/s1.1\nxem: http://127.0.0.1:${w.port}/?run=${r}\n`,
  });
  await w.ok(['start', `${r}/s1`], [`${r}/s1.1 bắt đầu: Đọc code`]);
  await w.ok(['note', `${r}/s1.1`, '-5% thôi'], [`${r}/s1.1 đã ghi`]);
  await w.ok(['done', `${r}/s1.1`, '--note', 'Hiểu rồi', '--evidence', 'src/a.ts:1'], [`${r}/s1.1 xong`, `làm được: ${r}/s2.1, ${r}/s3.1`]);
  await w.ok(['plan', r, '--rev', '1'], [`${r} rev 2, 5 bước`, 'cổng duyệt: s4', `làm được: ${r}/s2.1, ${r}/s3.1, ${r}/s5.1`], { input: { steps: [...steps, { id: 's5', title: 'Viết hướng dẫn' }] } });
  await w.bad(['plan', r, '--rev', '1'], [`E_REV ${r}: plan đang ở rev 2, xem wf status ${r} rồi sửa lại`], { input: { steps } });
  await w.ok(['skip', `${r}/s5.1`, '--reason', 'để sau'], [`${r}/s5.1 bỏ qua`, `làm được: ${r}/s2.1, ${r}/s3.1`]);
  await w.ok(['start', `${r}/s2.1`, '--as', 'An', '--note', '--gấp'], [`${r}/s2.1 bắt đầu: Viết API`]);
  await w.ok(['start', `${r}/s3.1`], [`${r}/s3.1 bắt đầu: Viết trang`]);
  await w.ok(['agent', `${r}/s3.1`, 'start', '--as', 'Mai'], ['Mai: start']);
  await w.ok(['agent', `${r}/s3.1`, 'doing', 'vẽ nút', '--as', 'Mai'], ['Mai: doing']);
  await w.ok(['agent', `${r}/s3.1`, 'done', '--as', 'Mai'], ['Mai: done']);
  await w.ok(['ask', `${r}/s2.1`], [`đã hỏi ${r}-d1`, `chạy: wf wait ${r}-d1`], { input: ask });
  await w.bad(['done', `${r}/s2.1`, '--note', 'x', '--evidence', 'y'], [`E_OPEN ${r}/s2.1: ${r}-d1 chưa được chốt, chạy wf wait ${r}-d1`]);
  await w.ok(['wait', `${r}-d1`, '--max', '0'], [`${r}-d1 chưa chốt`], { exit: 3 });
  await w.ok(['status', r], [
    `${r} active 2/5 rev 2: Thêm đăng nhập`, 's1.1 done "Đọc code"', 's2.1 running "Viết API"', 's3.1 running "Viết trang"',
    's4.1 pending "Đưa lên prod"', 's5.1 skipped "Viết hướng dẫn"', `chờ chốt: ${r}-d1 Dùng thư viện nào?`,
  ]);
  const waiting = w.wf(['wait', `${r}-d1`]);
  await w.answer(`${r}-d1`, { option: 1, note: 'gọn thôi' });
  assert.deepEqual(await waiting, { exit: 0, out: `${r}-d1 chủ chọn 1: Tự viết\ndặn: gọn thôi\n`, err: '' });
  await w.ok(['ask', `${r}/s2.1`], [`đã hỏi ${r}-d2`, `chạy: wf wait ${r}-d2`], { input: ask });
  await w.answer(`${r}-d2`, { note: 'hỏi An' });
  await w.ok(['wait', `${r}-d2`], [`${r}-d2 chủ trả lời: hỏi An`]);
  await w.ok(['brief', `${r}/s2`, '--as', 'Sửa API'], [
    `Việc: ${r}/s2.1 Viết API`, 'Mục tiêu: Thêm đăng nhập', 'Đã có s1: Hiểu rồi (src/a.ts:1)',
    'Đã chốt: Dùng thư viện nào? Tự viết, dặn: gọn thôi', 'Đã chốt: Dùng thư viện nào? hỏi An',
    'Làm bước này tới khi xong, không làm bước khác. Báo cho chủ xem:',
    `- nhận việc: wf agent ${r}/s2.1 start --as "Sửa API"`,
    `- mỗi khi đổi việc: wf agent ${r}/s2.1 doing "đang làm gì" --as "Sửa API"`,
    `- có kết quả: wf note ${r}/s2.1 "kết quả, số đo" --as "Sửa API"`,
    `- bằng chứng: wf run ${r}/s2.1 -- <lệnh kiểm>; ảnh, log: wf note ${r}/s2.1 "..." --file <file>`,
    `- xong: wf agent ${r}/s2.1 done --as "Sửa API" (hỏng: fail)`,
    `Cần chủ chọn: wf ask ${r}/s2.1 -f <file>. Không gọi wf done: người giao kiểm rồi đóng bước.`,
    'Giới hạn: doing 60, note 80 ký tự, một dòng.',
  ]);
  assert.match((await w.wf(['brief', `${r}/s2`])).out, /start --as <tên>$/m);
  await w.ok(['note', `${r}/s2.1`, 'xong API', '--as', 'Sửa API'], [`${r}/s2.1 đã ghi`]);
  const notes = JSON.parse((await w.wf(['status', r, '--json'])).out).events.filter((e) => e.type === 'note');
  assert.deepEqual(notes.map((e) => e.actor), ['main', 'Sửa API']);
  await w.ok(['fail', `${r}/s2.1`, '--reason', 'sai cách'], [`${r}/s2.1 lỗi: wf retry, wf skip hoặc wf ask`]);
  assert.match((await w.wf(['status', r])).out, /^s2\.1 failed "Viết API": sai cách$/m);
  await w.ok(['retry', `${r}/s2.1`, '--reason', 'cách khác'], [`${r}/s2.2 làm lại`, `làm được: ${r}/s2.2`]);
  await w.bad(['start', `${r}/s2.1`], [`E_OLD_TRY ${r}/s2.1: lần cũ, bước đang ở ${r}/s2.2`]);
  await w.bad(['brief', `${r}/s2.1`], [`E_OLD_TRY ${r}/s2.1: lần cũ, bước đang ở ${r}/s2.2`]);
  await w.bad(['start', `${r}/s4`], [`E_DEPS ${r}/s4.1: phải xong s2, s3 trước`]);
  await w.ok(['start', `${r}/s2`], [`${r}/s2.2 bắt đầu: Viết API`]);
  for (const ref of ['s2.2', 's3.1']) assert.equal((await w.wf(['done', `${r}/${ref}`, '--note', 'x', '--evidence', 'y'])).exit, 0);
  const permit = (n) => [`chờ chủ chốt ${r}-d${n}: Cho làm "Đưa lên prod"?`, `chạy: wf wait ${r}-d${n}, được duyệt thì chạy lại lệnh vừa rồi`];
  assert.match((await w.wf(['status', r])).out, /^s4\.1 ready /m);
  await w.ok(['start', `${r}/s4.1`], permit(3), { exit: 3 });
  assert.match((await w.wf(['status', r])).out, /^s4\.1 waiting /m);
  await w.answer(`${r}-d3`, { option: 1, note: 'thiếu rollback' });
  await w.ok(['wait', `${r}-d3`], [`${r}-d3 chủ chọn 1: Không`, 'dặn: thiếu rollback']);
  await w.bad(['start', `${r}/s4.1`], [`E_NEED_NOTE ${r}/s4.1: chủ đã từ chối ${r}-d3, thêm --note nói đã đổi gì`]);
  await w.ok(['start', `${r}/s4.1`, '--note', 'đã thêm rollback'], permit(4), { exit: 3 });
  await w.answer(`${r}-d4`, { option: 0 });
  await w.ok(['start', `${r}/s4.1`], [`${r}/s4.1 bắt đầu: Đưa lên prod`]);
  await w.bad(['finish', r], [`E_UNFINISHED ${r}: còn s4, làm xong hoặc wf cancel`]);
  await w.ok(['done', `${r}/s4.1`, '--note', 'x', '--evidence', 'y'], [`${r}/s4.1 xong`, `hết bước: wf finish ${r}`]);
  await w.ok(['finish', r, '--no-flow', 'chỉ thử'], [`${r} xong`]);
  await w.bad(['start', `${r}/s4.1`], [`E_RUN_CLOSED ${r}: đã đóng, tạo run mới bằng wf new`]);
  await w.ok(['status'], ['chưa có run nào']);
  await w.ok(['stop'], ['đã tắt server']);
  await w.ok(['stop'], ['server không chạy']);
});

test('cancel voids: wf wait ends with E_VOID', async () => {
  const w = await world();
  const r = await w.create({ goal: 'Bỏ', kind: 'test', steps: [{ id: 'g', title: 'Mở', gate: true }] });
  await w.wf(['start', `${r}/g`]);
  const waiting = w.wf(['wait', `${r}-d1`]);
  await sleep(300);
  await w.ok(['cancel', r, '--reason', 'đổi ý'], [`${r} đã huỷ`]);
  assert.deepEqual(await waiting, { exit: 2, out: '', err: `E_VOID ${r}-d1: đã huỷ, xem wf status ${r}\n` });
  await w.bad(['wait', 'x'], ['E_NO_DECISION x: không có câu hỏi này']);
  const raw = await w.wf(['wait', `${r}-d1`, '--json']);
  assert.deepEqual([raw.exit, JSON.parse(raw.out).decision.status, raw.err], [2, 'void', '']);
});

test('text errors: the first message, then each `more`; --json prints the raw body', async () => {
  const w = await world();
  const input = { goal: 'x'.repeat(81), kind: 'test', steps: [{ id: 'a', title: '' }] };
  await w.bad(['new'], ['E_LONG goal 81/80: viết lại ngắn hơn', 'E_EMPTY a.title: đang trống, phải viết'], { input });
  const bad = await w.wf(['new', '--json'], { input });
  assert.deepEqual([bad.exit, bad.err], [2, '']);
  assert.deepEqual(JSON.parse(bad.out), {
    ok: false, error: { field: 'goal', length: 81, limit: 80, more: ['E_EMPTY a.title: đang trống, phải viết'], code: 'E_LONG', message: 'E_LONG goal 81/80: viết lại ngắn hơn' },
  });
  const file = join(w.dir, 'plan.json');
  writeFileSync(file, `\ufeff${JSON.stringify({ goal: 'Từ file', kind: 'test', steps: [{ id: 'g', title: 'Mở', gate: true }] })}`);
  const good = await w.wf(['new', '-f', 'plan.json', '--json']);
  const body = JSON.parse(good.out);
  assert.deepEqual([good.exit, body.ok, body.exit, body.lines.length], [0, true, 0, 4]);
  const gate = await w.wf(['start', body.data.ready[0], '--json']);
  assert.deepEqual([gate.exit, JSON.parse(gate.out).data.decision], [3, `${body.data.run}-d1`]);
  const snap = JSON.parse((await w.wf(['status', body.data.run, '--json'])).out);
  assert.equal(snap.cwd, w.dir);
});

test('bad calls: E_USAGE and E_JSON, no server is started', async () => {
  const w = await world();
  const calls = [
    [[], 'wf'], [['nope'], 'wf nope'], [['constructor'], 'wf constructor'], [['start'], 'wf start: thiếu tham số'],
    [['start', 'a', 'b'], 'wf start: thừa "b"'], [['start', 'a', '--bad', 'x'], 'wf start --bad'], [['start', 'a', '--note'], 'wf start: --note thiếu giá trị'],
    [['done', 'a', '--note', 'x'], 'wf done: thiếu --evidence'], [['cancel', 'a'], 'wf cancel: thiếu --reason'],
    [['plan', 'a', '--rev', 'x'], 'wf plan --rev x'], [['wait', 'a', '--max', '-1'], 'wf wait --max -1'],
    [['agent', 'a', 'doing', '--as', 'x'], 'wf agent doing'], [['agent', 'a', 'done', 'x', '--as', 'x'], 'wf agent done'],
    [['new', '-f', 'missing.json'], 'wf new: không đọc được missing.json'], [['hook', 'x'], 'wf hook x'],
  ];
  for (const [args, what] of calls) await w.bad(args, [`E_USAGE ${what}: sai cách gọi, xem wf --help`]);
  await w.bad(['status'], ['E_USAGE WF_PORT=x1: sai cách gọi, xem wf --help'], { env: { WF_PORT: 'x1' } });
  assert.match((await w.wf(['new'], { input: '{"goal"' })).err, /^E_JSON JSON hỏng: .+\n$/);
  await w.bad(['new'], ['E_TYPE JSON: sai kiểu, cần {...}'], { input: '[]' });
  await w.bad(['brief', 'r7k2'], ['E_REF r7k2: ref sai, viết như r7k2/s3.2']);
  for (const args of [['--help'], ['-h'], ['done', '--help']]) {
    const { exit, out, err } = await w.wf(args);
    assert.ok(exit === 0 && out.startsWith('wf: ') && err === '');
  }
  assert.equal(await health(w.port), null);
  assert.ok(!existsSync(w.home));
});

test('mode 0755, shebang, works through a symlink', async () => {
  const w = await world();
  assert.equal(statSync(BIN).mode & 0o777, 0o755);
  assert.ok(readFileSync(BIN, 'utf8').startsWith('#!/usr/bin/env node\n'));
  const link = join(w.dir, 'wf');
  symlinkSync(BIN, link);
  await w.ok(['status'], ['chưa có run nào'], { bin: link });
});

test('status shows the runs of this session, else one line per active run', async () => {
  const w = await world();
  const plan = (goal) => ({ goal, kind: 'test', steps: [{ id: 'a', title: 'Làm' }] });
  const env = { CLAUDE_CODE_SESSION_ID: 'sess-1' };
  const one = (await w.wf(['new'], { input: plan('Một'), env })).out.split(' ')[0];
  const two = await w.create(plan('Hai'));
  await w.ok(['status'], [`${one} active 0/1 rev 1: Một`, 's1'].slice(0, 1).concat('a.1 ready "Làm"'), { env });
  const lines = [`${two} active 0/1 rev 1: Hai`, `${one} active 0/1 rev 1: Một`];
  await w.ok(['status'], lines);
  await w.ok(['status'], lines, { env: { CLAUDE_CODE_SESSION_ID: 'sess-2' } });
  await w.bad(['take', one], ['E_USAGE wf take: thiếu CLAUDE_CODE_SESSION_ID: sai cách gọi, xem wf --help']);
  await w.ok(['take', one], [`${one} đã nhận`], { env: { CLAUDE_CODE_SESSION_ID: 'sess-2' } });
  await w.ok(['status'], [lines[1], 'a.1 ready "Làm"'], { env: { CLAUDE_CODE_SESSION_ID: 'sess-2' } });
  await w.bad(['status', 'rzzz'], ['E_NO_RUN rzzz: không có run này, xem wf status']);
});

test('ui opens and prints the url', async () => {
  const w = await world();
  const bin = join(w.dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'open'), `#!/bin/sh\necho "$1" >> "${w.dir}/opened"\n`);
  chmodSync(join(bin, 'open'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const r = await w.create({ goal: 'Xem', kind: 'test', steps: [{ id: 'a', title: 'Làm' }] });
  const url = `http://127.0.0.1:${w.port}/`;
  await w.ok(['ui'], [url], { env });
  for (let i = 0; i < 100 && !existsSync(join(w.dir, 'opened')); i += 1) await sleep(20);
  await w.ok(['ui', r], [`${url}?run=${r}`], { env });
  await w.bad(['ui', 'rzzz'], ['E_NO_RUN rzzz: không có run này, xem wf status'], { env });
  for (let i = 0; i < 100 && readFileSync(join(w.dir, 'opened'), 'utf8').split('\n').length < 3; i += 1) await sleep(20);
  assert.equal(readFileSync(join(w.dir, 'opened'), 'utf8'), `${url}\n${url}?run=${r}\n`);
});

test('CLI processes that start the server at the same time share one server', async () => {
  const w = await world();
  for (let round = 0; round < 3; round += 1) {
    const plan = (i) => ({ goal: `Việc ${round}-${i}`, kind: 'test', steps: [{ id: 'a', title: 'Làm' }] });
    const results = await Promise.all([0, 1, 2, 3].map((i) => w.wf(['new'], { input: plan(i) })));
    for (const r of results) assert.deepEqual([r.exit, r.err], [0, '']);
    const { runs } = JSON.parse((await http(w.port, 'GET', '/api/runs')).text);
    assert.equal(runs.length, (round + 1) * 4);
    assert.equal(JSON.parse(readFileSync(join(w.home, 'server.lock'), 'utf8')).pid, (await health(w.port)).pid);
    await w.kill(round === 0 ? 'SIGTERM' : 'SIGKILL');
  }
});

test('wait survives a server restart and then receives the answer', async () => {
  const w = await world();
  const r = await w.create({ goal: 'Chờ', kind: 'test', steps: [{ id: 'g', title: 'Mở', gate: true }] });
  await w.wf(['start', `${r}/g`]);
  const waiting = w.spawn(['wait', `${r}-d1`]);
  const pids = [];
  for (const signal of ['SIGKILL', 'SIGTERM']) {
    await sleep(300);
    pids.push((await health(w.port)).pid);
    await w.kill(signal);
    for (let i = 0; i < 250 && !await health(w.port); i += 1) await sleep(20); // started again by `wait`
  }
  const now = await health(w.port);
  assert.ok(now && !pids.includes(now.pid));
  assert.equal(waiting.child.exitCode, null);
  await w.answer(`${r}-d1`, { option: 0 });
  assert.deepEqual(await waiting.end, { exit: 0, out: `${r}-d1 chủ chọn 0: Duyệt\n`, err: '' });
});

test('a lost reply is sent again once with the same request id', async () => {
  const w = await world();
  const ids = [];
  const home = w.home;
  let reply = false;
  const fake = createHttp((req, res) => {
    if (req.url === '/health') { res.end(JSON.stringify({ app: APP, v: PROTOCOL, pid: process.pid, home, port: w.port })); return; }
    let text = '';
    req.on('data', (c) => { text += c; }).on('end', () => {
      ids.push(JSON.parse(text).id);
      if (reply) res.end(JSON.stringify({ ok: true, exit: 0, lines: ['được'], data: {} })); else req.socket.destroy();
      reply = !reply;
    });
  }).listen(w.port, '127.0.0.1');
  cleanups.push(() => fake.close());
  await once(fake, 'listening');
  await w.ok(['finish', 'r7k2'], ['được']);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  reply = false;
  fake.removeAllListeners('request').on('request', (req, res) => {
    if (req.url === '/health') res.end(JSON.stringify({ app: APP, v: PROTOCOL, pid: process.pid, home, port: w.port })); else req.socket.destroy();
  });
  await w.bad(['finish', 'r7k2'], [`E_DOWN không mở được server: chạy wf serve ở terminal ngoài sandbox, xem ${w.home}/server.log`]);
});

test('E_HOME, E_PORT, E_VERSION, E_DOWN: exit 4', async () => {
  const w = await world();
  await w.wf(['status']);
  await w.bad(['status'], [`E_HOME server đang dùng ${w.home}: đặt WF_HOME giống vậy hoặc đổi WF_PORT`], { env: { WF_HOME: join(w.dir, 'other') } });
  await w.bad(['stop'], [`E_HOME server đang dùng ${w.home}: đặt WF_HOME giống vậy hoặc đổi WF_PORT`], { env: { WF_HOME: join(w.dir, 'other') } });

  const port = await freePort();
  let body = 'xin chào';
  const other = createHttp((req, res) => res.end(body)).listen(port, '127.0.0.1');
  await once(other, 'listening');
  const env = { WF_PORT: String(port) };
  await w.bad(['status'], [`E_PORT cổng ${port} do chương trình khác giữ: đặt WF_PORT khác`], { env });
  await w.bad(['stop'], [`E_PORT cổng ${port} do chương trình khác giữ: đặt WF_PORT khác`], { env });
  body = JSON.stringify({ app: APP, v: PROTOCOL + 1, home: w.home, pid: process.pid });
  await w.bad(['status'], ['E_VERSION server bản cũ: chạy wf stop rồi thử lại'], { env });
  other.close();

  const file = join(w.dir, 'file');
  writeFileSync(file, '');
  await w.bad(['status'], [`E_DOWN không mở được server: chạy wf serve ở terminal ngoài sandbox, xem ${file}/server.log`], { env: { WF_HOME: file, WF_PORT: String(await freePort()) } });
});

test('E_OTHER_PORT: same home on another port is told at once, a dead lock is not', async () => {
  const w = await world();
  await w.wf(['status']);
  const env = { WF_PORT: String(await freePort()) };
  const line = `E_OTHER_PORT server của ${w.home} đang ở cổng ${w.port}: đặt WF_PORT=${w.port}`;
  const start = Date.now();
  for (const cmd of ['status', 'stop']) await w.bad([cmd], [line], { env });
  assert.ok(Date.now() - start < 3000, 'no wait for START_WAIT_MS');
  await w.bad(['serve'], [line], { env });
  await w.kill();
  await w.ok(['status'], ['chưa có run nào'], { env });
  await w.ok(['stop'], ['đã tắt server'], { env });
});

test('serve: a second one leaves with exit 0', async () => {
  const w = await world();
  const first = w.spawn(['serve']);
  await once(first.child.stdout, 'data');
  assert.equal(first.stdout, `http://127.0.0.1:${w.port}\n`);
  await w.ok(['serve'], []);
  first.child.kill('SIGINT');
  assert.equal((await first.end).exit, 0);
  assert.ok(!existsSync(join(w.home, 'server.lock')));
});

test('a network sandbox gives E_SANDBOX and starts nothing', { skip: process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec') }, async (t) => {
  const w = await world();
  const child = spawn('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', process.execPath, BIN, 'status'], { env: w.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
  const [exit] = await once(child, 'close');
  if (err.includes('sandbox_apply')) { t.skip('already inside a sandbox'); return; }
  assert.equal(exit, 4, err);
  assert.match(err, /^E_SANDBOX /);
  assert.ok(!existsSync(w.home));
});

test('rule and memo: propose, list, read, and what new and brief say', async () => {
  const w = await world();
  await w.ok(['rule'], ['chưa có luật nào']);
  await w.ok(['memo'], ['chưa có ghi nhớ nào']);
  const steps = [{ id: 'a', title: 'Đọc' }];
  const r = await w.create({ goal: 'Việc', kind: 'x', steps });
  await w.ok(['rule', 'add', r, 'Chạy test trước khi commit', '--why', 'Lần này commit hỏng'], ['đã đề xuất p1 thêm: Chạy test trước khi commit. Chủ duyệt mới có hiệu lực, cứ làm tiếp việc của bạn']);
  await w.ok(['rule'], ['chờ chủ duyệt p1 thêm: Chạy test trước khi commit']);
  await w.ok(['memo', 'add', r, 'Cổng dev', 'Dev chạy ở cổng 3001'], ['đã nhớ m2 Cổng dev']);
  await w.ok(['memo'], ['m2 Cổng dev']);
  assert.match((await w.wf(['memo', 'm2'])).out, /^Cổng dev: Dev chạy ở cổng 3001\nghi lúc /);
  await w.wf(['start', `${r}/a`]);
  const brief = (await w.wf(['brief', `${r}/a`])).out;
  assert.ok(brief.includes('m2 Cổng dev') && !brief.includes('Chạy test trước')); // not approved: not told
  for (const args of [['rule', 'add', r, 'x'], ['rule', 'add', r, '--why', 'x'], ['rule', 'x', r, 'y', '--why', 'z'], ['rule', 'add'], ['memo', 'add', r, 'x'], ['memo', 'x', r]]) {
    assert.match((await w.wf(args)).err, /^E_USAGE /, args.join(' '));
  }
  await w.ok(['memo', 'drop', r, 'm2'], ['đã bỏ m2']);
});

test('flow: list, show, save and the verdict of finish', async () => {
  const w = await world();
  const steps = [{ id: 'a', title: 'Dựng bản mới', accept: 'Mở được app' }, { id: 'g', title: 'Đưa lên cửa hàng', deps: ['a'], gate: true }];
  await w.ok(['flow'], ['chưa có flow nào']);
  const r = await w.create({ goal: 'Ra bản mới', kind: 'release', steps });
  await w.wf(['start', `${r}/a`]);
  await w.wf(['run', `${r}/a`, '--', 'true']);
  await w.wf(['done', `${r}/a.1`, '--note', 'x', '--evidence', 'y']);
  await w.wf(['start', `${r}/g`]);
  await w.answer(`${r}-d1`, { option: 0 });
  await w.wf(['start', `${r}/g`]);
  await w.wf(['done', `${r}/g.1`, '--note', 'x', '--evidence', 'y']);
  await w.bad(['finish', r], [
    `E_FLOW_END ${r}: chốt flow release rồi mới đóng`, 'Lần này không có gì khác.',
    `Lưu cho lần sau: wf flow save ${r} -f <file>, JSON {why, steps}`, `Việc không lặp lại: wf finish ${r} --no-flow "lý do"`,
    'steps viết cho mọi việc cùng loại: giữ id, bỏ tên lỗi, phiên bản, commit của việc này.',
    `Đúng cho mọi loại việc: wf rule add ${r} "luật" --why "..." (chủ duyệt). Sự thật tốn công mới biết: wf memo add ${r} "tên" "nội dung".`,
  ]);
  await w.ok(['flow', 'save', r], ['đã lưu flow release v1: Bản đầu', `đóng run: wf finish ${r}`], { input: { steps } });
  await w.ok(['finish', r], [`${r} xong`]);
  await w.ok(['flow'], ['release v1, 2 bước: Bản đầu']);
  const json = JSON.stringify({ goal: '', kind: 'release', flow: 1, steps });
  await w.ok(['flow', 'Release'], ['release v1: Bản đầu', json]);
  await w.bad(['flow', 'x'], ['E_NO_FLOW x: chưa có flow, xem wf flow']);
  await w.bad(['flow', 'x', 'y'], ['E_USAGE wf flow x: sai cách gọi, xem wf --help']);
  await w.bad(['finish', r, '--keep', '--no-flow=x'], ['E_USAGE wf finish: --keep hoặc --no-flow: sai cách gọi, xem wf --help']);
  await w.bad(['new'], ['E_FLOW release: đã có flow v1. Chỉnh JSON dưới cho việc này, giữ id bước, rồi wf new lại', 'release v1: Bản đầu', json], { input: { goal: 'Ra bản mới', kind: 'release', steps } });
  const next = await w.wf(['new'], { input: { ...JSON.parse(json), goal: 'Ra bản nữa' } });
  assert.match(next.out, /^theo flow release v1$/m);
});
