import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as c from '../src/contract.mjs';

const at = (path) => new URL(path, import.meta.url);
const load = (name) => JSON.parse(readFileSync(at(`./fixtures/${name}`), 'utf8'));
const files = readdirSync(at('./fixtures/')).filter((f) => f.endsWith('.json')).sort();
const runs = files.filter((f) => f.startsWith('run-')).map((f) => [f, load(f)]);
const failsWith = (code, extra = {}) => (err) => {
  assert.ok(err instanceof c.WfError);
  assert.equal(err.code, code);
  for (const [k, v] of Object.entries(extra)) assert.deepEqual(err[k], v, k);
  return true;
};
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const keys = (value, expected, where) => assert.deepEqual(Object.keys(value).sort(), expected.split(' ').sort(), where);

test('checkText returns trimmed NFC text and counts graphemes', () => {
  assert.equal(c.checkText('title', '  Xoá'.normalize('NFD')), 'Xoá');
  assert.equal(c.checkText('title', 'ế'.normalize('NFD').repeat(32)), 'ế'.repeat(32));
  assert.equal(c.checkText('kind', '👩‍👩‍👧'.repeat(12)), '👩‍👩‍👧'.repeat(12));
  for (const [field, limit] of Object.entries(c.LIMITS)) assert.equal(c.checkText(field, 'a'.repeat(limit)).length, limit);
});

test('checkText rejects, never shortens', () => {
  assert.throws(() => c.checkText('title', 'a'.repeat(41)), failsWith('E_LONG', {
    field: 'title', length: 41, limit: 32, message: 'E_LONG title 41/32: rewrite it shorter',
  }));
  assert.throws(() => c.checkText('title', 'a'.repeat(33), 's3'), failsWith('E_LONG', {
    field: 'title', message: 'E_LONG s3.title 33/32: rewrite it shorter',
  }));
  for (const bad of ['a\nb', 'a\tb', 'a\u0000b', 'a\u0085b', 'a\u2028b', 'a\u202eb', 'a\ud800b']) {
    assert.throws(() => c.checkText('note', bad), failsWith('E_LINE', { field: 'note' }));
  }
  for (const bad of ['', '   ']) assert.throws(() => c.checkText('note', bad), failsWith('E_EMPTY'));
  for (const bad of [null, undefined, 3, {}]) assert.throws(() => c.checkText('note', bad), failsWith('E_TYPE'));
  assert.throws(() => c.checkText('nope', 'a'), TypeError);
});

test('clip shortens machine text to one line', () => {
  assert.equal(c.clip('Bash  npm\ntest', 60), 'Bash npm test');
  assert.equal(c.graphemes(c.clip('á'.repeat(99), 60)).length, 60);
  assert.equal(c.clip(undefined, 60), '');
});

test('parseRef and formatRef', () => {
  assert.deepEqual(c.parseRef('r7k2/s3.2'), { run: 'r7k2', step: 's3', try: 2 });
  assert.deepEqual(c.parseRef('r7k2/s3'), { run: 'r7k2', step: 's3', try: null });
  for (const ref of ['r7k2/s3.2', 'r7k2/s3', 'r7k2/viet-api_2.10']) assert.equal(c.formatRef(c.parseRef(ref)), ref);
  for (const bad of ['', 'r7k2', 'r7k2/', 'r7k2/s3.0', 'r7k2/s3.', 'r7k2/s3.1.2', 'r7k2/s3/1', 'R7K2/s3', 'r7k2/s3.x', ' r7k2/s3', null]) {
    assert.throws(() => c.parseRef(bad), failsWith('E_REF'), String(bad));
  }
  assert.throws(() => c.formatRef({ run: 'x', step: 's1', try: 1 }), failsWith('E_REF'));
});

test('GATE_RE matches whole words only', () => {
  for (const yes of ['Deploy prod', 'PRODUCTION', 'publish npm', 'Release 2.4', 'migrate db', 'Delete logs', 'Xoá cột cũ', 'XÓA bảng', 'Phát hành bản 2', 'phát  hành', 'prod_db', '(prod)']) {
    assert.ok(c.GATE_RE.test(yes), yes);
  }
  for (const no of ['product', 'reproduce', 'Sửa productivity', 'undelete2', 'xoáy nước', 'phát hiện', 'Viết API']) {
    assert.ok(!c.GATE_RE.test(no), no);
  }
  assert.equal(c.GATE_RE.global, false);
});

test('WF_ONLY_RE never lets a second command through', () => {
  for (const yes of ['wf start r7k2/s4 --note "Đã thêm rollback"', 'wf status', ' wf  done a/b.1 --file x.png']) assert.ok(c.WF_ONLY_RE.test(yes), yes);
  for (const no of ['wf status; deploy', 'wf status && deploy', 'wf status | sh', 'wf note a "$(deploy)"', 'wf note a `deploy`', 'wf status\ndeploy', 'deploy', 'wfx deploy', 'wf run a/s1 -- ./deploy.sh prod', 'wf  run a/s1 -- deploy', 'wf "run" a/s1 -- deploy', "wf 'run' a -- deploy", 'wf r\\un a -- deploy', 'wf --json run a -- deploy', 'wf statusx']) {
    assert.ok(!c.WF_ONLY_RE.test(no), no);
  }
});

test('error table is complete', () => {
  for (const [code, def] of Object.entries(c.ERRORS)) {
    assert.match(code, /^E_[A-Z_]+$/);
    assert.ok([2, 4].includes(def.exit) && def.http >= 400, code);
    assert.ok(!/\{(name|code|exit|http|message|stack|params)\}/.test(def.message), `${code} uses a reserved param`);
  }
  const err = new c.WfError('E_STATE', { ref: 'r7k2/s3.2', status: 'done', need: 'running' });
  assert.equal(err.name, 'WfError');
  assert.deepEqual(JSON.parse(JSON.stringify(err)), {
    ref: 'r7k2/s3.2', status: 'done', need: 'running', code: 'E_STATE', message: 'E_STATE r7k2/s3.2: is done, needs running',
  });
  assert.throws(() => new c.WfError('E_NOPE'), TypeError);
});

test('machine-made permit text obeys the limits', () => {
  const title = 'ế'.repeat(c.LIMITS.title);
  for (const kind of c.PERMIT_KINDS) {
    c.checkText('question', c.permitQuestion(kind, title, 9999));
    if (c.PERMIT_WHY[kind]) c.checkText('why', c.PERMIT_WHY[kind]);
    assert.equal(c.PERMIT_OPTIONS[kind].length, 2);
    for (const o of c.PERMIT_OPTIONS[kind]) { c.checkText('optionLabel', o.label); c.checkText('optionEffect', o.effect); }
  }
  assert.deepEqual(Object.keys(c.FIELD_PATHS), Object.keys(c.LIMITS));
});

test('deriveSteps: layer, ready, waiting, signalAt', () => {
  const s = (id, deps, status) => ({ id, deps, status, try: 1, updatedAt: '2026-01-01T00:00:00.000Z' });
  const run = {
    status: 'active', agents: [{ step: 'b', try: 1, updatedAt: '2026-01-02T00:00:00.000Z' }, { step: 'b', try: 2, updatedAt: '2026-01-03T00:00:00.000Z' }],
    decisions: [{ step: 'd', status: 'open' }, { step: 'c', status: 'void' }],
    steps: [s('f', ['e', 'a'], 'pending'), s('a', [], 'done'), s('b', ['a'], 'running'), s('c', ['a', 'g'], 'pending'), s('d', ['a'], 'pending'), s('e', ['b'], 'pending'), s('g', [], 'skipped')],
  };
  const d = c.deriveSteps(run);
  const pick = (k) => Object.fromEntries([...d].map(([id, v]) => [id, v[k]]));
  assert.deepEqual(pick('layer'), { f: 3, a: 0, b: 1, c: 1, d: 1, e: 2, g: 0 });
  assert.deepEqual(pick('ready'), { f: false, a: false, b: false, c: true, d: false, e: false, g: false });
  assert.deepEqual(pick('waiting'), { f: false, a: false, b: false, c: false, d: true, e: false, g: false });
  assert.equal(d.get('b').signalAt, '2026-01-02T00:00:00.000Z');
  assert.equal(d.get('a').signalAt, null);
  for (const v of c.deriveSteps({ ...run, status: 'cancelled' }).values()) assert.ok(!v.ready && !v.waiting);
});

const text = (field, value, where) => value === null || assert.equal(c.checkText(field, value, where), value, where);
const time = (value, where, nullable = false) => (nullable && value === null) || assert.match(value, ISO, where);

for (const [file, snap] of runs) {
  test(`${file} is a valid snapshot`, () => {
    keys(snap, 'id goal kind cwd session rev seq status flow steps decisions agents files events createdAt updatedAt now progress open', file);
    assert.match(snap.id, c.RUN_ID_RE);
    c.checkText('goal', snap.goal); c.checkText('kind', snap.kind);
    assert.ok(c.RUN_STATUS.includes(snap.status));
    for (const k of ['createdAt', 'updatedAt', 'now']) time(snap[k], k);
    assert.ok(snap.steps.length >= c.COUNTS.steps.min && snap.steps.length <= c.COUNTS.steps.max);
    const byId = new Map(snap.steps.map((s) => [s.id, s]));
    assert.equal(byId.size, snap.steps.length);

    for (const s of snap.steps) {
      keys(s, 'id title deps gate accept proof status try actor note evidence reason startedAt endedAt updatedAt layer ready waiting signalAt', s.id);
      assert.match(s.id, c.STEP_ID_RE);
      assert.ok(c.STEP_STATUS.includes(s.status));
      c.checkText('title', s.title, s.id);
      text('note', s.note, s.id); text('evidence', s.evidence, s.id); text('reason', s.reason, s.id); text('accept', s.accept, s.id); text('agentName', s.actor, s.id);
      time(s.updatedAt, s.id); time(s.startedAt, s.id, true); time(s.endedAt, s.id, true);
      for (const ev of snap.events) if (ev.step === s.id) assert.ok(ev.at <= s.updatedAt, `${s.id}.updatedAt is older than its events`);
      if (c.GATE_RE.test(s.title)) assert.equal(s.gate, true, s.id);
      for (const dep of s.deps) assert.ok(byId.get(dep).layer < s.layer, 'deps exist and are acyclic');
      if (['running', 'done', 'failed'].includes(s.status)) {
        assert.ok(s.startedAt && s.actor, s.id);
        assert.ok(s.deps.every((id) => ['done', 'skipped'].includes(byId.get(id).status)), `${s.id} started too early`);
      }
      if (s.status === 'pending') for (const k of ['actor', 'note', 'evidence', 'reason', 'startedAt', 'endedAt']) assert.equal(s[k], null, `${s.id}.${k}`);
      if (s.status === 'done') assert.ok(s.note && s.evidence && s.endedAt, s.id);
      if (['failed', 'skipped'].includes(s.status)) assert.ok(s.reason && s.endedAt, s.id);
    }
    for (const [i, d] of snap.decisions.entries()) {
      keys(d, 'id step try kind q why options rec answer status askedAt answeredAt', d.id);
      assert.equal(d.id, `${snap.id}-d${i + 1}`);
      assert.match(d.id, c.DECISION_ID_RE);
      assert.ok(byId.has(d.step) && d.try <= byId.get(d.step).try);
      assert.ok(c.DECISION_KINDS.includes(d.kind) && c.DECISION_STATUS.includes(d.status));
      c.checkText('question', d.q, d.id); c.checkText('why', d.why, d.id);
      assert.ok(d.options.length >= c.COUNTS.options.min && d.options.length <= c.COUNTS.options.max);
      for (const o of d.options) { keys(o, 'label effect', d.id); c.checkText('optionLabel', o.label); c.checkText('optionEffect', o.effect); }
      assert.ok(d.rec === null || d.rec in d.options);
      if (c.PERMIT_KINDS.includes(d.kind)) assert.deepEqual(d.options, c.PERMIT_OPTIONS[d.kind]);
      time(d.askedAt, d.id); time(d.answeredAt, d.id, true);
      if (d.status === 'open') assert.ok(d.answer === null && d.answeredAt === null);
      if (d.status === 'answered') {
        keys(d.answer, 'option note', d.id);
        assert.ok(d.answeredAt && (d.answer.option in d.options || (d.kind === 'ask' && d.answer.note)));
        text('ownerNote', d.answer.note, d.id);
      }
    }
    for (const [i, a] of snap.agents.entries()) {
      keys(a, 'id step try name kind status doing toolUseId agentId startedAt updatedAt endedAt', a.id);
      assert.match(a.id, c.AGENT_ID_RE);
      assert.equal(a.id, `a${i + 1}`);
      assert.ok(byId.has(a.step) && a.try <= byId.get(a.step).try && c.AGENT_STATUS.includes(a.status));
      c.checkText('agentName', a.name, a.id); text('doing', a.doing, a.id);
      assert.equal(c.clip(a.kind, c.LIMITS.agentName), a.kind);
      time(a.startedAt, a.id); time(a.updatedAt, a.id); time(a.endedAt, a.id, true);
      assert.equal(a.endedAt === null, a.status === 'running');
    }
    for (const [i, f] of snap.files.entries()) {
      keys(f, 'id step try source name type size sha tail old cmd exit ms head dirty at gone', f.id);
      assert.equal(f.id, `f${i + 1}`);
      assert.ok(byId.has(f.step) && f.try <= byId.get(f.step).try && c.FILE_SOURCES.includes(f.source));
    }
    let seq = 0;
    for (const ev of snap.events) {
      keys(ev, 'seq at type step try actor text evidence decision', `event ${ev.seq}`);
      assert.ok(c.EVENT_TYPES.includes(ev.type) && ev.seq >= seq && ev.seq <= snap.seq);
      seq = ev.seq;
      time(ev.at, 'event');
      assert.ok(ev.step === null || byId.has(ev.step));
      assert.ok(ev.decision === null || snap.decisions.some((d) => d.id === ev.decision));
      if (ev.text !== null) assert.ok(c.graphemes(ev.text).length <= c.LIMITS.ownerNote);
      text('evidence', ev.evidence, 'event');
    }

    const { now, progress, open, ...run } = structuredClone(snap);
    for (const s of run.steps) for (const k of ['layer', 'ready', 'waiting', 'signalAt']) delete s[k];
    assert.deepEqual(c.toSnapshot(run, now), snap, 'derived fields');
  });
}

test('fixtures cover the promised situations', () => {
  const by = Object.fromEntries(runs);
  assert.deepEqual(files, ['run-done.json', 'run-gate.json', 'run-loop.json', 'run-parallel.json', 'runs.json']);
  const count = (list, status) => list.filter((x) => x.status === status).length;
  const p = by['run-parallel.json'];
  assert.deepEqual([count(p.steps, 'running'), count(p.agents, 'running'), p.open], [2, 3, 1]);
  const l = by['run-loop.json'];
  assert.ok(l.steps.some((s) => s.try === 2 && s.status === 'running') && count(l.steps, 'failed') === 1);
  assert.ok(l.steps.some((s) => s.signalAt && Date.parse(l.now) - Date.parse(s.signalAt) >= c.SILENT_MS));
  const g = by['run-gate.json'];
  assert.ok(g.steps.some((s) => s.gate && s.waiting && !s.ready) && g.decisions.at(-1).kind === 'gate');
  assert.equal(by['run-done.json'].status, 'done');
});

test('runs.json lists the same runs, newest first', () => {
  const list = load('runs.json');
  keys(list, 'now runs', 'runs.json');
  const want = runs.map(([, r]) => c.toListItem(r)).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  assert.deepEqual(list.runs, want);
});

test('SPEC.md stays within 250 lines; it or another doc names every error code', () => {
  const spec = readFileSync(at('../docs/SPEC.md'), 'utf8');
  const flows = ['FLOWS', 'EVIDENCE', 'PROJECT', 'ANTIGRAVITY'].map((name) => readFileSync(at(`../docs/${name}.md`), 'utf8')).join();
  assert.ok(spec.trimEnd().split('\n').length <= 250);
  for (const code of Object.keys(c.ERRORS)) assert.ok((spec + flows).includes(code), `${code} is not in the docs`);
});
