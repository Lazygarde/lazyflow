// Run and flow files, request ids and the single write queue. SPEC section 5.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ENV, PROTOCOL, REQUESTS_MAX, RUN_ID_RE, checkText, toListItem, toSnapshot } from './contract.mjs';

/** Absolute path without symlinks, also when the folder does not exist yet. */
export function realHome(path) {
  const full = resolve(path);
  try { return realpathSync(full); } catch {
    const parent = dirname(full);
    return parent === full ? full : join(realHome(parent), basename(full));
  }
}
export const homeFromEnv = (env) => realHome(env[ENV.home] || join(homedir(), '.lazyflow'));
export const logPath = (home) => join(home, 'server.log');

/** Creates the folders when missing. Returns the real path. */
export function makeHome(path) {
  for (const dir of ['runs', 'flows', 'projects']) mkdirSync(join(path, dir), { recursive: true, mode: 0o700 });
  return realpathSync(path);
}

export async function writeAtomic(file, text) {
  const temp = `${file}.tmp`; // one queue, so one temp name per run is enough
  const handle = await open(temp, 'w', 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
}

function readEntry(file, id) {
  const entry = JSON.parse(readFileSync(file, 'utf8'));
  if (entry.v !== PROTOCOL) throw new Error(`v ${entry.v}, need ${PROTOCOL}`);
  if (entry.run.id !== id) throw new Error('id is not the file name');
  // Runs from before flows, evidence and `proof` existed.
  entry.run.flow ??= null;
  entry.run.files ??= [];
  for (const s of entry.run.steps) { s.accept ??= null; s.proof ??= []; }
  toSnapshot(entry.run, entry.run.updatedAt);
  toListItem(entry.run);
  const { requests, gateIds, removedIds, delivered } = entry.meta;
  if (![entry.run.events, entry.run.files, requests, gateIds, removedIds, delivered].every(Array.isArray)) throw new Error('broken meta');
  return entry;
}

const SHELF_FILE_RE = /^([0-9a-f]{12})\.json$/;
function readFlow(file, id) {
  const flow = JSON.parse(readFileSync(file, 'utf8'));
  if (flow.v !== PROTOCOL) throw new Error(`v ${flow.v}, need ${PROTOCOL}`);
  if (flow.id !== id) throw new Error('id is not the file name');
  if (typeof flow.project !== 'string' || !flow.versions.length) throw new Error('broken flow');
  checkText('kind', flow.kind);
  for (const { n, steps } of flow.versions) if (!Number.isInteger(n) || !steps.every((s) => Array.isArray(s.deps))) throw new Error('broken version');
  for (const { steps } of flow.versions) for (const s of steps) s.proof ??= []; // last key, as parseSteps writes it
  return flow;
}

function readProject(file, id) {
  const project = JSON.parse(readFileSync(file, 'utf8'));
  if (project.v !== PROTOCOL) throw new Error(`v ${project.v}, need ${PROTOCOL}`);
  if (project.id !== id) throw new Error('id is not the file name');
  if (typeof project.project !== 'string' || !Number.isInteger(project.next) || ![project.rules, project.proposals, project.memos].every(Array.isArray)) throw new Error('broken project');
  return project;
}

/** Files of one folder, by id, all in memory. */
function openShelf(dir, read, log, onWrite) {
  const items = new Map();
  for (const name of readdirSync(dir)) {
    const [, id] = SHELF_FILE_RE.exec(name) ?? [];
    if (!id) continue;
    try { items.set(id, read(join(dir, name), id)); } catch (err) { log(`skipped ${basename(dir)}/${name}: ${err.message}`); }
  }
  return {
    get: (id) => items.get(id),
    all: () => [...items.values()],
    /** Only inside a job. Never overwrites a file that could not be read. */
    async commit(item) {
      const file = join(dir, `${item.id}.json`);
      if (!items.has(item.id) && existsSync(file)) throw new Error(`unreadable file ${file}`);
      await writeAtomic(file, JSON.stringify(item));
      items.set(item.id, item);
      onWrite(item);
    },
  };
}

/** onWrite(run), onFlow(flow) and onProject(project) are called after every stored write. */
export function openStore({ home, log, onWrite, onFlow = () => {}, onProject = () => {} }) {
  const dir = join(home, 'runs');
  const fileOf = (id) => join(dir, `${id}.json`);
  const entries = new Map();
  const requests = new Map(); // request id -> HTTP reply body
  const flows = openShelf(join(home, 'flows'), readFlow, log, onFlow);
  const projects = openShelf(join(home, 'projects'), readProject, log, onProject);
  let tail = Promise.resolve();

  for (const name of readdirSync(dir)) {
    const id = name.slice(0, -'.json'.length);
    if (!name.endsWith('.json') || !RUN_ID_RE.test(id)) continue;
    try {
      const entry = readEntry(fileOf(id), id);
      entries.set(id, entry);
      for (const r of entry.meta.requests) requests.set(r.id, r.body);
    } catch (err) {
      log(`skipped ${name}: ${err.message}`);
    }
  }

  return {
    get: (id) => entries.get(id),
    all: () => [...entries.values()],
    flow: flows.get,
    /** Flows of one project, or all; by kind. */
    flows: (project = null) => flows.all().filter((f) => project === null || f.project === project).sort((a, b) => a.kind.localeCompare(b.kind, 'en')),
    commitFlow: flows.commit,
    project: projects.get,
    projects: projects.all,
    commitProject: projects.commit,
    /** Reply body of an earlier write with this request id. */
    replyOf: (id) => requests.get(id),
    /** Jobs run one after the other; a failed job does not stop the next one. */
    enqueue(job) {
      const result = tail.then(job);
      tail = result.catch(() => {});
      return result;
    },
    idle: () => tail,
    newRunId() {
      for (let n = 0; ; n += 1) {
        const size = n < 50 ? 3 : n < 100 ? 4 : 5;
        const id = `r${Array.from({ length: size }, () => randomInt(36).toString(36)).join('')}`;
        // The disk check protects files that could not be read.
        if (!entries.has(id) && !existsSync(fileOf(id))) return id;
      }
    },
    /** Only inside a job. Memory changes after the file is safe. `request`: {id, body}. */
    async commit(entry, request) {
      let dropped = [];
      if (request) {
        const list = [...entry.meta.requests, request];
        dropped = list.splice(0, Math.max(0, list.length - REQUESTS_MAX));
        entry = { ...entry, meta: { ...entry.meta, requests: list } };
      }
      await writeAtomic(fileOf(entry.run.id), JSON.stringify(entry));
      entries.set(entry.run.id, entry);
      for (const r of dropped) requests.delete(r.id);
      if (request) requests.set(request.id, request.body);
      onWrite(entry.run);
    },
  };
}
