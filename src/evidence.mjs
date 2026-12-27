// Evidence files on the server side: what a file is, and where it is kept. docs/EVIDENCE.md.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { TAIL_LINES, clip } from './contract.mjs';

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

export const filesDir = (home, run) => join(home, 'files', run);
export const filePath = (home, run, id) => join(filesDir(home, run), id);
export const makeFilesDir = (home, run) => mkdir(filesDir(home, run), { recursive: true, mode: 0o700 });
export const readEvidence = (home, run, id) => readFile(filePath(home, run, id));
export const dropFiles = (home, run) => rm(filesDir(home, run), { recursive: true, force: true });
