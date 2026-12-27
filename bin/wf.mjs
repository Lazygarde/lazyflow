#!/usr/bin/env node
// wf: parse the call, talk to the server, print. SPEC section 7.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { EXIT, WfError, clip, flowKey, parseRef, plural, sessionOf } from '../src/contract.mjs';
import { briefLines, connect, exitOf, fileLine, findServer, runningRef, settings, statusHead, statusLines, waitLines } from '../src/client.mjs';

const { env, stdin, stdout, stderr } = process;
const STOP_WAIT_MS = 5000;

const USAGE = `wf: an agent writes its workflow and follows it step by step, the owner decides on the page
  wf new [-f file]                         JSON {goal, kind, flow, steps: [{id, title, deps, gate, accept, proof}]}
  wf plan <run> --rev N [-f file]          JSON {steps}: the full new list
  wf take <run>                            this session goes on with the run
  wf start <ref> [--note T] [--as N]
  wf run <ref> -- <command>                run it, record output and exit code as evidence
  wf note <ref> "T" [--as N] [--file F]...
  wf done <ref> --note T --evidence T [--file F]...   pictures, logs as evidence
  wf fail <ref> --reason T
  wf skip <ref> --reason T
  wf retry <ref> [--reason T]
  wf agent <ref> start|done|fail --as N
  wf agent <ref> doing "T" --as N
  wf ask <ref> [-f file]                   JSON {q, why, options: [{label, effect}], rec}
  wf wait <decision> [--max seconds]
  wf status [run]
  wf brief <ref> [--as N]                  the task of a worker and how to report
  wf finish <run> [--keep | --no-flow T]   keep the flow as it is, or save none
  wf flow [kind]                           flows of this project
  wf flow save <run> [-f file]             JSON {why, steps, base}: save the flow for next time
  wf rule                                  rules of this project, approved by the owner
  wf rule add <run> "T" --why T            propose a rule; also change <run> <id> "T" and drop <run> <id>
  wf memo [id]                             memos of earlier sessions
  wf memo add <run> "title" "T"            for later sessions; same title replaces. Drop: wf memo drop <run> <id>
  wf cancel <run> --reason T
  wf ui [run] | wf serve | wf stop | wf guide
  wf install|uninstall [--agent claude|antigravity] [--project dir] [--yes]
ref = run/step.try, for example r7k2/s3.2. Add --json for the raw JSON.
Exit: 0 done, 2 against a rule or wrong call, 3 waiting for the owner, 4 server error.
`;

// pos: [min, max] positional words. opts: option -> true when required. flags: options without a value.
const CALLS = {
  new: { pos: [0, 0], opts: { '-f': false } },
  plan: { pos: [1, 1], opts: { '--rev': true, '-f': false } },
  take: { pos: [1, 1] },
  start: { pos: [1, 1], opts: { '--note': false, '--as': false } },
  note: { pos: [2, 2], opts: { '--as': false }, many: ['--file'] },
  done: { pos: [1, 1], opts: { '--note': true, '--evidence': true }, many: ['--file'] },
  run: { pos: [1, 1] },
  fail: { pos: [1, 1], opts: { '--reason': true } },
  skip: { pos: [1, 1], opts: { '--reason': true } },
  retry: { pos: [1, 1], opts: { '--reason': false } },
  agent: { pos: [2, 3], opts: { '--as': true } },
  ask: { pos: [1, 1], opts: { '-f': false } },
  wait: { pos: [1, 1], opts: { '--max': false } },
  status: { pos: [0, 1] },
  brief: { pos: [1, 1], opts: { '--as': false } },
  finish: { pos: [1, 1], opts: { '--no-flow': false }, flags: ['--keep'] },
  flow: { pos: [0, 2], opts: { '-f': false } },
  rule: { pos: [0, 4], opts: { '--why': false } },
  memo: { pos: [0, 4] },
  cancel: { pos: [1, 1], opts: { '--reason': true } },
  ui: { pos: [0, 1] },
  serve: { pos: [0, 0] },
  stop: { pos: [0, 0] },
  guide: { pos: [0, 0] },
  install: { pos: [0, 0], opts: { '--project': false, '--agent': false }, flags: ['--yes'] },
  uninstall: { pos: [0, 0], opts: { '--project': false, '--agent': false }, flags: ['--yes'] },
  hook: { pos: [0, 1] },
};

const usage = (what) => new WfError('E_USAGE', { what });
const print = (lines) => { if (lines.length) stdout.write(`${lines.join('\n')}\n`); };

/** An option always takes the next word, so `--note "-5%"` works. Returns {name, pos, opts, json, help}. */
function parseCall([name, ...words]) {
  if (['--help', '-h', 'help'].includes(name)) return { help: true };
  if (name === undefined) throw usage('wf');
  if (!Object.hasOwn(CALLS, name)) throw usage(`wf ${clip(name, 40)}`);
  const { pos: [min, max], opts: known = {}, flags = [], many = [] } = CALLS[name];
  const call = { name, pos: [], opts: {}, json: false, files: [] };
  if (name === 'run' && words.includes('--')) { // what follows belongs to the command
    call.words = words.slice(words.indexOf('--') + 1);
    words = words.slice(0, words.indexOf('--'));
  }
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const [, long, inline] = /^(--[a-z-]+)=(.*)$/su.exec(word) ?? [];
    if (word === '--help' || word === '-h') return { help: true };
    if (word === '--json') call.json = true;
    else if (flags.includes(word)) call.opts[word] = true;
    else if (long && many.includes(long)) call.files.push(inline);
    else if (long && Object.hasOwn(known, long)) call.opts[long] = inline;
    else if (Object.hasOwn(known, word) || many.includes(word)) {
      i += 1;
      if (i >= words.length) throw usage(`wf ${name}: ${word} needs a value`);
      if (many.includes(word)) call.files.push(words[i]); else call.opts[word] = words[i];
    } else if (/^--?[a-z][a-z-]*$/.test(word)) throw usage(`wf ${name} ${word}`);
    else call.pos.push(word);
  }
  if (call.pos.length < min) throw usage(`wf ${name}: missing argument`);
  if (call.pos.length > max) throw usage(`wf ${name}: unexpected "${clip(call.pos[max], 40)}"`);
  for (const [option, required] of Object.entries(known)) {
    if (required && call.opts[option] === undefined) throw usage(`wf ${name}: missing ${option}`);
  }
  return call;
}

async function readJson({ name, opts }) {
  let text;
  if (opts['-f'] !== undefined) {
    try { text = readFileSync(opts['-f'], 'utf8'); } catch { throw usage(`wf ${name}: cannot read ${opts['-f']}`); }
  } else {
    if (stdin.isTTY) throw usage(`wf ${name}: missing JSON, give it on stdin or with -f file`);
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    text = Buffer.concat(chunks).toString('utf8');
  }
  let value;
  try { value = JSON.parse(text.replace(/^\ufeff/, '')); } catch (err) { throw new WfError('E_JSON', { what: clip(err.message, 80) }); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new WfError('E_TYPE', { field: 'JSON', need: '{...}' });
  return value;
}

function number(call, option, re) {
  const text = call.opts[option];
  if (!re.test(text)) throw usage(`wf ${call.name} ${option} ${clip(text, 20)}`);
  return Number(text);
}

/** Call -> args of POST /api/cmd. */
const COMMAND_ARGS = {
  new: async (call) => { const { goal, kind, flow, steps } = await readJson(call); return { goal, kind, flow, steps }; },
  plan: async (call) => {
    const rev = number(call, '--rev', /^\d{1,9}$/);
    return { run: call.pos[0], rev, steps: (await readJson(call)).steps };
  },
  take: ({ pos: [run] }) => ({ run }),
  start: ({ pos: [ref], opts }) => ({ ref, note: opts['--note'], as: opts['--as'] }),
  note: ({ pos: [ref, note], opts }) => ({ ref, note, as: opts['--as'] }),
  done: ({ pos: [ref], opts }) => ({ ref, note: opts['--note'], evidence: opts['--evidence'] }),
  fail: ({ pos: [ref], opts }) => ({ ref, reason: opts['--reason'] }),
  skip: ({ pos: [ref], opts }) => ({ ref, reason: opts['--reason'] }),
  retry: ({ pos: [ref], opts }) => ({ ref, reason: opts['--reason'] }),
  agent: ({ pos: [ref, action, doing], opts }) => {
    if ((action === 'doing') !== (doing !== undefined)) throw usage(`wf agent ${clip(action, 20)}`);
    return { ref, action, name: opts['--as'], doing };
  },
  ask: async (call) => { const { q, why, options, rec } = await readJson(call); return { ref: call.pos[0], q, why, options, rec }; },
  finish: ({ pos: [run], opts }) => {
    if (opts['--keep'] && opts['--no-flow'] !== undefined) throw usage('wf finish: --keep or --no-flow');
    return { run, keep: opts['--keep'], noFlow: opts['--no-flow'] };
  },
  flow: async (call) => { const { why, steps, base } = await readJson(call); return { run: call.pos[1], why, steps, base }; },
  rule: ({ pos: [action, run, ...rest], opts }) => {
    if (action === undefined) return {};
    const [rule, text] = action === 'add' ? [undefined, ...rest] : rest;
    if (rest.length !== { add: 1, change: 2, drop: 1 }[action] || opts['--why'] === undefined) throw usage(`wf rule ${clip(action, 20)}`);
    return { action, run, rule, text, why: opts['--why'] };
  },
  memo: ({ pos: [action, run, ...rest] }) => {
    if (action === undefined) return {};
    if (run === undefined) return { action: 'read', memo: action };
    if (rest.length !== { add: 2, drop: 1 }[action]) throw usage(`wf memo ${clip(action, 20)}`);
    return action === 'add' ? { action, run, title: rest[0], text: rest[1] } : { action, run, memo: rest[0] };
  },
  cancel: ({ pos: [run], opts }) => ({ run, reason: opts['--reason'] }),
};

/** Prints a reply. `lines` is called only for a good reply without --json. Returns the exit code. */
function show(call, { status, text, body }, lines, exit = EXIT.ok) {
  if (call.json) stdout.write(`${text}\n`);
  if (status !== 200) {
    if (!call.json) stderr.write(`${[body.error.message, ...(body.error.more ?? [])].join('\n')}\n`);
    return exitOf(body.error);
  }
  if (!call.json) print(lines(body));
  return exit;
}

const runPath = (id) => `/api/runs/${encodeURIComponent(id)}`;

const LOCAL = {
  async wait(call) {
    const max = call.opts['--max'] === undefined ? null : number(call, '--max', /^\d{1,9}(\.\d+)?$/);
    const [id] = call.pos;
    const reply = await (await connect(env)).wait(id, max);
    const { decision, run, ref, stale } = reply.body;
    if (decision?.status === 'void') {
      const error = stale ? new WfError('E_STALE', { ref, what: stale }) : new WfError('E_VOID', { decision: id, run });
      if (call.json) return show(call, reply, null, error.exit);
      throw error;
    }
    return show(call, reply, waitLines, decision?.status === 'open' ? EXIT.waiting : EXIT.ok);
  },
  async status(call) {
    const client = await connect(env);
    if (call.pos.length) return show(call, await client.get(runPath(call.pos[0])), statusLines);
    const list = await client.get('/api/runs');
    if (call.json || list.status !== 200) return show(call, list, null);
    const active = list.body.runs.filter((r) => r.status === 'active');
    const mine = active.filter((r) => r.session !== null && r.session === sessionOf(env));
    for (const r of mine) {
      const exit = show(call, await client.get(runPath(r.id)), statusLines);
      if (exit !== EXIT.ok) return exit;
    }
    if (!mine.length) print(active.length ? active.map(statusHead) : ['no runs yet']);
    return EXIT.ok;
  },
  async brief(call) {
    const [ref] = call.pos;
    const { run } = parseRef(ref);
    const client = await connect(env);
    const reply = await client.get(runPath(run));
    const known = reply.status === 200 ? (await client.get(`/api/projects?run=${run}`)).body.lines : [];
    const lines = reply.status === 200 ? briefLines(reply.body, ref, call.opts['--as'], known) : [];
    return show(call, reply, () => lines);
  },
  async run(call) {
    if (!call.words?.length) throw usage('wf run: missing command, write wf run <ref> -- <command>');
    const client = await connect(env);
    const { run } = parseRef(call.pos[0]);
    const reply = await client.get(runPath(run));
    if (reply.status !== 200) return show(call, reply, null);
    const ref = runningRef(reply.body, call.pos[0]);
    const { record } = await import('../src/recorder.mjs');
    const done = await record(call.words, { cwd: process.cwd(), stdout, stderr });
    const saved = await client.upload(ref, done);
    return show(call, saved, (body) => [fileLine(body.data.file)], done.exit);
  },
  async flow(call) {
    const [kind, run] = call.pos;
    if (run !== undefined && kind !== 'save') throw usage(`wf flow ${clip(kind, 20)}`);
    if (run !== undefined) return sendCommand(call);
    const reply = await (await connect(env)).get(`/api/flows?cwd=${encodeURIComponent(process.cwd())}`);
    const flows = reply.body.flows ?? [];
    const { currentOf, flowLines, flowName } = await import('../src/flows.mjs');
    if (kind === undefined) {
      return show(call, reply, () => (flows.length
        ? flows.map((f) => `${flowName(f)}, ${plural(currentOf(f).steps.length, 'step')}: ${currentOf(f).why}`) : ['no flows yet']));
    }
    const flow = flows.find((f) => flowKey(f.kind) === flowKey(kind));
    if (!flow && reply.status === 200) throw new WfError('E_NO_FLOW', { kind: clip(kind, 40) });
    return show(call, reply, () => flowLines(flow));
  },
  async ui(call) {
    const client = await connect(env);
    const [run] = call.pos;
    if (run !== undefined) {
      const reply = await client.get(runPath(run));
      if (reply.status !== 200) return show(call, reply, null);
    }
    const url = `${client.url}/${run === undefined ? '' : `?run=${run}`}`;
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {}); // the printed url is enough
    child.unref();
    print([url]);
    return EXIT.ok;
  },
  async serve() {
    const { LostRace, startServer } = await import('../src/server.mjs');
    const { home, port } = settings(env);
    let server;
    try { server = await startServer({ home, port }); } catch (err) {
      if (err instanceof LostRace) { await findServer({ home, port }); return EXIT.ok; } // the winner may use another port
      throw err;
    }
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close().finally(() => process.exit(EXIT.ok)); });
    print([server.url]);
    return EXIT.ok;
  },
  async stop() {
    const config = settings(env);
    const health = await findServer(config);
    if (!health) { print(['the server is not running']); return EXIT.ok; }
    if (!Number.isInteger(health.pid) || health.pid < 2) throw new WfError('E_PORT', { port: config.port });
    try { process.kill(health.pid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
    for (const until = Date.now() + STOP_WAIT_MS; Date.now() < until; await sleep(50)) {
      if ((await findServer(config))?.pid !== health.pid) { print(['server stopped']); return EXIT.ok; }
    }
    throw new WfError('E_INTERNAL', { log: config.log });
  },
  async guide() {
    stdout.write((await import('../src/guide.mjs')).guideText());
    return EXIT.ok;
  },
  async hook({ pos: [mode] }) {
    if (mode !== undefined && mode !== 'guard') throw usage(`wf hook ${clip(mode, 20)}`);
    return (await import('../src/hook-client.mjs')).runHook({ mode: mode ?? 'event', stdin, stdout, env });
  },
};
for (const name of ['install', 'uninstall']) {
  LOCAL[name] = async ({ opts }) => (await import('../src/install.mjs'))[name]({
    project: resolve(opts['--project'] ?? '.'), yes: opts['--yes'] === true, agent: opts['--agent'], stdin, stdout, env,
  });
}

async function sendCommand(call) {
  const args = await COMMAND_ARGS[call.name](call);
  const uploads = call.files.length ? await import('../src/recorder.mjs').then(({ fromFile }) => call.files.map((f) => fromFile(f, call.name))) : [];
  const client = await connect(env);
  const lines = [];
  for (const file of uploads) {
    const saved = await client.upload(args.ref, file);
    if (saved.status !== 200) return show(call, saved, null);
    lines.push(fileLine(saved.body.data.file));
  }
  const reply = await client.command(call.name, args);
  return show(call, reply, (body) => [...lines, ...body.lines], reply.body.exit);
}

async function main(words) {
  const call = parseCall(words);
  if (call.help) { stdout.write(USAGE); return EXIT.ok; }
  if (Object.hasOwn(LOCAL, call.name)) return LOCAL[call.name](call);
  return sendCommand(call);
}

for (const stream of [stdout, stderr]) stream.on('error', (err) => { if (err.code !== 'EPIPE') throw err; });
const words = process.argv.slice(2);
try {
  process.exitCode = await main(words);
} catch (err) {
  if (!(err instanceof WfError)) {
    stderr.write(`${err.stack}\n`);
    process.exitCode = EXIT.server;
  } else {
    const own = words[0] === 'run' && words.includes('--') ? words.slice(0, words.indexOf('--')) : words;
    if (own.includes('--json')) stdout.write(`${JSON.stringify({ ok: false, error: err })}\n`);
    else stderr.write(`${[err.message, ...(err.more ?? [])].join('\n')}\n`);
    process.exitCode = err.exit;
  }
}
