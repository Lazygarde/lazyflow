import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as c from '../src/contract.mjs';
import * as w from '../web/app.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const load = (name) => JSON.parse(read(`fixtures/${name}.json`));
const [parallel, loop, gate, done, { runs }] = ['run-parallel', 'run-loop', 'run-gate', 'run-done', 'runs'].map(load);
const step = (run, id) => run.steps.find((s) => s.id === id);
const at = (run) => Date.parse(run.now);

test('default run: open decision, else active, else newest', () => {
  assert.equal(w.pickRun(runs), 'r7k2');
  assert.equal(w.pickRun(runs.filter((r) => r.id !== 'r7k2')), 'r5p1');
  assert.equal(w.pickRun([runs[3], runs[1]]), 'r3m9');
  assert.equal(w.pickRun([runs[3]]), 'r1x8');
  assert.equal(w.pickRun([]), null);
});

test('labels: waiting wins over ready, ready over the status', () => {
  assert.equal(w.stepLabel(step(parallel, 's3')), c.LABELS.waiting);
  assert.equal(w.stepLabel(step(parallel, 's2')), c.LABELS.step.running);
  assert.equal(w.stepLabel({ status: 'pending', ready: true, waiting: false }), c.LABELS.ready);
  assert.equal(w.stepState(step(gate, 's4')), 'waiting');
});

test('silence: only a running step that is not waiting, in an active run', () => {
  assert.equal(w.silentMinutes(loop, step(loop, 'cache'), at(loop)), 7);
  assert.equal(w.silentMinutes({ ...loop, status: 'cancelled' }, step(loop, 'cache'), at(loop)), null);
  assert.equal(w.silentMinutes(parallel, step(parallel, 's2'), at(parallel)), null);
  assert.equal(w.silentMinutes(parallel, step(parallel, 's3'), at(parallel) + 9e6), null);
  const signal = Date.parse(step(parallel, 's2').signalAt);
  assert.equal(w.silentMinutes(parallel, step(parallel, 's2'), signal + c.SILENT_MS - 1), null);
  assert.equal(w.silentMinutes(parallel, step(parallel, 's2'), signal + c.SILENT_MS), 5);
});

test('columns by layer and running cards of the current try', () => {
  assert.deepEqual(w.columns(parallel.steps).map((col) => col.map((s) => s.id)), [['s1'], ['s2', 's3', 's4'], ['s5'], ['s6'], ['s7']]);
  assert.deepEqual(w.liveCards(parallel, step(parallel, 's2')).map((a) => a.id), ['a1', 'a2']);
  assert.deepEqual(w.liveCards(loop, step(loop, 'cache')).map((a) => a.id), ['a3']);
  assert.deepEqual(w.liveCards(loop, step(loop, 'index')), []);
});

test('column width follows its loudest step', () => {
  const col = (...states) => w.columnClass(states.map((s) => ({ status: s, ready: s === 'ready', waiting: s === 'waiting' })));
  assert.deepEqual([col('done', 'skipped', 'pending'), col('done', 'ready'), col('ready', 'running'), col('waiting'), col('failed')],
    ['col', 'col next', 'col wide', 'col wide', 'col wide']);
});

test('a column is hidden when more than half of it is outside', () => {
  const cols = [0, 100, 200, 300].map((left) => ({ left, right: left + 80 }));
  const hidden = (left, right) => Object.values(w.hiddenColumns({ left, right }, cols));
  assert.deepEqual(hidden(0, 380), [0, 0]);
  assert.deepEqual(hidden(40, 340), [0, 0]); // exactly half
  assert.deepEqual(hidden(41, 339), [1, 1]);
  assert.deepEqual(hidden(0, 200), [0, 2]);
  assert.deepEqual(hidden(290, 380), [3, 0]);
});

test('a page without a run: a lost server never reads as "no run"', () => {
  const text = (state) => w.emptyText({ runs: [], run: null, sel: null, lost: false, error: null, ...state });
  assert.equal(text({}), 'No runs yet');
  assert.equal(text({ runs: null }), 'Loading');
  for (const state of [{}, { runs: null }, { sel: 'r7k2' }, { error: 'x' }]) assert.equal(text({ ...state, lost: true }), 'Connection lost');
  assert.equal(text({ error: 'x' }), null);
  assert.equal(text({ run: done, lost: true }), null);
});

test('times', () => {
  const m = 60000;
  assert.deepEqual([-5, 59999, m, 60 * m, 125 * m, 1440 * m, 1505 * m].map(w.duration),
    ['<1 min', '<1 min', '1 min', '1 h', '2 h 5 min', '1 d', '1 d 1 h']);
  assert.match(w.clock(loop.now, loop.now), /^\d\d:\d\d$/);
  assert.match(w.clock('2026-12-20T09:00:00.000Z', loop.now), /^20 Dec \d\d:\d\d$/);
});

test('open decisions are oldest first', () => {
  const d = (n, askedAt) => ({ id: `r7k2-d${n}`, status: 'open', askedAt });
  const run = { decisions: [d(10, '2026-01-01T00:00:01.000Z'), d(9, '2026-01-01T00:00:01.000Z'), d(11, '2026-01-01T00:00:00.000Z'), { ...d(1, '2025-01-01T00:00:00.000Z'), status: 'void' }] };
  assert.deepEqual(w.openDecisions(run).map((x) => x.id), ['r7k2-d11', 'r7k2-d9', 'r7k2-d10']);
});

test('history: tries newest first, a rejection reads as a rejection, every event type has a label', () => {
  assert.deepEqual(w.history(loop, 'cache').map((t) => [t.try, t.items.length]), [[2, 3], [1, 4]]);
  const answer = w.history(gate, 's4')[0].items.find((ev) => ev.type === 'answer');
  assert.equal(answer.text, 'Decline. Note: Thêm cách quay lại bản cũ đã');
  assert.equal(w.answerText(loop.decisions[0]), 'Tối đa 5 phút, riêng giá thì luôn lấy mới');
  assert.equal(w.answerText(gate.decisions[1]), null);
  assert.deepEqual(w.history(done, 'gone'), []);
  const runOnly = ['new', 'plan', 'finish', 'cancel'];
  for (const type of c.EVENT_TYPES) if (!runOnly.includes(type)) assert.ok(w.EVENT_LABELS[type], type);
});

test('feed: newest first, every event has a label and an icon, nothing said twice', () => {
  const rows = w.feed(gate);
  assert.deepEqual([rows.length, rows[0].seq, rows.at(-1).seq], [gate.events.length, 10, 1]);
  assert.deepEqual([rows[0].label, rows[0].title, rows[0].text], ['Asked for approval', 'Đưa bản sửa lên prod', null]);
  assert.equal(rows[1].text, 'Decline. Note: Thêm cách quay lại bản cũ đã');
  assert.deepEqual([rows.at(-1).label, rows.at(-1).step, rows.at(-1).text], ['Run created', null, null]);
  for (const type of c.EVENT_TYPES) {
    assert.ok(w.EVENT_LABELS[type] ?? w.RUN_EVENT_LABELS[type], type);
    assert.ok(w.EVENT_ICONS[type], type);
  }
  const gone = w.feed({ ...gate, steps: [] })[0];
  assert.deepEqual([gone.step, gone.title], [null, 's4']); // a removed step has a name but nothing to open
});

test('side list: the runs that wait for the owner come first, no empty group', () => {
  assert.deepEqual(w.groupRuns(runs).map((g) => [g.name, g.runs.map((r) => r.id)]),
    [['Waiting for you', ['r7k2', 'r5p1']], ['Running', ['r3m9']], ['Closed', ['r1x8']]]);
  assert.deepEqual(w.groupRuns([]), []);
  assert.deepEqual([w.projectName('/Users/me/code/shop/'), w.projectName(null)], ['shop', '']);
});

test('time spent ends when the run ends, not at a later change', () => {
  const run = { status: 'done', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T09:00:00Z', events: [{ type: 'finish', at: '2026-01-01T01:00:00Z' }] };
  assert.equal(w.spent(run, 0), 36e5);
  assert.equal(w.spent({ ...run, status: 'active', events: [] }, Date.parse('2026-01-01T02:00:00Z')), 72e5);
});

test('failed commands before a gate: the latest run of a command counts', () => {
  const file = (cmd, exit, source = 'run') => ({ cmd, exit, source });
  const failed = (...files) => w.failedCommands({ steps: [{ files }] });
  assert.deepEqual(failed(file('npm test', 1), file('npm test', 0)), []);
  assert.deepEqual(failed(file('npm test', 0), file('npm test', 1), file('lint', 0)), ['npm test']);
  assert.deepEqual(failed(file('kill', null)), ['kill']); // stopped by a signal
  assert.deepEqual(failed(file(null, null, 'file')), []);
});

test('evidence: only http and https become links, no text is lost', () => {
  const hrefs = (text) => {
    const parts = w.linkParts(text);
    assert.equal(parts.map((p) => p.text).join(''), text);
    return parts.filter((p) => p.href).map((p) => p.href);
  };
  assert.deepEqual(hrefs('https://github.com/me/cli/issues/31'), ['https://github.com/me/cli/issues/31']);
  assert.deepEqual(hrefs('PR (https://a.vn/x), log http://b.vn/y.'), ['https://a.vn/x', 'http://b.vn/y']);
  for (const text of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'docs/login.md:12', 'https://', '<script>']) assert.deepEqual(hrefs(text), [], text);
});

test('answer body follows the contract', () => {
  assert.deepEqual(w.answerBody(0, '  '), { option: 0, note: null });
  assert.deepEqual(w.answerBody(1, ' một\r\nhai '), { option: 1, note: 'một hai' });
  assert.deepEqual(w.answerBody(null, 'khác'), { option: null, note: 'khác' });
  assert.throws(() => w.answerBody(null, ' \n'), { code: 'E_EMPTY' });
  assert.throws(() => w.answerBody(0, 'x'.repeat(c.LIMITS.ownerNote + 1)), { code: 'E_LONG' });
  assert.equal(w.noteLength('👨‍👩‍👧 ế\n'), 3);
});

test('a timeout is a lost request, not a server error', () => {
  assert.equal(w.isServerError(new DOMException('The operation timed out', 'TimeoutError')), false);
  assert.equal(w.isServerError(new TypeError('Failed to fetch')), false);
  assert.equal(w.isServerError(new c.WfError('E_INTERNAL', { log: 'x' })), true);
});

test('tab title and cancel reason', () => {
  assert.equal(w.pageTitle(runs, parallel), '(2) Needs your decision');
  assert.equal(w.pageTitle([runs[3]], done), `${done.goal} · ${c.APP}`);
  assert.equal(w.pageTitle([], null), c.APP);
  assert.equal(w.cancelText(done), null);
  assert.equal(w.cancelText({ status: 'cancelled', events: [{ type: 'cancel', text: 'Đổi ý' }] }), 'Đổi ý');
});

test('a connector that skips a layer goes through a gap, not behind a step', () => {
  const box = (id, x, y) => ({ id, x, y, w: 100, h: 40 });
  const cols = [[box('a', 0, 0)], [box('b', 140, 0), box('c', 140, 60)], [box('d', 280, 60)]];
  assert.equal(w.edgePath(cols, 'a', 'b'), 'M100 20 C120 20 120 20 140 20');
  const y = Number(w.edgePath(cols, 'a', 'd').match(/ (\S+) H240/)[1]);
  assert.ok(cols[1].every((b) => y < b.y || y > b.y + b.h), `y ${y}`);
});

test('flow: the line under the goal and what changed between versions', () => {
  const text = (flow) => w.flowText({ kind: 'release', flow });
  assert.equal(text(null), null);
  assert.equal(text({ base: null, saved: null, why: 'một lần' }), null);
  assert.deepEqual(text({ base: 3, saved: null, why: null }), { name: 'Flow release v3', change: null });
  assert.deepEqual(text({ base: null, saved: 1, why: 'First version' }), { name: 'Flow release v1', change: 'v1: First version' });
  assert.deepEqual(text({ base: 3, saved: 4, why: 'Thêm kiểm' }), { name: 'Flow release v3 → v4', change: 'v4: Thêm kiểm' });
  const s = (id, title, over) => ({ id, title, deps: [], gate: false, accept: null, proof: [], ...over });
  assert.deepEqual(w.flowChanges(null, { steps: [s('a', 'A')] }), []);
  assert.deepEqual(w.flowChanges({ steps: [s('a', 'A'), s('b', 'B', { gate: true })] }, { steps: [s('a', 'A2', { accept: 'xanh' }), s('c', 'C')] }),
    ['Added: C', 'Dropped: B', 'Changed: A → A2', 'Done when (A2): xanh']);
});

test('page keeps the CSP and textContent rules', () => {
  const html = read('../web/index.html');
  assert.doesNotMatch(html, /\sstyle=|<style|\son\w+=|<script(?![^>]*\ssrc=)/i);
  assert.doesNotMatch(read('../web/app.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|cssText/);
  assert.doesNotMatch(read('../web/style.css'), /@import|url\(|text-overflow|line-clamp/);
});

test('staleText: only for a waiting gate whose last request went stale', () => {
  const s = { id: 'g', try: 1, gate: true, status: 'pending', waiting: false };
  const ev = (type, text = null) => ({ type, step: 'g', try: 1, text });
  const run = { events: [ev('gate'), ev('stale', 'The code changed: a.txt')] };
  assert.equal(w.staleText(run, s), 'The code changed: a.txt');
  assert.equal(w.staleText(run, { ...s, waiting: true }), null);
  assert.equal(w.staleText({ events: [...run.events, ev('gate')] }, s), null);
  assert.equal(w.staleText(run, { ...s, status: 'running' }), null);
});

test('projects: from runs and flows, same names told apart, with what waits', () => {
  const list = w.projectList([{ project: '/a/shop', open: 1 }, { project: '/a/shop', open: 1 }, { project: '/b/app', open: 0 }], [{ project: '/c/app' }]);
  assert.deepEqual(list, [{ path: '/b/app', name: 'b/app', open: 0 }, { path: '/c/app', name: 'c/app', open: 0 }, { path: '/a/shop', name: 'shop', open: 2 }]);
});

test('the address holds project, run or flow, and reads back the same', () => {
  for (const state of [
    { project: null, sel: 'r7k2', view: 'runs', flowId: null, book: null }, { project: '/a/b c', sel: null, view: 'flows', flowId: 'f1', book: null },
    { project: null, sel: null, view: 'flows', flowId: null, book: null }, { project: '/a', sel: null, view: 'runs', flowId: null, book: null },
    { project: null, sel: null, view: 'home', flowId: null, book: null }, { project: '/a', sel: null, view: 'home', flowId: null, book: null },
  ]) assert.deepEqual(w.readUrl(w.pageUrl(state)), state);
  assert.equal(w.pageUrl({ project: null, sel: 'r7k2', view: 'runs' }), '?run=r7k2');
  assert.equal(w.readUrl('').view, 'home');
  assert.equal(w.pageUrl({ project: null, sel: 'r7k2', view: 'home' }), '?'); // the last run stays chosen, not in the address
});

test('flow numbers in words; the slowest step only with enough runs', () => {
  const s = (id, workMs, over) => ({ id, n: 1, workMs, waitMs: null, redo: 0, refused: 0, skipped: 0, ...over });
  assert.equal(w.statText(s('a', 240000, { waitMs: 7200000, redo: 1, refused: 2, skipped: 1 }), 3), 'works 4 min · waits for you 2 h · done again in 1/3 runs · declined in 2/3 runs · skipped in 1/3 runs');
  assert.equal(w.statText(s('a', null), 3), null);
  assert.equal(w.statText(s('a', 1), 0), null);
  const steps = [s('a', 60000), s('b', 90000), s('c', null)];
  assert.equal(w.slowestStep({ used: 3, steps: [s('a', 1), s('b', 9)] }), null);
  assert.equal(w.slowestStep({ used: 3, steps }), 'b');
  assert.equal(w.slowestStep({ used: 2, steps }), null);
});

test('a refusal needs a reason, and reopening names the steps that run again', () => {
  const permit = { kind: 'gate' };
  assert.deepEqual([w.needsReason(permit, 1, ' '), w.needsReason(permit, 1, 'x'), w.needsReason(permit, 0, ''), w.needsReason({ kind: 'ask' }, 1, '')], [true, false, false, false]);
  assert.deepEqual(w.rerunBy(parallel, 's1').map((s) => s.id), parallel.steps.filter((s) => s.id !== 's1' && s.status !== 'pending').map((s) => s.id));
});

test('overview: one lane per run; waiting beats stuck, silence counts with and without a running step', () => {
  const quiet = { ...loop, steps: loop.steps.filter((s) => s.status !== 'failed') };
  const seen = at(quiet) - 6 * 60000; // before the silence of `cache` reaches the limit
  assert.deepEqual([w.laneOf(parallel, at(parallel)), w.laneOf(gate, at(gate) + 9e6), w.laneOf(loop, at(loop))], ['wait', 'wait', 'stuck']);
  assert.deepEqual([w.laneOf(quiet, seen), w.laneOf(quiet, at(quiet))], ['run', 'stuck']);
  const idle = { ...quiet, steps: quiet.steps.filter((s) => s.status !== 'running'), updatedAt: quiet.now };
  assert.deepEqual([w.idleMinutes(idle, at(idle) + c.SILENT_MS - 1), w.idleMinutes(idle, at(idle) + c.SILENT_MS)], [null, 5]);
  assert.equal(w.laneOf(idle, at(idle) + c.SILENT_MS), 'stuck');
  assert.equal(w.idleMinutes(gate, at(gate) + 9e6), null);
});

test('overview: done counts on the day it finished, a cancelled run has no lane', () => {
  const end = Date.parse(done.events.findLast((ev) => ev.type === 'finish').at);
  const day = 86400000;
  assert.equal(w.laneOf(done, end), 'done');
  assert.equal(w.laneOf({ ...done, updatedAt: new Date(end + day).toISOString() }, end + day), null); // its flow was saved the day after
  assert.equal(w.laneOf({ ...done, status: 'cancelled' }, end), null);
  const item = (id, status, time) => ({ id, status, updatedAt: new Date(time).toISOString() });
  assert.deepEqual(w.watchedRuns([item('a', 'active', end - 9 * day), item('b', 'done', end), item('c', 'done', end - day)], end).map((r) => r.id), ['a', 'b']);
});

test('overview: every run is in one lane at most, and a working run keeps its place', () => {
  const a = { ...parallel, id: 'ra00', decisions: [], createdAt: '2026-01-01T00:00:00Z' };
  const b = { ...a, id: 'rb00', createdAt: '2026-01-02T00:00:00Z' };
  const time = at(parallel);
  const order = (...list) => w.lanes(list, time).get('run').map((r) => r.id);
  assert.deepEqual(order(a, b), ['rb00', 'ra00']);
  assert.deepEqual(order({ ...a, updatedAt: '2027-01-01T00:00:00Z' }, b), ['rb00', 'ra00']);
  const all = [parallel, loop, gate, done, a, b];
  assert.equal([...w.lanes(all, time).values()].flat().length, all.filter((r) => w.laneOf(r, time)).length);
  assert.deepEqual([...w.lanes([], time).keys()], w.LANES.map((l) => l.id));
});

test('overview: a card names the steps at work, else the next ones', () => {
  assert.deepEqual(w.cardSteps(parallel).map((s) => s.id), ['s2', 's3', 's4'].filter((id) => ['running', 'waiting'].includes(w.stepState(step(parallel, id)))));
  assert.deepEqual(w.cardSteps(done), []);
  const next = { status: 'active', steps: [{ id: 'a', status: 'done' }, { id: 'b', status: 'pending', ready: true }, { id: 'c', status: 'pending' }] };
  assert.deepEqual(w.cardSteps(next).map((s) => s.id), ['b']);
});

test('the message for an idle agent: only for a stuck run or a step sent back', () => {
  assert.equal(w.nudgeText(parallel, at(parallel)), null);
  assert.equal(w.nudgeText(done, at(done)), null);
  const text = w.nudgeText(loop, at(loop));
  const failed = loop.steps.find((s) => s.status === 'failed');
  assert.ok(text.startsWith(`Go on with run ${loop.id}: `) && text.includes(`"${failed.title}" failed: ${failed.reason}`) && text.includes('quiet for 7 min'), text);
  assert.ok(text.includes(`wf status ${loop.id}`) && text.includes(`wf take ${loop.id}`) && !text.includes('\n'));
  assert.equal(w.nudgeText({ ...loop, status: 'cancelled' }, at(loop)), null);
  const [first] = done.steps;
  const back = { ...done, status: 'active', steps: done.steps.map((s) => (s === first ? { ...s, status: 'pending' } : s)), events: [...done.events, { ...done.events.at(-1), type: 'reopen', step: first.id, text: 'thiếu ảnh' }] };
  assert.ok(w.nudgeText(back, at(back)).includes(`I reopened "${first.title}": thiếu ảnh`));
  const idle = { ...done, status: 'active', steps: done.steps.map((s, i) => (i === done.steps.length - 1 ? { ...s, status: 'pending' } : s)) };
  assert.match(w.nudgeText(idle, Date.parse(idle.updatedAt) + 12 * 60000), /no step is running, quiet for 12 min/);
});

test('since the last visit: a short absence is the same visit, a long one starts a new one', () => {
  assert.deepEqual(w.visit(null, 1000), { since: null, left: 1000 });
  const first = w.visit({ since: null, left: 1000 }, 1000 + w.AWAY_MS - 1);
  assert.deepEqual(first, { since: null, left: 1000 + w.AWAY_MS - 1 });
  const back = w.visit(first, first.left + w.AWAY_MS);
  assert.equal(back.since, first.left);
  assert.equal(w.visit(back, back.left + 5000).since, first.left, 'a reload keeps the line');
});

test('what the owner missed: by the time of the event, nothing without a last visit', () => {
  const end = Date.parse(done.events.findLast((ev) => ev.type === 'finish').at);
  const later = { ...done, updatedAt: new Date(end + 9e6).toISOString() }; // its flow was saved later
  const failed = loop.steps.find((s) => s.status === 'failed');
  const all = [later, loop, parallel, gate];
  const old = w.missed(all, 0);
  assert.deepEqual([old.done.map((r) => r.id), old.failed.map((x) => x.step.id), old.asked], [[done.id], [failed.id], parallel.open + gate.open]);
  assert.deepEqual(w.missed([later], end).done, []);
  assert.deepEqual(w.missed([loop], Date.parse(failed.endedAt)).failed, []);
  assert.deepEqual(w.missed(all, null), { done: [], failed: [], asked: 0 });
  const yesterday = { id: 'a', status: 'done', updatedAt: '2026-01-01T10:00:00.000Z' };
  assert.equal(w.watchedRuns([yesterday], Date.parse('2026-01-03T10:00:00.000Z')).length, 0);
  assert.equal(w.watchedRuns([yesterday], Date.parse('2026-01-03T10:00:00.000Z'), Date.parse('2026-01-01T09:00:00.000Z')).length, 1);
});

test('overview feed: all runs, newest first, keys unique, filtered by kind', () => {
  const rows = w.mergedFeed([parallel, loop, gate, done]);
  assert.equal(rows.length, [parallel, loop, gate, done].reduce((n, r) => n + r.events.length, 0));
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.ok(rows.every((r, i) => i === 0 || Date.parse(rows[i - 1].at) >= Date.parse(r.at)));
  assert.ok(w.mergedFeed([gate], 'ask').every((r) => ['ask', 'gate', 'stale', 'answer', 'reopen'].includes(r.type)));
  assert.deepEqual([...new Set(w.mergedFeed([loop, gate], 'fail').map((r) => r.type))], ['fail']);
  for (const types of Object.values(w.FEED_KINDS)) for (const type of types ?? []) assert.ok(c.EVENT_TYPES.includes(type), type);
});
