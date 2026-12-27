import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as c from '../src/contract.mjs';
import { handleHook } from '../src/hook-server.mjs';
import { runHook } from '../src/hook-client.mjs';

const NOW = '2026-12-26T09:00:00.000Z';
const ago = (ms) => new Date(Date.parse(NOW) - ms).toISOString();
const S = 'session-1';

const step = (id, over = {}) => ({
  id, title: `Bước ${id}`, deps: [], gate: false, status: 'running', try: 1, actor: 'main', note: null, evidence: null,
  reason: null, startedAt: ago(1000), endedAt: null, updatedAt: ago(1000), ...over,
});
const card = (id, over = {}) => ({
  id, step: 's1', try: 1, name: `Con ${id}`, kind: 'general-purpose', status: 'running', doing: null,
  toolUseId: `tu-${id}`, agentId: null, startedAt: ago(1000), updatedAt: ago(1000), endedAt: null, ...over,
});
const makeRun = (over = {}) => ({
  id: 'r7k2', goal: 'Sửa giỏ hàng', kind: 'bug', cwd: '/w/shop', session: S, rev: 1, seq: 5, status: 'active',
  steps: [step('s1')], decisions: [], agents: [], events: [], createdAt: ago(9000), updatedAt: ago(1000), ...over,
});
const decision = (n, over = {}) => ({
  id: `r7k2-d${n}`, step: 's1', try: 1, kind: 'ask', q: 'Gộp hay tách?', why: 'x',
  options: [{ label: 'Gộp', effect: 'a' }, { label: 'Tách', effect: 'b' }], rec: 0,
  answer: null, status: 'open', askedAt: ago(500), answeredAt: null, ...over,
});
const answered = (n, option, note = null) => decision(n, { status: 'answered', answer: { option, note }, answeredAt: ago(100) });

const call = (payload, runs = [makeRun()], { flows, mem = { held: {} }, delivered = [], mode = 'event', pattern = null, now = NOW } = {}) => handleHook({
  mode, pattern, mem, now, flows, payload: { session_id: S, cwd: '/w/shop', ...payload }, active: runs.map((run) => ({ run, delivered })),
});
const launch = (description, over = {}) => ({
  hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'tu-9', tool_input: { description, subagent_type: 'Explore' }, ...over,
});
const tool = (hook_event_name, over = {}) => ({ hook_event_name, tool_name: 'Read', tool_use_id: 'tu-x', tool_input: { file_path: '/w/shop/src/cart.ts' }, ...over });
const denied = (out, code) => {
  assert.deepEqual(out.commands, []);
  assert.equal(out.reply.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(out.reply.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(out.reply.hookSpecificOutput.permissionDecisionReason, new RegExp(`^${code} `));
  return out.reply.hookSpecificOutput.permissionDecisionReason;
};
const quiet = (out) => { assert.deepEqual(out.commands, []); assert.equal(out.reply, null); };

// Applies card commands the way the server does, enough to replay a sequence of events.
function replay(run, payloads) {
  let mem = { held: {} };
  for (const payload of payloads) {
    const out = call(payload, [run], { mem });
    mem = out.mem;
    for (const { cmd, args } of out.commands) {
      if (cmd !== 'agent') continue;
      if (args.action === 'start') {
        run.agents.push(card(`a${run.agents.length + 1}`, { name: args.name, kind: args.kind, toolUseId: args.toolUseId, updatedAt: NOW }));
        continue;
      }
      const a = run.agents.find((x) => x.id === args.card);
      if (a.status !== 'running') continue;
      if (args.action === 'link') a.agentId = args.agentId;
      else if (args.action === 'doing') a.doing = args.doing;
      else a.status = { done: 'done', fail: 'failed', lost: 'lost' }[args.action];
    }
  }
  return { run, mem };
}

test('Stop: a run with only closed steps still has to be finished', () => {
  const stop = { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] };
  const over = [makeRun({ steps: [step('s1', { status: 'done' }), step('s2', { status: 'skipped' })] })];
  assert.match(call(stop, over).reply.reason, /no steps left but not closed, run wf finish r7k2/);
  assert.equal(call({ ...stop, stop_hook_active: true }, over).reply, null);
  assert.equal(call(stop, [makeRun({ steps: [step('s1', { status: 'done' })], session: 'other' })]).reply, null);
});

test('SessionStart names the flows of the project', () => {
  const text = (flows) => call({ hook_event_name: 'SessionStart' }, [], { flows }).reply.hookSpecificOutput.additionalContext;
  assert.match(text(['bug v2', 'release v3']), /Flows of this project: bug v2, release v3\./);
  assert.doesNotMatch(text([]), /Flows of this project/);
});

test('PreToolUse Agent opens a card', () => {
  const out = call(launch('[r7k2/s1] Sửa gộp giỏ'));
  assert.equal(out.reply, null);
  assert.deepEqual(out.commands, [{ cmd: 'agent', args: { action: 'start', ref: 'r7k2/s1.1', name: 'Sửa gộp giỏ', kind: 'Explore', toolUseId: 'tu-9' } }]);
  const other = call(launch('[r7k2/s1.1] A', { session_id: 'other', tool_input: { description: '[r7k2/s1.1] A', subagent_type: null } }));
  assert.equal(other.commands[0].args.kind, 'general-purpose');
  const nested = call(launch('[r7k2/s1.1] Cháu', { agent_id: 'ag1' }));
  assert.equal(nested.commands[0].args.action, 'start', 'an Agent call inside a subagent also gets a card');
});

test('PreToolUse Agent denies with the right code', () => {
  assert.match(denied(call(launch('Tìm lỗi')), 'E_AGENT_REF'), /\[r7k2\/s1\.1\] Short name/);
  denied(call(launch('[abc] Tìm lỗi')), 'E_AGENT_REF');
  denied(call(launch('[r999/s1] Run khác')), 'E_AGENT_REF');
  const ready = makeRun({ steps: [step('s1', { status: 'done' }), step('s2', { status: 'pending', deps: ['s1'], try: 2 })] });
  assert.match(denied(call(launch('x'), [ready]), 'E_AGENT_REF'), /r7k2\/s2\.2/);
  assert.match(denied(call(launch('x'), [makeRun({ steps: [step('s1', { status: 'done' })] })]), 'E_AGENT_REF'), /r7k2\/<step>/);

  denied(call(launch('[r7k2/s9] A')), 'E_NO_STEP');
  assert.match(denied(call(launch('[r7k2/s1.1] A'), [makeRun({ steps: [step('s1', { try: 2 })] })]), 'E_OLD_TRY'), /r7k2\/s1\.2/);
  denied(call(launch('[r7k2/s1] A'), [makeRun({ steps: [step('s1', { status: 'pending' })] })]), 'E_STATE');
  denied(call(launch('[r7k2/s1]')), 'E_EMPTY');
  denied(call(launch(`[r7k2/s1] ${'a'.repeat(25)}`)), 'E_LONG');
  denied(call(launch('[r7k2/s1] Con a1'), [makeRun({ agents: [card('a1')] })]), 'E_AGENT_NAME');
  assert.equal(call(launch('[r7k2/s1] Con a1'), [makeRun({ agents: [card('a1', { status: 'done' })] })]).reply, null);
});

test('PreToolUse Agent without a session run: only a real ref is checked', () => {
  quiet(call(launch('Tìm lỗi', { session_id: 'other' })));
  quiet(call(launch('Tìm lỗi'), []));
  quiet(call(launch('[r999/s1] A', { session_id: 'other' })));
  denied(call(launch('[r7k2/s9] A', { session_id: 'other' })), 'E_NO_STEP');
});

test('two subagents, SubagentStart before and after PostToolUse, one stops early', () => {
  const sub = (name, agent_id, over = {}) => ({ hook_event_name: name, agent_id, agent_type: 'Explore', ...over });
  const back = (tool_use_id, agentId) => ({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id, tool_response: { status: 'async_launched', agentId } });
  const { run, mem } = replay(makeRun(), [
    launch('[r7k2/s1] A', { tool_use_id: 'tuA' }),
    launch('[r7k2/s1] B', { tool_use_id: 'tuB' }),
    launch('[r7k2/s1] C', { tool_use_id: 'tuC' }),
    // B: everything happens before its PostToolUse
    sub('SubagentStart', 'agB'),
    tool('PreToolUse', { agent_id: 'agB' }),
    tool('PostToolUse', { agent_id: 'agB' }),
    sub('SubagentStop', 'agB'),
    // A: normal order
    back('tuA', 'agA'),
    sub('SubagentStart', 'agA'),
    tool('PreToolUse', { agent_id: 'agA', tool_name: 'Bash', tool_input: { command: 'npm test' } }),
    // C: seen before its PostToolUse, still running
    tool('PreToolUse', { agent_id: 'agC', tool_name: 'Grep', tool_input: { pattern: 'mergeCart' } }),
    back('tuC', 'agC'),
    back('tuB', 'agB'),
  ]);
  assert.deepEqual(run.agents.map((a) => [a.name, a.agentId, a.status, a.doing]), [
    ['A', 'agA', 'running', 'Bash npm test'],
    ['B', 'agB', 'done', 'Read cart.ts'],
    ['C', 'agC', 'running', 'Grep mergeCart'],
  ]);
  assert.deepEqual(mem.held, {});
  replay(run, [sub('SubagentStop', 'agA')]);
  assert.equal(run.agents[0].status, 'done');
});

test('subagent tool calls: doing, throttling, closed card, unknown id', () => {
  const linked = (over = {}) => [makeRun({ agents: [card('a1', { agentId: 'ag1', doing: 'Read cart.ts', ...over })] })];
  quiet(call(tool('PreToolUse', { agent_id: 'ag1' }), linked()));
  const old = call(tool('PostToolUse', { agent_id: 'ag1' }), linked({ updatedAt: ago(c.SIGNAL_MS) }));
  assert.deepEqual(old.commands, [{ cmd: 'agent', args: { action: 'doing', run: 'r7k2', card: 'a1', doing: 'Read cart.ts' } }]);
  const long = call(tool('PreToolUse', { agent_id: 'ag1', tool_name: 'Bash', tool_input: { command: 'é'.repeat(200) } }), linked());
  assert.equal(c.graphemes(long.commands[0].args.doing).length, c.LIMITS.doing);
  const url = call(tool('PreToolUse', { agent_id: 'ag1', tool_name: 'WebFetch', tool_input: { url: 'https://a.dev/x?token=secret' } }), linked());
  assert.equal(url.commands[0].args.doing, 'WebFetch a.dev/x');

  const bash = (command) => call(tool('PreToolUse', { agent_id: 'ag1', tool_name: 'Bash', tool_input: { command } }), linked());
  for (const command of ['wf note r7k2/s1.1 "a; b && c"', "cd '/a b' && wf brief r7k2/s1 2>&1; wf agent r7k2/s1.1 done --as x", 'wf note r7k2/s1.1 "cut']) quiet(bash(command));
  assert.equal(bash('cd /tmp/x && wf agent r7k2/s1.1 doing "x" --as y; npm test | tail').commands[0].args.doing, 'Bash npm test | tail');

  const closed = call(tool('PreToolUse', { agent_id: 'ag1', tool_name: 'Edit' }), linked({ status: 'done' }));
  quiet(closed);
  assert.deepEqual(closed.mem.held, {}, 'a closed card is known, not held');

  const stale = step('s1', { updatedAt: ago(c.SIGNAL_MS) });
  const unknown = call(tool('PreToolUse', { agent_id: 'agX' }), [makeRun({ steps: [stale], agents: [card('a1')] })]);
  assert.deepEqual(unknown.commands, [{ cmd: 'touch', args: { run: 'r7k2', steps: ['s1'] } }]);
  assert.deepEqual(unknown.mem.held.agX, { stopped: false, doing: 'Read cart.ts', at: NOW });
  quiet(call(tool('PreToolUse', { agent_id: 'agX' }), [makeRun({ steps: [stale], agents: [card('a1', { agentId: 'ag1' })] })]));
  quiet(call(tool('PreToolUse', { agent_id: 'agX' }), [makeRun({ agents: [card('a1')] })]));
});

test('a secret in the command of a subagent is not shown', () => {
  const run = { id: 'r7k2', session: 's', steps: [], decisions: [], agents: [{ id: 'a1', step: 's1', try: 1, status: 'running', agentId: 'ag', doing: null, updatedAt: '2026-01-01T00:00:00.000Z' }] };
  const { commands } = handleHook({
    mode: 'event', active: [{ run, delivered: [] }], mem: null, now: '2026-01-01T00:00:01.000Z',
    payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', agent_id: 'ag', session_id: 's', tool_input: { command: 'API_KEY=hunter2 npm test' } },
  });
  assert.equal(commands[0].args.doing, 'Bash API_KEY=[secret hidden] npm test');
});

test('held entries expire and the input is never mutated', () => {
  const mem = Object.freeze({ held: Object.freeze({ old: { stopped: true, doing: null, at: ago(c.HELD_MS) }, fresh: { stopped: false, doing: 'x', at: ago(1) } }) });
  const out = call({ hook_event_name: 'SubagentStop', agent_id: 'fresh' }, [], { mem });
  assert.deepEqual(out.mem.held, { fresh: { stopped: true, doing: 'x', at: NOW } });
});

test('PostToolUse Agent: completed, other status, unknown card', () => {
  const post = (tool_response) => ({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'tu-a1', tool_response });
  const runs = [makeRun({ agents: [card('a1')] })];
  const actions = (p, r = runs, opt) => call(p, r, opt).commands.map(({ args }) => args.action);
  assert.deepEqual(actions(post({ status: 'completed', agentId: 'ag1' })), ['link', 'done']);
  assert.deepEqual(actions(post({ status: 'completed', agentId: null })), ['done']);
  assert.deepEqual(actions(post({ status: 'something', agentId: 'ag1' })), ['link']);
  assert.deepEqual(actions(post({ status: null, agentId: null })), []);
  assert.deepEqual(actions(post({ status: 'async_launched', agentId: 'ag1' }), [makeRun()]), []);
  assert.deepEqual(actions(post({ status: 'async_launched', agentId: 'ag1' }), [makeRun({ agents: [card('a1', { status: 'lost' })] })]), []);
});

test('PostToolUse of the main agent touches silent steps without a running card', () => {
  const old = { updatedAt: ago(c.SIGNAL_MS) };
  const run = makeRun({
    steps: [step('s1', old), step('s2', old), step('s3'), step('s4', { ...old, status: 'pending' }), step('s5', { ...old, try: 2 })],
    agents: [card('a1', { step: 's2' }), card('a2', { step: 's5', try: 1 })],
  });
  assert.deepEqual(call(tool('PostToolUse'), [run]).commands, [{ cmd: 'touch', args: { run: 'r7k2', steps: ['s1', 's5'] } }]);
  quiet(call(tool('PostToolUse', { session_id: 'other' }), [run]));
  quiet(call(tool('PreToolUse'), [run]));
});

test('PostToolUseFailure Agent fails the card', () => {
  const p = { hook_event_name: 'PostToolUseFailure', tool_name: 'Agent', tool_use_id: 'tu-a1' };
  assert.deepEqual(call(p, [makeRun({ agents: [card('a1')] })]).commands, [{ cmd: 'agent', args: { action: 'fail', run: 'r7k2', card: 'a1' } }]);
  quiet(call(p, [makeRun({ agents: [card('a1', { status: 'done' })] })]));
});

test('SubagentStart gives context only when a session run exists', () => {
  const p = { hook_event_name: 'SubagentStart', agent_id: 'ag1', agent_type: 'Explore' };
  const run = makeRun({ steps: [step('s1'), step('s2', { try: 3 }), step('s3', { status: 'done' })] });
  const out = call(p, [run]);
  assert.deepEqual(out.commands, []);
  assert.deepEqual(out.reply.hookSpecificOutput, { hookEventName: 'SubagentStart', additionalContext: 'See your task: wf brief <the ref at the top of the prompt>. Running: r7k2/s1.1, r7k2/s2.3.' });
  quiet(call({ ...p, session_id: 'other' }, [run]));
});

test('SessionStart: rules, own runs, answers once, resume', () => {
  const start = (over = {}) => ({ hook_event_name: 'SessionStart', source: 'startup', ...over });
  const text = (out) => out.reply.hookSpecificOutput.additionalContext.split('\n');
  const none = call(start(), []);
  assert.ok(text(none).length <= 3 && none.commands.length === 0);
  assert.match(text(none)[0], /wf brief.*worker.*no wf new, no wf take/);
  assert.match(text(none)[1], /wf guide.*wf new/);

  const run = makeRun({ decisions: [answered(1, 0, 'Giữ mã cũ'), answered(2, null, 'Hỏi Lan'), answered(3, 1), decision(4)], agents: [card('a1'), card('a2', { toolUseId: null })] });
  const own = call(start(), [run], { delivered: ['r7k2-d3'] });
  assert.deepEqual(text(own).slice(3), [
    'r7k2 active 0/1 rev 1: Sửa giỏ hàng',
    'r7k2-d1 the owner chose: Gộp, note: Giữ mã cũ (Gộp hay tách?)',
    'r7k2-d2 the owner answered: Hỏi Lan (Gộp hay tách?)',
  ]);
  assert.deepEqual(own.commands, [{ cmd: 'delivered', args: { run: 'r7k2', decisions: ['r7k2-d1', 'r7k2-d2'] } }]);

  const resumed = call(start({ source: 'resume' }), [run], { delivered: ['r7k2-d1', 'r7k2-d2', 'r7k2-d3'] });
  assert.deepEqual(resumed.commands, [{ cmd: 'agent', args: { action: 'lost', run: 'r7k2', card: 'a1' } }]);

  const other = call(start({ session_id: 'new', source: 'resume' }), [run, makeRun({ id: 'r111', cwd: '/w/x' })]);
  assert.equal(text(other).length, 4, 'same cwd only, no answers');
  assert.match(text(other)[2], /wf take <run>/);
  assert.match(text(other)[3], /^r7k2 active/);
  assert.deepEqual(other.commands, []);
});

test('Stop: when it blocks and when it does not', () => {
  const stop = (over = {}) => ({ hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], ...over });
  const blocks = (p, runs) => call(p, runs).reply?.decision === 'block';
  const pending = makeRun({ steps: [step('s1', { status: 'done' }), step('s2', { status: 'pending', deps: ['s1'] })] });
  assert.ok(blocks(stop()));
  assert.ok(blocks(stop({ background_tasks: null })));
  assert.ok(blocks(stop(), [pending]));
  assert.ok(!call(stop()).reply.reason.includes('\n'));
  assert.ok(!blocks(stop({ stop_hook_active: true })));
  assert.ok(!blocks(stop({ background_tasks: [{ id: 't1', type: 'shell' }] })));
  assert.ok(!blocks(stop({ session_id: 'other' })));
  assert.ok(!blocks(stop(), [makeRun({ decisions: [decision(1)] })]), 'waits for the owner');
  assert.ok(!blocks(stop(), [makeRun({ steps: [step('s1', { status: 'failed' })] })]));
  assert.ok(blocks(stop(), [makeRun({ id: 'r111', decisions: [decision(1)] }), makeRun()]), 'an open question of one run does not free another');
});

test('Stop: cards are lost only when background_tasks is an empty array', () => {
  const run = makeRun({ agents: [card('a1'), card('a2', { toolUseId: null }), card('a3', { status: 'done' })] });
  const lost = (background_tasks, stop_hook_active = false) => call({ hook_event_name: 'Stop', stop_hook_active, background_tasks }, [run]).commands.map(({ args }) => [args.action, args.card]);
  assert.deepEqual(lost([]), [['lost', 'a1']]);
  assert.deepEqual(lost([], true), [['lost', 'a1']]);
  assert.deepEqual(lost(null), []);
  assert.deepEqual(lost([{ id: 'x' }]), []);
});

test('guard in handleHook: only a running gated step of this session opens it', () => {
  const guard = (runs, over) => call({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'deploy prod' }, ...over }, runs, { mode: 'guard', pattern: 'deploy' });
  quiet(guard([makeRun({ steps: [step('s1', { gate: true })] })]));
  assert.match(denied(guard([makeRun()]), 'E_GUARD'), /\/deploy\/.*wf start .*its own command.*wf take <run>/);
  denied(guard([makeRun({ steps: [step('s1', { gate: true, status: 'pending' })] })]), 'E_GUARD');
  denied(guard([makeRun({ steps: [step('s1', { gate: true })] })], { session_id: 'other' }), 'E_GUARD');
  denied(guard([]), 'E_GUARD');
});

// ---- hook-client ----

test('UserPromptSubmit: one line to compare the workflow with reality, only for the owner session of a run', () => {
  const out = call({ hook_event_name: 'UserPromptSubmit' });
  assert.deepEqual(out.commands, []);
  const text = out.reply.hookSpecificOutput.additionalContext;
  assert.ok(text.startsWith('r7k2 ') && text.includes('wf retry') && text.includes('wf plan') && !text.includes('\n'));
  quiet(call({ hook_event_name: 'UserPromptSubmit', session_id: 'worker' }));
  quiet(call({ hook_event_name: 'UserPromptSubmit' }, []));
});

test('TaskStop closes the card of the stopped agent, then the main agent gives signals again', () => {
  const run = makeRun({ agents: [card('a1', { agentId: 'ag1', toolUseId: 'tu-1' })] });
  const stop = tool('PostToolUse', { tool_name: 'TaskStop', tool_input: { task_id: 'ag1' } });
  assert.deepEqual(call(stop, [run]).commands, [{ cmd: 'agent', args: { action: 'lost', run: run.id, card: 'a1' } }]);
  quiet(call(tool('PostToolUse', { tool_name: 'TaskStop', tool_input: { task_id: 'a-bash-task' } }), [run]));
});

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'wf-hook-')));
after(() => rmSync(temp, { recursive: true, force: true }));
let dirs = 0;
function project(config) {
  const dir = mkdtempSync(join(temp, `p${dirs++}-`));
  if (config !== undefined) writeFileSync(join(dir, '.lazyflow.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return dir;
}
async function stub(answer, run) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) }); answer(res); });
  });
  await new Promise((r) => { server.listen(0, c.HOST, r); });
  try { return await run(String(server.address().port), seen); } finally { server.closeAllConnections(); server.close(); }
}
const json = (value, status = 200) => (res) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
async function hook(mode, payload, env = {}) {
  let text = '';
  const stdin = payload instanceof Readable ? payload : Readable.from([Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))]);
  const code = await runHook({ mode, stdin, stdout: { write: (s, done) => { text += s; done?.(); return true; } }, env: { WF_PORT: '1', ...env } });
  assert.equal(code, 0);
  return text === '' ? null : JSON.parse(text);
}
const bash = (command, over = {}) => ({ session_id: S, cwd: '/nope', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command, description: 'x' }, ...over });
const reasonOf = (reply) => { assert.equal(reply.hookSpecificOutput.permissionDecision, 'deny'); return reply.hookSpecificOutput.permissionDecisionReason; };

test('client event mode: trimmed payload, headers, reply', () => stub(json({ ok: true, reply: { decision: 'block', reason: 'x' } }), async (WF_PORT, seen) => {
  const raw = {
    session_id: S, cwd: '/w', transcript_path: '/secret', hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 't1',
    tool_input: { description: 'đ'.repeat(400), prompt: 'private', subagent_type: 'Explore' },
    tool_response: { status: 'async_launched', agentId: 'ag1', prompt: 'private' },
  };
  assert.deepEqual(await hook('event', raw, { WF_PORT }), { decision: 'block', reason: 'x' });
  const [{ url, headers, body }] = seen;
  assert.equal(url, '/api/hook');
  assert.equal(headers['x-lazyflow'], '1');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers.host, `${c.HOST}:${WF_PORT}`);
  assert.deepEqual(body, {
    mode: 'event',
    pattern: null,
    payload: {
      session_id: S, cwd: '/w', hook_event_name: 'PostToolUse', source: null, tool_name: 'Agent', tool_use_id: 't1', agent_id: null,
      agent_type: null, stop_hook_active: null, background_tasks: null,
      tool_input: { description: 'đ'.repeat(300), subagent_type: 'Explore', command: null, file_path: null, pattern: null, url: null, query: null, task_id: null },
      tool_response: { status: 'async_launched', agentId: 'ag1' },
    },
  });
}));

test('client event mode: main tool calls end without HTTP, errors are silent', async () => {
  await stub(json({ ok: true, reply: { a: 1 } }), async (WF_PORT, seen) => {
    assert.equal(await hook('event', bash('ls'), { WF_PORT }), null);
    assert.equal(seen.length, 0);
    assert.deepEqual(await hook('event', bash('ls', { agent_id: 'ag1' }), { WF_PORT }), { a: 1 });
  });
  assert.equal(await hook('event', { hook_event_name: 'Stop' }), null, 'server down');
  const offline = (await hook('event', { hook_event_name: 'SessionStart' })).hookSpecificOutput;
  assert.equal(offline.hookEventName, 'SessionStart');
  assert.match(offline.additionalContext, /wf brief[\s\S]*wf guide[\s\S]*wf new[\s\S]*wf status/, 'server down: the rules still come');
  assert.equal(offline.additionalContext.split('\n').length, 3);
  assert.equal(await hook('event', '{broken'), null);
  assert.equal(await hook('event', 'null'), null);
  await stub(json({ ok: false }, 500), async (WF_PORT) => assert.equal(await hook('event', { hook_event_name: 'Stop' }, { WF_PORT }), null));
});

test('client guard: when nothing is printed', async () => {
  const guarded = project({ guard: ['deploy'] });
  assert.equal(await hook('guard', bash('deploy'), { CLAUDE_PROJECT_DIR: project() }), null, 'no file');
  assert.equal(await hook('guard', bash('deploy'), { CLAUDE_PROJECT_DIR: project({ other: 1 }) }), null, 'no guard key');
  assert.equal(await hook('guard', bash('ls'), { CLAUDE_PROJECT_DIR: guarded }), null, 'no match');
  assert.equal(await hook('guard', bash('wf start r7k2/s4 --note "deploy"'), { CLAUDE_PROJECT_DIR: guarded }), null, 'wf only');
  for (const cmd of ['wf run r7k2/s1 -- ./deploy.sh', 'wf  run r7k2/s1 -- ./deploy.sh', 'wf "run" r7k2/s1 -- ./deploy.sh']) {
    assert.match(JSON.stringify(await hook('guard', bash(cmd), { CLAUDE_PROJECT_DIR: guarded })), /E_GUARD_DOWN/, cmd);
  }
  await stub(json({ ok: true, reply: null }), async (WF_PORT, seen) => {
    assert.equal(await hook('guard', bash('DEPLOY prod', { cwd: guarded }), { WF_PORT }), null, 'allowed; dir from cwd');
    assert.deepEqual([seen[0].body.mode, seen[0].body.pattern], ['guard', 'deploy']);
  });
});

test('guard with a step: only the gate the owner approved for it opens the command', () => {
  const guard = (steps, gateName) => handleHook({ mode: 'guard', pattern: 'gh', step: gateName, active: [{ run: makeRun({ steps }), delivered: [] }], mem: null, now: NOW, payload: { session_id: S } });
  const build = step('s5', { gate: true, title: 'Build release APK' });
  const ship = (over) => step('s7', { gate: true, title: 'Tag và phát hành', ...over });
  assert.match(denied(guard([build, ship({ status: 'pending' })], 'phát hành'), 'E_GUARD_STEP'), /\/phát hành\//);
  quiet(guard([build, ship()], 'PHÁT HÀNH'));
  quiet(guard([ship()], 'phát hành'.normalize('NFD')));
  denied(guard([ship({ gate: false })], 'phát hành'), 'E_GUARD_STEP');
  quiet(guard([build], null));
});

test('client guard: a line continuation does not hide a command', async () => {
  const env = { CLAUDE_PROJECT_DIR: project({ guard: ['git\\s+-C \\S+ push'] }), WF_PORT: '1' };
  for (const command of ['git -C . push', 'git \\\n -C . push', 'git -C . pu\\\nsh']) {
    assert.match(JSON.stringify(await hook('guard', bash(command), env)), /E_GUARD_DOWN/, command);
  }
  assert.equal(await hook('guard', bash('git \\\n status'), env), null);
});

test('client guard: every matching rule is asked, one closed rule is enough to deny', async () => {
  const dir = project({ guard: ['push', { match: 'push.*v\\d', step: 'phát hành' }] });
  const reply = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'E_GUARD_STEP x' } };
  const seen = [];
  const answer = (req, res) => {
    let text = '';
    req.on('data', (d) => { text += d; }).on('end', () => {
      const body = JSON.parse(text);
      seen.push([body.pattern, body.step]);
      res.end(JSON.stringify({ ok: true, reply: body.step ? reply : null }));
    });
  };
  const server = createServer(answer).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const env = { CLAUDE_PROJECT_DIR: dir, WF_PORT: String(server.address().port) };
  assert.deepEqual(await hook('guard', bash('git push origin v1'), env), reply);
  assert.equal(await hook('guard', bash('git push'), env), null);
  server.close();
  assert.deepEqual(seen, [['push', null], ['push.*v\\d', 'phát hành'], ['push', null]]);
});

test('client guard: denies, and fails closed', async () => {
  const env = { CLAUDE_PROJECT_DIR: project({ guard: ['npm publish', 'deploy.*prod'] }) };
  const reply = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'E_GUARD x' } };
  await stub(json({ ok: true, reply }), async (WF_PORT) => assert.deepEqual(await hook('guard', bash('deploy prod'), { ...env, WF_PORT }), reply));
  const down = /^E_GUARD_DOWN .*\/deploy\.\*prod\//;
  assert.match(reasonOf(await hook('guard', bash('deploy prod'), env)), down);
  assert.match(reasonOf(await hook('guard', bash(`echo ${'a'.repeat(400)}; deploy prod`), env)), down, 'match after character 300');
  assert.match(reasonOf(await hook('guard', bash('wf status; deploy prod'), env)), down);
  for (const answer of [json({ ok: false }, 500), json({ ok: true }), json([]), (res) => res.end('<html>'), (res) => res.destroy()]) {
    await stub(answer, async (WF_PORT) => assert.match(reasonOf(await hook('guard', bash('deploy prod'), { ...env, WF_PORT })), down));
  }
  assert.match(reasonOf(await hook('guard', '{broken', env)), /^E_JSON /);
  assert.match(reasonOf(await hook('guard', '{broken')), /^E_JSON /);
});

test('client guard: broken config denies every command except wf', async () => {
  for (const config of ['{broken', '[]', 'null', { guard: 'deploy' }, { guard: [1] }, { guard: ['ok', '('] }, { guard: [{ match: 'a', step: '(' }] }, { guard: [{ match: 'a', stp: 'b' }] }, { guard: [{ step: 'b' }] }, { guard: [{ match: 'a', step: '' }] }, { guard: [null] }]) {
    const env = { CLAUDE_PROJECT_DIR: project(config) };
    assert.match(reasonOf(await hook('guard', bash('ls'), env)), /^E_GUARD_CONFIG /, JSON.stringify(config));
    assert.equal(await hook('guard', bash('wf status'), env), null);
  }
});

test('client deadline: silent server or open stdin', async () => {
  const env = { CLAUDE_PROJECT_DIR: project({ guard: ['deploy'] }) };
  const t0 = performance.now();
  await stub(() => {}, async (WF_PORT) => {
    const [guard, event, stdin] = await Promise.all([
      hook('guard', bash('deploy'), { ...env, WF_PORT }),
      hook('event', { hook_event_name: 'Stop' }, { ...env, WF_PORT }),
      hook('guard', new Readable({ read() {} }), { ...env, WF_PORT }),
    ]);
    assert.match(reasonOf(guard), /^E_GUARD_DOWN /);
    assert.equal(event, null);
    assert.match(reasonOf(stdin), /^E_JSON /);
  });
  assert.ok(performance.now() - t0 < c.HOOK_TIMEOUT_S * 1000);
});

test('client as a process, through a symlink', async () => {
  const link = join(temp, 'linked');
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link);
  const dir = project({ guard: ['deploy'] });
  const child = spawn(process.execPath, [join(link, c.HOOK_FILE), 'guard'], { env: { ...process.env, CLAUDE_PROJECT_DIR: dir, WF_PORT: '1' } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stdin.write(JSON.stringify(bash('deploy prod')));
  child.stdin.end();
  assert.equal(await new Promise((r) => { child.on('close', r); }), 0);
  assert.match(reasonOf(JSON.parse(out)), /^E_GUARD_DOWN /);
});

test('a step the owner reopened is named with the reason, at start, at a prompt and before stopping', () => {
  const run = makeRun({
    steps: [step('s1', { status: 'pending', try: 2, startedAt: null })],
    events: [{ type: 'done', step: 's1', try: 1 }, { type: 'reopen', step: 's1', try: 2, text: 'sót nút Lưu' }],
  });
  const line = 'The owner reopened r7k2/s1.2: sót nút Lưu';
  for (const name of ['SessionStart', 'UserPromptSubmit']) {
    assert.ok(call({ hook_event_name: name }, [run]).reply.hookSpecificOutput.additionalContext.split('\n').includes(line), name);
  }
  assert.ok(call({ hook_event_name: 'Stop' }, [run]).reply.reason.endsWith(line));
  assert.ok(!call({ hook_event_name: 'UserPromptSubmit' }).reply.hookSpecificOutput.additionalContext.includes('The owner reopened'));
});
