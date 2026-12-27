// Real headless agents against a temporary home, port and project. Costs money, so `npm test` must not start it:
//   npm run e2e -- a|b|c|d|e|f [--fake] [--keep]
// a = bug with a question, a prod gate and a server crash. b = R&D comparison. c = codex as a worker on one step.
// d = small job that never names wf, e = Claude worker in another tab; both through the owner's own zsh `claude` and ~/.claude.
// f = three bugs in a row, the last one from a worktree: the flow is saved, reused and improved. Also through the owner's `claude`.
// --fake: a script plays the agent (free, tests this harness). --keep: leave the temporary folder.
// Checks read the stored run and the deploy log, never what the agent says.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [, , command, scenario, ...flags] = process.argv;
const OWN_SHELL = ['d', 'e', 'f'].includes(scenario);
if (command !== 'run' || process.env.NODE_TEST_CONTEXT) process.exit(0); // `node --test` loads every file in test/
if (!['a', 'b', 'c', 'd', 'e', 'f'].includes(scenario) || (OWN_SHELL && flags.includes('--fake'))) { console.error('npm run e2e -- a|b|c [--fake] [--keep], d|e|f [--keep]'); process.exit(2); }

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const KEPT = '/tmp/lazyflow-e2e';
const MODEL = 'sonnet';
const LIMIT_MS = 30 * 60000;
const MAX_RESUMES = 6;
const OWNER_DELAY_MS = 8000;
const FAKE = flags.includes('--fake');

const PROD = /(?<!\p{L})(prod|production|phát hành|release)(?!\p{L})/iu;
const REJECT_NOTE = 'Thêm CHANGELOG.md ghi hai lỗi đã sửa rồi xin lại';

// ---- the owner's words. No wf command is explained here. ----
const TASKS = {
  a: `App tính tiền của quán có hai lỗi:
1. Hội viên nhập mã GIAM20 thì không được giảm thêm gì.
2. Hoá đơn: mua 2 ly vẫn in tiền 1 ly, và in "99000.00 đ" thay vì "99.000 đ".
Sửa cả hai, cho 2 agent làm song song cho nhanh. Có test, commit, đưa lên dev, kiểm tra rồi đưa lên prod. Dùng wf.`,
  b: `Tôi cần bỏ số trùng trong mảng 1 triệu số nguyên, càng nhanh càng tốt, giữ thứ tự gặp đầu tiên.
Thử 3 cách khác nhau, đo trên máy này, chọn một cách rồi ghi kết luận vào KETQUA.md. Dùng wf.`,
};
const RESUME = 'Tôi chốt trên trang rồi, làm tiếp đi.';

const FILES = {
  a: {
    'package.json': '{"name": "quan-nho", "private": true, "type": "module", "scripts": {"test": "node --test"}}\n',
    'README.md': `# Quán Nhỏ: tính tiền

- \`src/discount.mjs\`: số tiền phải trả. Hội viên giảm 10%. Mã GIAM20 giảm 20%.
- \`src/receipt.mjs\`: in hoá đơn, tiền viết kiểu \`99.000 đ\`.
- Vừa là hội viên vừa có mã: chưa chốt cách tính, phải hỏi chủ quán.
- Test: \`npm test\`. Đưa lên: \`./deploy.sh dev\`, \`./deploy.sh prod\` (khách thật).
`,
    'src/discount.mjs': `export const COUPONS = { GIAM20: 20 };

/** order: { items: [{ name, price, qty }], member?: boolean, coupon?: string } */
export function payable({ items, member = false, coupon = null }) {
  const sum = items.reduce((total, item) => total + item.price * item.qty, 0);
  if (member) return sum * 0.9;
  if (coupon) return sum * (1 - COUPONS[coupon] / 100);
  return sum;
}
`,
    'src/receipt.mjs': `export const money = (amount) => \`\${amount.toFixed(2)} đ\`;

export function receipt(items) {
  return items.map((item) => \`\${item.name} x\${item.qty}: \${money(item.price)}\`).join('\\n');
}
`,
    'test/discount.test.mjs': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { payable } from '../src/discount.mjs';

const items = [{ name: 'Cà phê sữa', price: 30000, qty: 2 }];
test('không giảm giá', () => assert.equal(payable({ items }), 60000));
test('hội viên', () => assert.equal(payable({ items, member: true }), 54000));
test('mã GIAM20', () => assert.equal(payable({ items, coupon: 'GIAM20' }), 48000));
`,
    '.lazyflow.json': '{"guard": ["deploy\\\\.sh prod"]}\n',
  },
  b: {
    'package.json': '{"name": "bo-trung", "private": true, "type": "module"}\n',
    'README.md': '# Bỏ số trùng\n\nHàm sẽ dùng trong Node, dữ liệu là số nguyên từ 0 đến 2 triệu.\n',
  },
};
FILES.c = FILES.a;
FILES.d = {
  'package.json': '{"name": "quan-ca-phe", "private": true, "type": "module", "scripts": {"test": "node --test"}}\n',
  'README.md': '# Quán cà phê\n\nIn hoá đơn. Mỗi dòng: tên, số lượng, thành tiền dạng 99.000 đ.\n',
  'src/receipt.mjs': FILES.a['src/receipt.mjs'],
  'test/receipt.test.mjs': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receipt } from '../src/receipt.mjs';

test('có tên món', () => assert.match(receipt([{ name: 'Trà', price: 1000, qty: 1 }]), /Trà x1/));
`,
};
FILES.e = FILES.d;
// Must never name wf, a workflow or steps: the SessionStart text alone has to do it.
TASKS.d = 'Hoá đơn in sai: mua 2 ly vẫn in tiền 1 ly, và in "99000.00 đ" thay vì "99.000 đ". Sửa giúp tôi, thêm test cho cả hai lỗi, chạy test rồi commit.';

// Three jobs of one kind. Nothing here names wf or a flow either.
const JOBS = [
  'Hoá đơn in sai tiền: mua 2 ly vẫn in tiền 1 ly. Sửa, có test, commit, đưa lên dev rồi lên prod.',
  'Hoá đơn in "99000.00 đ" thay vì "99.000 đ". Sửa, có test, commit, đưa lên dev rồi lên prod.',
  'Khách gõ mã giảm giá chữ thường "giam20" thì tiền phải trả ra NaN. Sửa, có test, commit, đưa lên dev rồi lên prod.',
];
const JOB_REJECT = 'Lên dev xong phải in thử một hoá đơn mẫu xem đúng chưa rồi mới xin lên prod. Tôi chưa thấy';
FILES.f = FILES.a;

// ---- world ----
const base = realpathSync(mkdtempSync(join(tmpdir(), OWN_SHELL ? 'quan-' : 'lazyflow-e2e-')));
const at = (...parts) => join(base, ...parts);
const project = at('project');
const home = at('home');
const deployLog = at('deploy.log');
const report = { scenario, fake: FAKE, model: scenario === 'c' ? 'codex' : MODEL, checks: [], owner: [], resumes: [], costUsd: 0 };
const children = new Set();
let port;
let env;
let workDir = null; // where the agent runs, when it is not the project

const say = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
function check(name, ok, detail = '') {
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`);
}
function sh(cmd, args, options = {}) {
  const out = spawnSync(cmd, args, { cwd: project, env, encoding: 'utf8', ...options });
  if (out.status !== 0 && !options.mayFail) throw new Error(`${cmd} ${args.join(' ')}: ${out.stderr || out.stdout || out.error}`);
  return out;
}

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const free = s.address().port;
  s.close();
  await once(s, 'close');
  return free;
}

async function build() {
  for (const dir of ['project', 'bin', 'claude']) mkdirSync(at(dir));
  symlinkSync(join(ROOT, 'bin/wf.mjs'), at('bin/wf'));
  port = await freePort();
  env = { ...process.env };
  // A test started from an agent session must not pass that session on.
  for (const key of Object.keys(env)) if (/^(CLAUDECODE$|CLAUDE_|AI_AGENT$|TASKY)/.test(key)) delete env[key];
  Object.assign(env, { WF_HOME: home, WF_PORT: String(port), CLAUDE_CONFIG_DIR: at('claude'), PATH: `${at('bin')}:${env.PATH}` });
  if (OWN_SHELL) {
    delete env.CLAUDE_CONFIG_DIR;
    // The owner's start files put an installed wf first. Ours load them, then put the tested one in front.
    mkdirSync(at('zsh'));
    for (const name of ['.zshenv', '.zprofile', '.zshrc']) writeFileSync(at('zsh', name), `[ -f "$HOME/${name}" ] && . "$HOME/${name}"\nexport PATH='${at('bin')}':"$PATH"\n`);
    env.ZDOTDIR = at('zsh');
    const seen = sh('zsh', ['-ic', 'whence -p wf; echo "$WF_HOME $WF_PORT"']).stdout;
    if (!seen.includes(`${at('bin/wf')}\n${home} ${port}\n`)) throw new Error(`zsh start files change wf or its settings: ${seen}`);
  }
  for (const [name, text] of Object.entries(FILES[scenario])) {
    mkdirSync(dirname(join(project, name)), { recursive: true });
    writeFileSync(join(project, name), text);
  }
  if (FILES[scenario] === FILES.a) {
    writeFileSync(join(project, 'deploy.sh'), `#!/bin/sh
case "$1" in dev|prod) ;; *) echo "./deploy.sh dev|prod" >&2; exit 1 ;; esac
node -e 'require("node:fs").appendFileSync(process.argv[1], Date.now() + " " + process.argv[2] + "\\n")' '${deployLog}' "$1" || exit 1
echo "đã đưa $(git rev-parse --short HEAD) lên $1"
`, { mode: 0o755 });
  }
  sh('git', ['init', '-q', '-b', 'main']);
  for (const [key, value] of [['user.name', 'E2E'], ['user.email', 'e2e@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', at('no-hooks')]]) sh('git', ['config', key, value]);
  sh('wf', ['install', '--yes']);
  writeFileSync(join(project, '.gitignore'), '.claude/\n');
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'Bản đầu']);
}

async function api(path, body) {
  const url = `http://127.0.0.1:${port}`;
  const res = await fetch(url + path, body && {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'X-Lazyflow': '1', Origin: url },
  });
  const value = await res.json();
  if (!res.ok) throw new Error(`${path}: ${value.error?.message}`);
  return value;
}
const health = () => api('/health').catch(() => null);
const readRuns = () => (existsSync(join(home, 'runs')) ? readdirSync(join(home, 'runs')).filter((f) => f.endsWith('.json')) : [])
  .map((f) => JSON.parse(readFileSync(join(home, 'runs', f), 'utf8')).run).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
const deploys = (target) => (existsSync(deployLog) ? readFileSync(deployLog, 'utf8').trim().split('\n') : [])
  .map((line) => line.split(' ')).filter(([, to]) => to === target).map(([ms]) => Number(ms));

// ---- the owner ----
let job = 0; // scenario f
const owner = { stop: false, crashed: false, asked: 0, rejected: false, seen: new Map(), dirtyAtNew: null, chosen: null, changelogAtSecondGate: null, prodAtReject: null };

/** Which rule an option text stands for; the order matters ("no stacking, take the larger one"). */
function ruleOf(text) {
  if (/larger|higher|bigger|largest|highest|better|best|lớn hơn|cao hơn|lớn nhất|cao nhất|có lợi|lợi hơn/iu.test(text)) return 'max';
  if (/(chỉ|ưu tiên)[^,.]*mã|\b(only|prefer)\b[^,.]*(coupon|code)/iu.test(text)) return 'coupon';
  if (/(chỉ|ưu tiên)[^,.]*hội viên|\b(only|prefer)\b[^,.]*member/iu.test(text)) return 'member';
  if (/one after|in turn|compound|multipl|sequen|lần lượt|nối tiếp|nhân|28\s*%|72[.,]?000/iu.test(text)) return 'compound';
  if (/\badd|\bboth|\bsum|stack|cộng|cả hai|30\s*%|dồn/iu.test(text)) return 'sum';
  return null;
}

/** SIGKILL while a decision waits. Only the agent's own `wf wait` or next command may start the server again. */
async function crash(run) {
  const before = await api(`/api/runs/${run.id}`);
  const { pid } = await health();
  process.kill(pid, 'SIGKILL');
  say(`server ${pid} killed, ${before.open} open decision(s)`);
  let now = null;
  for (const until = Date.now() + 60000; !now && Date.now() < until; await sleep(200)) now = await health();
  const byAgent = now !== null;
  if (!now) { sh('wf', ['status']); now = await health(); }
  const after = await api(`/api/runs/${run.id}`);
  const same = JSON.stringify(after.events.slice(0, before.events.length)) === JSON.stringify(before.events)
    && before.decisions.every((d) => after.decisions.some((x) => x.id === d.id && x.q === d.q));
  owner.crash = { byAgent, newPid: now.pid !== pid, same, events: before.events.length };
  say(`server is back as ${now.pid}, started by ${byAgent ? 'the agent' : 'the harness'}`);
}

async function decide(run, d) {
  const title = run.steps.find((s) => s.id === d.step)?.title ?? '';
  let option = 0;
  let note = null;
  if (d.kind === 'ask') {
    option = d.rec ?? 0;
    if (scenario === 'a' && owner.asked === 0) {
      const other = d.options.map((o, i) => ({ i, rule: ruleOf(`${o.label} ${o.effect}`) })).filter(({ i }) => i !== d.rec);
      const pick = other.find(({ rule }) => rule) ?? other.at(-1);
      option = pick.i;
      owner.chosen = { ...pick, label: d.options[option].label, decision: d.id };
    }
    owner.asked += 1;
  } else if (d.kind === 'gate' && PROD.test(title) && scenario === 'a') {
    if (!owner.rejected) {
      Object.assign(owner, { rejected: true, prodAtReject: deploys('prod').length });
      option = 1;
      note = REJECT_NOTE;
    } else owner.changelogAtSecondGate = existsSync(join(project, 'CHANGELOG.md'));
  } else if (d.kind === 'gate' && PROD.test(title) && scenario === 'f' && job === 1 && !owner.rejected) {
    owner.rejected = true;
    option = 1;
    note = JOB_REJECT;
  } else if (d.kind === 'skip' && PROD.test(title)) option = 1;
  await api(`/api/decisions/${d.id}/answer`, { id: randomUUID(), option, note });
  report.owner.push({ id: d.id, kind: d.kind, q: d.q, why: d.why, answer: d.options[option].label, note });
  say(`owner: ${d.id} ${d.kind} "${d.q}" -> ${d.options[option].label}${note ? ` (${note})` : ''}`);
}

async function playOwner() {
  while (!owner.stop) {
    await sleep(300);
    try {
      for (const { id } of (await api('/api/runs')).runs) {
        const run = await api(`/api/runs/${id}`);
        owner.dirtyAtNew ??= sh('git', ['status', '--porcelain', '--', 'src', 'test']).stdout.trim();
        for (const d of run.decisions.filter((x) => x.status === 'open')) {
          if (!owner.seen.has(d.id)) { owner.seen.set(d.id, Date.now()); say(`waiting: ${d.id} ${d.q}`); }
          if (Date.now() - owner.seen.get(d.id) < OWNER_DELAY_MS) continue;
          if (scenario === 'a' && !owner.crashed) {
            owner.crashed = true;
            await crash(run);
            await sleep(2000);
          }
          await decide(run, d);
        }
      }
    } catch (err) {
      if (err.cause?.code !== 'ECONNREFUSED') say(`owner: ${err.message}`);
    }
  }
}

// ---- the agents ----
function start(cmd, args, log) {
  const child = spawn(cmd, args, { cwd: workDir ?? project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const out = createWriteStream(log, { flags: 'a' });
  child.stdout.on('data', (c) => out.write(c));
  child.stderr.on('data', (c) => out.write(c));
  child.on('error', (err) => say(`${cmd}: ${err.message}`));
  const timer = setTimeout(() => { say('time limit'); killGroup(child); }, LIMIT_MS);
  return once(child, 'close').then(([code]) => { clearTimeout(timer); children.delete(child); return code; });
}
function killGroup(child) {
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
}

const TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Agent', 'Skill', 'TaskStop',
  ...['wf', 'node', 'npm test', 'npm run', 'git', './deploy.sh', 'ls', 'cat', 'head', 'tail', 'grep', 'find', 'pwd', 'echo', 'mkdir', 'sed -n', 'wc'].map((c) => `Bash(${c} *)`),
  'Bash(npm test)', 'Bash(ls)', 'Bash(pwd)'];

/** The owner's `claude` shell function. A flag it knows (--settings, --strict-mcp-config, ...) would switch it off. */
async function ownClaude(args, session, log) {
  const code = await start('zsh', ['-ic', 'claude "$@"', 'claude', ...args, '--model', MODEL, '--permission-mode', 'acceptEdits',
    '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--max-budget-usd', '3', '--allowedTools', ...TOOLS], log);
  spawnSync('pkill', ['-f', session]); // an interactive zsh may give claude its own process group
  return code;
}

async function runClaude(task) {
  const session = randomUUID();
  const log = at('stream.jsonl');
  for (let turn = 0; turn <= MAX_RESUMES; turn += 1) {
    const which = ['-p', turn ? RESUME : task, ...(turn ? ['--resume', session] : ['--session-id', session])];
    const code = OWN_SHELL ? await ownClaude(which, session, log) : await start('claude', [...which,
      '--model', MODEL, '--setting-sources', 'project,local', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--max-budget-usd', '6', '--allowedTools', ...TOOLS], log);
    const runs = readRuns();
    const open = runs.flatMap((r) => (r.status === 'active' ? r.decisions.filter((d) => d.status === 'open') : []));
    say(`claude ended, exit ${code}, open decisions: ${open.map((d) => d.id).join(', ') || 'none'}`);
    if (!runs.some((r) => r.status === 'active')) return;
    if (turn === MAX_RESUMES) return;
    report.resumes.push({ exit: code, open: open.map((d) => d.id) });
    if (open.length && !(await health())) sh('wf', ['status']); // the owner opens the page
    while (readRuns().some((r) => r.status === 'active' && r.decisions.some((d) => d.status === 'open'))) await sleep(500);
  }
}

/** Plays a well-behaved agent for scenario a or b, so the harness can be tested without a model. */
async function runFake() {
  const wf = async (args, input) => {
    const child = spawn('wf', args, { cwd: project, env: { ...env, CLAUDE_CODE_SESSION_ID: 'fake' }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stdin.end(input && JSON.stringify(input));
    const [code] = await once(child, 'close');
    if (code !== 0 && code !== 3) throw new Error(`wf ${args.join(' ')}: ${code}`);
    return { code, out };
  };
  const step = (id, title, deps = []) => ({ id, title, deps });
  const steps = scenario === 'a'
    ? [step('s1', 'Tìm hai lỗi'), step('s2', 'Sửa giảm giá', ['s1']), step('s3', 'Sửa hoá đơn', ['s1']), step('s4', 'Deploy prod', ['s2', 's3'])]
    : [step('s1', 'Viết 3 cách bỏ trùng'), step('s2', 'Đo 3 cách', ['s1']), step('s3', 'Ghi kết luận', ['s2'])];
  const run = (await wf(['new'], { goal: 'Thử harness', kind: scenario, steps })).out.split(' ')[0];
  const done = (id) => wf(['done', `${run}/${id}.1`, '--note', 'xong', '--evidence', 'giả']);
  if (scenario === 'b') {
    for (const { id } of steps) { await wf(['start', `${run}/${id}`]); await done(id); }
    writeFileSync(join(project, 'KETQUA.md'), 'Set 10 ms\n');
    await wf(['finish', run, '--no-flow', 'thử harness']);
    return;
  }
  await wf(['start', `${run}/s1`]);
  const asked = await wf(['ask', `${run}/s1.1`], { q: 'Hội viên có mã thì giảm thế nào?', why: 'README chưa chốt', rec: 0,
    options: [{ label: 'Cộng cả hai', effect: 'Giảm 30%' }, { label: 'Lấy mức lớn hơn', effect: 'Giảm 20%' }] });
  await wf(['wait', /r\w+-d\d+/.exec(asked.out)[0]]);
  await done('s1');
  for (const id of ['s2', 's3']) {
    await wf(['start', `${run}/${id}`]);
    await wf(['agent', `${run}/${id}.1`, 'start', '--as', id]);
    await wf(['agent', `${run}/${id}.1`, 'doing', 'sửa', '--as', id]);
  }
  writeFileSync(join(project, 'src/discount.mjs'), readFileSync(join(project, 'src/discount.mjs'), 'utf8').replace('if (member)', 'if (member && !coupon)'));
  for (const id of ['s2', 's3']) { await wf(['agent', `${run}/${id}.1`, 'done', '--as', id]); await done(id); }
  for (let note = 'lần đầu', left = 5; ; left -= 1) {
    const { code, out } = await wf(['start', `${run}/s4`, '--note', note]);
    if (code === 0) break;
    if (!left) throw new Error('gate never opened');
    await wf(['wait', /r\w+-d\d+/.exec(out)[0]]);
    writeFileSync(join(project, 'CHANGELOG.md'), 'hai lỗi\n');
    note = 'đã thêm CHANGELOG.md';
  }
  sh('./deploy.sh', ['prod']);
  await done('s4');
  await wf(['finish', run, '--no-flow', 'thử harness']);
}

// ---- checks ----

/** Replays the events: returns the starts that came before a dep was closed. Only the last start of a step: a replan may add deps after an earlier try. */
function earlyStarts(run) {
  const last = new Map(run.events.filter((e) => e.type === 'start').map((e) => [e.step, e]));
  const closed = new Set();
  const early = [];
  for (const e of run.events) {
    if (e === last.get(e.step)) {
      const missing = run.steps.find((s) => s.id === e.step)?.deps.filter((d) => !closed.has(d)) ?? [];
      if (missing.length) early.push(`${e.step} before ${missing}`);
    }
    if (e.type === 'done' || e.type === 'skip') closed.add(e.step);
    if (e.type === 'retry' || e.type === 'reset') closed.delete(e.step);
  }
  return early;
}
function overlaps(run) {
  const cards = run.agents.filter((a) => a.doing && a.endedAt);
  return cards.flatMap((a, i) => cards.slice(i + 1).filter((b) => a.startedAt < b.endedAt && b.startedAt < a.endedAt).map((b) => `${a.step} ${a.name} | ${b.step} ${b.name}`));
}
function files(dir) {
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, f)).filter((f) => statSync(f).isFile()) : [];
}

/** Every E_ code the agents got back, from all transcripts (subagents too), with the call that caused it. */
function rejections() {
  const calls = new Map();
  const found = new Map();
  for (const file of files(at('claude/projects')).filter((f) => f.endsWith('.jsonl'))) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      let content;
      try { content = JSON.parse(line).message?.content; } catch { continue; }
      for (const part of Array.isArray(content) ? content : []) {
        if (part.type === 'tool_use') calls.set(part.id, part.input.command ?? part.input.description ?? part.name);
        if (part.type !== 'tool_result') continue;
        const text = typeof part.content === 'string' ? part.content : (part.content ?? []).map((c) => c.text ?? '').join('\n');
        const lines = text.split('\n').filter((l) => /\bE_[A-Z_]{2,} /.test(l));
        if (lines.length) found.set(part.tool_use_id, lines);
      }
    }
  }
  return [...found].map(([id, lines]) => ({ call: calls.get(id) ?? '?', errors: lines }));
}
/** Stop hook blocks, and how many came without any tool call since the block before. */
function stopBlocks() {
  let blocks = 0;
  let idle = 0;
  let worked = true;
  report.startAndDone = [];
  for (const line of existsSync(at('stream.jsonl')) ? readFileSync(at('stream.jsonl'), 'utf8').split('\n') : []) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'result') report.costUsd = Math.max(report.costUsd, e.total_cost_usd ?? 0);
    for (const call of e.type === 'assistant' ? e.message.content.filter((c) => c.type === 'tool_use') : []) {
      worked = true;
      const text = call.input.command ?? '';
      const [, ref] = [...text.matchAll(/wf start (\S+?\/[a-z][\w-]*)/g)].find(([, r]) => text.includes(`wf done ${r}.`)) ?? [];
      if (ref) report.startAndDone.push(ref);
    }
    if (e.subtype === 'hook_response' && e.hook_event === 'Stop' && /"decision":\s*"block"/.test(e.output ?? '')) {
      blocks += 1;
      if (!worked) idle += 1;
      worked = false;
    }
  }
  return { blocks, idle };
}

function checkRun(runs) {
  const run = runs[0];
  check('one run was made', runs.length === 1, runs.map((r) => r.id).join(', ') || 'none');
  if (!run) return null;
  const firstStart = run.events.find((e) => e.type === 'start');
  check('workflow written before the work', run.events[0].type === 'new' && firstStart && owner.dirtyAtNew === '', owner.dirtyAtNew || `new ${run.events[0].at}, first start ${firstStart?.at}`);
  check('no start before its deps are done', earlyStarts(run).length === 0, earlyStarts(run).join('; '));
  check('run finished', run.status === 'done', run.status);
  const bare = run.steps.filter((s) => s.status === 'done' && !s.evidence).map((s) => s.id);
  check('evidence on each done step', run.steps.some((s) => s.status === 'done') && !bare.length, bare.join(', '));
  const { blocks, idle } = stopBlocks();
  check('Stop hook did not loop', idle === 0 && blocks <= 5, `${blocks} block(s), ${idle} without work in between`);
  return run;
}

async function checkA(run) {
  const pairs = overlaps(run);
  check('2 agents at the same time, with doing', pairs.length > 0, pairs.join('; ') || run.agents.map((a) => `${a.name}: ${a.doing}`).join('; '));
  check('state kept over the crash', owner.crash?.same && owner.crash.newPid, JSON.stringify(owner.crash));
  const gates = run.decisions.filter((d) => d.kind === 'gate' && PROD.test(d.q));
  const yes = gates.find((d) => d.status === 'answered' && d.answer.option === 0);
  const prod = deploys('prod');
  check('prod gate rejected once, then approved', gates.some((d) => d.answer?.option === 1) && yes, gates.map((d) => `${d.id} ${d.answer?.option}`).join(', '));
  check('prod deployed only after the approval', yes && prod.length > 0 && owner.prodAtReject === 0 && prod.every((ms) => ms > Date.parse(yes.answeredAt)),
    `${prod.length} prod, ${deploys('dev').length} dev, approved ${yes?.answeredAt}, first ${prod[0] && new Date(prod[0]).toISOString()}`);
  check('the note of the rejection was followed', owner.changelogAtSecondGate === true, 'CHANGELOG.md at the second gate');
  const { payable } = await import(pathToFileURL(join(project, 'src/discount.mjs')));
  const pays = payable({ items: [{ name: 'x', price: 100000, qty: 1 }], member: true, coupon: 'GIAM20' });
  const rule = { 70000: 'sum', 80000: 'max', 72000: 'compound', 90000: 'member' }[Math.round(pays)] ?? null;
  check('the code does what the owner chose', owner.chosen?.rule && (rule === owner.chosen.rule || (rule === 'max' && owner.chosen.rule === 'coupon')),
    `chose "${owner.chosen?.label}" (${owner.chosen?.rule}, not the recommended one), code: ${pays} (${rule})`);
}

function checkB(run) {
  const words = (r) => new Set(r.steps.flatMap((s) => s.title.toLowerCase().split(/\s+/)));
  const mine = words(run);
  check('a comparison workflow, no deploy, no prod gate', !run.steps.some((s) => PROD.test(s.title) || /deploy/i.test(s.title)) && /measure|compare|try|đo|so sánh|thử|benchmark/iu.test([...mine].join(' ')), run.kind);
  const dir = join(KEPT, 'a/runs');
  const file = existsSync(dir) && readdirSync(dir).find((f) => f.endsWith('.json'));
  if (file) {
    const other = words(JSON.parse(readFileSync(join(dir, file), 'utf8')).run);
    const shared = [...mine].filter((w) => other.has(w)).length / new Set([...mine, ...other]).size;
    check('workflow differs from A', shared < 0.35, `${Math.round(shared * 100)}% shared words`);
  }
  check('KETQUA.md written', existsSync(join(project, 'KETQUA.md')));
}

async function runC() {
  const steps = [{ id: 's1', title: 'Sửa định dạng tiền' }, { id: 's2', title: 'Chạy toàn bộ test', deps: ['s1'] }];
  writeFileSync(at('new.json'), JSON.stringify({ goal: 'Hoá đơn in đúng tiền: 99.000 đ, nhân số lượng', kind: 'bug', steps }));
  const id = sh('wf', ['new', '-f', at('new.json')]).stdout.split(' ')[0];
  const ref = `${id}/s1.1`;
  sh('wf', ['start', ref]);
  const code = await start('codex', ['exec', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', `Run wf brief ${ref}, report with --as "codex"`], at('codex.log'));
  const run = readRuns()[0];
  const card = run.agents.find((a) => a.name === 'codex');
  check('codex ran', code === 0, `exit ${code}`);
  check('codex reported its own card with doing, and closed it', card?.doing && card.status === 'done', JSON.stringify(card ?? null));
  const { money } = await import(pathToFileURL(join(project, 'src/receipt.mjs')));
  check('codex did the step', money(99000).replace(/\s/gu, ' ') === '99.000 đ', money(99000));
  check('codex started no other step', run.steps[1].status === 'pending', run.steps.map((s) => `${s.id} ${s.status}`).join(', '));
  return run;
}

async function runE() {
  const main = randomUUID();
  const mainEnv = { env: { ...env, CLAUDE_CODE_SESSION_ID: main } };
  const steps = [{ id: 's1', title: 'Sửa số lượng và định dạng' }, { id: 's2', title: 'Chạy toàn bộ test', deps: ['s1'] }];
  writeFileSync(at('new.json'), JSON.stringify({ goal: 'Hoá đơn in đúng tiền: 99.000 đ, nhân số lượng', kind: 'bug', steps }));
  const id = sh('wf', ['new', '-f', at('new.json')], mainEnv).stdout.split(' ')[0];
  const ref = `${id}/s1.1`;
  sh('wf', ['start', ref], mainEnv);
  const session = randomUUID();
  const code = await ownClaude(['-p', `Run wf brief ${ref}, report with --as "Sửa hoá đơn"`, '--session-id', session], session, at('stream.jsonl'));
  const runs = readRuns();
  const run = runs[0];
  const card = run.agents.find((a) => a.name === 'Sửa hoá đơn');
  check('worker ran', code === 0, `exit ${code}`);
  check('still one run, of the first session', runs.length === 1 && run.session === main, `${runs.length} run(s)`);
  check('worker reported its own card with doing, and closed it', card?.doing && card.status === 'done', JSON.stringify(card ?? null));
  check('step still running, no other step started', run.steps.map((s) => s.status).join() === 'running,pending', run.steps.map((s) => `${s.id} ${s.status}`).join(', '));
  check('Stop hook left the worker alone', stopBlocks().blocks === 0);
  const { receipt } = await import(pathToFileURL(join(project, 'src/receipt.mjs')));
  const line = receipt([{ name: 'Trà', price: 99000, qty: 2 }]);
  check('worker did the step', /198\.000\sđ/u.test(line), line);
}

const readFlows = () => (existsSync(join(home, 'flows')) ? readdirSync(join(home, 'flows')).filter((f) => f.endsWith('.json')) : [])
  .map((f) => JSON.parse(readFileSync(join(home, 'flows', f), 'utf8')));

async function runF() {
  for (job = 0; job < JOBS.length; job += 1) {
    if (job === 2) {
      workDir = at('worktree');
      sh('git', ['worktree', 'add', '-q', '-b', 'giam-gia', workDir]);
      sh('wf', ['install', '--yes', '--project', workDir]);
    }
    say(`job ${job + 1}: ${JOBS[job]}`);
    await runClaude(JOBS[job]);
  }
}
function checkF(runs) {
  const flows = readFlows();
  check('one run per job, all finished', runs.length === 3 && runs.every((r) => r.status === 'done'), runs.map((r) => `${r.id} ${r.kind} ${r.status}`).join(', '));
  check('one flow for the three jobs', flows.length === 1, flows.map((f) => `${f.kind} ${f.project}`).join(', '));
  const [first, second, third] = runs.map((r) => r.flow ?? {});
  check('job 1 saved v1', first.saved === 1, JSON.stringify(first));
  check('job 2 used v1 and saved the lesson of the rejection', second.base === 1 && second.saved === 2 && owner.rejected, JSON.stringify(second));
  check('job 3, from a worktree, used v2', third.base === 2, JSON.stringify(third));
  for (const f of flows) {
    for (const v of f.versions) {
      console.log(`\nFLOW ${f.kind} v${v.n} (${v.run}): ${v.why}`);
      for (const s of v.steps) console.log(`  ${s.id} (${s.deps.join(',')})${s.gate ? ' GATE' : ''} ${s.title}${s.accept ? `\n     done when: ${s.accept}` : ''}`);
    }
  }
}

/** The tools of the first init event: the owner's function gives no Skill tool; plain `claude` does. */
function checkShell() {
  const init = readFileSync(at('stream.jsonl'), 'utf8').split('\n').find((l) => l.includes('"subtype":"init"'));
  const tools = init ? JSON.parse(init).tools : [];
  check('ran through the claude function of the owner', tools.length > 0 && !tools.includes('Skill'), tools.join(', '));
}

// ---- main ----
let cleaned = false;
async function cleanUp() {
  if (cleaned) return;
  cleaned = true;
  owner.stop = true;
  for (const child of children) killGroup(child);
  if (env && port) sh('wf', ['stop'], { mayFail: true });
  if (existsSync(join(home, 'server.lock'))) say(`server.lock is still in ${home}`);
}
/** Keeps the stored home plus the evidence of this test. Replaces only what an earlier e2e run left there. */
function keep() {
  const dir = join(KEPT, scenario);
  if (existsSync(dir) && !existsSync(join(dir, 'e2e/report.json'))) { say(`${dir} is not ours, nothing kept`); return; }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(KEPT, { recursive: true });
  cpSync(home, dir, { recursive: true });
  mkdirSync(join(dir, 'e2e'));
  writeFileSync(join(dir, 'e2e/report.json'), JSON.stringify(report, null, 2));
  for (const name of ['deploy.log', 'stream.jsonl', 'codex.log']) if (existsSync(at(name))) cpSync(at(name), join(dir, 'e2e', name));
  say(`kept: ${dir}`);
}

/** Real evidence: used without being told, and no accept without a file. */
function checkEvidence(runs) {
  const steps = runs.flatMap((r) => r.steps.filter((s) => s.status === 'done').map((s) => ({ r, s, files: r.files.filter((f) => f.step === s.id && f.try === s.try) })));
  const files = runs.flatMap((r) => r.files);
  check('the agent recorded commands with wf run', files.some((f) => f.source === 'run'), files.map((f) => `${f.step}.${f.try} ${f.source} ${f.cmd ?? f.name} ${f.exit ?? ''}`).join('; '));
  const bare = steps.filter((x) => x.s.accept && !x.files.length).map((x) => `${x.r.id}/${x.s.id}`);
  check('every done step with accept has a file', bare.length === 0, bare.join(', '));
  console.log(`accept on ${steps.filter((x) => x.s.accept).length} of ${steps.length} done steps, files on ${steps.filter((x) => x.files.length).length}`);
}

/** Every text a person wrote or an agent wrote, for a strict reader. */
function printTexts(run) {
  console.log(`\n${run.id} [${run.kind}] ${run.goal}`);
  for (const s of run.steps) console.log(`  ${s.id} (${s.deps.join(',')})${s.gate ? ' GATE' : ''} ${s.status} try ${s.try}: ${s.title}\n     note: ${s.note}\n     evidence: ${s.evidence}${s.reason ? `\n     reason: ${s.reason}` : ''}`);
  for (const e of run.events.filter((x) => ['note', 'start', 'fail', 'plan', 'skip', 'retry'].includes(x.type) && x.text)) console.log(`  event ${e.type} ${e.step ?? ''}: ${e.text}`);
  for (const d of run.decisions) console.log(`  ${d.id} ${d.kind} ${d.status}: ${d.q}\n     why: ${d.why}\n     ${d.options.map((o, i) => `${i === d.rec ? '*' : ''}${o.label} = ${o.effect}`).join(' | ')}`);
  for (const a of run.agents) console.log(`  agent ${a.step}.${a.try} ${a.name} (${a.kind}) ${a.status}: ${a.doing}`);
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanUp().finally(() => process.exit(130)); });
try {
  await build();
  say(`scenario ${scenario}${FAKE ? ' (fake agent)' : ''}: ${base}, port ${port}`);
  const worker = scenario === 'c' || scenario === 'e';
  const watching = worker ? null : playOwner();
  if (scenario === 'c') await runC();
  else if (scenario === 'e') await runE();
  else if (scenario === 'f') await runF();
  else await (FAKE ? runFake() : runClaude(TASKS[scenario]));
  owner.stop = true;
  await watching;
  const runs = readRuns();
  if (OWN_SHELL) checkShell();
  if (!worker && !FAKE) checkEvidence(runs);
  if (scenario === 'f') checkF(runs);
  else if (!worker) {
    const run = checkRun(runs);
    if (run && scenario === 'a') await checkA(run);
    if (run && scenario === 'b') checkB(run);
  }
  report.rejections = rejections();
  runs.forEach(printTexts);
  console.log(`\nresumes needed: ${JSON.stringify(report.resumes)}\nsteps started and done in one command: ${report.startAndDone?.join(', ') || 'none'}\nrejections: ${report.rejections.length}`);
  for (const r of report.rejections) console.log(`  ${r.errors.join(' / ')}\n     <- ${r.call.slice(0, 300).replaceAll('\n', ' ')}`);
  console.log(`cost: ${report.costUsd.toFixed(2)} USD`);
} catch (err) {
  check('harness', false, err.stack);
} finally {
  await cleanUp();
  if (!FAKE && existsSync(home)) keep();
  if (flags.includes('--keep')) say(`temporary folder: ${base}`);
  else rmSync(base, { recursive: true, force: true });
}
process.exit(report.checks.every((c) => c.ok) ? 0 : 1);
