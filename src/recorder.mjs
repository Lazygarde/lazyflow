// CLI side of evidence: run a command and keep its output, or read a file. docs/EVIDENCE.md.
import { isUtf8 } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { FILE_MAX, LOG_HEAD, LOG_TAIL, WfError, clip } from './contract.mjs';
import { typeOf } from './evidence.mjs';
import { HIDDEN, hideSecrets, hideWords } from './secrets.mjs';

const DRAIN_MS = 1000; // a daemon started by the command may keep the pipes open
const EDGE = 8192; // read past a cut, so that a secret across it is seen whole; longer than a private key
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\n]{0,2000}(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Text as a terminal shows it: no colours, progress lines only in their last state. */
export const plain = (text) => text.replace(ANSI_RE, '').split('\n')
  .map((line) => line.replace(/\r{1,9}$/, '').split('\r').at(-1)).join('\n')
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

/** Keeps the start and the end of a long output, without colours and secrets. */
export function logKeeper(head = LOG_HEAD, tail = LOG_TAIL) {
  const clean = (text) => hideSecrets(plain(text));
  let first = '';
  let last = '';
  let lost = 0;
  return {
    add(text) {
      const room = head + EDGE - first.length;
      if (room > 0) first += text.slice(0, room);
      last += text.slice(Math.max(room, 0));
      if (last.length > (tail + EDGE) * 2) { lost += last.length - tail - EDGE; last = last.slice(-tail - EDGE); }
    },
    text() {
      let [start, end] = [clean(first + (lost ? '' : last)), ''];
      if (lost) {
        // Half a secret may stand at the inner ends: these go, however short the rest has become.
        end = clean(last);
        lost += Math.min(EDGE, start.length) + Math.min(EDGE, end.length);
        [start, end] = [start.slice(0, -EDGE), end.slice(EDGE)];
      } else if (start.length > head + tail) {
        [start, end] = [start.slice(0, head), start.slice(head)];
      } else return start;
      const cut = lost + Math.max(0, start.length - head) + Math.max(0, end.length - tail);
      return `${start.slice(0, head)}\n[đã cắt ${cut} ký tự]\n${end.slice(Math.max(0, end.length - tail))}`;
    },
  };
}

/** The commit the command ran on, and whether files differed from it. */
function codeAt(cwd) {
  const git = (...args) => new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5000, maxBuffer: 1 << 26, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, out) => resolve(err ? null : out.trim()));
  });
  return Promise.all([git('rev-parse', '--short', 'HEAD'), git('status', '--porcelain')]).then(([head, status]) => ({ head, dirty: head === null ? null : status !== '' }));
}

/** Runs `words` without a shell, shows the output live. Returns the upload: {bytes, meta} and the exit code. */
export async function record(words, { cwd, stdout, stderr }) {
  const code = await codeAt(cwd);
  const started = Date.now();
  const log = logKeeper();
  const child = spawn(words[0], words.slice(1), { cwd, stdio: ['inherit', 'pipe', 'pipe'] });
  for (const [from, to] of [[child.stdout, stdout], [child.stderr, stderr]]) {
    const decoder = new StringDecoder('utf8');
    from.on('data', (chunk) => { to.write(chunk); log.add(decoder.write(chunk)); });
  }
  const forward = (signal) => child.kill(signal);
  const signals = ['SIGINT', 'SIGTERM'];
  for (const s of signals) process.on(s, forward);
  let exit;
  try {
    exit = await new Promise((resolve, reject) => {
      child.on('error', reject);
      const end = (value, signal) => resolve(value ?? 128 + (constants.signals[signal] ?? 0));
      child.on('close', end);
      child.on('exit', (value, signal) => setTimeout(end, DRAIN_MS, value, signal).unref());
    });
  } catch (err) {
    throw new WfError('E_USAGE', { what: `wf run: không chạy được ${words[0]} (${err.code})` });
  } finally {
    for (const s of signals) process.off(s, forward);
    child.stdout.destroy();
    child.stderr.destroy();
  }
  const ms = Date.now() - started;
  // Short: it travels in the URL, and only this much is stored.
  const cmd = clip(hideWords(words).map((w) => (/^[\w@%+=:,./-]+$/.test(w) || w === HIDDEN ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(' '), 200);
  return { exit, bytes: Buffer.from(log.text() || '(không in gì)\n'), meta: { source: 'run', name: `${basename(words[0])}.log`, cmd, exit, ms, ...code } };
}

/** Only text is changed: anything else would break. */
function hideBytes(bytes) {
  if (typeOf(bytes) !== 'text/plain' || !isUtf8(bytes)) return bytes;
  const text = bytes.toString('utf8');
  const hidden = hideSecrets(text);
  return hidden === text ? bytes : Buffer.from(hidden);
}

/** A file of the agent as an upload. */
export function fromFile(path, name) {
  let stat;
  try { stat = statSync(path); } catch { throw new WfError('E_USAGE', { what: `wf ${name}: không đọc được ${path}` }); }
  if (!stat.isFile() || stat.size === 0) throw new WfError('E_USAGE', { what: `wf ${name}: ${path} không phải file hoặc đang trống` });
  if (stat.size > FILE_MAX) throw new WfError('E_FILE_BIG', { file: basename(path), max: FILE_MAX / 1048576 });
  return { bytes: hideBytes(readFileSync(path)), meta: { source: 'file', name: basename(path), mtime: stat.mtime.toISOString() } };
}
