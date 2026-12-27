// wf install / wf uninstall: merges our hooks into <project>/.claude/settings.local.json and copies the skill.
// Everything is checked before the first write. Contract: docs/SPEC.md section 9.
import {
  accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { HOOK_FILE, HOOK_TIMEOUT_S, SKILL_MARK, WfError } from './contract.mjs';
import { readGuard } from './hook-client.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SETTINGS = '.claude/settings.local.json';
const SKILL = '.claude/skills/wf/SKILL.md';
const EVENTS = [
  ['PreToolUse', '*'], ['PostToolUse', '*'], ['PostToolUseFailure', 'Agent'],
  ['SessionStart'], ['UserPromptSubmit'], ['SubagentStart'], ['SubagentStop'], ['Stop'],
];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isOurs = (hook) => Array.isArray(hook?.args) && typeof hook.args[0] === 'string' && hook.args[0].endsWith(`/${HOOK_FILE}`);
const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);
const toText = (value) => `${JSON.stringify(value, null, 2)}\n`;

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

const isOurSkill = (text) => text.split(/\r?\n/).some((line) => line.trim() === SKILL_MARK);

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
  const line = ({ event, group }) => `${event} ${group.matcher ?? '(mọi lúc)'}: ${JSON.stringify(group.hooks[0])}`;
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

/** Absolute paths of the two files we may write. Refuses anything that ends up in ~/.claude. */
function locate(project, env, name) {
  const home = realOrSame(env.HOME || homedir());
  const refuse = (what) => { throw new WfError('E_USAGE', { what }); };
  if (!existsSync(project) || !statSync(project).isDirectory()) refuse(`${name} --project ${project} (không phải thư mục)`);
  if (realpathSync(project) === home) refuse(`${name} ở thư mục home`);
  const root = realOrSame(join(home, '.claude')) + sep;
  const [settings, skill] = [SETTINGS, SKILL].map((path) => realTarget(join(project, path)));
  if ([settings, skill].some((file) => file.startsWith(root))) refuse(`${name} vào ~/.claude`);
  return { settings, skill };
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
    stdout.write('Ghi? (y/N) ');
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

function settingsChange(file, before, old, next) {
  if (next === old) return [];
  const empty = Object.keys(next).length === 0;
  const view = diffEntries(old, next);
  if (!view.length) view.push('(bỏ hook trùng)');
  if (before !== null && before.trimEnd() !== toText(old).trimEnd()) view.push('(cả file: định dạng lại, thụt 2 cách)');
  return [{ file, name: SETTINGS, before, after: empty ? null : toText(next), dirs: 1, view }];
}

function onPath(env) {
  return (env.PATH ?? '').split(delimiter).filter(Boolean).some((dir) => {
    try { accessSync(join(dir, 'wf'), constants.X_OK); return true; } catch { return false; }
  });
}

const quote = (path) => (/^[\w./@+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

export async function install({ project, yes = false, stdin = process.stdin, stdout = process.stdout, env = process.env }) {
  const files = locate(project, env, 'wf install');
  const guards = readGuard(project);
  const before = readText(files.settings);
  const old = parseSettings(before, files.settings);
  const skill = readFileSync(join(ROOT, 'skill/SKILL.md'), 'utf8');
  const oldSkill = readText(files.skill);
  if (oldSkill !== null && !isOurSkill(oldSkill)) throw new WfError('E_SKILL', { file: files.skill });

  const changes = [];
  if (oldSkill !== skill) {
    const view = oldSkill === null ? [`+ (file mới, ${skill.trimEnd().split('\n').length} dòng)`] : diffLines(oldSkill, skill);
    changes.push({ file: files.skill, name: SKILL, before: oldSkill, after: skill, view });
  }
  changes.push(...settingsChange(files.settings, before, old, withOurs(old, wantedEntries(guards.length > 0))));

  if (changes.length) {
    await apply(changes, { yes, stdin, stdout });
    stdout.write('đã cài: mở phiên claude mới trong project\n');
  } else {
    stdout.write('đã cài rồi\n');
  }
  stdout.write(guards.length
    ? `guard: bật, ${guards.length} regex\n`
    : 'guard: tắt. Bật: viết .stepgate.json {"guard": [{"match": "regex", "step": "tên bước"}]}, chạy lại wf install\n');
  if (!onPath(env)) stdout.write(`chưa có lệnh wf, chạy: ln -s ${quote(join(ROOT, 'bin/wf.mjs'))} ~/.local/bin/wf\n`);
  return 0;
}

export async function uninstall({ project, yes = false, stdin = process.stdin, stdout = process.stdout, env = process.env }) {
  const files = locate(project, env, 'wf uninstall');
  const before = readText(files.settings);
  const old = parseSettings(before, files.settings);
  const oldSkill = readText(files.skill);

  const changes = settingsChange(files.settings, before, old, withoutOurs(old));
  if (oldSkill !== null && isOurSkill(oldSkill)) {
    changes.push({ file: files.skill, name: SKILL, before: oldSkill, after: null, dirs: 3, view: ['- (xoá file)'] });
  }
  if (!changes.length) {
    stdout.write('chưa cài, không có gì để gỡ\n');
    return 0;
  }
  await apply(changes, { yes, stdin, stdout });
  stdout.write('đã gỡ\n');
  return 0;
}
