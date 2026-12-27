// Flows: kept per project and kind, reused by `wf new`, improved after a run. docs/FLOWS.md.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FLOW_DETAIL_RE, FLOW_VERSIONS_MAX, flowKey } from '../src/contract.mjs';
import { currentOf, deviations, flowStats, flowInput, revertFlow, saveFlow } from '../src/flows.mjs';
import { projectOf } from '../src/gitstate.mjs';
import { startServer } from '../src/server.mjs';

const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-flow-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const STEPS = [{ id: 's1', title: 'Tìm nguyên nhân' }, { id: 's2', title: 'Sửa', deps: ['s1'], accept: 'Test đỏ rồi xanh' }, { id: 's3', title: 'Đưa lên prod', deps: ['s2'] }];

async function world(home = temp()) {
  const server = await startServer({ home, port: 0 });
  cleanups.push(() => server.close());
  const cwd = temp();
  const post = async (path, body, headers = {}) => {
    const res = await fetch(server.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lazyflow': '1', ...headers }, body: JSON.stringify(body) });
    return res.json();
  };
  const w = {
    ...server, home, cwd,
    get: async (path) => (await fetch(server.url + path)).json(),
    cmd: (cmd, args, extra = {}) => post('/api/cmd', { id: randomUUID(), cmd, args, session: null, cwd, ...extra }),
    async ok(cmd, args, extra) { const r = await w.cmd(cmd, args, extra); assert.ok(r.ok, JSON.stringify(r)); return r; },
    async bad(code, cmd, args, extra) { const r = await w.cmd(cmd, args, extra); assert.equal(r.error?.code, code, JSON.stringify(r)); return r.error; },
    page: (path, body) => post(path, { id: randomUUID(), ...body }, { Origin: server.url }),
    noOrigin: (path, body) => post(path, { id: randomUUID(), ...body }),
    file: (ref) => fetch(`${server.url}/api/files?meta=${encodeURIComponent(JSON.stringify({ ref, source: 'file', name: 'a.log' }))}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Lazyflow': '1' }, body: 'đạt',
    }),
    make: async (args = {}, extra) => (await w.ok('new', { goal: 'Việc', kind: 'bug', steps: STEPS, ...args }, extra)).data.run,
    /** Closes every step; gates are approved. */
    async work(run) {
      for (;;) {
        const { steps } = await w.get(`/api/runs/${run}`);
        const step = steps.find((s) => s.ready);
        if (!step) return run;
        const started = await w.ok('start', { ref: `${run}/${step.id}` });
        if (started.exit === 3) {
          await w.page(`/api/decisions/${started.data.decision}/answer`, { option: 0, note: null });
          await w.ok('start', { ref: `${run}/${step.id}` });
        }
        if (step.accept) await w.file(`${run}/${step.id}`);
        await w.ok('done', { ref: `${run}/${step.id}.${step.try}`, note: 'x', evidence: 'y' });
      }
    },
    flow: async (kind = 'bug') => (await w.get('/api/flows')).flows.find((f) => flowKey(f.kind) === flowKey(kind)),
    async seed(kind = 'bug') {
      const run = await w.work(await w.make({ kind, flow: 'new' }));
      await w.ok('flow', { run, steps: STEPS });
      await w.ok('finish', { run });
      return run;
    },
  };
  return w;
}

test('first run: finish asks for a verdict, save makes v1, finish closes', async () => {
  const w = await world();
  const run = await w.make();
  await w.bad('E_UNFINISHED', 'flow', { run, steps: STEPS });
  await w.work(run);
  const error = await w.bad('E_FLOW_END', 'finish', { run });
  assert.ok(error.more.some((l) => l.includes(`wf flow save ${run}`)) && !error.more.some((l) => l.includes('--keep')));
  await w.bad('E_NO_FLOW', 'finish', { run, keep: true });
  const saved = await w.ok('flow', { run, steps: STEPS });
  assert.deepEqual(saved.lines, ['saved flow bug v1: First version', `close the run: wf finish ${run}`]);
  await w.ok('finish', { run });
  const flow = await w.flow();
  assert.deepEqual(flow.versions.map(({ n, why, run: from, by }) => [n, why, from, by]), [[1, 'First version', run, 'agent']]);
  assert.equal(flow.versions[0].steps[2].gate, true, 'forced by the title');
  const snap = await w.get(`/api/runs/${run}`);
  assert.deepEqual([snap.flow.base, snap.flow.saved, snap.flow.verdict], [null, 1, 'saved']);
});

test('a kind with a flow: the flow comes back ready to adapt, gates stay, accept is inherited', async () => {
  const w = await world();
  await w.seed();
  for (const flow of [undefined, 'new', 9]) {
    const error = await w.bad('E_FLOW', 'new', { goal: 'Việc', kind: 'BUG', flow, steps: STEPS });
    const input = JSON.parse(error.more[1]);
    assert.deepEqual([input.flow, input.kind, input.steps.length, input.steps[1].accept], [1, 'bug', 3, 'Test đỏ rồi xanh']);
    assert.equal(input.steps[2].gate, true);
  }
  await w.bad('E_FLOW_GATE', 'new', { goal: 'Việc', kind: 'bug', flow: 1, steps: STEPS.slice(0, 2) });
  const made = await w.ok('new', { goal: 'Việc', kind: 'Bug', flow: 1, steps: [
    { id: 's1', title: 'Tìm chỗ sai tiền' }, { id: 's2', title: 'Sửa làm tròn', deps: ['s1'] }, { id: 's3', title: 'Đăng bản mới', deps: ['s2'], gate: false },
  ] });
  assert.ok(made.lines.includes('from flow Bug v1') && made.lines.includes('gates: s3'), made.lines.join('\n'));
  const { steps, flow } = await w.get(`/api/runs/${made.data.run}`);
  assert.deepEqual([steps[1].accept, flow.base], ['Test đỏ rồi xanh', 1]);
  const started = await w.work(made.data.run);
  await w.ok('finish', { run: started, keep: true });
  assert.equal((await w.flow()).versions.length, 1);
});

test('start prints accept; plan keeps it when left out and locks it once the step ran', async () => {
  const w = await world();
  const run = await w.make({ steps: [{ id: 'a', title: 'Sửa', accept: 'Test xanh' }, { id: 'b', title: 'Ghi', deps: ['a'] }] });
  assert.deepEqual((await w.ok('start', { ref: `${run}/a` })).lines, [`${run}/a.1 started: Sửa`, 'done when: Test xanh']);
  const plan = (accept) => ({ run, rev: 1, steps: [{ id: 'a', title: 'Sửa', accept }, { id: 'c', title: 'Gửi', deps: ['a'] }] });
  await w.bad('E_LOCKED', 'plan', plan('Chạy được'));
  await w.bad('E_LOCKED', 'plan', plan(null));
  await w.ok('plan', plan(undefined));
  assert.equal((await w.get(`/api/runs/${run}`)).steps[0].accept, 'Test xanh');
});

test('kinds: a near name is the same flow, another name must be chosen on purpose', async () => {
  assert.equal(new Set(['Fix bug', 'fix-bug', 'FixBug'].map(flowKey)).size, 1);
  assert.notEqual(flowKey('R&D'), flowKey('bug'));
  assert.equal(flowKey('!!'), '!!');
  const w = await world();
  await w.seed('bug');
  const error = await w.bad('E_FLOW_KIND', 'new', { goal: 'Việc', kind: 'bugfix', steps: STEPS });
  assert.match(error.message, /There are: bug v1\./);
  await w.make({ kind: 'R&D', flow: 'new' });
  const other = await w.make({ kind: 'bugfix' }, { cwd: temp() }); // another project
  assert.equal((await w.get(`/api/runs/${other}`)).flow.base, null);
  await w.bad('E_NO_FLOW', 'new', { goal: 'Việc', kind: 'bug', flow: 2, steps: STEPS }, { cwd: temp() });
});

test('improve: needs a reason, keeps gates, refuses facts of one job and an unchanged flow', async () => {
  const w = await world();
  await w.seed();
  const run = await w.work(await w.make({ flow: 1 }));
  await w.bad('E_TYPE', 'flow', { run, steps: STEPS });
  await w.bad('E_FLOW_SAME', 'flow', { run, why: 'x', steps: STEPS });
  await w.bad('E_FLOW_GATE', 'flow', { run, why: 'Gọn', steps: STEPS.slice(0, 2) });
  const error = await w.bad('E_FLOW_DETAIL', 'flow', { run, why: 'x', steps: [...STEPS, { id: 's4', title: 'Kiểm v82 trên máy thật' }] });
  assert.match(error.message, /s4\.title: "v82"/);
  const next = [...STEPS, { id: 's4', title: 'Kiểm trên máy thật', deps: ['s3'] }];
  await w.ok('flow', { run, why: 'Bản dựng khác bản thử', steps: next });
  await w.ok('flow', { run, why: 'Bản dựng khác bản thử, phải kiểm', steps: next });
  const { versions } = await w.flow();
  assert.deepEqual(versions.map((v) => [v.n, v.why]), [[1, 'First version'], [2, 'Bản dựng khác bản thử, phải kiểm']], 'the same run replaces its own version');
  assert.equal(versions[1].steps[1].accept, 'Test đỏ rồi xanh');
});

test('facts of one job', () => {
  for (const text of ['Đưa v82 lên', 'Bản 1.2.3', 'alpha82', 'Sửa #123', 'commit a1b2c3d4', 'src/a.mjs:12', 'test 42/42', 'v1.4']) assert.match(text, FLOW_DETAIL_RE, text);
  for (const text of ['Ghi CHANGELOG.md', 'Kiểm trên bản R8', 'Test đỏ rồi xanh', 'Gọi API v2', 'Chạy npm test', 'Build 2 bản', 'Giảm 20%', 'Dưới 1.5 s']) assert.doesNotMatch(text, FLOW_DETAIL_RE, text);
});

test('two runs from the same version: the second one merges', async () => {
  const w = await world();
  await w.seed();
  const [one, two] = [await w.work(await w.make({ flow: 1 })), await w.work(await w.make({ flow: 1 }))];
  const plus = (id) => [...STEPS, { id, title: `Việc ${id}` }];
  await w.ok('flow', { run: one, why: 'Một', steps: plus('x') });
  const error = await w.bad('E_FLOW_BASE', 'flow', { run: two, why: 'Hai', steps: plus('y') });
  assert.match(error.more[1], /"id":"x"/);
  await w.ok('flow', { run: two, why: 'Hai', base: 2, steps: [...plus('x'), { id: 'y', title: 'Việc y' }] });
  assert.deepEqual((await w.flow()).versions.map((v) => v.n), [1, 2, 3]);
});

test('two first runs of a kind: the second one can keep the flow the first one made', async () => {
  const w = await world();
  const [one, two] = [await w.work(await w.make()), await w.work(await w.make())];
  await w.ok('flow', { run: one, steps: STEPS });
  await w.bad('E_FLOW_BASE', 'flow', { run: two, steps: STEPS });
  await w.bad('E_FLOW_SAME', 'flow', { run: two, why: 'x', base: 1, steps: STEPS });
  assert.ok((await w.bad('E_FLOW_END', 'finish', { run: two })).more.some((l) => l.endsWith(`wf finish ${two} --keep`)));
  await w.ok('finish', { run: two, keep: true });
  const { flow } = await w.get(`/api/runs/${two}`);
  assert.deepEqual([flow.base, flow.verdict, (await w.flow()).versions.length], [null, 'keep', 1]);
});

test('crash between the flow write and the run write: the same call completes, no second version', async () => {
  const w = await world();
  await w.seed();
  const run = await w.work(await w.make({ flow: 1 }));
  const steps = [...STEPS, { id: 'x', title: 'Việc x' }];
  chmodSync(join(w.home, 'runs'), 0o500);
  await w.bad('E_INTERNAL', 'flow', { run, why: 'Thêm x', steps });
  chmodSync(join(w.home, 'runs'), 0o700);
  assert.equal(currentOf(await w.flow()).n, 2);
  assert.equal((await w.get(`/api/runs/${run}`)).flow.saved, null);
  await w.close();
  const again = await world(w.home);
  await again.ok('flow', { run, why: 'Thêm x', steps });
  await again.ok('finish', { run });
  assert.deepEqual((await again.flow()).versions.map((v) => v.n), [1, 2]);
});

test('a run from before flows loads, finishes as before, and can be the first version', async () => {
  const home = temp();
  mkdirSync(join(home, 'runs'));
  const w = await world(home);
  const run = await w.work(await w.make({ kind: 'release' }));
  await w.close();
  const file = join(home, 'runs', `${run}.json`);
  const entry = JSON.parse(readFileSync(file, 'utf8'));
  delete entry.run.flow;
  for (const s of entry.run.steps) { delete s.accept; delete s.proof; }
  writeFileSync(file, JSON.stringify(entry));
  const again = await world(home);
  assert.equal((await again.get(`/api/runs/${run}`)).steps[0].accept, null);
  await again.ok('finish', { run });
  assert.deepEqual((await again.ok('flow', { run, steps: STEPS })).lines, ['saved flow release v1: First version']);
  const dead = await again.make({ kind: 'x', flow: 'new' });
  await again.ok('cancel', { run: dead, reason: 'thôi' });
  await again.bad('E_RUN_CLOSED', 'flow', { run: dead, steps: STEPS });
});

test('--no-flow closes and leaves no flow; a bad flow file is left alone', async () => {
  const w = await world();
  const run = await w.work(await w.make());
  await w.ok('finish', { run, noFlow: 'Việc một lần' });
  assert.deepEqual((await w.get('/api/flows')).flows, []);
  await w.seed();
  await w.close();
  const [name] = readdirSync(join(w.home, 'flows'));
  writeFileSync(join(w.home, 'flows', name), '{');
  const again = await world(w.home);
  assert.equal((await again.get(`/api/runs/${run}`)).flow.verdict, 'none');
  assert.deepEqual((await again.get('/api/flows')).flows, []);
  const next = await again.work(await again.make({}, { cwd: w.cwd }));
  await again.bad('E_INTERNAL', 'flow', { run: next, steps: STEPS });
  assert.equal(readFileSync(join(w.home, 'flows', name), 'utf8'), '{');
});

test('the owner reverts from the page only; the next agent reads what was dropped', async () => {
  const w = await world();
  await w.seed();
  const run = await w.work(await w.make({ flow: 1 }));
  await w.ok('flow', { run, why: 'Kiểm hai lần', steps: [...STEPS, { id: 'x', title: 'Kiểm lần hai' }] });
  const { id } = await w.flow();
  assert.equal((await w.noOrigin(`/api/flows/${id}/revert`, { to: 1 })).error.code, 'E_OWNER');
  for (const to of [2, 7, null]) assert.equal((await w.page(`/api/flows/${id}/revert`, { to })).error.code, 'E_NO_VERSION');
  assert.equal((await w.page('/api/flows/abc/revert', { to: 1 })).error.code, 'E_NO_FLOW');
  await w.page(`/api/flows/${id}/revert`, { to: 1 });
  const now = currentOf(await w.flow());
  assert.deepEqual([now.n, now.by, now.steps.length, now.why], [3, 'owner', 3, 'The owner went back to v1, dropped v2: Kiểm hai lần']);
  const error = await w.bad('E_FLOW', 'new', { goal: 'Việc', kind: 'bug', steps: STEPS });
  assert.match(error.more[0], /dropped v2: Kiểm hai lần/);
  await w.bad('E_FLOW_BASE', 'flow', { run, why: 'Lại', steps: STEPS });
});

test('worktrees and subfolders share the flows of their repo', async () => {
  const w = await world();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: w.cwd });
  git('init', '-q');
  mkdirSync(join(w.cwd, 'sub'));
  writeFileSync(join(w.cwd, 'sub/a'), '1');
  git('add', '-A');
  git('commit', '-qm', 'đầu');
  const tree = join(temp(), 'tree');
  git('worktree', 'add', '-q', tree);
  for (const dir of [w.cwd, join(w.cwd, 'sub'), tree]) assert.equal(await projectOf(dir), w.cwd);
  await w.seed();
  await w.bad('E_FLOW', 'new', { goal: 'Việc', kind: 'bug', steps: STEPS }, { cwd: join(tree, 'sub') });
  const { reply } = await w.noOrigin('/api/hook', { mode: 'event', pattern: null, payload: { hook_event_name: 'SessionStart', session_id: 's', cwd: tree } });
  assert.match(reply.hookSpecificOutput.additionalContext, /bug v1/);
  assert.equal((await w.get(`/api/flows?cwd=${encodeURIComponent(tree)}`)).flows.length, 1);
  assert.equal((await w.get(`/api/flows?cwd=${encodeURIComponent(temp())}`)).flows.length, 0);
});

test('deviations: what differed, no plain approvals, at most 20 lines', () => {
  const ev = (type, step, text = null, decision = null) => ({ type, step, text, decision });
  const run = {
    steps: [{ id: 's1', title: 'Sửa', accept: null, proof: [] }, { id: 'n', title: 'Thử lại', accept: null, proof: [] }],
    decisions: [
      { id: 'd1', kind: 'gate', q: 'Allow "Sửa"?', options: [{ label: 'Duyệt' }, { label: 'Không' }], answer: { option: 1, note: 'Kiểm widget đã' } },
      { id: 'd2', kind: 'gate', q: 'Allow "Sửa"?', options: [{ label: 'Duyệt' }, { label: 'Không' }], answer: { option: 0, note: null } },
    ],
    events: [ev('start', 's1'), ev('retry', 's1', 'sót widget'), ev('answer', 's1', 'x', 'd1'), ev('answer', 's1', 'x', 'd2')],
  };
  const version = { steps: [{ id: 's1', title: 'Sửa', accept: 'Xanh', proof: ['log'] }, { id: 'z', title: 'Dọn', accept: null, proof: [] }] };
  assert.deepEqual(deviations(run, version), [
    'added n "Thử lại"', 'dropped "done when" of s1: Xanh', 'dropped evidence of s1: log', 'dropped z "Dọn"', 'done again s1 "Sửa": sót widget', 'the owner decided s1: Allow "Sửa"? Không, note: Kiểm widget đã',
  ]);
  const many = deviations({ ...run, events: Array.from({ length: 40 }, () => ev('retry', 's1')) }, null);
  assert.deepEqual([many.length, many.at(-1)], [20, 'and 21 more, see the page']);
});

test('history is capped, numbers go on', () => {
  let flow = null;
  const save = (i) => saveFlow(flow, { run: { id: `r${i}`, kind: 'bug' }, project: '/p', args: { base: i || null, why: 'x', steps: [{ id: 'a', title: `Bước ${i}` }] }, now: 't' });
  for (let i = 0; i < FLOW_VERSIONS_MAX + 5; i += 1) flow = save(i);
  assert.deepEqual([flow.versions.length, currentOf(flow).n], [FLOW_VERSIONS_MAX, FLOW_VERSIONS_MAX + 5]);
  assert.equal(currentOf(revertFlow(flow, flow.versions[0].n, 't')).n, FLOW_VERSIONS_MAX + 6);
  assert.equal(JSON.parse(flowInput(flow)).flow, FLOW_VERSIONS_MAX + 5);
});

test('proof is part of the flow: handed to the next run, kept when left out, a change makes a version', async () => {
  const w = await world();
  const run = await w.work(await w.make());
  const steps = STEPS.map((s) => (s.id === 's2' ? { ...s, proof: ['image', 'log'] } : s));
  await w.ok('flow', { run, steps });
  await w.ok('finish', { run });
  const error = await w.bad('E_FLOW', 'new', { goal: 'Việc', kind: 'bug', steps: STEPS });
  assert.deepEqual(JSON.parse(error.more[1]).steps[1].proof, ['log', 'image']);
  const next = await w.make({ flow: 1 });
  assert.deepEqual((await w.get(`/api/runs/${next}`)).steps[1].proof, ['log', 'image']);
});

test('a flow file from before `proof` loads, and the same steps are still the same version', async () => {
  const w = await world();
  await w.seed();
  await w.close();
  const [name] = readdirSync(join(w.home, 'flows'));
  const file = join(w.home, 'flows', name);
  const old = JSON.parse(readFileSync(file, 'utf8'));
  for (const s of old.versions[0].steps) delete s.proof;
  writeFileSync(file, JSON.stringify(old));
  const again = await world(w.home);
  const run = await again.work((await again.ok('new', { goal: 'Việc', kind: 'bug', flow: 1, steps: STEPS }, { cwd: w.cwd })).data.run);
  await again.bad('E_FLOW_SAME', 'flow', { run, why: 'x', steps: STEPS });
});

test('stats: only runs that followed the flow, time and trouble per step', () => {
  const at = (min) => new Date(Date.UTC(2026, 0, 1) + min * 60000).toISOString();
  const ev = (type, step, min, n = 1) => ({ type, step, try: n, at: at(min) });
  const flow = { id: 'f', versions: [{ n: 1, steps: [{ id: 'a' }, { id: 'g' }] }] };
  const run = (id, base, events, over = {}) => ({ id, goal: id, status: 'done', updatedAt: at(0), flow: { id: 'f', base, saved: null }, decisions: [], events, ...over });
  const stats = flowStats(flow, [
    run('first', null, [ev('start', 'a', 0), ev('done', 'a', 500)]),
    run('one', 1, [ev('start', 'a', 0), ev('done', 'a', 4), ev('reopen', 'a', 5, 2), ev('start', 'a', 6, 2), ev('done', 'a', 16, 2), ev('skip', 'g', 20)]),
    run('two', 1, [ev('start', 'a', 0), ev('done', 'a', 6)], { decisions: [
      { step: 'g', kind: 'gate', status: 'answered', askedAt: at(6), answeredAt: at(36), answer: { option: 1, note: 'x' } }] }),
    run('gone', 1, [ev('start', 'a', 0), ev('done', 'a', 900)], { status: 'cancelled' }),
    run('other', 1, [ev('start', 'a', 0), ev('done', 'a', 900)], { flow: { id: 'z', base: 1, saved: null } }),
  ]);
  assert.equal(stats.used, 2);
  assert.deepEqual(stats.steps, [
    { id: 'a', n: 3, workMs: 6 * 60000, waitMs: null, redo: 1, refused: 0, skipped: 0 },
    { id: 'g', n: 0, workMs: null, waitMs: 30 * 60000, redo: 0, refused: 1, skipped: 1 },
  ]);
  assert.deepEqual(stats.runs.map((r) => r.id).sort(), ['first', 'gone', 'one', 'two']);
});

test('stats: a question that waited for the owner is not work, overlaps count once', () => {
  const at = (min) => new Date(Date.UTC(2026, 0, 1) + min * 60000).toISOString();
  const ask = (from, to) => ({ step: 'a', try: 1, kind: 'ask', status: 'answered', askedAt: at(from), answeredAt: at(to), answer: { option: 0, note: null } });
  const { steps: [a] } = flowStats({ id: 'f', versions: [{ n: 1, steps: [{ id: 'a' }] }] }, [{
    id: 'r', goal: 'x', status: 'done', updatedAt: at(0), flow: { id: 'f', base: 1, saved: null },
    decisions: [ask(10, 100), ask(20, 60), ask(90, 190)],
    events: [{ type: 'start', step: 'a', try: 1, at: at(0) }, { type: 'done', step: 'a', try: 1, at: at(200) }],
  }]);
  assert.deepEqual([a.workMs, a.waitMs], [20 * 60000, 180 * 60000]);
});

test('the owner reopens a step of a finished run: the run lives again, the flow needs a new verdict, the agent hears why', async () => {
  const w = await world();
  const run = await w.work(await w.make());
  await w.ok('flow', { run, steps: STEPS });
  await w.ok('finish', { run });
  const path = `/api/runs/${run}/reopen`;
  assert.equal((await w.noOrigin(path, { step: 's2', reason: 'sót nút' })).error.code, 'E_OWNER');
  for (const [body, code] of [[{ step: 's2', reason: ' ' }, 'E_EMPTY'], [{ step: 'zz', reason: 'x' }, 'E_NO_STEP'], [{ step: 's2' }, 'E_TYPE']]) {
    assert.equal((await w.page(path, body)).error.code, code);
  }
  assert.equal((await w.page(path, { step: 's2', reason: 'sót nút' })).data.ref, `${run}/s2.2`);
  assert.equal((await w.page(path, { step: 's2', reason: 'sót nút' })).error.code, 'E_STATE');
  const snap = await w.get(`/api/runs/${run}`);
  assert.deepEqual([snap.status, snap.flow.verdict, ...snap.steps.map((s) => `${s.status}.${s.try}`)], ['active', null, 'done.1', 'pending.2', 'pending.2']);
  assert.deepEqual((await w.ok('start', { ref: `${run}/s2` })).lines.at(-1), 'the owner reopened it: sót nút');
  await w.file(`${run}/s2`);
  await w.ok('done', { ref: `${run}/s2.2`, note: 'x', evidence: 'y' });
  await w.work(run);
  assert.ok((await w.bad('E_FLOW_END', 'finish', { run })).more.some((l) => l.includes('reopened by the owner s2 "Sửa": sót nút')));
  await w.ok('finish', { run, keep: true });
  await w.ok('new', { goal: 'Việc', kind: 'bug', flow: 1, steps: STEPS });
});

test('the run list: the project of every run, closed ones counted per project', async () => {
  const w = await world();
  const run = await w.make();
  const { runs } = await w.get('/api/runs');
  assert.deepEqual([runs[0].id, runs[0].project], [run, w.cwd]);
  const { id } = await w.seed('tài liệu') && await w.flow('tài liệu');
  const stats = await w.get(`/api/flows/${id}/stats`);
  assert.deepEqual([stats.used, stats.runs.length, stats.steps.length], [0, 1, 3]);
  assert.equal((await w.get('/api/flows/abc/stats')).error.code, 'E_NO_FLOW');
});
