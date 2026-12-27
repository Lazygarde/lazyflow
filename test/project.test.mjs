// Rules and memos of a project. docs/PROJECT.md.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEMOS_MAX, MEMO_DAYS, PROPOSALS_OPEN_MAX, RULES_MAX } from '../src/contract.mjs';
import { emptyProject, liveMemos, ownerAct, projectLines, proposeRule, readMemo, rulesOf, saveMemo } from '../src/projects.mjs';
import { startServer } from '../src/server.mjs';
import { openProposals, pageUrl, readUrl, ruleChanges } from '../web/app.js';

const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-project-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const T0 = '2026-01-01T00:00:00.000Z';
const day = (n) => new Date(Date.parse(T0) + n * 86400000).toISOString();
const code = (want) => (err) => { assert.equal(err.code, want, err.message); return true; };
const propose = (p, args, at = T0) => proposeRule(p, { action: 'add', why: 'Vì vậy', run: 'aaaa', ...args }, at);
const rule = (p, text) => ownerAct(p, { action: 'add', text }, T0);
const memo = (p, title, text = 'x', at = T0) => saveMemo(p, { title, text, run: 'aaaa' }, at);
const P = emptyProject('/p');

test('a proposal changes nothing until the owner says yes', () => {
  const { project, proposal } = propose(P, { text: 'Chạy test trước khi commit' });
  assert.deepEqual([rulesOf(project), projectLines(project, T0)], [[], []]);
  const yes = ownerAct(project, { action: 'accept', proposal: proposal.id }, day(1));
  assert.deepEqual(rulesOf(yes), [{ id: 'l1', text: 'Chạy test trước khi commit' }]);
  assert.deepEqual([yes.rules[0].by, yes.rules[0].run, yes.rules[0].why], ['agent', 'aaaa', 'Vì vậy']);
  assert.throws(() => ownerAct(yes, { action: 'accept', proposal: proposal.id }, T0), code('E_NO_PROPOSAL'));
  assert.ok(projectLines(yes, T0)[1].includes('Chạy test trước khi commit'));
});

test('the same proposal is one proposal; a refused one comes back with the reason', () => {
  const { project, proposal } = propose(P, { text: 'Chạy test' });
  const twice = propose(project, { text: 'chạy  TEST!' });
  assert.deepEqual([twice.wrote, twice.proposal.id, twice.project], [false, proposal.id, project]);
  assert.throws(() => ownerAct(project, { action: 'refuse', proposal: proposal.id, note: '' }, T0), code('E_EMPTY'));
  const no = ownerAct(project, { action: 'refuse', proposal: proposal.id, note: 'Chậm quá' }, T0);
  assert.deepEqual(rulesOf(no), []);
  assert.throws(() => propose(no, { text: 'Chạy test' }), (err) => code('E_RULE_REFUSED')(err) && err.message.includes('Chậm quá'));
});

test('change and drop, limits, facts of one job, secrets', () => {
  let p = rule(P, 'Chạy test');
  const { id } = rulesOf(p)[0];
  assert.throws(() => propose(p, { text: 'chạy test' }), code('E_RULE_SAME'));
  assert.throws(() => propose(p, { action: 'change', rule: id, text: 'Chạy test' }), code('E_RULE_SAME'));
  assert.throws(() => propose(p, { action: 'drop', rule: 'l99' }), code('E_NO_RULE'));
  assert.throws(() => propose(p, { action: 'x' }), code('E_CMD'));
  assert.throws(() => propose(p, { text: 'Không dùng bản 1.2.3' }), code('E_FLOW_DETAIL'));
  assert.throws(() => propose(p, { text: 'Dùng khoá [secret hidden]' }), code('E_SECRET'));
  assert.throws(() => propose(p, { text: 'x', why: '' }), code('E_EMPTY'));
  const change = propose(p, { action: 'change', rule: id, text: 'Chạy test và lint' });
  p = ownerAct(change.project, { action: 'accept', proposal: change.proposal.id }, T0);
  assert.deepEqual(rulesOf(p), [{ id, text: 'Chạy test và lint' }]);
  const drop = propose(p, { action: 'drop', rule: id });
  assert.equal(drop.proposal.was, 'Chạy test và lint');
  // The rule went away before the owner answered.
  assert.throws(() => ownerAct(ownerAct(drop.project, { action: 'drop', rule: id }, T0), { action: 'accept', proposal: drop.proposal.id }, T0), code('E_NO_RULE'));
  p = ownerAct(drop.project, { action: 'accept', proposal: drop.proposal.id }, T0);
  assert.deepEqual(rulesOf(p), []);
  p = ownerAct(p, { action: 'revert', to: 1 }, T0);
  assert.deepEqual([rulesOf(p)[0].text, p.rules.length], ['Chạy test', 4]);
  assert.throws(() => ownerAct(p, { action: 'revert', to: 4 }, T0), code('E_NO_VERSION'));
});

test('caps: rules and open proposals', () => {
  let p = P;
  for (let i = 0; i < PROPOSALS_OPEN_MAX; i += 1) p = propose(p, { text: `Luật ${'a'.repeat(i + 1)}` }).project;
  assert.throws(() => propose(p, { text: 'Thêm nữa' }), code('E_RULE_WAIT'));
  p = P;
  for (let i = 0; i < RULES_MAX; i += 1) p = rule(p, `Luật ${'a'.repeat(i + 1)}`);
  assert.throws(() => propose(p, { text: 'Thêm nữa' }), code('E_RULE_FULL'));
  assert.throws(() => rule(p, 'Thêm nữa'), code('E_RULE_FULL'));
  assert.equal(new Set(rulesOf(p).map((r) => r.id)).size, RULES_MAX);
});

test('a memo lives while somebody opens it; its title in a list is not a read', () => {
  let { project: p, memo: m } = memo(P, 'Cổng dev', 'Cổng 3001');
  projectLines(p, day(5));
  assert.equal(p.memos[0].reads, 0);
  assert.equal(liveMemos(p, day(MEMO_DAYS - 1)).length, 1);
  assert.equal(liveMemos(p, day(MEMO_DAYS)).length, 0);
  ({ project: p, memo: m } = readMemo(p, m.id, day(10)));
  assert.deepEqual([m.reads, liveMemos(p, day(10 + MEMO_DAYS - 1)).length], [1, 1]);
  const again = memo(p, 'cổng DEV', 'Cổng 3002', day(11));
  assert.deepEqual([again.project.memos.length, again.memo.id, again.memo.text], [1, m.id, 'Cổng 3002']);
  assert.deepEqual(projectLines(p, day(60)), []);
  const kept = ownerAct(p, { action: 'memo-keep', memo: m.id }, day(60));
  assert.deepEqual([liveMemos(kept, day(61)).length, kept.memos[0].reads], [1, 1]);
  assert.deepEqual(ownerAct(p, { action: 'memo-drop', memo: m.id }, T0).memos, []);
  assert.throws(() => readMemo(p, 'm99', T0), code('E_NO_MEMO'));
  assert.deepEqual(memo(p, 'Khác', 'x', day(100)).project.memos.map((x) => x.title), ['Khác']); // long expired: gone
});

test('memos: a cap on the live ones, and none with a secret', () => {
  let p = P;
  for (let i = 0; i < MEMOS_MAX; i += 1) p = memo(p, `Tên ${'a'.repeat(i % 20 + 1)} ${i}`).project;
  assert.throws(() => memo(p, 'Nữa'), code('E_MEMO_FULL'));
  assert.equal(memo(p, 'Tên a 0', 'mới').project.memos.length, MEMOS_MAX);
  assert.equal(memo(p, 'Nữa', 'x', day(MEMO_DAYS)).memo.title, 'Nữa');
  assert.throws(() => memo(P, 'Khoá', 'TOKEN=[secret hidden]'), code('E_SECRET'));
  assert.match(projectLines(p, T0).at(-1), /and 25 more, see wf memo$/);
});

async function world(home = temp()) {
  const server = await startServer({ home, port: 0 });
  cleanups.push(() => server.close());
  const cwd = temp();
  const post = async (path, body, headers = {}) => (await fetch(server.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lazyflow': '1', ...headers }, body: JSON.stringify(body) })).json();
  const w = {
    ...server, home, cwd, post,
    get: async (path) => (await fetch(server.url + path)).json(),
    cmd: (cmd, args, extra = {}) => post('/api/cmd', { id: randomUUID(), cmd, args, session: null, cwd, ...extra }),
    page: (body, headers = { Origin: server.url }) => post('/api/projects', { id: randomUUID(), project: cwd, ...body }, headers),
    make: (extra) => w.cmd('new', { goal: 'Việc', kind: 'x', steps: [{ id: 'a', title: 'Đọc' }] }, extra),
  };
  return w;
}

test('server: agent proposes, only the page decides, every later session is told', async () => {
  const w = await world();
  const { data: { run } } = await w.make();
  const said = await w.cmd('rule', { action: 'add', run, text: 'Chạy test trước khi commit', why: 'Commit hỏng' });
  assert.equal(said.ok, true);
  const accept = { action: 'accept', proposal: said.data.proposal };
  assert.equal((await w.page(accept, {})).error.code, 'E_OWNER');
  assert.equal((await w.page(accept, { Origin: 'http://evil.example' })).ok, false);
  assert.equal((await w.cmd('rule', { ...accept, run })).error.code, 'E_CMD');
  assert.equal((await w.page({ ...accept, project: '/nowhere' })).error.code, 'E_TYPE');
  assert.equal((await w.page(accept)).ok, true);
  await w.cmd('memo', { action: 'add', run, title: 'Cổng dev', text: 'Cổng 3001' });
  const wants = (lines) => { const text = lines.join('\n'); assert.ok(text.includes('- Chạy test trước khi commit') && text.includes('Cổng dev') && !text.includes('3001'), text); };
  wants((await w.make()).lines);
  wants((await w.get(`/api/projects?run=${run}`)).lines);
  const start = (cwd) => w.post('/api/hook', { mode: 'event', pattern: null, payload: { hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd } });
  wants([(await start(w.cwd)).reply.hookSpecificOutput.additionalContext]);
  assert.ok(!JSON.stringify(await start(temp())).includes('Cổng dev')); // another project hears nothing
  assert.equal((await w.get('/api/runs')).runs.every((r) => r.open === 0), true); // a proposal is no open question
});

test('server: a secret is refused, state survives a restart, a broken file is kept', async () => {
  const w = await world();
  const { data: { run } } = await w.make();
  const bad = await w.cmd('memo', { action: 'add', run, title: 'Khoá', text: 'API_TOKEN=sk_live_51HabcdefGhijklmnop' });
  assert.equal(bad.error.code, 'E_SECRET');
  await w.cmd('memo', { action: 'add', run, title: 'Cổng dev', text: 'Cổng 3001' });
  await w.cmd('memo', { action: 'read', memo: 'm1' });
  await w.close();
  const [file] = readdirSync(join(w.home, 'projects')).map((name) => join(w.home, 'projects', name));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).memos[0].reads, 1);
  const next = await startServer({ home: w.home, port: 0 });
  assert.equal((await (await fetch(`${next.url}/api/projects`)).json()).projects[0].memos[0].title, 'Cổng dev');
  await next.close();
  writeFileSync(file, '{broken');
  const last = await startServer({ home: w.home, port: 0 });
  cleanups.push(() => last.close());
  const reply = await (await fetch(`${last.url}/api/cmd`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lazyflow': '1' }, body: JSON.stringify({ id: randomUUID(), cmd: 'memo', args: { action: 'add', run, title: 'x', text: 'y' }, session: null, cwd: w.cwd }) })).json();
  assert.equal(reply.ok, false);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('page: address, changes in words, proposals oldest first', () => {
  const at = { project: null, sel: null, view: 'rules', flowId: null, book: '/a b' };
  assert.deepEqual(readUrl(pageUrl(at)), at);
  assert.equal(readUrl('?rules=').book, null);
  assert.deepEqual(ruleChanges({ rules: [{ id: 'a', text: '1' }, { id: 'b', text: '2' }] }, { rules: [{ id: 'b', text: '3' }, { id: 'c', text: '4' }] }), ['Added: 4', 'Dropped: 1', 'Changed: 2 → 3']);
  assert.deepEqual(ruleChanges(undefined, { rules: [{ id: 'a', text: '1' }] }), ['Added: 1']);
  const x = (id, status, n) => ({ id, status, at: day(n) });
  assert.deepEqual(openProposals([{ proposals: [x('p2', 'open', 2), x('p3', 'accepted', 0)] }, { proposals: [x('p1', 'open', 1)] }]).map(({ x: y }) => y.id), ['p1', 'p2']);
});
