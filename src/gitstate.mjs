// What the code looked like when a gate was asked, and which files are different now. Reads only, never writes to the repo.
import { execFile } from 'node:child_process';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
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

const NEW_FILE_MAX = 200000; // bytes of a file git does not know yet, above this only its size is shown
const NOT_SHOWN = 'không hiện nội dung';

/** The diff of a file git does not track, written like git would. */
async function newFile(root, path) {
  const full = join(root, path);
  const stat = await lstat(full).catch(() => null);
  if (!stat || stat.isDirectory()) return '';
  const head = `diff --git a/${path} b/${path}\nnew file mode ${stat.isSymbolicLink() ? '120000' : stat.mode & 0o111 ? '100755' : '100644'}\n`;
  if (!stat.isSymbolicLink() && stat.size > NEW_FILE_MAX) return `${head}Binary files /dev/null and b/${path} differ (${stat.size} byte, ${NOT_SHOWN})\n`;
  const bytes = stat.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full).catch(() => null);
  if (bytes === null) return '';
  if (bytes.includes(0)) return `${head}Binary files /dev/null and b/${path} differ\n`;
  if (!bytes.length) return head;
  const lines = bytes.toString('utf8').split('\n');
  const open = lines.at(-1) !== '';
  if (!open) lines.pop();
  return `${head}--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n${open ? '\\ No newline at end of file\n' : ''}`;
}

/**
 * What changed in the folder `cwd` since `old` (a readState): {state, files: number, mixed: [paths], text}, or null when that cannot be told.
 * `mixed`: files that were already edited before `old`; git keeps no copy of that moment, so those edits are in the text too.
 */
export async function diffSince(old, cwd) {
  const now = await readState(cwd);
  if (!old || !now) return null;
  // Another worktree of the same repo: its files were never part of the old state, only the commit is shared.
  const from = now.root === old.root ? old : { ...old, root: now.root, dirty: {} };
  const base = from.head ?? await line(now.root, ['hash-object', '-t', 'tree', '--stdin']);
  if (from.head !== null) try { await git(now.root, ['cat-file', '-e', base]); } catch { return null; } // another repo, or the commit is gone
  const paths = await changedSince(from);
  if (!paths.length) return { state: now, files: 0, mixed: [], text: '' };
  const text = [];
  for (const part of chunks(paths)) {
    text.push(await git(now.root, ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', base, '--', ...part]));
    const unknown = (await git(now.root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...part])).split('\0').filter(Boolean);
    for (const path of unknown) text.push(await newFile(now.root, path));
  }
  return { state: now, files: paths.length, mixed: paths.filter((p) => Object.hasOwn(from.dirty, p)), text: text.join('') };
}
