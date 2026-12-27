import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { HOOK_FILE, HOOK_TIMEOUT_S } from '../src/contract.mjs';
import { install, uninstall } from '../src/install.mjs';

const root = realpathSync(new URL('..', import.meta.url).pathname);
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'wf-install-')));
after(() => rmSync(temp, { recursive: true, force: true }));
let n = 0;

function make(files = {}) {
  const home = join(temp, `h${n++}`);
  const project = join(home, 'shop');
  mkdirSync(project, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(project, path, '..'), { recursive: true });
    writeFileSync(join(project, path), typeof text === 'string' ? text : `${JSON.stringify(text, null, 2)}\n`);
  }
  const run = (fn) => async (over = {}) => {
    let out = '';
    const stdout = { write: (s) => { out += s; return true; } };
    assert.equal(await fn({ project, yes: true, stdin: Readable.from([]), stdout, env: { HOME: home, PATH: '/usr/bin' }, ...over }), 0);
    return out;
  };
  return {
    home, project, settings: join(project, SETTINGS), skill: join(project, SKILL), in: run(install), un: run(uninstall),
    read: () => JSON.parse(readFileSync(join(project, SETTINGS), 'utf8')),
  };
}
const SETTINGS = '.claude/settings.local.json';
const SKILL = '.claude/skills/wf/SKILL.md';
const code = (want) => (err) => { assert.equal(err.code, want, err.stack); return true; };
const hook = (mode, extra = {}) => ({ type: 'command', command: 'node', args: [join(root, HOOK_FILE), mode], timeout: HOOK_TIMEOUT_S, ...extra });
const guardEntry = { matcher: 'Bash', hooks: [hook('guard', { onFailure: 'block' })] };
const users = {
  permissions: { allow: ['Bash(ls)'] },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './mine.sh' }] }],
    Stop: [],
    Notification: [{ hooks: [{ type: 'command', command: 'say hi' }] }],
  },
  apiKey: 'top-secret',
};

test('fresh project: exact entries, no guard, skill copied', async () => {
  const p = make();
  const out = await p.in();
  const event = { hooks: [hook('event')] };
  assert.deepEqual(p.read(), { hooks: {
    PreToolUse: [{ matcher: '*', ...event }], PostToolUse: [{ matcher: '*', ...event }], PostToolUseFailure: [{ matcher: 'Agent', ...event }],
    SessionStart: [event], UserPromptSubmit: [event], SubagentStart: [event], SubagentStop: [event], Stop: [event],
  } });
  assert.ok(existsSync(hook('event').args[0]));
  assert.equal(readFileSync(p.skill, 'utf8'), readFileSync(join(root, 'skill/SKILL.md'), 'utf8'));
  assert.match(out, /guard: off.*\.lazyflow\.json.*wf install/);
  assert.match(out, /ln -s .*\/bin\/wf\.mjs ~\/\.local\/bin\/wf/);
  assert.ok(!existsSync(join(p.home, '.claude')) && !existsSync(join(p.home, '.local')));
  assert.deepEqual(readdirSync(join(p.project, '.claude')).sort(), ['settings.local.json', 'skills'], 'no temp file left');

  const before = readFileSync(p.settings, 'utf8');
  const again = await p.in({ yes: false });
  assert.match(again, /^already installed\n/);
  assert.match(again, /guard: off/);
  assert.equal(readFileSync(p.settings, 'utf8'), before);
  await p.un();
  assert.ok(!existsSync(join(p.project, '.claude')), 'nothing of ours is left');
  assert.match(await p.un({ yes: false }), /not installed/);
});

test('guard entry follows .lazyflow.json', async () => {
  const p = make({ '.lazyflow.json': { guard: ['deploy'] } });
  const file = join(p.project, '.lazyflow.json');
  assert.match(await p.in(), /guard: on, 1 regex/);
  assert.deepEqual(p.read().hooks.PreToolUse[1], guardEntry);
  assert.match(await p.in(), /^already installed/);

  writeFileSync(file, '{"guard": ["("]}');
  const kept = readFileSync(p.settings, 'utf8');
  await assert.rejects(p.in(), code('E_GUARD_CONFIG'));
  assert.equal(readFileSync(p.settings, 'utf8'), kept);

  for (const off of ['{"guard": []}', '{}', null]) {
    if (off === null) rmSync(file); else writeFileSync(file, off);
    assert.match(await p.in(), /guard: off/);
    assert.ok(!JSON.stringify(p.read()).includes('"guard"'));
    writeFileSync(file, '{"guard": ["deploy"]}');
    await p.in();
    assert.deepEqual(p.read().hooks.PreToolUse.filter((g) => g.matcher === 'Bash'), [guardEntry]);
  }
});

test('project with other hooks: kept, not shown, restored by uninstall', async () => {
  const p = make({ [SETTINGS]: users, '.claude/skills/other/SKILL.md': 'x\n' });
  chmodSync(p.settings, 0o600);
  const before = readFileSync(p.settings, 'utf8');
  const out = await p.in();
  assert.ok(!/top-secret|mine\.sh|say hi/.test(out), 'the diff shows only our lines');
  assert.match(out, /^\+ .*hook-client\.mjs/m);
  const now = p.read();
  assert.deepEqual(now.hooks.PreToolUse[0], users.hooks.PreToolUse[0]);
  assert.deepEqual(now.hooks.Notification, users.hooks.Notification);
  assert.equal(now.apiKey, users.apiKey);
  assert.equal(statSync(p.settings).mode & 0o777, 0o600);
  await p.un();
  const { hooks: { Stop: _, ...hooks } } = users;
  assert.deepEqual(p.read(), { ...users, hooks }, 'only the empty Stop list, which we had filled, is gone');
  assert.ok(before.includes('"Stop": []') && existsSync(join(p.project, '.claude/skills/other/SKILL.md')));
});

test('manual edits after install survive a second install and uninstall', async () => {
  const p = make();
  await p.in();
  const s = p.read();
  const mine = { type: 'command', command: './mine.sh' };
  s.hooks.PreToolUse[0].hooks.push(mine);
  s.hooks.Stop.push({ hooks: [mine] });
  s.model = 'opus';
  writeFileSync(p.settings, JSON.stringify(s));
  assert.match(await p.in(), /^already installed/);

  const broken = p.read();
  broken.hooks.PostToolUse[0].hooks[0].args[0] = '/old/place/src/hook-client.mjs';
  delete broken.hooks.SessionStart;
  writeFileSync(p.settings, JSON.stringify(broken));
  await p.in();
  const fixed = JSON.stringify(p.read());
  assert.ok(!fixed.includes('/old/place') && fixed.includes('SessionStart'));
  assert.equal(fixed.split('hook-client.mjs').length - 1, 8, 'no duplicate');

  await p.un();
  assert.deepEqual(p.read(), { hooks: { PreToolUse: [{ matcher: '*', hooks: [mine] }], Stop: [{ hooks: [mine] }] }, model: 'opus' });
});

test('broken or odd settings: E_SETTINGS and nothing written', async () => {
  for (const text of ['{"hooks": ', '[]', 'null', '', '{"hooks": []}', '{"hooks": {"Stop": {}}}']) {
    const p = make({ [SETTINGS]: text });
    await assert.rejects(p.in(), code('E_SETTINGS'), text);
    await assert.rejects(p.un(), code('E_SETTINGS'), text);
    assert.equal(readFileSync(p.settings, 'utf8'), text);
    assert.ok(!existsSync(p.skill));
  }
});

test('a foreign wf skill is never replaced or removed', async () => {
  const p = make({ [SKILL]: '# mine\n' });
  await assert.rejects(p.in(), code('E_SKILL'));
  assert.ok(!existsSync(p.settings));
  await p.un();
  assert.equal(readFileSync(p.skill, 'utf8'), '# mine\n');
  const old = make({ [SKILL]: '<!-- stepgate -->\ncũ\n' });
  assert.match(await old.in(), /^- cũ$/m);
});

test('confirmation', async () => {
  const p = make();
  const tty = (answer) => { const s = new PassThrough(); s.isTTY = true; s.end(answer); return s; };
  await assert.rejects(p.in({ yes: false }), code('E_CONFIRM'));
  for (const no of ['n\n', '\n', '']) await assert.rejects(p.in({ yes: false, stdin: tty(no) }), code('E_CONFIRM'));
  assert.ok(!existsSync(join(p.project, '.claude')));
  assert.match(await p.in({ yes: false, stdin: tty('y\n') }), /Write\? \(y\/N\)/);
  await assert.rejects(p.un({ yes: false }), code('E_CONFIRM'));
  assert.ok(existsSync(p.settings));
});

test('~/.claude is refused, also through links', async () => {
  const p = make();
  await assert.rejects(p.in({ project: p.home }), code('E_USAGE'));
  const link = join(p.home, 'link');
  symlinkSync(p.home, link);
  await assert.rejects(p.in({ project: link }), code('E_USAGE'));
  mkdirSync(join(p.home, '.claude'));
  symlinkSync(join(p.home, '.claude'), join(p.project, '.claude'));
  await assert.rejects(p.in(), code('E_USAGE'));
  await assert.rejects(p.in({ project: join(p.home, 'missing') }), code('E_USAGE'));
  assert.deepEqual(readdirSync(join(p.home, '.claude')), []);
});

test('wf on PATH: no ln line', async () => {
  const p = make();
  const bin = join(p.home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'wf'), '', { mode: 0o755 });
  assert.ok(!(await p.in({ env: { HOME: p.home, PATH: `/usr/bin:${bin}` } })).includes('ln -s'));
});

test('a project set up under the old name keeps its guard; the new file wins', async () => {
  const p = make({ '.stepgate.json': { guard: ['deploy'] } });
  assert.match(await p.in(), /guard: on, 1 regex/);
  assert.deepEqual(p.read().hooks.PreToolUse[1], guardEntry);
  writeFileSync(join(p.project, '.stepgate.json'), '{');
  await assert.rejects(p.in(), (err) => code('E_GUARD_CONFIG')(err) && err.message.includes('.stepgate.json is broken'));
  writeFileSync(join(p.project, '.lazyflow.json'), '{"guard": ["a", "b"]}');
  assert.match(await p.in(), /guard: on, 2 regex/);
});
