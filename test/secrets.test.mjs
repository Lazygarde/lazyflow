// Secrets never reach the evidence on disk. docs/EVIDENCE.md. Samples are built here, so that no scanner takes them for real ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FILE_MAX } from '../src/contract.mjs';
import { fromFile, logKeeper } from '../src/recorder.mjs';
import { HIDDEN, hideInArgs, hideSecrets, hideWords } from '../src/secrets.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const an = (n) => 'a1B2c3D4'.repeat(40).slice(0, n);
const hex = (n) => '0a1b2c3d4e5f6789'.repeat(20).slice(0, n);
const HEAD = (kind) => `-----BEGIN ${kind}PRIVATE KEY-----`;
const pem = (kind = 'RSA ', lines = 50, eol = '\n') => [HEAD(kind), ...Array(lines).fill(an(64)), 'Zz9=', `-----END ${kind}PRIVATE KEY-----`].join(eol);

test('known formats are hidden wherever they stand', () => {
  const tokens = [
    ...['ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_'].map((p) => p + an(36)), `github_pat_${an(22)}_${an(59)}`, `glpat-${an(20)}`,
    `sk-${an(48)}`, `sk-proj-${an(60)}`, `sk-ant-api03-${an(90)}-${an(6)}AA`, `sk_live_${an(24)}`, `rk_test_${an(24)}`, `whsec_${an(32)}`,
    `AKIA${'ABCD2345'.repeat(2)}`, `ASIA${'ABCD2345'.repeat(2)}`, `AIza${an(35)}`, `GOCSPX-${an(28)}`, `ya29.${an(60)}`,
    `xoxb-123456789012-${an(24)}`, `xapp-1-${an(30)}`, `npm_${an(36)}`, `pypi-${an(60)}`, `hf_${an(34)}`, `SG.${an(22)}.${an(43)}`,
    `123456789:AA${an(33)}`, `eyJ${an(20)}.eyJ${an(40)}.${an(43)}`,
  ];
  for (const t of tokens) {
    for (const [a, b] of [['', ''], ['got ', ' ok'], ['"', '"'], ['x=', '\n'], ['(', ')'], ['?k=', '&p=1'], ['dòng\\n', '\\n'], ['%3D', ''], ['\x1b[31m', '\x1b[0m']]) {
      assert.equal(hideSecrets(a + t + b), a + HIDDEN + b);
    }
  }
});

test('a value is hidden by its name, the name stays', () => {
  const p = 'hunter2';
  for (const [from, to] of [
    [`PASSWORD=${p}`, `PASSWORD=${HIDDEN}`], [`DB_PASS=${p} next`, `DB_PASS=${HIDDEN} next`], ['PASSWORD=123456', `PASSWORD=${HIDDEN}`],
    [`password: ${p}`, `password: ${HIDDEN}`], [`storePassword = "${p} b"`, `storePassword = "${HIDDEN}"`], [`{"password":"${p}\\"x","a":1}`, `{"password":"${HIDDEN}","a":1}`],
    [`"{\\"apiKey\\":\\"${p}\\",\\"a\\":1}"`, `"{\\"apiKey\\":\\"${HIDDEN}\\",\\"a\\":1}"`], [`{ token: '${p}', a: 1 }`, `{ token: '${HIDDEN}', a: 1 }`],
    [`{password=${p}, user=x}`, `{password=${HIDDEN}, user=x}`], [`'password' => '${p}'`, `'password' => '${HIDDEN}'`],
    [`GET /x?access_token=${p}&page=2`, `GET /x?access_token=${HIDDEN}&page=2`], [`client_secret=${hex(40)}`, `client_secret=${HIDDEN}`],
    [`AWS_SECRET_ACCESS_KEY=${an(20)}/${an(19)}`, `AWS_SECRET_ACCESS_KEY=${HIDDEN}`], [`API_KEY_PROD=${p}`, `API_KEY_PROD=${HIDDEN}`],
    [`tool --token ${p} --json`, `tool --token ${HIDDEN} --json`], [`tool --api-key='${p} b'`, `tool --api-key='${HIDDEN}'`],
    [`Authorization: Bearer ${an(12)}`, `Authorization: Bearer ${HIDDEN}`], [`authorization: Basic ${an(12)}==`, `authorization: Basic ${HIDDEN}`],
    [`sent bearer ${an(30)}.`, `sent bearer ${HIDDEN}`], [`x-api-key: ${p}`, `x-api-key: ${HIDDEN}`], [`Set-Cookie: sid=${p}; Path=/`, `Set-Cookie: ${HIDDEN}`],
    [`postgres://admin:${p}@db:5432/x`, `postgres://admin:${HIDDEN}@db:5432/x`], [`redis://:p@s#${p}@db/0`, `redis://:${HIDDEN}@db/0`], ['ftp://u:123456@h', `ftp://u:${HIDDEN}@h`],
    [`curl -s -u me:${p} https://x.test`, `curl -s -u me:${HIDDEN} https://x.test`], [`<password>${p}</password>`, `<password>${HIDDEN}</password>`],
    [`Authorization: ApiKey ${p}`, `Authorization: ${HIDDEN}`], [`-H 'Authorization: Bot ${p}' x`, `-H 'Authorization: ${HIDDEN}' x`], [`{"authorization":"Key ${p}","a":1}`, `{"authorization":"${HIDDEN}","a":1}`],
    [`Authorization: AWS4-HMAC-SHA256 Credential=a/b, Signature=${hex(64)}\nok`, `Authorization: ${HIDDEN}\nok`], [`Authorization: Digest username="u", response="${p}"\nok`, `Authorization: ${HIDDEN}\nok`],
    [`"set-cookie":["sid=${p}","b=${p}"],"a":1`, `"set-cookie":${HIDDEN},"a":1`], [`'set-cookie': [\n  'sid=${p}; Path=/',\n  'b=${p}'\n], a`, `'set-cookie': ${HIDDEN}, a`],
    [`SIGNING_KEY_BASE64=${p}`, `SIGNING_KEY_BASE64=${HIDDEN}`], [`API_KEY_B64=${p}`, `API_KEY_B64=${HIDDEN}`],
    [`password="${p}`, `password="${HIDDEN}`], [`//r.test/:_authToken=${p}`, `//r.test/:_authToken=${HIDDEN}`], [`https://hooks.slack.com/services/T0/B0/${an(24)}`, `https://hooks.slack.com/services/${HIDDEN}`],
  ]) {
    assert.equal(hideSecrets(from), to);
    assert.equal(hideSecrets(to), to, 'hiding twice changes nothing');
  }
});

test('what an agent writes: values are hidden, sentences stay', () => {
  const prose = ['Lỗi token: hết hạn sau login', 'Sửa secret: đọc từ env', 'mật khẩu, password: phải dài hơn', 'max token: 4096', '24b26cc: test 42/42'];
  prose.push('Fix login with password reset', 'Test login via password and OTP', 'login page password field empty', 'Bearer token expired after login', 'password: must be longer',
    'token: expired', 'Rotate the API key in CI', 'Authorization: header is dropped', 'authorization: basic auth fails', 'cookie: lost after login', 'password = empty is accepted');
  for (const [text, want] of [['login bob password hunter2', `login bob password ${HIDDEN}`], ['Authorization: Custom a1b2 c3', `Authorization: ${HIDDEN}`], ['authorization: basic hunter2', `authorization: basic ${HIDDEN}`]]) {
    assert.equal(hideInArgs(text), want);
    assert.equal(hideSecrets(text), want);
  }
  const args = { ref: 'r7k2/s1.1', note: `đăng nhập bằng password: hunter2`, evidence: `TOKEN=abc npm test; ghp_${an(36)}`, steps: prose.map((title) => ({ title })), n: 3, none: null };
  assert.deepEqual(hideInArgs(args), { ...args, note: `đăng nhập bằng password: ${HIDDEN}`, evidence: `TOKEN=${HIDDEN} npm test; ${HIDDEN}` });
});

test('private keys: real and escaped lines, a prefix on each line, no end', () => {
  for (const kind of ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ']) assert.equal(hideSecrets(`a\n${pem(kind)}\nb`), `a\n${HEAD(kind)} ${HIDDEN}\nb`);
  assert.equal(hideSecrets(`{"k":"${pem('', 25, '\\n')}\\n"}`), `{"k":"${HEAD('')} ${HIDDEN}\\n"}`);
  assert.ok(!hideSecrets(pem('RSA ', 50, '\n  | ')).includes(an(16)));
  assert.equal(hideSecrets(`${HEAD('')}\n${an(64)}\n${an(64)}\nTests: 3 passed`), `${HEAD('')} ${HIDDEN}\nTests: 3 passed`);
  const found = `src/a.mjs:3: ${HEAD('')}\nsrc/b.mjs:4: khác\nxong`;
  assert.equal(hideSecrets(found), found, 'one BEGIN line does not take the rest of the log');
  const open = '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----';
  assert.equal(hideSecrets(open), open);
});

test('commit ids and normal output stay as they are', () => {
  for (const line of [
    '24b26cc Add the overview', `commit ${hex(40)}`, `${hex(40)} refs/heads/main`, `index ${hex(7)}..${hex(9)} 100644`, `24b26cc..${hex(7)}  main -> main`, `HEAD is now at ${hex(12)} Fix token: refresh`.replace(': refresh', ' refresh'),
    `sha256:${hex(64)}`, `"integrity": "sha512-${an(86)}=="`, `Digest: ${hex(64)}`, '123e4567-e89b-12d3-a456-426614174000', `pkg@git+https://github.com/a/b.git#${hex(40)}`,
    'src/token.mjs:12:5', 'src/secrets.mjs | 12 +++--', 'max_tokens=4096', 'token count: 12', 'token: 12', 'tokens: 1200', '✔ hides the password (3.2ms)', 'ℹ pass 203', '# pass 203',
    'SyntaxError: Unexpected token: }', 'SyntaxError: Unexpected token = in JSON', 'Unexpected token: foo', 'Invalid password: must be longer', 'password: string;', 'token === undefined', 'const f = (token) => token + 1',
    'token = null', 'TOKEN=$GITHUB_TOKEN', 'password: ${{ secrets.PASS }}', '--token <token>', '--token is required', 'Password: ', 'Basic authentication', 'Bearer authentication-required',
    'https://user@host/x', 'git@github.com:a/b.git', 'http://localhost:4517/@x', 'http://localhost:4517?mail=a@b', 'http://127.0.0.1:4517', 'http://a.test:80\nb@c', 'docker run -u 1000:1000 x', 'PWD=/Users/x', 'task-a1b2c3d4e5f6a1b2c3d4e5f6', 'npm_config_registry=https://r.test',
    'sk-loading-indicator-container', 'cookie: accepted', 'cookie: []', 'authorization: required', 'curl -u me https://x.test', 'keyboard: vi', 'monkey=abc',
  ]) assert.equal(hideSecrets(line), line);
});

test('the words of a command: the whole value goes', () => {
  assert.deepEqual(hideWords(['env', "PASSWORD=it's a b", 'tool', '--token', 'a b', '--key-id', 'x', '--password', '--json']),
    ['env', `PASSWORD=${HIDDEN}`, 'tool', '--token', HIDDEN, '--key-id', 'x', '--password', '--json']);
  assert.deepEqual(hideWords(['sh', '-c', 'TOKEN=abc npm test']), ['sh', '-c', `TOKEN=${HIDDEN} npm test`]);
  assert.deepEqual(hideWords(['/usr/bin/curl', '-u', 'me:a b', '-H', 'X-Api-Key: abc']), ['/usr/bin/curl', '-u', `me:${HIDDEN}`, '-H', `X-Api-Key: ${HIDDEN}`]);
  assert.deepEqual(hideWords(['env', 'X=1', 'curl', '-su', 'me:hunter2', '-ume:hunter2', '--user=me:a b', 'https://x.test']),
    ['env', 'X=1', 'curl', '-su', `me:${HIDDEN}`, `-ume:${HIDDEN}`, `--user=me:${HIDDEN}`, 'https://x.test']);
  assert.deepEqual(hideWords(['docker', 'run', '-u', '1000:1000']), ['docker', 'run', '-u', '1000:1000']);
  assert.deepEqual(hideWords(['git', 'show', hex(40)]), ['git', 'show', hex(40)]);
});

test('a secret across a cut of a long log is not left in half', () => {
  const secrets = [`ghp_${an(36)}`, pem('RSA ', 100)];
  const [head, tail] = [20000, 30000];
  const half = /a1B2c3D4/;
  const fill = (n) => 'dòng log\n'.repeat(Math.ceil(n / 9)).slice(0, n);
  const check = (text, size) => {
    const log = logKeeper(head, tail);
    for (let i = 0; i < text.length; i += size) log.add(text.slice(i, i + size));
    const out = log.text();
    assert.doesNotMatch(out, half);
    assert.match(out, /\n\[cut \d+ characters\]\n/);
    assert.ok(out.length <= head + tail + 40);
  };
  for (const s of secrets) {
    for (const back of [1, 8, 20, 39, 3000]) {
      for (const total of [60000, 400000]) {
        for (const at of [head, head + 8192, total - tail, total - tail - 8192]) {
          const start = fill(at - Math.min(back, s.length - 1));
          check(`${start} ${s}\n${fill(total - start.length - s.length - 2)}`, 4001);
        }
      }
    }
  }
  // Many secrets shrink the text: what was cut off must not come back in.
  check(`x ghp_${an(36)}\n`.repeat(20000), 4001);
});

test('--file: text is hidden, other bytes are not touched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-secret-'));
  try {
    const read = (bytes) => { writeFileSync(join(dir, 'f'), bytes); return fromFile(join(dir, 'f'), 'done').bytes; };
    assert.equal(read(`\x1b[1mTOKEN=abc\x1b[0m\r\nxong`).toString(), `\x1b[1mTOKEN=${HIDDEN}\r\nxong`);
    const secret = Buffer.from('password=hunter2');
    for (const bytes of [
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), secret]), Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0xfe]), secret]), Buffer.from('\ufeffmột\r\n'),
    ]) assert.deepEqual(read(bytes), bytes);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hiding stays quick on the largest file', { timeout: 60000 }, () => {
  for (const part of ['x', 'eyJ', 'eyJaaaaaaaa.', 'token', 'token=', 'token: ', '--token ', '://', '://a:', '://a:b', 'curl ', 'curl -u ', 'cookie:', 'cookie: a', 'cookie:[', 'cookie: [a=', 'authorization: a ', 'authorization: a b"', '-', `${HEAD('')}\n`, `${HEAD('')}\n${an(64)}\n`, 'login a password ', '<a', '\\', '\\"', '"', 'token="\\', '[secret hidden]', 'sk-', 'Bearer ', ' ', '&a', '1', 'a_']) {
    const text = part.repeat(Math.ceil(FILE_MAX / Buffer.byteLength(part))).slice(0, FILE_MAX);
    const from = performance.now();
    hideSecrets(text);
    const ms = performance.now() - from;
    if (process.env.SHOW_MS) console.log(JSON.stringify(part.slice(0, 20)), Math.round(ms));
    assert.ok(ms < 8000, `${part}: ${ms} ms`);
  }
});
