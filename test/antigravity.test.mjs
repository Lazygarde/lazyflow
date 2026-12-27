import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ENV, sessionOf } from '../src/contract.mjs';
import { fromAntigravity, toAntigravity } from '../src/antigravity.mjs';
import { install, uninstall } from '../src/install.mjs';

// Payloads as agy 1.6.4 sent them, shortened.
const MAIN = 'b829352f-b64f-4087-bd30-6bdac0b64495';
const SUB = '91893e59-d705-449f-a4c4-ce53d0f93f26';
const main = (hookEventName, more) => ({ conversationId: MAIN, rootConversationId: MAIN, cwd: '/w', workspacePaths: ['/w'], hookEventName, ...more });
const sub = (hookEventName, more) => ({ ...main(hookEventName, more), conversationId: SUB });
const run = (CommandLine) => ({ toolCall: { id: 'call_1', name: 'run_command', args: { CommandLine, WaitMsBeforeAsync: 5000 } } });
const agent = (args, more) => ({ toolCall: { id: 'call_2', name: 'invoke_subagent', args: { TypeName: 'self', ...args } }, ...more });

test('session and subagent: the root conversation is the session', () => {
  const own = fromAntigravity(main('PreToolUse', run('npm test')));
  assert.deepEqual([own.session_id, own.agent_id, own.cwd, own.tool_name, own.tool_use_id, own.tool_input.command], [MAIN, null, '/w', 'Bash', 'call_1', 'npm test']);
  const inner = fromAntigravity(sub('PostToolUse', run('ls')));
  assert.deepEqual([inner.session_id, inner.agent_id, inner.hook_event_name], [MAIN, SUB, 'PostToolUse']);
  assert.deepEqual([fromAntigravity(sub('SessionStart')).hook_event_name, fromAntigravity(sub('Stop')).hook_event_name], ['SubagentStart', 'SubagentStop']);
});

test('only the first model call of a turn is a prompt', () => {
  assert.equal(fromAntigravity(main('PreInvocation', { invocationNum: 0 })).hook_event_name, 'UserPromptSubmit');
  assert.equal(fromAntigravity(main('PreInvocation', { invocationNum: 1 })), null);
  assert.equal(fromAntigravity(sub('PreInvocation', { invocationNum: 0 })), null);
  assert.equal(fromAntigravity(main('PostInvocation')), null);
});

test('a new subagent is named by its role, else by the first line of its prompt', () => {
  const name = (args) => fromAntigravity(main('PreToolUse', agent(args))).tool_input.description;
  assert.equal(name({ Role: '[r7k2/s2.1] Sửa giỏ', Prompt: 'x' }), '[r7k2/s2.1] Sửa giỏ');
  assert.equal(name({ Role: 'Thợ', Prompt: 'Chạy wf brief r7k2/s2.1, báo bằng --as "Sửa giỏ"\nwf brief r1/a' }), '[r7k2/s2.1] Sửa giỏ');
  assert.equal(name({ Role: 'Thợ', Prompt: 'Chạy wf brief r7k2/s2' }), '[r7k2/s2] Thợ');
  assert.equal(name({ Role: 'Thợ', Prompt: 'Rà code' }), 'Thợ');
  const done = fromAntigravity(main('PostToolUse', agent({ Role: 'x' }, { result: `Created the following subagent:\n{\n  "conversationId":  "${SUB}"\n}` })));
  assert.deepEqual(done.tool_response, { status: 'async_launched', agentId: SUB });
  assert.equal(fromAntigravity(main('PostToolUse', agent({ Role: 'x' }, { result: '', error: 'no' }))).hook_event_name, 'PostToolUseFailure');
});

test('stop: pushed on only after a normal end with nothing in the background', () => {
  const stop = (more) => { const p = fromAntigravity(main('Stop', { terminationReason: 'NO_TOOL_CALL', continuationActive: false, fullyIdle: true, ...more })); return [p.stop_hook_active, p.background_tasks.length]; };
  assert.deepEqual([stop(), stop({ fullyIdle: false }), stop({ continuationActive: true }), stop({ terminationReason: 'USER_CANCELED' })], [[false, 0], [false, 1], [true, 0], [true, 0]]);
});

test('replies use only the keys Antigravity knows', () => {
  assert.deepEqual(toAntigravity(null), {});
  assert.deepEqual(toAntigravity({ decision: 'block', reason: 'chưa' }), { decision: 'continue', reason: 'chưa' });
  assert.deepEqual(toAntigravity({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'x' } }), { decision: 'deny', reason: 'x' });
  assert.deepEqual(toAntigravity({ hookSpecificOutput: { additionalContext: 'đọc .claude/skills/wf/SKILL.md' } }),
    { injectSteps: [{ systemMessage: { systemMessage: 'đọc .agents/skills/wf/SKILL.md' } }] });
});

test('the session of a wf call: Antigravity before Claude Code', () => {
  assert.equal(sessionOf({ [ENV.session]: 'c', [ENV.conversation]: 'a' }), 'a');
  assert.equal(sessionOf({ [ENV.session]: 'c' }), 'c');
  assert.equal(sessionOf({}), null);
});

const home = realpathSync(mkdtempSync(join(tmpdir(), 'wf-agy-')));
after(() => rmSync(home, { recursive: true, force: true }));
let n = 0;
function project(hooks) {
  const dir = join(home, `dự án ${n += 1}`);
  mkdirSync(join(dir, '.agents'), { recursive: true });
  writeFileSync(join(dir, '.lazyflow.json'), '{"guard":[{"match":"deploy","step":"deploy"}]}');
  const file = join(dir, '.agents/hooks.json');
  if (hooks) writeFileSync(file, JSON.stringify(hooks));
  const call = async (fn) => {
    let out = '';
    await fn({ project: dir, agent: 'antigravity', yes: true, stdin: Readable.from([]), stdout: { write: (s) => { out += s; return true; } }, env: { HOME: home, PATH: process.env.PATH } });
    return out;
  };
  return { dir, file, in: () => call(install), un: () => call(uninstall), read: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('install keeps other hooks, runs twice without a change, uninstall takes only ours', async () => {
  const other = { lint: { Stop: [{ command: './lint.sh' }] } };
  const p = project(other);
  execFileSync('git', ['init', '-q'], { cwd: p.dir });
  const said = await p.in();
  assert.match(said, /do not commit them: add \.agents\/hooks\.json, \.agents\/skills\/wf\/SKILL\.md/);
  assert.deepEqual([Object.keys(p.read()), p.read().lint], [['lint', 'lazyflow'], other.lint]);
  assert.match(readFileSync(join(p.dir, '.agents/skills/wf/SKILL.md'), 'utf8'), /## 7\. In Antigravity/);
  assert.ok(!existsSync(join(p.dir, '.claude')));
  assert.match(await p.in(), /^already installed/);
  await p.un();
  assert.deepEqual(p.read(), other);
  assert.ok(!existsSync(join(p.dir, '.agents/skills')));
});

test('hooks under the old name are replaced, and removed by uninstall', async () => {
  const lint = { Stop: [{ command: './lint.sh' }] };
  const p = project({ stepgate: { Stop: [{ command: 'old' }] }, lint });
  assert.match(await p.in(), /^- Stop: .*old/m);
  assert.deepEqual(Object.keys(p.read()), ['lint', 'lazyflow']);
  writeFileSync(p.file, JSON.stringify({ lint, stepgate: {} }));
  await p.un();
  assert.deepEqual(p.read(), { lint });
});

test('the installed guard refuses when the server, the payload or Node itself is gone', async () => {
  const p = project();
  await p.in();
  const [{ command }] = p.read().lazyflow.PreToolUse[1].hooks;
  const ask = (text, cmd = command) => JSON.parse(spawnSync('sh', ['-c', cmd], {
    cwd: join(p.dir, '.agents'), input: text, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', [ENV.port]: '1' },
  }).stdout);
  const payload = (line) => JSON.stringify(main('PreToolUse', { ...run(line), cwd: '/tmp' }));
  assert.deepEqual(ask(payload('ls')), {});
  assert.match(ask(payload('./deploy.sh')).reason, /^E_GUARD_DOWN/);
  assert.equal(ask('{').decision, 'deny');
  assert.equal(ask(payload('ls'), command.replace(/^\S+/, '/nope/node')).decision, 'deny');
});
