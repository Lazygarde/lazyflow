import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as c from '../src/contract.mjs';
import { guideText, LIMITS_LINE } from '../src/guide.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const skill = read('../skill/SKILL.md');
const readme = read('../README.md');
const guide = guideText();
const lineCount = (text) => text.trimEnd().split('\n').length;

function checkNew({ goal, kind, steps }) {
  c.checkText('goal', goal); c.checkText('kind', kind);
  const seen = new Set();
  for (const s of steps) {
    assert.match(s.id, c.STEP_ID_RE);
    c.checkText('title', s.title, s.id);
    for (const dep of s.deps ?? []) assert.ok(seen.has(dep));
    if (s.accept) c.checkText('accept', s.accept, s.id);
    if (c.GATE_RE.test(s.title)) assert.equal(s.gate, true);
    seen.add(s.id);
  }
  const deps = steps.map((s) => String(s.deps));
  assert.ok(new Set(deps).size < deps.length, 'shows parallel steps');
}
function checkAsk({ q, why, options, rec }) {
  c.checkText('question', q); c.checkText('why', why);
  assert.ok(options.length >= c.COUNTS.options.min && rec in options);
  for (const o of options) { c.checkText('optionLabel', o.label); c.checkText('optionEffect', o.effect); }
}

test('examples in guide and skill are valid input', () => {
  const fromGuide = guide.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const fromSkill = [...skill.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]));
  for (const [first, second, ...rest] of [fromGuide, fromSkill]) {
    checkNew(first); checkAsk(second);
    assert.equal(rest.length, 0);
  }
});

test('guide and skill say what SPEC section 9 asks for', () => {
  assert.ok(guide.endsWith('\n') && !guide.endsWith('\n\n'));
  for (const text of [guide, skill]) {
    assert.ok(text.split('\n').some((l) => l.endsWith(LIMITS_LINE)), 'limits line');
    for (const word of ['wf new', 'wf start', 'wf done', 'wf fail', 'wf plan', 'wf ask', 'wf wait', 'wf finish', 'wf flow save', 'wf run', '--file', '--keep', '--no-flow', 'accept', 'wf brief', 'run_in_background', '-f <file>', 'heredoc', 'gate', 'deps', 'network_access=true', '--as']) {
      assert.ok(text.includes(word), word);
    }
    assert.match(text, /wf brief.*worker.*không `?wf new`?, không `?wf take/);
    const description = /description: `?(\[[^\n`]*)/.exec(text)[1];
    const [, ref, name] = c.AGENT_REF_RE.exec(description);
    c.parseRef(ref); c.checkText('agentName', name);
    assert.ok(text.includes(`Chạy wf brief ${ref}, báo bằng --as "${name}"`), 'same ref and name in the prompt');
    assert.equal(text, text.normalize('NFC'));
  }
});

test('SKILL.md: frontmatter, mark, size', () => {
  const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill);
  assert.match(front, /^name: wf$/m);
  const description = JSON.parse(/^description: (.*)$/m.exec(front)[1]);
  assert.ok(c.graphemes(description).length <= 60, description);
  assert.ok(body.split('\n').includes(c.SKILL_MARK));
  assert.ok(lineCount(skill) <= 105);
});

test('README.md: size and example guard', () => {
  assert.ok(lineCount(readme) <= 100);
  for (const [, block] of readme.matchAll(/```json\n([\s\S]*?)```/g)) JSON.parse(block).guard.forEach((g) => [g.match ?? g, g.step ?? ''].forEach((re) => new RegExp(re, 'i')));
  for (const word of ['wf install', 'wf uninstall', 'wf ui', '.stepgate.json', 'codex', 'pi', 'không phải lớp bảo mật', String(c.DEFAULT_PORT)]) assert.ok(readme.includes(word), word);
});
