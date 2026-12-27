// The diff next to a gate. docs/EVIDENCE.md.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIFF_FILE_MAX, DIFF_MAX, diffOf, filesOf, parseDiff } from '../src/contract.mjs';
import { diffFile } from '../src/evidence.mjs';
import { diffSince, readState } from '../src/gitstate.mjs';
import { startServer } from '../src/server.mjs';
import { failedCommands, proofBefore } from '../web/app.js';

const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-diff-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
function repo({ commit = true } = {}) {
  const dir = temp();
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'x');
  const write = (path, text) => writeFileSync(join(dir, path), text);
  if (commit) { write('a.txt', 'one\ntwo\n'); write('gone.txt', 'x\n'); write('early.txt', 'x\n'); git('add', '.'); git('commit', '-qm', 'one'); }
  return { dir, git, write };
}
const brief = (text) => parseDiff(text).map((f) => [f.path, f.kind, f.add, f.del]).sort();

test('content since the start: edits, commits, new, deleted, binary; what was dirty and untouched is not in it', async () => {
  const { dir, git, write } = repo();
  write('early.txt', 'x\nbefore\n'); write('untouched.txt', 'before\n');
  const old = await readState(dir);
  assert.deepEqual(await diffSince(old, dir).then(({ files, text }) => [files, text]), [0, '']);
  write('a.txt', 'one\n2\n+++ b/x\n--- a/y\n'); git('add', 'a.txt'); git('commit', '-qm', 'two');
  write('a.txt', 'one\n2\n+++ b/x\n--- a/y\n'.concat('open')); rmSync(join(dir, 'gone.txt'));
  write('có dấu và cách.txt', 'mới\n'); write('bin', Buffer.from([1, 0, 2])); write('empty', ''); symlinkSync('a.txt', join(dir, 'link'));
  write('early.txt', 'x\nbefore\nafter\n');
  const objects = readdirSync(join(dir, '.git/objects'), { recursive: true }).length;
  const status = git('status', '--porcelain');
  const { files, mixed, text } = await diffSince(old, dir);
  assert.deepEqual(brief(text), [
    ['a.txt', 'changed', 4, 1], ['bin', 'new', 0, 0], ['có dấu và cách.txt', 'new', 1, 0], ['early.txt', 'changed', 2, 0],
    ['empty', 'new', 0, 0], ['gone.txt', 'deleted', 0, 1], ['link', 'new', 1, 0],
  ]);
  assert.deepEqual([files, mixed, parseDiff(text).find((f) => f.path === 'bin').binary], [7, ['early.txt'], true]);
  assert.deepEqual([readdirSync(join(dir, '.git/objects'), { recursive: true }).length, git('status', '--porcelain')], [objects, status], 'nothing is written to the repo');
});

test('no commit yet, a worktree, another repo, no repo', async () => {
  const fresh = repo({ commit: false });
  const old = await readState(fresh.dir);
  fresh.write('a.txt', 'x\n');
  assert.deepEqual(brief((await diffSince(old, fresh.dir)).text), [['a.txt', 'new', 1, 0]]);
  fresh.git('add', '.'); fresh.git('commit', '-qm', 'first');
  assert.deepEqual(brief((await diffSince(old, fresh.dir)).text), [['a.txt', 'new', 1, 0]]);

  const main = repo();
  main.write('a.txt', 'dirty in the main folder\n');
  const start = await readState(main.dir);
  const tree = join(temp(), 'wt');
  main.git('worktree', 'add', '-q', '-b', 'side', tree);
  writeFileSync(join(tree, 'b.txt'), 'x\n');
  const side = await diffSince(start, tree);
  assert.deepEqual([brief(side.text), side.mixed], [[['b.txt', 'new', 1, 0]], []]);
  assert.equal(await diffSince(start, fresh.dir), null);
  assert.equal(await diffSince(start, temp()), null);
  assert.equal(await diffSince(null, main.dir), null);
});

test('stored: secrets hidden, also on a removed line; long files are cut, every name stays', () => {
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const part = (name, lines) => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${lines.join('\n')}\n`;
  const small = diffFile({ files: 1, mixed: ['a', 'b', 'c', 'd'], text: part('x', [`-${token}`, `+${token}`, '+PASSWORD=hunter2']) });
  assert.ok(!/ghp_|hunter2/.test(small.bytes.toString()));
  assert.deepEqual([small.name, small.tail], ['1 file, +2 −1', ['Includes edits from before this job: a, b, c and 1 more']]);
  const many = Array.from({ length: 40 }, (_, i) => part(`f${i}`, Array(20000).fill('+abcd')));
  const big = diffFile({ files: 40, mixed: [], text: many.join('') });
  const files = parseDiff(big.bytes.toString());
  assert.equal(files.length, 40);
  assert.ok(big.bytes.length < DIFF_MAX + 40 * 200 && files[0].add * 6 <= DIFF_FILE_MAX);
  assert.ok(files.every((f) => /^\[cut \d+ characters\]$/.test(f.lines.at(-1))));
  assert.equal(big.name, '40 files, +800000 −0', 'the numbers are of the whole diff');
});

test('a gate carries its diff, and the diff is no evidence', async () => {
  const { dir, write } = repo();
  const home = temp();
  const server = await startServer({ home, port: 0 });
  cleanups.push(() => server.close());
  const post = async (path, body, headers = {}) => (await fetch(server.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lazyflow': '1', ...headers }, body: JSON.stringify({ id: randomUUID(), ...body }) })).json();
  const cmd = (name, args, cwd = dir) => post('/api/cmd', { cmd: name, args, session: null, cwd });
  const snap = async (run) => (await fetch(`${server.url}/api/runs/${run}`)).json();
  const steps = [{ id: 'a', title: 'Sửa' }, { id: 'g', title: 'Đưa lên prod', deps: ['a'], accept: 'Chạy được' }];
  const { data: { run } } = await cmd('new', { goal: 'Việc', kind: 'bug', steps });
  await cmd('start', { ref: `${run}/a` });
  write('a.txt', 'one\n2\n');
  await cmd('done', { ref: `${run}/a.1`, note: 'x', evidence: 'y' });
  const asked = await cmd('start', { ref: `${run}/g` });
  assert.equal(asked.exit, 3);
  await cmd('start', { ref: `${run}/g` });
  let now = await snap(run);
  assert.equal(now.files.length, 1, 'asking again adds nothing');
  const diff = diffOf(now, now.decisions[0]);
  assert.deepEqual([diff.name, diff.step, diff.source], ['1 file, +1 −1', 'g', 'diff']);
  const res = await fetch(`${server.url}/api/files/${run}/${diff.id}`);
  assert.deepEqual([res.headers.get('content-type'), brief(await res.text())], ['text/plain; charset=utf-8', [['a.txt', 'changed', 1, 1]]]);
  const proof = proofBefore(now, 'g');
  assert.deepEqual([proof.files, proof.bare, failedCommands(proof)], [0, ['Sửa'], []]);

  await post(`/api/decisions/${now.decisions[0].id}/answer`, { option: 1, note: 'thiếu test' }, { Origin: server.url });
  write('a.test', 'x\n');
  assert.equal((await cmd('start', { ref: `${run}/g`, note: 'thêm test' })).exit, 3);
  now = await snap(run);
  assert.deepEqual(now.decisions.map((d) => diffOf(now, d).name), ['1 file, +1 −1', '2 files, +2 −1'], 'each request has its own');
  await post(`/api/decisions/${now.decisions[1].id}/answer`, { option: 0, note: null }, { Origin: server.url });
  assert.equal((await cmd('start', { ref: `${run}/g` })).exit, 0);
  now = await snap(run);
  assert.equal(filesOf(now, now.steps[1]).length, 0);
  assert.equal((await cmd('done', { ref: `${run}/g.1`, note: 'x', evidence: 'y' })).error.code, 'E_PROOF');

  const outside = temp();
  const other = (await cmd('new', { goal: 'Việc', kind: 'bug', steps: [steps[1]].map((s) => ({ ...s, deps: [] })) }, outside)).data.run;
  assert.equal((await cmd('start', { ref: `${other}/g` }, outside)).exit, 3);
  assert.deepEqual((await snap(other)).files, [], 'no git: asked without a diff');
});
