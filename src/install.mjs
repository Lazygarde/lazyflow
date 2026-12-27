// wf install / wf uninstall: merges our hooks into <project>/.claude/settings.local.json and copies the skill.
// Antigravity: the same for <project>/.agents/hooks.json, where all of ours sits under one key.
// Everything is checked before the first write. Contract: docs/SPEC.md section 9.
import {
  accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { APP, HOOK_FILE, HOOK_TIMEOUT_S, OLD_APP, SKILL_MARKS, WfError } from './contract.mjs';
import { readGuard } from './hook-client.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ANTIGRAVITY_TIMEOUT_S = 10; // it waits this long only when Node itself hangs: HOOK_DEADLINE_MS ends our own work
const EVENTS = [
  ['PreToolUse', '*'], ['PostToolUse', '*'], ['PostToolUseFailure', 'Agent'],
  ['SessionStart'], ['UserPromptSubmit'], ['SubagentStart'], ['SubagentStop'], ['Stop'],
];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isOurs = (hook) => Array.isArray(hook?.args) && typeof hook.args[0] === 'string' && hook.args[0].endsWith(`/${HOOK_FILE}`);
const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);
const toText = (value) => `${JSON.stringify(value, null, 2)}\n`;

const claudeSkill = () => readFileSync(join(ROOT, 'skill/SKILL.md'), 'utf8');

/** The entries we want: [{event, group}], one hook per group. */
function wantedEntries(withGuard) {
  const hook = (mode) => ({ type: 'command', command: 'node', args: [join(ROOT, HOOK_FILE), mode], timeout: HOOK_TIMEOUT_S });
  const list = EVENTS.map(([event, matcher]) => ({ event, group: { ...(matcher && { matcher }), hooks: [hook('event')] } }));
  if (withGuard) list.push({ event: 'PreToolUse', group: { matcher: 'Bash', hooks: [{ ...hook('guard'), onFailure: 'block' }] } });
  return list;
}

/** Our entries found in the settings, in the same form as wantedEntries. */
const ourEntries = (settings) => Object.entries(settings.hooks ?? {}).flatMap(([event, groups]) => (
  (Array.isArray(groups) ? groups : []).flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : [])
    .filter(isOurs).map((hook) => ({ event, group: { ...group, hooks: [hook] } })))));

function sameEntries(a, b) {
  const rest = [...b];
  return a.length === b.length && a.every((x) => {
    const i = rest.findIndex((y) => isDeepStrictEqual(x, y));
    return i >= 0 && rest.splice(i, 1).length === 1;
  });
}

/** Removes our hooks, and the containers that became empty by that. */
function withoutOurs(settings) {
  if (!ourEntries(settings).length) return settings;
  const hooks = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(isOurs)) return [group];
      const others = group.hooks.filter((h) => !isOurs(h));
      return others.length ? [{ ...group, hooks: others }] : [];
    });
    if (kept.length || !groups.length) hooks[event] = kept;
  }
  const { hooks: _, ...rest } = settings;
  return Object.keys(hooks).length ? { ...settings, hooks } : rest;
}

function withOurs(settings, wanted) {
  if (sameEntries(ourEntries(settings), wanted)) return settings;
  const clean = withoutOurs(settings);
  const hooks = { ...clean.hooks };
  for (const { event, group } of wanted) hooks[event] = [...(hooks[event] ?? []), group];
  return { ...clean, hooks };
}

function parseSettings(text, file) {
  if (text === null) return {};
  const bad = new WfError('E_SETTINGS', { file });
  let value;
  try { value = JSON.parse(text); } catch { throw bad; }
  if (!isObject(value) || (value.hooks !== undefined && !isObject(value.hooks))) throw bad;
  if (EVENTS.some(([event]) => value.hooks?.[event] !== undefined && !Array.isArray(value.hooks[event]))) throw bad;
  return value;
}

const othersHooks = ({ [APP]: _, [OLD_APP]: __, ...rest }) => rest;

/** What differs between the agents. `wanted(old, {guard, project, env})` returns the new settings, `without(old)` those without us. */
const AGENTS = {
  claude: {
    settings: '.claude/settings.local.json', skill: '.claude/skills/wf/SKILL.md', home: '.claude', open: 'open a new claude session in the project',
    parse: parseSettings, view: diffEntries, text: claudeSkill,
    wanted: (old, { guard }) => withOurs(old, wantedEntries(guard)), without: withoutOurs,
  },
  antigravity: {
    settings: '.agents/hooks.json', skill: '.agents/skills/wf/SKILL.md', home: '.gemini', open: 'open a new Antigravity conversation in the project',
    parse: parseHooks, view: diffHooks, text: () => claudeSkill() + readFileSync(join(ROOT, 'skill/antigravity.md'), 'utf8'),
    wanted: (old, options) => {
      const mine = antigravityHooks(options);
      return isDeepStrictEqual(old[APP], mine) && !(OLD_APP in old) ? old : { ...othersHooks(old), [APP]: mine };
    },
    without: (old) => (APP in old || OLD_APP in old ? othersHooks(old) : old),
  },
};

/** An app has no shell PATH, so node is named in full: the link on PATH, since the real path changes with every version. */
function nodePath(env) {
  const found = (env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, 'node')).find((file) => {
    try { accessSync(file, constants.X_OK); return true; } catch { return false; }
  });
  return found ?? process.execPath;
}

/** Antigravity lets a call through when its hook crashes. The guard therefore ends with a plain `echo` of a refusal. */
function antigravityHooks({ guard, project, env }) {
  const call = (mode) => ({
    type: 'command', timeout: ANTIGRAVITY_TIMEOUT_S,
    command: [nodePath(env), join(ROOT, HOOK_FILE), mode, 'antigravity', project].map(quote).join(' '),
  });
  const down = quote(JSON.stringify({ decision: 'deny', reason: new WfError('E_GUARD_DOWN', { pattern: '?' }).message }));
  const flat = [call('event')];
  const every = { matcher: '*', hooks: flat };
  const guards = guard ? [{ matcher: 'run_command', hooks: [{ ...call('guard'), command: `${call('guard').command} || echo ${down}` }] }] : [];
  return { SessionStart: flat, PreInvocation: flat, PreToolUse: [every, ...guards], PostToolUse: [every], Stop: flat };
}

function parseHooks(text, file) {
  if (text === null) return {};
  let value;
  try { value = JSON.parse(text); } catch { throw new WfError('E_SETTINGS', { file }); }
  if (!isObject(value)) throw new WfError('E_SETTINGS', { file });
  return value;
}
function diffHooks(before, after) {
  const lines = (hooks) => [OLD_APP, APP].flatMap((name) => Object.entries(hooks[name] ?? {})).map(([event, list]) => `${event}: ${JSON.stringify(list)}`);
  const [a, b] = [lines(before), lines(after)];
  return [...a.filter((x) => !b.includes(x)).map((x) => `- ${x}`), ...b.filter((x) => !a.includes(x)).map((x) => `+ ${x}`)];
}

/** Our files that git would offer to commit: they hold paths of this computer. */
function unignored(project, files) {
  return files.filter((file) => {
    try { execFileSync('git', ['check-ignore', '-q', file], { cwd: project, stdio: 'ignore' }); return false; } catch (err) { return err.status === 1; }
  });
}

const isOurSkill = (text) => text.split(/\r?\n/).some((line) => SKILL_MARKS.includes(line.trim()));

/** Changed lines of our own skill file, "+" or "-" (longest common subsequence). */
function diffLines(before, after) {
  const a = before.trimEnd().split('\n');
  const b = after.trimEnd().split('\n');
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const lines = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; }
    else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) lines.push(`- ${a[i++]}`);
    else lines.push(`+ ${b[j++]}`);
  }
  return lines;
}

/** One line per hook entry of ours: short, names the event, and never prints another setting. */
function diffEntries(before, after) {
  const line = ({ event, group }) => `${event} ${group.matcher ?? '(always)'}: ${JSON.stringify(group.hooks[0])}`;
  const a = ourEntries(before).map(line);
  const b = ourEntries(after).map(line);
  return [...a.filter((x) => !b.includes(x)).map((x) => `- ${x}`), ...b.filter((x) => !a.includes(x)).map((x) => `+ ${x}`)];
}

const realOrSame = (path) => { try { return realpathSync(path); } catch { return path; } };
/** Real path of a file that may not exist yet. */
function realTarget(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realTarget(parent), basename(path));
}

/** The agent and the absolute paths of the two files we may write. Refuses anything that ends up in the agent's own home folder. */
function locate(project, env, name, agent = 'claude') {
  if (!Object.hasOwn(AGENTS, agent)) throw new WfError('E_USAGE', { what: `${name} --agent ${agent}` });
  const kind = AGENTS[agent];
  const home = realOrSame(env.HOME || homedir());
  const refuse = (what) => { throw new WfError('E_USAGE', { what }); };
  if (!existsSync(project) || !statSync(project).isDirectory()) refuse(`${name} --project ${project} (not a folder)`);
  if (realpathSync(project) === home) refuse(`${name} in the home folder`);
  const root = realOrSame(join(home, kind.home)) + sep;
  const [settings, skill] = [kind.settings, kind.skill].map((path) => realTarget(join(project, path)));
  if ([settings, skill].some((file) => file.startsWith(root))) refuse(`${name} into ~/${kind.home}`);
  return { kind, settings, skill };
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, text, { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o644 });
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

function removeFile(file, emptyDirs) {
  rmSync(file, { force: true });
  let dir = dirname(file);
  for (let n = 0; n < emptyDirs; n++, dir = dirname(dir)) {
    try { rmdirSync(dir); } catch { return; } // not empty: keep it
  }
}

function ask(stdin, stdout) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: stdin });
    let answer = '';
    rl.once('line', (line) => { answer = line; rl.close(); });
    rl.once('close', () => resolve(/^y(es)?$/i.test(answer.trim())));
    stdout.write('Write? (y/N) ');
  });
}

/** Shows the changes, asks, then writes. A change is {file, name, before, after, view}; after null = delete. */
async function apply(changes, { yes, stdin, stdout }) {
  for (const { name, view } of changes) stdout.write(`${name}\n${view.map((line) => `${line}\n`).join('')}`);
  if (!yes && !(stdin.isTTY && await ask(stdin, stdout))) throw new WfError('E_CONFIRM');
  // The files may have changed while the question was open.
  if (changes.some(({ file, before }) => readText(file) !== before)) throw new WfError('E_CONFIRM');
  for (const { file, after, dirs } of changes) {
    if (after === null) removeFile(file, dirs);
    else writeAtomic(file, after);
  }
}

function settingsChange({ kind, settings: file }, before, old, next) {
  if (next === old) return [];
  const empty = Object.keys(next).length === 0;
  const view = kind.view(old, next);
  if (!view.length) view.push('(duplicate hook removed)');
  if (before !== null && before.trimEnd() !== toText(old).trimEnd()) view.push('(whole file: reformatted, 2 spaces)');
  return [{ file, name: kind.settings, before, after: empty ? null : toText(next), dirs: 1, view }];
}

function onPath(env) {
  return (env.PATH ?? '').split(delimiter).filter(Boolean).some((dir) => {
    try { accessSync(join(dir, 'wf'), constants.X_OK); return true; } catch { return false; }
  });
}

const quote = (path) => (/^[\w./@+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

export async function install({ project, agent, yes = false, stdin = process.stdin, stdout = process.stdout, env = process.env }) {
  const files = locate(project, env, 'wf install', agent);
  const { kind } = files;
  const guards = readGuard(project);
  const before = readText(files.settings);
  const old = kind.parse(before, files.settings);
  const skill = kind.text();
  const oldSkill = readText(files.skill);
  if (oldSkill !== null && !isOurSkill(oldSkill)) throw new WfError('E_SKILL', { file: files.skill });

  const changes = [];
  if (oldSkill !== skill) {
    const view = oldSkill === null ? [`+ (new file, ${skill.trimEnd().split('\n').length} lines)`] : diffLines(oldSkill, skill);
    changes.push({ file: files.skill, name: kind.skill, before: oldSkill, after: skill, view });
  }
  changes.push(...settingsChange(files, before, old, kind.wanted(old, { guard: guards.length > 0, project: realpathSync(project), env })));

  if (changes.length) {
    await apply(changes, { yes, stdin, stdout });
    stdout.write(`installed: ${kind.open}\n`);
  } else {
    stdout.write('already installed\n');
  }
  stdout.write(guards.length
    ? `guard: on, ${guards.length} regex\n`
    : 'guard: off. To turn it on: write .lazyflow.json {"guard": [{"match": "regex", "step": "step title"}]}, run wf install again\n');
  const shared = agent === 'antigravity' ? unignored(project, [kind.settings, kind.skill]) : [];
  if (shared.length) stdout.write(`files of this computer only, do not commit them: add ${shared.join(', ')} to .git/info/exclude\n`);
  if (!onPath(env)) stdout.write(`no wf command yet, run: ln -s ${quote(join(ROOT, 'bin/wf.mjs'))} ~/.local/bin/wf\n`);
  return 0;
}

export async function uninstall({ project, agent, yes = false, stdin = process.stdin, stdout = process.stdout, env = process.env }) {
  const files = locate(project, env, 'wf uninstall', agent);
  const { kind } = files;
  const before = readText(files.settings);
  const old = kind.parse(before, files.settings);
  const oldSkill = readText(files.skill);

  const changes = settingsChange(files, before, old, kind.without(old));
  if (oldSkill !== null && isOurSkill(oldSkill)) {
    changes.push({ file: files.skill, name: kind.skill, before: oldSkill, after: null, dirs: 3, view: ['- (file deleted)'] });
  }
  if (!changes.length) {
    stdout.write('not installed, nothing to remove\n');
    return 0;
  }
  await apply(changes, { yes, stdin, stdout });
  stdout.write('removed\n');
  return 0;
}
