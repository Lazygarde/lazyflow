// Evidence files on the server side: what a file is, and where it is kept. docs/EVIDENCE.md.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DIFF_FILE_MAX, DIFF_MAX, TAIL_LINES, clip, parseDiff, plural } from './contract.mjs';
import { hideSecrets } from './secrets.mjs';

const MAGIC = [
  ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/gif', (b) => /^GIF8[79]a/.test(b.toString('latin1', 0, 6))],
  ['image/webp', (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
];
/** By content, never by name: the page that shows a file also has the button that approves. All the rest is plain text. */
export const typeOf = (bytes) => MAGIC.find(([, is]) => is(bytes))?.[0] ?? 'text/plain';
export const shaOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Last lines of a text file, so the page shows the result without opening it. */
export function tailOf(bytes) {
  const lines = bytes.subarray(-8192).toString('utf8').split('\n').map((l) => clip(l, 160)).filter(Boolean);
  return lines.slice(-TAIL_LINES);
}

const CUT = (n) => `[cut ${n} characters]\n`;
/** Whole files while there is room; of the others the name stays. */
function capDiff(text) {
  let room = DIFF_MAX;
  return text.split(/^(?=diff --git )/m).map((part) => {
    const at = part.search(/^@@/m);
    const max = Math.min(DIFF_FILE_MAX, room);
    if (at < 0 || part.length <= max) { room -= part.length; return part; }
    const kept = part.slice(0, Math.max(at, part.lastIndexOf('\n', max) + 1));
    room -= kept.length;
    return `${kept}${kept.length === at ? '@@\n' : ''}${CUT(part.length - kept.length)}`;
  }).join('');
}

/** The diff of a gate as a stored file: {bytes, name, tail}. `diff` = diffSince. */
export function diffFile({ files, mixed, text }) {
  const parts = parseDiff(text);
  const sum = (key) => parts.reduce((n, f) => n + f[key], 0);
  const more = mixed.length > 3 ? ` and ${mixed.length - 3} more` : '';
  return {
    bytes: Buffer.from(capDiff(hideSecrets(text))),
    name: files ? `${plural(files, 'file')}, +${sum('add')} −${sum('del')}` : 'No code changed',
    tail: mixed.length ? [`Includes edits from before this job: ${mixed.slice(0, 3).join(', ')}${more}`] : [],
  };
}

export const filesDir = (home, run) => join(home, 'files', run);
export const filePath = (home, run, id) => join(filesDir(home, run), id);
export const makeFilesDir = (home, run) => mkdir(filesDir(home, run), { recursive: true, mode: 0o700 });
export const readEvidence = (home, run, id) => readFile(filePath(home, run, id));
export const dropFiles = (home, run) => rm(filesDir(home, run), { recursive: true, force: true });
