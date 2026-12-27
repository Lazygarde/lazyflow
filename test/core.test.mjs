import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_STATUS, COUNTS, EVENTS_MAX, LIMITS, MAX_FREE_TRIES, PERMIT_OPTIONS, PERMIT_WHY, WfError, permitQuestion, reopenReason, toSnapshot,
} from '../src/contract.mjs';
import { answerDecision, createRun, reopenStep, runCommand, runHookCommands, runIdOf } from '../src/core.mjs';

const RUN = 'r7k2';
const step = (id, deps = [], extra = {}) => ({ id, title: `Việc ${id}`, deps, ...extra });
const CHAIN = [step('a'), step('b', ['a']), step('c', ['b'])];

/** A run with short calls. Every write is checked against the general rules. */
function make(steps = CHAIN, extra = {}) {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1) + (tick += 1000)).toISOString();
  const first = createRun(RUN, { goal: 'Thử máy trạng thái', kind: 'test', steps, ...extra }, { now: now(), session: 's-1', cwd: '/tmp', url: 'http://x' });
  const t = {
    entry: first.entry, body: first.body,
    get run() { return t.entry.run; },
    step: (id) => t.run.steps.find((s) => s.id === id),
    ref: (id) => `${RUN}/${id}.${t.step(id).try}`,
    cmd(cmd, args, ctx = {}) {
      const before = structuredClone(t.entry);
      const old = t.entry;
      let result;
      try { result = runCommand(t.entry, cmd, args, { now: now(), ...ctx }); } finally { assert.deepEqual(old, before, 'input entry changed'); }
      t.entry = result.entry;
      assert.equal(t.run.seq, before.run.seq + (result.wrote ? 1 : 0));
      if (result.wrote) assert.ok(t.run.updatedAt > before.run.updatedAt);
      assert.equal(result.body.data.seq, t.run.seq);
      t.wrote = result.wrote;
      return result.body;
    },
    start: (id, args = {}) => t.cmd('start', { ref: `${RUN}/${id}`, ...args }),
    done: (id) => t.cmd('done', { ref: t.ref(id), note: 'ổn', evidence: 'test qua' }),
    fail: (id, reason = 'hỏng') => t.cmd('fail', { ref: t.ref(id), reason }),
    skip: (id, reason = 'không cần') => t.cmd('skip', { ref: t.ref(id), reason }),
    retry: (id, reason) => t.cmd('retry', { ref: t.ref(id), reason }),
    ask: (id, extra2 = {}) => t.cmd('ask', { ref: t.ref(id), q: 'Chọn gì?', why: 'Cần biết', options: [{ label: 'A', effect: 'x' }, { label: 'B', effect: 'y' }], ...extra2 }),
    agent: (id, action, name = 'Thợ', extra2 = {}) => t.cmd('agent', { ref: t.ref(id), action, name, ...extra2 }),
    plan: (list, rev = t.run.rev) => t.cmd('plan', { run: RUN, rev, steps: list }),
    answer(id, value) { const r = answerDecision(t.entry, id, value, now()); t.entry = r.entry; return r.body; },
    hook(...commands) { const next = runHookCommands(t.entry, commands, now()); if (next) t.entry = next; return next !== null; },
    reopen(id, reason = 'chưa đạt') { t.entry = reopenStep(t.entry, { step: id, reason }, now()).entry; },
    run_(id) { t.start(id); return t.done(id); },
    decision: (n) => t.run.decisions[n - 1],
    events: (type) => t.run.events.filter((e) => e.type === type),
  };
  return t;
}
const fails = (code, fn, extra = {}) => assert.throws(fn, (err) => {
  assert.ok(err instanceof WfError, err.stack);
  assert.equal(err.code, code, err.message);
  for (const [k, v] of Object.entries(extra)) assert.deepEqual(err[k], v, k);
  assert.ok(!err.message.includes('?:') && !/\{\w+\}| \? /.test(err.message), `param missing: ${err.message}`);
  return true;
});

/** Step `a` in the wanted status. */
const IN_STATUS = {
  pending: () => make(),
  running: () => { const t = make(); t.start('a'); return t; },
  done: () => { const t = make(); t.run_('a'); return t; },
  failed: () => { const t = make(); t.start('a'); t.fail('a'); return t; },
  skipped: () => { const t = make(); t.skip('a'); return t; },
};

test('every illegal transition is E_STATE and every legal one works', () => {
  const legal = {
    start: ['pending'], note: ['running'], done: ['running'], fail: ['running'], skip: ['pending', 'failed'],
    retry: ['failed', 'done', 'running'], ask: ['running', 'failed'], agent: ['running'],
  };
  const call = {
    start: (t) => t.start('a'), note: (t) => t.cmd('note', { ref: t.ref('a'), note: 'x' }), done: (t) => t.done('a'),
    fail: (t) => t.fail('a'), skip: (t) => t.skip('a'), retry: (t) => t.retry('a'), ask: (t) => t.ask('a'), agent: (t) => t.agent('a', 'start'),
  };
  for (const [cmd, from] of Object.entries(legal)) {
    for (const [status, build] of Object.entries(IN_STATUS)) {
      const t = build();
      if (from.includes(status)) assert.equal(call[cmd](t).ok, true, `${cmd} from ${status}`);
      else fails('E_STATE', () => call[cmd](t), { status, ref: `${RUN}/a.1`, need: from.join(', ') });
    }
  }
});

test('a closed run refuses every command', () => {
  for (const end of ['finish', 'cancel']) {
    const t = make([step('a')]);
    t.run_('a');
    t.cmd(end, { run: RUN, reason: 'thôi' });
    for (const cmd of ['start', 'note', 'done', 'fail', 'skip', 'retry', 'agent', 'ask', 'plan', 'finish', 'cancel']) {
      fails('E_RUN_CLOSED', () => t.cmd(cmd, { ref: `${RUN}/a.1`, run: RUN, reason: 'x' }));
    }
  }
});

test('new: checks in order, Vietnamese in the reply', () => {
  const t = make([step('s1'), step('s2', ['s1']), { id: 's3', title: 'Xoá cột cũ', deps: ['s2'] }, step('s4', [], { gate: true })]);
  assert.deepEqual(t.body.lines, [`${RUN} rev 1, 4 steps`, 'gates: s3, s4', `ready: ${RUN}/s1.1, ${RUN}/s4.1`, `see: http://x/?run=${RUN}`]);
  assert.deepEqual(t.body.data, { run: RUN, seq: 1, rev: 1, ready: [`${RUN}/s1.1`, `${RUN}/s4.1`] });
  assert.equal(t.run.session, 's-1');

  fails('E_TYPE', () => make('x'), { field: 'steps' });
  fails('E_COUNT', () => make([]), { length: 0, ...COUNTS.steps });
  fails('E_COUNT', () => make(Array.from({ length: 21 }, (_, i) => step(`s${i}`))), { length: 21 });
  fails('E_TYPE', () => make([null]));
  for (const id of ['S1', '1a', 'a b', 'a'.repeat(17), 5, undefined, '']) fails('E_ID', () => make([{ id, title: 'x' }]));
  fails('E_DUP', () => make([step('a'), step('a')]), { what: 'a' });
  fails('E_DEP', () => make([step('a', ['zz'])]), { step: 'a', dep: 'zz' });
  fails('E_TYPE', () => make([step('a', 'b')]), { field: 'deps' });
  fails('E_TYPE', () => make([step('a', [], { gate: 'yes' })]), { field: 'gate' });
  assert.ok(make([step('constructor'), step('tostring', ['constructor'])]).body.ok);
});

test('new and plan report every text error at once, before ids', () => {
  const bad = [{ id: 'a', title: 'x'.repeat(33) }, { id: 'a', title: '' }, { id: 'c', title: 'a\nb' }];
  fails('E_LONG', () => make(bad), { more: ['E_EMPTY a.title: is empty, write it', 'E_LINE c.title: one line only, no control characters'] });
  fails('E_LONG', () => make([{ id: 'a', title: '' }], { goal: 'g'.repeat(81), kind: 'k'.repeat(13) }), {
    field: 'goal', more: ['E_LONG kind 13/12: rewrite it shorter', 'E_EMPTY a.title: is empty, write it'],
  });
  const t = make();
  fails('E_LONG', () => t.plan(bad), { more: ['E_EMPTY a.title: is empty, write it', 'E_LINE c.title: one line only, no control characters'] });
  assert.equal(JSON.parse(JSON.stringify(new WfError('E_EMPTY', { field: 'x', more: ['y'] }))).more[0], 'y');
});

test('cycles are refused', () => {
  fails('E_CYCLE', () => make([step('a', ['a'])]), { what: 'a > a' });
  fails('E_CYCLE', () => make([step('x'), step('a', ['c']), step('b', ['a']), step('c', ['b'])]), { what: 'a > c > b > a' });
  const t = make();
  fails('E_CYCLE', () => t.plan([step('a', ['c']), step('b', ['a']), step('c', ['b'])]));
});

test('Vietnamese NFD text and emoji exactly at the limit', () => {
  const nfd = 'ế'.normalize('NFD');
  const t = make([{ id: 'a', title: nfd.repeat(LIMITS.title) }], { goal: '👩‍👩‍👧'.repeat(LIMITS.goal), kind: nfd.repeat(LIMITS.kind) });
  assert.equal(t.step('a').title, 'ế'.repeat(LIMITS.title));
  t.start('a', { note: nfd.repeat(LIMITS.note), as: '🇻🇳'.repeat(LIMITS.agentName) });
  fails('E_LONG', () => t.cmd('note', { ref: t.ref('a'), note: nfd.repeat(LIMITS.note + 1) }), { length: 81, limit: 80 });
  fails('E_LONG', () => t.cmd('note', { ref: t.ref('a'), note: '👍🏽'.repeat(81) }), { length: 81 });
  t.cmd('done', { ref: t.ref('a'), note: '👍🏽'.repeat(LIMITS.note), evidence: nfd.repeat(LIMITS.evidence) });
  assert.equal(t.step('a').evidence, 'ế'.repeat(LIMITS.evidence));
  assert.equal(make([{ id: 'a', title: 'Xoá bảng'.normalize('NFD') }]).step('a').gate, true);
});

test('refs: wrong, unknown, old and missing try', () => {
  const t = make();
  assert.throws(() => runIdOf('start', { ref: 'x' }), { code: 'E_REF' });
  assert.throws(() => runIdOf('constructor', {}), { code: 'E_CMD' });
  assert.throws(() => runIdOf('start', null), { code: 'E_TYPE' });
  fails('E_NO_STEP', () => t.cmd('start', { ref: `${RUN}/zz` }), { ref: `${RUN}/zz`, run: RUN });
  t.start('a');
  for (const cmd of ['note', 'done', 'fail', 'agent', 'ask']) {
    fails('E_NEED_TRY', () => t.cmd(cmd, { ref: `${RUN}/a`, action: 'start' }), { current: `${RUN}/a.1` });
  }
  assert.equal(t.cmd('retry', { ref: `${RUN}/a` }).data.ref, `${RUN}/a.2`);
  for (const cmd of ['start', 'note', 'done', 'fail', 'skip', 'retry', 'agent', 'ask']) {
    fails('E_OLD_TRY', () => t.cmd(cmd, { ref: `${RUN}/a.1`, action: 'start', reason: 'x' }), { ref: `${RUN}/a.1`, current: `${RUN}/a.2` });
  }
  fails('E_OLD_TRY', () => t.cmd('start', { ref: `${RUN}/a.3` }));
});

test('done and skip that close the last step both name wf finish', () => {
  const t = make();
  for (const s of t.run.steps.slice(0, -1)) t.skip(s.id);
  const { id } = t.run.steps.at(-1);
  assert.deepEqual(t.skip(id).lines.at(-1), `no steps left: wf finish ${t.run.id}`);
});

test('start needs closed deps; skipped counts as closed', () => {
  const t = make([step('a'), step('b'), step('c', ['a', 'b'])]);
  fails('E_DEPS', () => t.start('c'), { deps: 'a, b' });
  t.skip('a');
  fails('E_DEPS', () => t.start('c'), { deps: 'b' });
  assert.deepEqual(t.run_('b').lines, [`${RUN}/b.1 done`, `ready: ${RUN}/c.1`]);
  t.start('c', { as: 'Mai', note: 'bắt tay' });
  assert.deepEqual([t.step('c').actor, t.step('c').note], ['Mai', 'bắt tay']);
  assert.deepEqual(t.done('c').lines, [`${RUN}/c.1 done`, `no steps left: wf finish ${RUN}`]);
  assert.deepEqual(t.events('start').at(-1), {
    seq: 5, at: t.step('c').startedAt, type: 'start', step: 'c', try: 1, actor: 'Mai', text: 'bắt tay', evidence: null, decision: null,
  });
});

test('done needs note, evidence and no open question', () => {
  const t = make();
  t.start('a');
  fails('E_TYPE', () => t.cmd('done', { ref: t.ref('a') }), { field: 'note' });
  fails('E_EMPTY', () => t.cmd('done', { ref: t.ref('a'), note: 'x', evidence: ' ' }), { field: 'evidence' });
  assert.deepEqual(t.ask('a').lines, [`asked ${RUN}-d1`, `run: wf wait ${RUN}-d1`]);
  t.ask('a');
  fails('E_OPEN', () => t.done('a'), { decision: `${RUN}-d1`, ref: `${RUN}/a.1` });
  t.answer(`${RUN}-d1`, { option: 0 });
  fails('E_OPEN', () => t.done('a'), { decision: `${RUN}-d2` });
  t.answer(`${RUN}-d2`, { note: 'tuỳ' });
  t.done('a');
});

test('ask checks its input', () => {
  const t = make();
  t.start('a');
  const o = { label: 'A', effect: 'x' };
  fails('E_TYPE', () => t.ask('a', { q: null }), { field: 'question' });
  fails('E_COUNT', () => t.ask('a', { options: [o] }), COUNTS.options);
  fails('E_COUNT', () => t.ask('a', { options: [o, o, o, o, o] }));
  fails('E_TYPE', () => t.ask('a', { options: [o, 'B'] }));
  fails('E_LONG', () => t.ask('a', { options: [o, { label: 'x'.repeat(25), effect: 'y' }] }), { at: 'options[1]' });
  for (const rec of [2, -1, 0.5, '0']) fails('E_OPTION', () => t.ask('a', { rec }), { max: 1 });
  t.ask('a', { rec: 1 });
  assert.equal(t.decision(1).rec, 1);
});

test('answer: rules for ask and permit', () => {
  const t = make([step('a'), step('g', [], { gate: true })]);
  t.start('a');
  t.ask('a');
  const d = `${RUN}-d1`;
  fails('E_NO_DECISION', () => t.answer(`${RUN}-d9`, { option: 0 }));
  for (const value of [{}, { option: 2 }, { option: '0' }, { option: -1, note: 'x' }]) fails('E_OPTION', () => t.answer(d, value));
  fails('E_LONG', () => t.answer(d, { note: 'x'.repeat(201) }), { field: 'ownerNote' });
  t.answer(d, { option: 1, note: 'nhanh nhé' });
  assert.deepEqual(t.decision(1).answer, { option: 1, note: 'nhanh nhé' });
  assert.deepEqual([t.events('answer')[0].actor, t.events('answer')[0].text], ['owner', 'nhanh nhé']);
  fails('E_ANSWERED', () => t.answer(d, { option: 0 }));
  t.start('g');
  fails('E_OPTION', () => t.answer(`${RUN}-d2`, { note: 'chỉ dặn' }));
  t.answer(`${RUN}-d2`, { option: 0 });
  assert.equal(t.events('answer')[1].text, 'Approve');
  t.ask('a');
  t.fail('a');
  fails('E_VOID', () => t.answer(`${RUN}-d3`, { option: 0 }));
});

test('gate: opens once, needs the owner, a rejected gate needs a new note', () => {
  const t = make([step('g', [], { gate: true })]);
  const first = t.start('g');
  assert.equal(first.exit, 3);
  assert.deepEqual(first.data, { run: RUN, seq: 2, ref: `${RUN}/g.1`, decision: `${RUN}-d1` });
  assert.deepEqual(first.lines, [`waiting for the owner: ${RUN}-d1: Allow "Việc g"?`, `run: wf wait ${RUN}-d1, once approved run the same command again`]);
  const { q, why, options, rec, kind } = t.decision(1);
  assert.deepEqual({ q, why, options, rec, kind }, { q: permitQuestion('gate', 'Việc g', 2), why: PERMIT_WHY.gate, options: [...PERMIT_OPTIONS.gate], rec: null, kind: 'gate' });
  assert.equal(t.start('g', { note: 'khác' }).data.decision, `${RUN}-d1`);
  assert.equal(t.wrote, false);
  t.answer(`${RUN}-d1`, { option: 1, note: 'chưa đủ' });
  fails('E_NEED_NOTE', () => t.start('g'), { decision: `${RUN}-d1`, flag: '--note' });
  fails('E_NEED_NOTE', () => t.start('g', { note: ` ${PERMIT_WHY.gate} ` }));
  assert.equal(t.start('g', { note: 'đã thêm rollback' }).data.decision, `${RUN}-d2`);
  assert.equal(t.decision(2).why, 'đã thêm rollback');
  t.answer(`${RUN}-d2`, { option: 0 });
  assert.equal(t.start('g').exit, 0);
  assert.deepEqual(t.events('gate').map((e) => e.decision), [`${RUN}-d1`, `${RUN}-d2`]);
});

test('checks run before the gate is opened', () => {
  const t = make([step('a'), step('g', ['a'], { gate: true })]);
  fails('E_DEPS', () => t.start('g'));
  t.run_('a');
  fails('E_LONG', () => t.start('g', { note: 'x'.repeat(81) }));
  assert.equal(t.run.decisions.length, 0);
});

test('a gate cannot be removed by replan, rename, gate:false or skip', () => {
  const t = make([step('a'), step('g', ['a'], { gate: true }), step('p', ['a'], { title: 'Publish gói' })]);
  fails('E_GATE_KEPT', () => t.plan([step('a'), step('p', ['a'], { title: 'Publish gói' })]), { step: 'g' });
  const plan = t.plan([step('a'), step('g', ['a'], { title: 'Tên hiền', gate: false }), step('p', ['a'], { title: 'Tên hiền', gate: false })]);
  assert.equal(plan.lines[1], 'gates: g, p');
  assert.ok(t.step('g').gate && t.step('p').gate);
  t.plan([step('a'), step('g', ['a']), step('p', ['a'])]);
  assert.ok(t.step('g').gate && t.step('p').gate, 'still a gate two plans later');
  t.run_('a');
  const skip = t.skip('g', 'lười');
  assert.deepEqual([skip.exit, t.step('g').status, t.decision(1).kind, t.decision(1).why], [3, 'pending', 'skip', 'lười']);
  t.answer(`${RUN}-d1`, { option: 1, note: 'chưa đủ' });
  fails('E_NEED_NOTE', () => t.skip('g', 'lười'), { flag: '--reason' });
  t.skip('g', 'chủ đã tự làm');
  t.answer(`${RUN}-d2`, { option: 0 });
  assert.equal(t.start('g').exit, 3, 'approval to skip is no approval to start');
  assert.equal(t.skip('g', 'chủ đã tự làm').exit, 0);
  assert.equal(t.step('g').status, 'skipped');
  assert.equal(t.decision(3).status, 'void');
});

test('gate approval is lost after an upstream retry', () => {
  const t = make([step('a'), step('b', ['a']), step('g', ['b'], { gate: true })]);
  t.run_('a'); t.run_('b');
  t.start('g');
  t.answer(`${RUN}-d1`, { option: 0 });
  t.retry('a', 'thiếu trường hợp');
  assert.deepEqual([t.step('g').try, t.decision(1).status], [1, 'void'], 'never started: same try, approval void');
  t.run_('a'); t.run_('b');
  assert.equal(t.start('g').exit, 3);
  t.answer(`${RUN}-d2`, { option: 0 });
  assert.equal(t.start('g').exit, 0);
  t.fail('g');
  t.retry('b');
  assert.equal(t.step('g').try, 2);
  t.run_('b');
  assert.equal(t.start('g').exit, 3, 'started before: new try, new gate');
});

test('retry resets downstream and records who did what', () => {
  const t = make([step('a'), step('b', ['a']), step('c', ['b']), step('d', ['a']), step('x')]);
  t.run_('a');
  t.start('b', { as: 'Bình' });
  fails('E_BUSY', () => t.retry('a'), { step: 'b' });
  t.agent('b', 'start');
  t.fail('b');
  assert.equal(t.run.agents[0].status, 'running', 'fail does not touch cards');
  t.skip('d');
  const cBefore = t.step('c').updatedAt;
  assert.deepEqual(t.retry('a', 'sai số liệu').lines, [`${RUN}/a.2 again`, `ready: ${RUN}/a.2, ${RUN}/x.1`]);
  assert.deepEqual(t.run.steps.map((s) => `${s.id}.${s.try} ${s.status}`), ['a.2 pending', 'b.2 pending', 'c.1 pending', 'd.1 pending', 'x.1 pending']);
  assert.equal(t.step('c').updatedAt, cBefore);
  for (const s of t.run.steps) for (const k of ['actor', 'note', 'evidence', 'reason', 'startedAt', 'endedAt']) assert.equal(s[k], null);
  assert.equal(t.run.agents[0].status, 'lost');
  assert.deepEqual(t.run.events.slice(-3).map((e) => [e.type, e.step, e.try, e.actor, e.text]), [
    ['retry', 'a', 2, 'main', 'sai số liệu'], ['reset', 'b', 2, 'Bình', null], ['reset', 'd', 1, null, null],
  ]);
});

test('the 4th try needs the owner', () => {
  const t = make([step('a')]);
  for (let n = 1; n < MAX_FREE_TRIES; n += 1) { t.start('a'); t.fail('a'); assert.equal(t.retry('a').exit, 0); }
  t.start('a'); t.fail('a', 'vẫn hỏng');
  assert.equal(t.retry('a').exit, 3);
  assert.deepEqual([t.step('a').try, t.decision(1).kind, t.decision(1).why, t.decision(1).q], [3, 'retry', 'vẫn hỏng', 'Try "Việc a" again, try 4?']);
  t.answer(`${RUN}-d1`, { option: 1, note: 'chưa đủ' });
  fails('E_NEED_NOTE', () => t.retry('a'), { flag: '--reason' });
  fails('E_NEED_NOTE', () => t.retry('a', 'vẫn hỏng'));
  assert.equal(t.retry('a', 'đổi thư viện').exit, 3);
  t.answer(`${RUN}-d2`, { option: 0 });
  assert.equal(t.retry('a', 'đổi thư viện').data.ref, `${RUN}/a.4`);
  t.start('a');
  assert.equal(t.retry('a').exit, 3, 'the 5th try asks again');
  assert.equal(t.decision(3).why, PERMIT_WHY.retry);
});

test('opening a permit voids other open permits, never an ask', () => {
  const t = make([step('g', [], { gate: true }), step('a')]);
  t.start('g');
  t.skip('g', 'không cần');
  assert.deepEqual(t.run.decisions.map((d) => d.status), ['void', 'open']);
  for (let n = 1; n < MAX_FREE_TRIES; n += 1) { t.start('a'); t.retry('a'); }
  t.start('a');
  t.ask('a');
  t.retry('a');
  assert.deepEqual(t.run.decisions.map((d) => d.status), ['void', 'open', 'open', 'open']);
});

test('plan: rev, locked steps, removed ids, changed steps', () => {
  const t = make([step('a'), step('b', ['a']), step('g', ['a'], { gate: true }), step('z')]);
  t.run_('a');
  t.start('g');
  t.answer(`${RUN}-d1`, { option: 0 });
  fails('E_REV', () => t.plan(CHAIN, 7), { rev: 1 });
  fails('E_TYPE', () => t.plan(CHAIN, '1'), { field: 'rev' });
  const g = step('g', ['a']);
  fails('E_LOCKED', () => t.plan([step('b'), step('g')]), { step: 'a' });
  fails('E_LOCKED', () => t.plan([step('a', [], { title: 'Khác' }), step('b', ['a']), g]), { step: 'a' });
  fails('E_LOCKED', () => t.plan([step('a', [], { gate: true }), g]), { step: 'a' });
  fails('E_LOCKED', () => t.plan([step('n'), step('a', ['n']), g]), { step: 'a' });
  const keep = structuredClone(t.step('z'));
  const body = t.plan([step('n', ['a']), g, step('a'), step('z')]);
  assert.deepEqual(body.lines, [`${RUN} rev 2, 4 steps`, 'gates: g', `ready: ${RUN}/n.1, ${RUN}/g.1, ${RUN}/z.1`]);
  assert.deepEqual(t.run.steps.map((s) => s.id), ['n', 'g', 'a', 'z']);
  assert.deepEqual(t.step('z'), keep);
  assert.equal(t.decision(1).status, 'answered', 'an unchanged gate keeps its approval');
  assert.equal(t.events('plan')[0].text, 'rev 2');
  fails('E_ID_USED', () => t.plan([step('n', ['a']), g, step('a'), step('z'), step('b')]), { step: 'b' });
  t.plan([step('n', ['a']), step('g', ['a', 'n']), step('a'), step('z')]);
  assert.equal(t.decision(1).status, 'void', 'a changed gate loses its approval');
});

test('plan: a gate that ran stays locked without repeating gate:true; skipped step keeps its deps', () => {
  const t = make([step('g', [], { gate: true }), step('b', ['g']), step('c', ['b'])]);
  t.skip('c');
  fails('E_DEP', () => t.plan([step('g'), step('c', ['b'])]), { dep: 'b' });
  t.start('g'); t.answer(`${RUN}-d1`, { option: 0 }); t.start('g');
  assert.ok(t.plan([step('g'), step('b', ['g']), step('c', ['b'])]).ok);
});

test('agent cards', () => {
  const t = make();
  t.start('a');
  const at = t.step('a').updatedAt;
  const body = t.agent('a', 'start');
  assert.deepEqual(body.lines, ['Thợ: start']);
  assert.deepEqual(body.data.card, {
    id: 'a1', step: 'a', try: 1, name: 'Thợ', kind: 'cli', status: 'running', doing: null, toolUseId: null, agentId: null,
    startedAt: t.run.updatedAt, updatedAt: t.run.updatedAt, endedAt: null,
  });
  assert.equal(t.agent('a', 'start').data.card.id, 'a1', 'same name: same card');
  t.agent('a', 'doing', 'Thợ', { doing: 'viết test' });
  assert.equal(t.run.agents[0].doing, 'viết test');
  fails('E_LONG', () => t.agent('a', 'doing', 'Thợ', { doing: 'x'.repeat(61) }), { field: 'doing' });
  fails('E_NO_AGENT', () => t.agent('a', 'done', 'Lạ'), { agent: 'Lạ' });
  for (const action of ['link', 'lost', 'constructor', undefined]) fails('E_CMD', () => t.agent('a', action));
  fails('E_CMD', () => t.agent('a', 'done', 'Thợ', { card: 'a1' }));
  assert.equal(t.step('a').updatedAt, at, 'cards never change step.updatedAt');
  t.done('a');
  t.agent('a', 'fail');
  assert.equal(t.run.agents[0].status, 'failed');
  fails('E_NO_AGENT', () => t.agent('a', 'done'));
  assert.equal(t.run.events.length, 3, 'cards write no event');
});

test('finish and cancel', () => {
  const t = make([step('a'), step('b')]);
  fails('E_UNFINISHED', () => t.cmd('finish', { run: RUN }), { steps: 'a, b' });
  t.start('a'); t.agent('a', 'start'); t.done('a');
  t.run_('b');
  for (let n = 1; n < MAX_FREE_TRIES; n += 1) { t.retry('b'); t.run_('b'); }
  t.retry('b');
  fails('E_OPEN', () => t.cmd('finish', { run: RUN }), { decision: `${RUN}-d1` });
  t.answer(`${RUN}-d1`, { option: 1, note: 'chưa đủ' });
  assert.deepEqual(t.cmd('finish', { run: RUN }).lines, [`${RUN} done`]);
  assert.deepEqual([t.run.status, t.run.agents[0].status], ['done', 'done']);

  const c = make();
  c.start('a'); c.ask('a'); c.agent('a', 'start');
  fails('E_TYPE', () => c.cmd('cancel', { run: RUN }), { field: 'reason' });
  assert.deepEqual(c.cmd('cancel', { run: RUN, reason: 'đổi ý' }).lines, [`${RUN} cancelled`]);
  assert.deepEqual([c.run.status, c.step('a').status, c.step('a').reason, c.step('b').status, c.decision(1).status, c.run.agents[0].status],
    ['cancelled', 'failed', 'đổi ý', 'pending', 'void', 'lost']);
  assert.equal(c.events('cancel')[0].text, 'đổi ý');
});

test('only take changes the session', () => {
  const t = make([step('a'), step('b')]);
  const other = { session: 's-2' };
  const ref = `${RUN}/a.1`;
  const calls = [
    ['start', { ref }], ['note', { ref, note: 'x' }], ['agent', { ref, action: 'start', name: 'W' }], ['agent', { ref, action: 'doing', name: 'W', doing: 'y' }],
    ['agent', { ref, action: 'done', name: 'W' }], ['done', { ref, note: 'x', evidence: 'y' }], ['retry', { ref }], ['skip', { ref: `${RUN}/a.2`, reason: 'x' }],
    ['plan', { run: RUN, rev: 1, steps: [step('a'), step('b')] }], ['start', { ref: `${RUN}/b` }], ['fail', { ref: `${RUN}/b.1`, reason: 'x' }],
  ];
  for (const [cmd, args] of calls) {
    t.cmd(cmd, args, other);
    assert.ok(t.wrote);
    assert.equal(t.run.session, 's-1', cmd);
  }
  const events = t.run.events.length;
  assert.deepEqual(t.cmd('take', { run: RUN }, other).lines, [`${RUN} taken`]);
  assert.deepEqual([t.run.session, t.wrote, t.run.events.length], ['s-2', true, events]);
  assert.deepEqual([t.cmd('take', { run: RUN }, other).exit, t.wrote], [0, false]);
  fails('E_USAGE', () => t.cmd('take', { run: RUN }), { what: 'wf take: missing CLAUDE_CODE_SESSION_ID' });
  assert.equal(t.run.session, 's-2');
  t.cmd('cancel', { run: RUN, reason: 'x' }, { session: 's-3' });
  assert.equal(t.run.session, 's-2');
  fails('E_RUN_CLOSED', () => t.cmd('take', { run: RUN }, other));
});

test('old events are dropped', () => {
  const t = make();
  t.start('a');
  for (let i = 0; i < EVENTS_MAX; i += 1) t.cmd('note', { ref: t.ref('a'), note: `lần ${i}` });
  assert.equal(t.run.events.length, EVENTS_MAX);
  assert.equal(t.run.events.at(-1).seq, t.run.seq);
});

test('hook commands: one write, gone or closed targets are ignored', () => {
  const t = make([step('a'), step('b')]);
  t.start('a');
  const agent = (args) => ({ cmd: 'agent', args: { run: RUN, ...args } });
  const start = agent({ action: 'start', ref: `${RUN}/a.1`, name: 'Hook', kind: 'k'.repeat(40), toolUseId: 't1' });
  const { seq } = t.run;
  assert.ok(t.hook(start, agent({ action: 'link', card: 'a1', agentId: 'x9' }), agent({ action: 'doing', card: 'a1', doing: 'y'.repeat(90) })));
  assert.equal(t.run.seq, seq + 1);
  const [card] = t.run.agents;
  assert.deepEqual([card.toolUseId, card.agentId, card.kind.length, card.doing.length], ['t1', 'x9', LIMITS.agentName, LIMITS.doing]);
  assert.ok(!t.hook(agent({ action: 'start', ref: `${RUN}/b.1`, name: 'X' }), agent({ action: 'done', card: 'a9' }), { cmd: 'touch', args: { run: RUN, steps: ['b', 'zz'] } }));
  assert.ok(t.hook({ cmd: 'touch', args: { run: RUN, steps: ['a'] } }));
  assert.equal(t.step('a').updatedAt, t.run.updatedAt);
  assert.ok(t.hook(agent({ action: 'lost', card: 'a1' })));
  assert.ok(!t.hook(agent({ action: 'done', card: 'a1' })), 'closed cards never reopen');
  assert.ok(AGENT_STATUS.includes(t.run.agents[0].status));
  t.ask('a');
  const delivered = { cmd: 'delivered', args: { run: RUN, decisions: [`${RUN}-d1`] } };
  assert.ok(!t.hook(delivered), 'not answered yet');
  t.answer(`${RUN}-d1`, { option: 0 });
  assert.ok(t.hook(delivered) && !t.hook(delivered));
  assert.deepEqual(t.entry.meta.delivered, [`${RUN}-d1`]);
  assert.ok(toSnapshot(t.run, t.run.updatedAt).steps[0].signalAt);
});

test('a refusal needs a reason; an approval and an ordinary question do not', () => {
  const t = make([step('g', [], { gate: true })]);
  t.start('g', { note: 'bản 1' });
  fails('E_REASON', () => t.answer(`${RUN}-d1`, { option: 1 }), { decision: `${RUN}-d1` });
  t.answer(`${RUN}-d1`, { option: 1, note: 'thiếu test' });
  t.start('g', { note: 'có test' });
  t.answer(`${RUN}-d2`, { option: 0 });
  t.start('g');
  t.ask('g');
  t.answer(`${RUN}-d3`, { option: 1 });
});

test('reopen: later steps run again, also one that is running; the reason stays until the step is done', () => {
  const t = make();
  t.run_('a');
  fails('E_STATE', () => t.reopen('b'));
  t.start('b');
  t.agent('b', 'start');
  t.reopen('a', 'sai file');
  assert.deepEqual(t.run.steps.map((s) => `${s.status}.${s.try}`), ['pending.2', 'pending.2', 'pending.1']);
  assert.equal(t.run.agents[0].status, 'lost');
  assert.deepEqual([t.events('reopen')[0].actor, t.events('reopen')[0].text, t.events('reset').length], ['owner', 'sai file', 1]);
  fails('E_OLD_TRY', () => t.cmd('done', { ref: `${RUN}/b.1`, note: 'x', evidence: 'y' }));
  assert.equal(reopenReason(t.run, t.step('a')), 'sai file');
  t.start('a');
  t.fail('a');
  t.retry('a');
  assert.equal(reopenReason(t.run, t.step('a')), 'sai file');
  t.run_('a');
  assert.equal(reopenReason(t.run, t.step('a')), null);
  t.reopen('a', 'lại');
  t.skip('a');
  assert.equal(reopenReason(t.run, t.step('a')), null, 'skipped: settled too');
  t.cmd('cancel', { run: RUN, reason: 'thôi' });
  fails('E_RUN_CLOSED', () => t.reopen('a'));
});

test('reopen takes the approval of a later gate away', () => {
  const t = make([step('a'), step('g', ['a'], { gate: true })]);
  t.run_('a');
  t.start('g', { note: 'bản 1' });
  t.answer(`${RUN}-d1`, { option: 0 });
  t.reopen('a');
  t.run_('a');
  assert.equal(t.start('g', { note: 'bản 2' }).exit, 3);
});

test('proof: known kinds only, kept by plan, locked once the step ran', () => {
  fails('E_TYPE', () => make([step('a', [], { proof: ['video'] })]));
  fails('E_TYPE', () => make([step('a', [], { proof: 'log' })]));
  const t = make([step('a', [], { proof: ['image', 'log', 'log'] }), step('b', ['a'], { proof: ['log'] })]);
  assert.deepEqual(t.step('a').proof, ['log', 'image']);
  assert.equal(t.start('a').lines.at(-1), 'needs: a command log (wf run), a screenshot (--file)');
  fails('E_PROOF', () => t.done('a'), { missing: 'a command log (wf run), a screenshot (--file)' });
  fails('E_LOCKED', () => t.plan([step('a', [], { proof: ['log'] }), step('b', ['a'])]));
  t.plan([step('a'), step('b', ['a'])]);
  assert.deepEqual(t.step('b').proof, ['log']);
  t.plan([step('a'), step('b', ['a'], { proof: null })]);
  assert.deepEqual(t.step('b').proof, []);
});
