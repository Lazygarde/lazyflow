// What the code looked like when a gate was asked, and which files are different now. Reads only, never writes to the repo.
import { execFile } from 'node:child_process';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';

const TIMEOUT_MS = 10000;
const CHUNK = 500; // paths per call

function git(cwd, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--literal-pathspecs', ...args], {
      cwd, timeout: TIMEOUT_MS, maxBuffer: 1 << 27, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin.on('error', () => {}); // git may end before it reads everything
    child.stdin.end(input ?? '');
  });
}
const line = async (...args) => (await git(...args)).trimEnd();
const chunks = (list) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

/** Blob ids of files that differ from HEAD: path -> id, null when the file is gone. */
async function dirtyFiles(root) {
  const out = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const dirty = {};
  const plain = [];
  for (const path of out.split('\0').filter(Boolean).map((entry) => entry.slice(3))) {
    const full = join(root, path);
    const stat = await lstat(full).catch(() => null);
    if (!stat) dirty[path] = null;
    else if (stat.isSymbolicLink()) dirty[path] = await line(root, ['hash-object', '--stdin'], await readlink(full));
    else if (stat.isDirectory()) dirty[path] = await line(full, ['rev-parse', 'HEAD']).catch(() => 'dir'); // submodule, nested repo
    else plain.push(path);
  }
  for (const part of chunks(plain)) {
    const ids = (await line(root, ['hash-object', '--stdin-paths'], `${part.join('\n')}\n`)).split('\n');
    part.forEach((path, i) => { dirty[path] = ids[i]; });
  }
  return dirty;
}

/** {root, head, dirty} of the repo around `cwd`, or null when there is none. */
export async function readState(cwd) {
  let root;
  try { root = await line(cwd, ['rev-parse', '--show-toplevel']); } catch { return null; }
  if (!root) return null;
  const head = await line(root, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => null); // null: no commit yet
  return { root, head, dirty: await dirtyFiles(root) };
}

/** The project a folder belongs to: the main folder of its repo, the same for every worktree and subfolder; else the folder itself. */
export async function projectOf(cwd) {
  try {
    return (await line(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).replace(/\/\.git$/, '');
  } catch { return realpath(cwd).catch(() => cwd); }
}

async function blobsAt(root, commit, paths) {
  const blobs = new Map();
  if (commit === null) return blobs;
  for (const part of chunks(paths)) {
    for (const entry of (await git(root, ['ls-tree', '-r', '-z', commit, '--', ...part])).split('\0').filter(Boolean)) {
      const tab = entry.indexOf('\t');
      blobs.set(entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2]);
    }
  }
  return blobs;
}

/** Paths whose content differs from `old`. A commit of the same content changes nothing. Throws when git cannot be read. */
export async function changedSince(old) {
  const now = await readState(old.root);
  if (!now) throw new Error(`no git repo in ${old.root}`);
  const paths = new Set([...Object.keys(old.dirty), ...Object.keys(now.dirty)]);
  if (old.head !== now.head) {
    const from = old.head ?? await line(old.root, ['hash-object', '-t', 'tree', '--stdin']);
    try {
      for (const path of (await git(old.root, ['diff', '--name-only', '--no-renames', '-z', from, now.head])).split('\0').filter(Boolean)) paths.add(path);
    } catch { return ['lịch sử git']; } // the old commit is gone
  }
  const list = [...paths];
  const before = await blobsAt(old.root, old.head, list);
  const after = await blobsAt(old.root, now.head, list);
  const idOf = (state, blobs, path) => (Object.hasOwn(state.dirty, path) ? state.dirty[path] : blobs.get(path) ?? null);
  return list.filter((path) => idOf(old, before, path) !== idOf(now, after, path)).sort();
}
