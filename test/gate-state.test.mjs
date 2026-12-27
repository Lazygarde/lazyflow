// An approval counts only for the code it was asked for.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { changedSince, readState } from '../src/gitstate.mjs';
import { startServer } from '../src/server.mjs';

const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-gate-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8' });
function repo() {
  const dir = temp();
  git(dir, 'init', '-q');
  writeFileSync(join(dir, '.gitignore'), 'build/\n');
  writeFileSync(join(dir, 'a.txt'), 'một\n');
  writeFileSync(join(dir, 'tệp có dấu.txt'), 'hai\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'đầu');
  return dir;
}

test('changedSince: content counts, not commits', async () => {
  const dir = repo();
  assert.equal(await readState(temp()), null);
  appendFileSync(join(dir, 'a.txt'), 'sửa\n');
  writeFileSync(join(dir, 'mới.txt'), 'x');
  const before = readFileSync(join(dir, '.git/index'));
  const state = await readState(dir);
  assert.deepEqual(readFileSync(join(dir, '.git/index')), before, 'reads only');
  assert.deepEqual(await changedSince(state), []);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'cùng nội dung');
  assert.deepEqual(await changedSince(state), []);
  mkdirSync(join(dir, 'build'));
  writeFileSync(join(dir, 'build/out'), 'x');
  assert.deepEqual(await changedSince(state), [], 'ignored files do not count');

  appendFileSync(join(dir, 'tệp có dấu.txt'), 'y');
  assert.deepEqual(await changedSince(state), ['tệp có dấu.txt']);
  git(dir, 'commit', '-qam', 'khác nội dung');
  assert.deepEqual(await changedSince(state), ['tệp có dấu.txt'], 'also after a commit');
  git(dir, 'revert', '--no-edit', 'HEAD');
  assert.deepEqual(await changedSince(state), [], 'back to the same content');
  unlinkSync(join(dir, 'a.txt'));
  renameSync(join(dir, 'mới.txt'), join(dir, 'tên khác.txt'));
  symlinkSync('không-có', join(dir, 'link'));
  assert.deepEqual(await changedSince(state), ['a.txt', 'link', 'mới.txt', 'tên khác.txt'].sort());
});

test('changedSince: a repo without a commit', async () => {
  const dir = temp();
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a'), '1');
  const state = await readState(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'đầu');
  assert.deepEqual(await changedSince(state), []);
  writeFileSync(join(dir, 'a'), '2');
  assert.deepEqual(await changedSince(state), ['a']);
});

async function world(gateCheckMs = 1e6) {
  const cwd = repo();
  const { port, close } = await startServer({ home: temp(), port: 0, gateCheckMs });
  cleanups.push(close);
  const url = `http://127.0.0.1:${port}`;
  const post = async (path, body) => (await fetch(url + path, { method: 'POST', body: JSON.stringify({ id: randomUUID(), ...body }), headers: { 'Content-Type': 'application/json', 'X-Stepgate': '1', Origin: url } })).json();
  const cmd = (name, args) => post('/api/cmd', { cmd: name, args, session: null, cwd });
  const run = (await cmd('new', { goal: 'Phát hành', kind: 'release', steps: [{ id: 'g', title: 'Đưa lên prod' }] })).data.run;
  return {
    cwd, run, edit: () => appendFileSync(join(cwd, 'a.txt'), `${randomUUID()}\n`),
    start: (note) => cmd('start', { ref: `${run}/g`, note }),
    answer: (n, option = 0, note = null) => post(`/api/decisions/${run}-d${n}/answer`, { option, note }),
    get: async (path) => (await fetch(url + path)).json(),
  };
}

test('code changed between the approval and the start: ask again, with a new note', async () => {
  const w = await world();
  assert.equal((await w.start('bản 1: test đạt')).exit, 3);
  assert.equal((await w.answer(1)).ok, true);
  w.edit();
  const stale = await w.start('bản 1: test đạt');
  assert.equal(stale.error.code, 'E_STALE');
  assert.match(stale.error.message, /a\.txt/);
  assert.equal((await w.start('bản 1: test đạt')).error.code, 'E_STALE', 'the old note is not enough');
  assert.equal((await w.start()).error.code, 'E_STALE');
  const again = await w.start('bản 2: test lại đạt');
  assert.deepEqual([again.exit, again.data.decision], [3, `${w.run}-d2`]);
  await w.answer(2);
  git(w.cwd, 'commit', '-qam', 'cùng nội dung');
  assert.equal((await w.start('bản 2: test lại đạt')).exit, 0, 'a commit of the approved content is fine');
  const { events } = await w.get(`/api/runs/${w.run}`);
  assert.deepEqual(events.map((e) => e.type), ['new', 'gate', 'answer', 'stale', 'gate', 'answer', 'start']);
});

test('the owner cannot approve old code, but can refuse it', async () => {
  const w = await world();
  await w.start('bản 1');
  w.edit();
  assert.equal((await w.answer(1)).error.code, 'E_STALE');
  assert.equal((await w.get(`/api/runs/${w.run}`)).open, 0);
  await w.start('bản 2');
  w.edit();
  assert.equal((await w.answer(2, 1)).error.code, 'E_REASON');
  assert.equal((await w.answer(2, 1, 'kiểm lại đã')).ok, true);
});

test('an open question is withdrawn by itself, and wf wait hears why; a short-lived file does not count', async () => {
  const w = await world(150);
  await w.start('bản 1');
  const extra = join(w.cwd, 'tạm.json');
  writeFileSync(extra, '{}');
  await sleep(100);
  unlinkSync(extra);
  await sleep(700);
  assert.equal((await w.get(`/api/runs/${w.run}`)).open, 1);
  const waiting = w.get(`/api/decisions/${w.run}-d1?wait=10`);
  w.edit();
  const reply = await waiting;
  assert.deepEqual([reply.decision.status, reply.stale], ['void', 'a.txt']);
});

test('git cannot be read: no silent approval', async () => {
  const w = await world();
  await w.start('bản 1');
  renameSync(join(w.cwd, '.git'), join(w.cwd, 'git-away'));
  assert.equal((await w.answer(1)).ok, false);
  renameSync(join(w.cwd, 'git-away'), join(w.cwd, '.git'));
  assert.equal((await w.answer(1)).ok, true);
});
