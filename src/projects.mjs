// What a project knows across jobs: rules (the owner approves them) and memos (agents write them, unread ones expire). Pure. docs/PROJECT.md.
// project = the stored form: { v, id, project, next, rules: [{ n, rules: [{ id, text }], why, run, at, by }], proposals, memos }; the last version of `rules` is the current one.
import { createHash } from 'node:crypto';
import {
  FLOW_DETAIL_RE, FLOW_VERSIONS_MAX, MEMOS_MAX, MEMO_DAYS, PROPOSALS_KEPT, PROPOSALS_OPEN_MAX, PROTOCOL, RULES_MAX, WfError, checkText, clip, flowKey,
} from './contract.mjs';
import { HIDDEN } from './secrets.mjs';

const DAY = 86400000;
export const projectId = (project) => createHash('sha256').update(project).digest('hex').slice(0, 12);
export const emptyProject = (project) => ({ v: PROTOCOL, id: projectId(project), project, next: 1, rules: [], proposals: [], memos: [] });
export const rulesOf = (p) => p.rules.at(-1)?.rules ?? [];
const ruleOf = (p, id) => {
  const rule = rulesOf(p).find((r) => r.id === id);
  if (!rule) throw new WfError('E_NO_RULE', { rule: clip(id, 20) || '(empty)' });
  return rule;
};

/** Text that later sessions will read: never with a secret (it is hidden before this). */
function lasting(field, value) {
  const text = checkText(field, value);
  if (text.includes(HIDDEN)) throw new WfError('E_SECRET', { field });
  return text;
}
function ruleText(p, value, but = null) {
  const text = lasting('rule', value);
  const [what] = FLOW_DETAIL_RE.exec(text) ?? [];
  if (what) throw new WfError('E_FLOW_DETAIL', { field: 'rule', what });
  const same = rulesOf(p).find((r) => r.id !== but && flowKey(r.text) === flowKey(text));
  if (same) throw new WfError('E_RULE_SAME', { rule: same.id });
  return text;
}

function withRules(p, rules, { why, run = null, by }, now) {
  if (rules.length > RULES_MAX) throw new WfError('E_RULE_FULL', { max: RULES_MAX });
  const version = { n: (p.rules.at(-1)?.n ?? 0) + 1, rules, why, run, at: now, by };
  return { ...p, rules: [...p.rules, version].slice(-FLOW_VERSIONS_MAX) };
}
/** The rule list after one change; `id` is used by a new rule. */
function changed(p, { action, rule, text }, id) {
  if (action === 'add') return [...rulesOf(p), { id, text }];
  ruleOf(p, rule);
  return action === 'drop' ? rulesOf(p).filter((r) => r.id !== rule) : rulesOf(p).map((r) => (r.id === rule ? { id: rule, text } : r));
}

/** `wf rule add|change|drop`: nothing changes until the owner says yes. The same proposal again is the same one. Returns {project, proposal, wrote}. */
export function proposeRule(p, { action, rule = null, text = null, why, run }, now) {
  if (!['add', 'change', 'drop'].includes(action)) throw new WfError('E_CMD', { what: `rule ${clip(action, 20)}` });
  const old = action === 'add' ? null : ruleOf(p, rule);
  const wanted = action === 'drop' ? null : ruleText(p, text);
  const reason = lasting('why', why);
  const key = (x) => [x.action, x.rule, x.text && flowKey(x.text)].join('\0');
  const twin = p.proposals.findLast((x) => key(x) === key({ action, rule, text: wanted }) && x.status !== 'accepted');
  if (twin?.status === 'open') return { project: p, proposal: twin, wrote: false };
  if (twin) throw new WfError('E_RULE_REFUSED', { proposal: twin.id, note: twin.note });
  const open = p.proposals.filter((x) => x.status === 'open');
  if (open.length >= PROPOSALS_OPEN_MAX) throw new WfError('E_RULE_WAIT', { count: open.length });
  if (action === 'add' && rulesOf(p).length + open.filter((x) => x.action === 'add').length >= RULES_MAX) throw new WfError('E_RULE_FULL', { max: RULES_MAX });
  const proposal = { id: `p${p.next}`, action, rule, text: wanted, was: old?.text ?? null, why: reason, run, at: now, status: 'open', note: null, closedAt: null };
  const closed = p.proposals.filter((x) => x.status !== 'open').slice(-PROPOSALS_KEPT);
  return { project: { ...p, next: p.next + 1, proposals: [...closed, ...open, proposal] }, proposal, wrote: true };
}

/** What the owner does on the page. Returns the new project. */
export function ownerAct(p, { action, proposal: id, rule, text, note, to, memo }, now) {
  if (action === 'accept' || action === 'refuse') {
    const mine = p.proposals.find((x) => x.id === id && x.status === 'open');
    if (!mine) throw new WfError('E_NO_PROPOSAL', { proposal: clip(id, 20) });
    const closed = { ...mine, status: action === 'accept' ? 'accepted' : 'refused', note: action === 'refuse' ? checkText('ownerNote', note) : null, closedAt: now };
    const next = { ...p, proposals: p.proposals.map((x) => (x === mine ? closed : x)) };
    if (action === 'accept' && mine.action !== 'drop') ruleText(p, mine.text, mine.rule); // the rules may have changed since
    return action === 'refuse' ? next : withRules(next, changed(p, mine, `l${mine.id.slice(1)}`), { why: mine.why, run: mine.run, by: 'agent' }, now);
  }
  if (action === 'memo-drop') return dropMemo(p, memo);
  if (action === 'memo-keep') return touchMemo(p, memoOf(p, memo), now, 0).project;
  if (action === 'revert') {
    const old = p.rules.find((v) => v.n === to);
    if (!old || old === p.rules.at(-1)) throw new WfError('E_NO_VERSION', { kind: 'rules', n: clip(to, 10) });
    return withRules(p, old.rules, { why: `The owner went back to v${to}`, by: 'owner' }, now);
  }
  if (!['add', 'change', 'drop'].includes(action)) throw new WfError('E_CMD', { what: clip(action, 20) || '(empty)' });
  const wanted = action === 'drop' ? null : ruleText(p, text, action === 'change' ? rule : null);
  const old = action === 'add' ? null : ruleOf(p, rule);
  if (old && old.text === wanted) throw new WfError('E_RULE_SAME', { rule });
  return withRules({ ...p, next: p.next + 1 }, changed(p, { action, rule, text: wanted }, `l${p.next}`), { why: 'Changed by the owner', by: 'owner' }, now);
}

// ---- memos

const lastUse = (m) => Math.max(Date.parse(m.at), Date.parse(m.readAt ?? m.at));
export const expiresAt = (m) => new Date(lastUse(m) + MEMO_DAYS * DAY).toISOString();
export const isLive = (m, now) => expiresAt(m) > now;
/** Memos still in use, last used first. */
export const liveMemos = (p, now) => p.memos.filter((m) => isLive(m, now)).sort((a, b) => lastUse(b) - lastUse(a));
const memoOf = (p, id) => {
  const memo = p.memos.find((m) => m.id === id);
  if (!memo) throw new WfError('E_NO_MEMO', { memo: clip(id, 20) || '(empty)' });
  return memo;
};

/** The same title again replaces the text, so a memo that became wrong is corrected in place. Returns {project, memo}. */
export function saveMemo(p, { title, text, run }, now) {
  const name = lasting('memoTitle', title);
  const old = p.memos.find((m) => flowKey(m.title) === flowKey(name));
  const memo = { id: old?.id ?? `m${p.next}`, title: name, text: lasting('memo', text), run, at: now, readAt: old?.readAt ?? null, reads: old?.reads ?? 0 };
  if (!(old && isLive(old, now)) && liveMemos(p, now).length >= MEMOS_MAX) throw new WfError('E_MEMO_FULL', { max: MEMOS_MAX });
  // Expired ones stay a while for the owner to see, then go.
  const rest = p.memos.filter((m) => m !== old && Date.parse(expiresAt(m)) + 2 * MEMO_DAYS * DAY > Date.parse(now));
  return { project: { ...p, next: old ? p.next : p.next + 1, memos: [...rest, memo] }, memo };
}
/** Only opening a memo counts as use; seeing its title in a list does not. */
export function readMemo(p, id, now) {
  return touchMemo(p, memoOf(p, id), now, 1);
}
function touchMemo(p, old, now, reads) {
  const memo = { ...old, readAt: now, reads: old.reads + reads };
  return { project: { ...p, memos: p.memos.map((m) => (m === old ? memo : m)) }, memo };
}
export function dropMemo(p, id) {
  const memo = memoOf(p, id);
  return { ...p, memos: p.memos.filter((m) => m !== memo) };
}

// ---- texts for agents

const TITLES_MAX = 15;
/** What every agent of the project is told: at session start, by `wf new` and by `wf brief`. */
export function projectLines(p, now) {
  const rules = rulesOf(p);
  const memos = liveMemos(p, now);
  return [
    ...(rules.length ? ['Project rules, approved by the owner, follow them. They never loosen a gate or the guard:', ...rules.map((r) => `- ${r.text}`)] : []),
    ...(memos.length ? [`Memos of earlier sessions, approved by nobody, check before you trust one. Open with wf memo <id>: ${memos.slice(0, TITLES_MAX).map((m) => `${m.id} ${m.title}`).join('; ')}${memos.length > TITLES_MAX ? `; and ${memos.length - TITLES_MAX} more, see wf memo` : ''}`] : []),
  ];
}
const WORDS = { add: 'add', change: 'change', drop: 'drop' };
const proposalLine = (x) => `${x.id} ${WORDS[x.action]}${x.rule ? ` ${x.rule}` : ''}${x.text ? `: ${x.text}` : `: ${x.was}`}`;
/** `wf rule`. */
export const ruleLines = (p) => {
  const lines = [
    ...rulesOf(p).map((r) => `${r.id} ${r.text}`),
    ...p.proposals.filter((x) => x.status === 'open').map((x) => `waiting for the owner: ${proposalLine(x)}`),
    ...p.proposals.filter((x) => x.status === 'refused').slice(-5).map((x) => `declined: ${proposalLine(x)} (${x.note})`),
  ];
  return lines.length ? lines : ['no rules yet'];
};
/** `wf memo`. */
export const memoLines = (p, now) => {
  const memos = liveMemos(p, now);
  return memos.length ? memos.map((m) => `${m.id} ${m.title}`) : ['no memos yet'];
};
export const proposedLine = (x) => `proposed ${proposalLine(x)}. It counts once the owner approves; go on with your work`;

/** For the page and the CLI. */
export const projectView = (p) => ({ ...p, memos: p.memos.map((m) => ({ ...m, expiresAt: expiresAt(m) })) });
