import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REQUESTS_MAX, RUN_ID_RE } from '../src/contract.mjs';
import { createRun, runCommand } from '../src/core.mjs';
import { homeFromEnv, makeHome, openStore, realHome } from '../src/store.mjs';

const homes = [];
after(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });
const tempHome = () => { homes.push(mkdtempSync(join(tmpdir(), 'wf-store-'))); return makeHome(homes.at(-1)); };

function open(home = tempHome()) {
  const logs = [];
  const writes = [];
  const store = openStore({ home, log: (t) => logs.push(t), onWrite: (run) => writes.push(run.seq) });
  return { home, logs, writes, store };
}
const ctx = () => ({ now: new Date().toISOString(), cwd: '/tmp', url: 'http://x' });
const add = (store, id, request) => store.enqueue(async () => {
  const { entry, body } = createRun(id, { goal: 'Việc', kind: 'test', steps: [{ id: 'a', title: 'Làm' }] }, ctx());
  await store.commit(entry, request && { id: request, body });
});
const note = (store, id, text, request) => store.enqueue(async () => {
  const { entry, body } = runCommand(store.get(id), 'note', { ref: `${id}/a.1`, note: text }, ctx());
  await store.commit(entry, { id: request, body });
});
const start = (store, id) => store.enqueue(() => store.commit(runCommand(store.get(id), 'start', { ref: `${id}/a` }, ctx()).entry));

test('a stored run is read back the same; folders and files are private', async () => {
  const a = open();
  await add(a.store, 'raaa', 'request-1');
  const file = join(a.home, 'runs/raaa.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(a.home, 'runs')).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(join(a.home, 'runs')), ['raaa.json']);
  const b = open(a.home);
  assert.deepEqual(b.store.get('raaa'), a.store.get('raaa'));
  assert.deepEqual(b.store.replyOf('request-1'), a.store.replyOf('request-1'));
  assert.deepEqual(a.writes, [1]);
});

test('broken files are logged, left alone and their id is not reused', () => {
  const home = tempHome();
  const bad = {
    'rbad.json': '{"v":1,"run"', 'rnew.json': '{"v":99,"run":{"id":"rnew"}}', 'rxyz.json': '{"v":1,"run":{"id":"rxyz"},"meta":{}}',
    'raaa.json.tmp': 'half', 'note.txt': 'x',
  };
  for (const [name, text] of Object.entries(bad)) writeFileSync(join(home, 'runs', name), text);
  const { store, logs } = open(home);
  assert.equal(store.all().length, 0);
  assert.equal(logs.length, 3);
  for (const [name, text] of Object.entries(bad)) assert.equal(readFileSync(join(home, 'runs', name), 'utf8'), text);
  assert.match(store.newRunId(), RUN_ID_RE);
});

test('a failed write changes nothing and the queue goes on', async () => {
  const { home, store, writes } = open();
  await add(store, 'raaa');
  await start(store, 'raaa');
  const before = store.get('raaa');
  chmodSync(join(home, 'runs'), 0o500);
  try {
    await assert.rejects(note(store, 'raaa', 'mất', 'request-1'), { code: 'EACCES' });
  } finally {
    chmodSync(join(home, 'runs'), 0o700);
  }
  assert.equal(store.get('raaa'), before);
  assert.equal(store.replyOf('request-1'), undefined);
  await note(store, 'raaa', 'được', 'request-1');
  assert.equal(store.get('raaa').run.steps[0].note, 'được');
  assert.deepEqual(writes, [1, 2, 3]);
});

test('only the last REQUESTS_MAX request ids are kept', async () => {
  const { home, store } = open();
  await add(store, 'raaa', 'request-new');
  await start(store, 'raaa');
  for (let i = 1; i <= REQUESTS_MAX; i += 1) await note(store, 'raaa', `n${i}`, `request-${i}`);
  for (const s of [store, open(home).store]) {
    assert.equal(s.get('raaa').meta.requests.length, REQUESTS_MAX);
    assert.equal(s.replyOf('request-new'), undefined);
    assert.ok(s.replyOf('request-1') && s.replyOf(`request-${REQUESTS_MAX}`));
  }
});

test('home path: symlinks resolved, also for a folder that does not exist yet', () => {
  const home = tempHome();
  const link = join(home, 'link');
  symlinkSync(join(home, 'runs'), link);
  assert.equal(realHome(join(link, 'x/y')), join(home, 'runs/x/y'));
  assert.equal(homeFromEnv({ WF_HOME: link }), join(home, 'runs'));
  assert.match(homeFromEnv({}), /\/\.lazyflow$/);
});
