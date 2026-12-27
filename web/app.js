// lazyflow page. Pure functions first (tested in Node), the DOM only below start().
import {
  APP, DIFF_SOURCE, HEADER, LABELS, LIMITS, MEMO_DAYS, SILENT_MS, checkText, diffOf, filesOf, graphemes, missingProof, parseDiff, plural, reopenReason,
} from '../src/contract.mjs';

const MIN = 60000;
const ms = (iso) => Date.parse(iso);
const sameDay = (iso, at) => new Date(iso).toDateString() === new Date(at).toDateString();

/** Default run: newest with an open decision, else newest active, else newest. `runs` is newest first. */
export const pickRun = (runs) =>
  (runs.find((r) => r.open > 0) ?? runs.find((r) => r.status === 'active') ?? runs[0])?.id ?? null;

export function duration(value) {
  const total = Math.max(0, Math.floor(value / MIN));
  if (total < 1) return '<1 min';
  const [d, h, m] = [Math.floor(total / 1440), Math.floor(total / 60) % 24, total % 60];
  const parts = d ? [[d, 'd'], [h, 'h']] : [[h, 'h'], [m, 'min']];
  return parts.filter(([n]) => n).map(([n, unit]) => `${n} ${unit}`).join(' ');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Local clock, with the date when it is another day than `now`. */
export function clock(iso, now) {
  const [a, b] = [new Date(iso), new Date(now)];
  const two = (n) => String(n).padStart(2, '0');
  const time = `${two(a.getHours())}:${two(a.getMinutes())}`;
  return a.toDateString() === b.toDateString() ? time : `${a.getDate()} ${MONTHS[a.getMonth()]} ${time}`;
}

export const stepState = (s) => (s.waiting ? 'waiting' : s.ready ? 'ready' : s.status);
export const stepLabel = (s) => (s.waiting ? LABELS.waiting : s.ready ? LABELS.ready : LABELS.step[s.status]);

/** Whole minutes without a sign of life, or null when the step is not silent. */
export function silentMinutes(run, step, now) {
  if (run.status !== 'active' || step.status !== 'running' || step.waiting || !step.signalAt) return null;
  const quiet = now - ms(step.signalAt);
  return quiet >= SILENT_MS ? Math.floor(quiet / MIN) : null;
}

/** Steps by layer; the plan order is kept inside a column. */
export function columns(steps) {
  const out = [];
  for (const s of steps) (out[s.layer] ??= []).push(s);
  return out.filter(Boolean);
}

/** Width class of a column: a step in progress needs room, a quiet one (done, skipped, pending) does not. */
export function columnClass(col) {
  const states = col.map(stepState);
  if (states.some((s) => ['running', 'waiting', 'failed'].includes(s))) return 'col wide';
  return states.includes('ready') ? 'col next' : 'col';
}

/** Columns with more than half of their width outside the view, per side. All are {left, right}. */
export function hiddenColumns(view, cols) {
  const middles = cols.map((c) => (c.left + c.right) / 2);
  return { before: middles.filter((x) => x < view.left).length, after: middles.filter((x) => x > view.right).length };
}

/** The one line of a page without a run, or null. A lost server means nobody knows whether runs exist. */
export function emptyText({ runs, run, sel, lost, error }) {
  if (run) return null;
  if (lost && !runs?.length) return 'Connection lost';
  if (error) return null;
  if (!runs || sel) return 'Loading';
  return runs.length ? null : 'No runs yet';
}

export const liveCards = (run, step) => (run.status === 'active' && step.status === 'running'
  ? run.agents.filter((a) => a.step === step.id && a.try === step.try && a.status === 'running') : []);

const number = (d) => Number(d.id.split('-d')[1]);
export const openDecisions = (run) => run.decisions.filter((d) => d.status === 'open')
  .sort((a, b) => ms(a.askedAt) - ms(b.askedAt) || number(a) - number(b));

/** What the owner decided, in one line, or null. */
export function answerText(d) {
  if (!d?.answer) return null;
  const { option, note } = d.answer;
  return [option === null ? null : d.options[option]?.label, note].filter(Boolean).join('. Note: ');
}

export const EVENT_LABELS = Object.freeze({
  start: 'Started', note: 'Note', done: LABELS.step.done, fail: LABELS.step.failed, skip: LABELS.step.skipped,
  retry: 'Again', reopen: 'You reopened', reset: 'Again after an earlier step', ask: 'Asked you', gate: 'Asked for approval', stale: 'Approval expired', answer: 'You decided',
});

/** Events of the run itself, not of one step. */
export const RUN_EVENT_LABELS = Object.freeze({ new: 'Run created', plan: 'Plan changed', finish: 'Run done', cancel: 'Run cancelled' });

/** All events, newest first: [{key, seq, at, type, step, title, label, text}]. Text that only repeats the goal or the question is left out. */
export function feed(run) {
  const titles = new Map(run.steps.map((s) => [s.id, s.title]));
  const decisions = new Map(run.decisions.map((d) => [d.id, d]));
  return run.events.map((ev, i) => ({
    key: `${ev.seq}:${i - run.events.findIndex((x) => x.seq === ev.seq)}`, seq: ev.seq, // events of one write share their seq
    at: ev.at, type: ev.type, step: titles.has(ev.step) ? ev.step : null, title: titles.get(ev.step) ?? ev.step,
    label: EVENT_LABELS[ev.type] ?? RUN_EVENT_LABELS[ev.type] ?? ev.type,
    text: ev.type === 'new' || ev.type === 'gate' ? null : ev.type === 'answer' ? answerText(decisions.get(ev.decision)) ?? ev.text : ev.text,
  })).reverse();
}

/** Runs for the side list, the ones that wait for the owner first: [{name, runs}]. */
export function groupRuns(runs) {
  const of = (r) => (r.open > 0 ? 0 : r.status === 'active' ? 1 : 2);
  return ['Waiting for you', 'Running', 'Closed'].map((name, i) => ({ name, runs: runs.filter((r) => of(r) === i) })).filter((g) => g.runs.length);
}

/** How long the run took; saving its flow later does not count. */
export const spent = (run, now) => {
  const end = run.events.findLast((ev) => ev.type === 'finish' || ev.type === 'cancel');
  return (run.status === 'active' ? now : ms(end?.at ?? run.updatedAt)) - ms(run.createdAt);
};

export const projectName = (cwd) => cwd?.split('/').filter(Boolean).at(-1) ?? '';

/** Everything with a run or a flow (or rules), by name: [{path, name, open}]. Two folders with one name also show their parent. */
export function projectList(runs, flows) {
  const paths = [...new Set([...runs, ...flows].map((x) => x.project))];
  const names = paths.map(projectName);
  return paths.map((path, i) => ({
    path, name: names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : path.split('/').filter(Boolean).slice(-2).join('/'),
    open: totalOpen(runs.filter((r) => r.project === path)),
  })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

/** Lanes of the overview, in reading order. The same rule counts the tiles and fills the columns. */
export const LANES = Object.freeze([
  Object.freeze({ id: 'wait', name: LABELS.waiting }), Object.freeze({ id: 'run', name: LABELS.run.active }),
  Object.freeze({ id: 'stuck', name: 'Stuck / failed' }), Object.freeze({ id: 'done', name: 'Done today' }),
]);

/** List items whose snapshot the overview needs: every active run, what closed today, and what changed since the last visit (ms, or null). */
export const watchedRuns = (runs, at, since = null) => runs.filter((r) => r.status === 'active' || sameDay(r.updatedAt, at) || (since !== null && ms(r.updatedAt) > since));

export const AWAY_MS = 300000; // a shorter absence is still the same visit
/** The visit at the time `at`: {since: end of the visit before or null, left: last time the page was seen}. `stored` = the one before, or null. */
export const visit = (stored, at) => ({ since: stored && at - stored.left >= AWAY_MS ? stored.left : stored?.since ?? null, left: at });

/** What the owner missed since the time `since`: {done: runs, failed: [{run, step}], asked: number}. By the time of each event, so old news never comes back. */
export function missed(runs, since) {
  const after = (iso) => since !== null && ms(iso) > since;
  return {
    done: runs.filter((run) => run.status === 'done' && after(finishedAt(run))),
    failed: runs.flatMap((run) => (run.status === 'active' ? run.steps : []).filter((s) => s.status === 'failed' && after(s.endedAt)).map((step) => ({ run, step }))),
    asked: runs.flatMap(openDecisions).filter((d) => after(d.askedAt)).length,
  };
}

/** Minutes since anything happened in an active run where no step runs and nothing is asked, or null: its agent may have stopped. */
export function idleMinutes(run, at) {
  if (run.status !== 'active' || openDecisions(run).length || run.steps.some((s) => s.status === 'running')) return null;
  const quiet = at - ms(run.updatedAt);
  return quiet >= SILENT_MS ? Math.floor(quiet / MIN) : null;
}

const finishedAt = (run) => run.events.findLast((ev) => ev.type === 'finish')?.at ?? run.updatedAt;

/** Lane of a run at the time `at`, or null when the overview does not show it. */
export function laneOf(run, at) {
  if (run.status !== 'active') return run.status === 'done' && sameDay(finishedAt(run), at) ? 'done' : null;
  if (openDecisions(run).length) return 'wait';
  const stuck = idleMinutes(run, at) !== null || run.steps.some((s) => s.status === 'failed' || silentMinutes(run, s, at) !== null);
  return stuck ? 'stuck' : 'run';
}

/** Map lane id -> runs. Open runs keep their place while they work: newest created first. Done: last finished first. */
export function lanes(runs, at) {
  const by = (time) => (a, b) => ms(time(b)) - ms(time(a)) || a.id.localeCompare(b.id);
  return new Map(LANES.map(({ id }) => [id, runs.filter((r) => laneOf(r, at) === id).sort(by(id === 'done' ? finishedAt : (r) => r.createdAt))]));
}

/** Steps worth a line on the card of a run: at work, waiting or failed; else the ones that can start. */
export function cardSteps(run) {
  if (run.status !== 'active') return [];
  const now = run.steps.filter((s) => ['running', 'waiting', 'failed'].includes(stepState(s)));
  return now.length ? now : run.steps.filter((s) => s.ready);
}

/** A message the owner can paste into the session of the agent when a run is stuck or a step was sent back; else null. */
export function nudgeText(run, at) {
  if (run.status !== 'active') return null;
  const back = run.steps.filter((s) => s.status === 'pending' && reopenReason(run, s) !== null).map((s) => `I reopened "${s.title}": ${reopenReason(run, s)}`);
  const stuck = laneOf(run, at) !== 'stuck' ? [] : run.steps.flatMap((s) => {
    const quiet = silentMinutes(run, s, at);
    return s.status === 'failed' ? `"${s.title}" failed: ${s.reason}` : quiet !== null ? `"${s.title}" quiet for ${duration(quiet * MIN)}` : [];
  });
  const why = [...back, ...stuck];
  if (!why.length && idleMinutes(run, at) !== null) why.push(`no step is running, quiet for ${duration(idleMinutes(run, at) * MIN)}`);
  return why.length ? `Go on with run ${run.id}: ${why.join('; ')}. Run wf status ${run.id} first; in another session, wf take ${run.id}.` : null;
}

export const FEED_KINDS = Object.freeze({ all: null, ask: ['ask', 'gate', 'stale', 'answer', 'reopen'], fail: ['fail', 'stale'] });
/** Events of many runs in one list, newest first; `kind` is a key of FEED_KINDS. */
export const mergedFeed = (runs, kind = 'all') => runs
  .flatMap((run) => feed(run).map((ev) => ({ ...ev, key: `${run.id}:${ev.key}`, run })))
  .filter((ev) => !FEED_KINDS[kind] || FEED_KINDS[kind].includes(ev.type))
  .sort((a, b) => ms(b.at) - ms(a.at)); // stable: events of one write keep their order

/** Address of a view: nothing = the overview; `run`, `flow` or `rules` '' = that list without a choice yet. */
export function pageUrl({ project, sel, view, flowId, book }) {
  const query = new URLSearchParams();
  if (project) query.set('project', project);
  if (view === 'rules') query.set('rules', book ?? ''); else if (view === 'flows') query.set('flow', flowId ?? ''); else if (view === 'runs') query.set('run', sel ?? '');
  return `?${query}`;
}
export function readUrl(search) {
  const query = new URLSearchParams(search);
  const view = query.has('rules') ? 'rules' : query.has('flow') ? 'flows' : query.has('run') ? 'runs' : 'home';
  return { project: query.get('project') || null, sel: query.get('run') || null, view, flowId: query.get('flow') || null, book: query.get('rules') || null };
}

export const STATS_MIN = 3; // runs before one step is called the slowest
/** What the runs say about one step of a flow, in words. `s` = its line in the stats, `used` = number of runs. */
export function statText(s, used) {
  if (!s || !used) return null;
  return [
    s.workMs !== null && `works ${duration(s.workMs)}`, s.waitMs !== null && `waits for you ${duration(s.waitMs)}`,
    s.redo > 0 && `done again in ${s.redo}/${used} runs`, s.refused > 0 && `declined in ${s.refused}/${used} runs`, s.skipped > 0 && `skipped in ${s.skipped}/${used} runs`,
  ].filter(Boolean).join(' · ') || null;
}
/** Id of the step that takes the most time, when there are enough runs to say so. */
export function slowestStep({ used, steps }) {
  const timed = steps.filter((s) => s.workMs !== null);
  if (used < STATS_MIN || timed.length < 2) return null;
  const top = timed.reduce((a, b) => (b.workMs > a.workMs ? b : a));
  return top.workMs >= MIN ? top.id : null;
}

/** Steps that run again when `id` is reopened: every later one that has started. */
export function rerunBy(run, id) {
  const found = new Set([id]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const s of run.steps) if (s.deps.some((d) => found.has(d))) found.add(s.id);
  }
  return run.steps.filter((s) => s.id !== id && found.has(s.id) && s.status !== 'pending');
}

/** Events of a step by try, newest try first, oldest event first: [{try, items: [{at, type, label, text, evidence}]}]. */
export function history(run, stepId) {
  const tries = new Map();
  const decisions = new Map(run.decisions.map((d) => [d.id, d]));
  for (const ev of run.events) {
    if (ev.step !== stepId) continue;
    if (!tries.has(ev.try)) tries.set(ev.try, []);
    const text = ev.type === 'answer' ? answerText(decisions.get(ev.decision)) ?? ev.text : ev.text;
    tries.get(ev.try).push({ at: ev.at, type: ev.type, label: EVENT_LABELS[ev.type] ?? ev.type, text, evidence: ev.evidence });
  }
  return [...tries].sort(([a], [b]) => b - a).map(([n, items]) => ({ try: n, items }));
}

/** Evidence as [{text, href|null}]; only http:// and https:// become links. */
export function linkParts(text) {
  const out = [];
  let from = 0;
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"]+/gi)) {
    let url = m[0].replace(/[.,;:!?'”’]+$/u, '');
    if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1);
    if (!URL.canParse(url)) continue;
    if (m.index > from) out.push({ text: text.slice(from, m.index), href: null });
    out.push({ text: url, href: url });
    from = m.index + url.length;
  }
  if (from < text.length) out.push({ text: text.slice(from), href: null });
  return out;
}

/** The field may hold line breaks (paste, Enter); the contract wants one line. */
export const cleanNote = (text) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').normalize('NFC').trim();
export const noteLength = (text) => graphemes(cleanNote(text)).length;

/** Body of an answer without its request id. Throws WfError when the note breaks the contract. */
export function answerBody(option, text) {
  const note = cleanNote(text);
  return { option, note: note || option === null ? checkText('ownerNote', note) : null };
}

/** Refusing without a word leaves the agent guessing: the server says no, the page says it first. */
export const needsReason = (d, option, text) => d.kind !== 'ask' && option === 1 && !cleanNote(text);

/** A named rule or server error. A timeout is a DOMException, whose `code` is a number: that is a lost request. */
export const isServerError = (err) => typeof err.code === 'string';

export const totalOpen = (runs) => runs.reduce((n, r) => n + r.open, 0);
export const pageTitle = (runs, run) => {
  const open = totalOpen(runs);
  return open ? `(${open}) Needs your decision` : run ? `${run.goal} · ${APP}` : APP;
};

/** Why the last request for approval of a waiting gate no longer counts, or null. */
export const staleText = (run, step) => {
  if (!step.gate || step.status !== 'pending' || step.waiting) return null;
  const last = run.events.findLast((ev) => ev.step === step.id && ev.try === step.try);
  return last?.type === 'stale' ? last.text : null;
};

export const cancelText = (run) => (run.status === 'cancelled'
  ? run.events.findLast((ev) => ev.type === 'cancel')?.text ?? null : null);

/** What stands behind a gate: every closed step before it, with its files. {steps: [{step, files}], files, bare: titles without a file}. */
export function proofBefore(run, id) {
  const byId = new Map(run.steps.map((s) => [s.id, s]));
  const found = new Set();
  const visit = (x) => { for (const dep of byId.get(x)?.deps ?? []) if (!found.has(dep)) { found.add(dep); visit(dep); } };
  visit(id);
  const steps = run.steps.filter((s) => found.has(s.id) && s.status === 'done').map((step) => ({ step, files: filesOf(run, step) }));
  return { steps: steps.filter((x) => x.files.length), files: steps.reduce((n, x) => n + x.files.length, 0), bare: steps.filter((x) => !x.files.length).map((x) => x.step.title) };
}

/** Recorded commands whose latest run failed, among the files of `proofBefore`. */
export function failedCommands({ steps }) {
  return steps.flatMap(({ files }) => {
    const last = new Map();
    for (const f of files) if (f.source === 'run') last.set(f.cmd, f.exit);
    return [...last].filter(([, exit]) => exit !== 0).map(([cmd]) => cmd);
  });
}

/** Who made a file, and what makes it weak. */
export const fileFacts = (f) => [
  { run: 'recorded by wf', [DIFF_SOURCE]: 'taken by wf at the request' }[f.source] ?? 'handed in by the agent',
  f.head && `${f.head}${f.dirty ? ' + uncommitted' : ''}`,
  f.source === 'run' && duration(f.ms),
  f.gone && 'file cleaned up',
].filter(Boolean).join(' · ');

/** The flow line under the goal: {name, change}, or null when the job follows and leaves no flow. */
export function flowText(run) {
  const { base, saved, why } = run.flow ?? {};
  if (!base && !saved) return null;
  const moved = saved && base && saved !== base;
  return { name: `Flow ${run.kind} v${moved ? `${base} → v${saved}` : saved ?? base}`, change: saved ? `v${saved}: ${why}` : null };
}

/** Steps added, dropped and changed between two versions of a flow, in words. */
export function flowChanges(old, next) {
  if (!old) return [];
  const before = new Map(old.steps.map((s) => [s.id, s]));
  const after = new Set(next.steps.map((s) => s.id));
  return [
    ...next.steps.filter((s) => !before.has(s.id)).map((s) => `Added: ${s.title}`),
    ...old.steps.filter((s) => !after.has(s.id)).map((s) => `Dropped: ${s.title}`),
    ...next.steps.flatMap((s) => {
      const was = before.get(s.id);
      if (!was) return [];
      return [
        was.title !== s.title && `Changed: ${was.title} → ${s.title}`,
        was.accept !== s.accept && `Done when (${s.title}): ${s.accept ?? 'removed'}`,
        String(was.proof) !== String(s.proof) && `Evidence (${s.title}): ${s.proof.map((kind) => LABELS.proof[kind]).join(', ') || 'removed'}`,
        was.gate !== s.gate && `${s.gate ? 'Gate added' : 'Gate removed'}: ${s.title}`,
        String(was.deps) !== String(s.deps) && `Order changed: ${s.title}`,
      ].filter(Boolean);
    }),
  ];
}

/** Rules added, dropped and changed between two versions, in words. */
export function ruleChanges(old, next) {
  const before = new Map((old?.rules ?? []).map((r) => [r.id, r.text]));
  const after = new Set(next.rules.map((r) => r.id));
  return [
    ...next.rules.filter((r) => !before.has(r.id)).map((r) => `Added: ${r.text}`),
    ...[...before].filter(([id]) => !after.has(id)).map(([, text]) => `Dropped: ${text}`),
    ...next.rules.filter((r) => before.has(r.id) && before.get(r.id) !== r.text).map((r) => `Changed: ${before.get(r.id)} → ${r.text}`),
  ];
}
/** Rule proposals that wait for the owner, oldest first: [{book, x}]. `books` = projects with their rules and memos. */
export const openProposals = (books) => books.flatMap((book) => book.proposals.filter((x) => x.status === 'open').map((x) => ({ book, x })))
  .sort((a, b) => ms(a.x.at) - ms(b.x.at));

/**
 * SVG path from the right side of box `from` to the left side of box `to`. `cols` = boxes {id,x,y,w,h} per layer.
 * Columns in between are crossed through a gap between cards, so a line never hides behind an unrelated step.
 */
export function edgePath(cols, from, to) {
  const at = (id) => { const i = cols.findIndex((c) => c.some((b) => b.id === id)); return [i, cols[i].find((b) => b.id === id)]; };
  const [i, a] = at(from);
  const [j, b] = at(to);
  const port = (box) => box.y + Math.min(box.h / 2, 24);
  let [x, y] = [a.x + a.w, port(a)];
  const end = port(b);
  let path = `M${x} ${y}`;
  const curve = (x2, y2) => { const mid = (x + x2) / 2; path += ` C${mid} ${y} ${mid} ${y2} ${x2} ${y2}`; [x, y] = [x2, y2]; };
  for (let k = i + 1; k < j; k += 1) {
    const col = cols[k];
    const want = y + (end - y) / (j - k + 1);
    const gaps = [col[0].y - 7, ...col.map((box, n) => (col[n + 1] ? (box.y + box.h + col[n + 1].y) / 2 : box.y + box.h + 7))];
    const gap = gaps.reduce((p, q) => (Math.abs(q - want) < Math.abs(p - want) ? q : p));
    curve(col[0].x, gap);
    x = col[0].x + col[0].w;
    path += ` H${x}`;
  }
  curve(b.x, end);
  return path;
}

// ---------------------------------------------------------------- DOM

const SVG = 'http://www.w3.org/2000/svg';
const h = (tag, props, ...kids) => ({ tag, props: props ?? {}, kids });

const ICONS = Object.freeze({
  done: 'M3.5 8.5l3 3 6-7', failed: 'M4.5 4.5l7 7M11.5 4.5l-7 7', skipped: 'M4 8h8', ready: 'M6 4.5v7l5.5-3.5z',
  waiting: 'M6 6.2a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.6M8 12v.01', running: 'M8 7.9v.2', pending: '',
  gate: 'M8 2l5 1.8v3.7c0 3.2-2.1 5.3-5 6.5-2.9-1.2-5-3.3-5-6.5V3.8z', clock: 'M8 4.8V8l2.2 1.4M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0',
  alert: 'M8 2.5l6 10.8H2zM8 6.6v3M8 11.4v.01', back: 'M3 6h6.5a3.5 3.5 0 0 1 0 7H6M3 6l3-3M3 6l3 3', note: 'M3 4.5h10M3 8h10M3 11.5h6',
  image: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.5 6v.01',
  home: 'M2.5 2.5h4.6v4.6H2.5zM8.9 2.5h4.6v4.6H8.9zM2.5 8.9h4.6v4.6H2.5zM8.9 8.9h4.6v4.6H8.9z',
  rule: 'M3.5 2.5h9v11h-9zM6 5.5h4M6 8h4M6 10.5h2.5',
  flow: 'M4 3.5h5.5a2.3 2.3 0 0 1 0 4.6h-3a2.3 2.3 0 0 0 0 4.6H12', folder: 'M2 4.5h4l1.5 1.8H14v6.2H2z', copy: 'M5.5 5.5h8v8h-8zM3.5 10.5h-1v-8h8v1', close: 'M4 4l8 8M12 4l-8 8', down: 'M4 6l4 4 4-4',
});
export const EVENT_ICONS = Object.freeze({
  start: 'ready', note: 'note', done: 'done', fail: 'failed', skip: 'skipped', retry: 'back', reopen: 'back', reset: 'back', ask: 'waiting', gate: 'gate',
  stale: 'alert', answer: 'done', new: 'flow', plan: 'flow', finish: 'done', cancel: 'failed',
});
const icon = (name) => h('svg', { class: 'icon', viewBox: '0 0 16 16', 'aria-hidden': 'true' }, h('path', { d: ICONS[name] }));

/** Keyed patch: nodes that stay are never moved or rebuilt, so focus, caret, scroll and drafts survive. */
function patch(el, kids) {
  const old = new Map();
  for (const node of el.childNodes) old.set(node.wfKey, node);
  const counts = {};
  const nodes = kids.flat(Infinity).filter((k) => k != null && k !== false && k !== '').map((kid) => {
    const text = typeof kid !== 'object';
    const tag = text ? '#' : kid.tag;
    const key = `${tag}:${kid.props?.key ?? `/${counts[tag] = (counts[tag] ?? 0) + 1}`}`;
    let node = old.get(key);
    if (text) {
      node ??= document.createTextNode('');
      if (node.data !== String(kid)) node.data = String(kid);
    } else {
      if (!node) {
        node = tag === 'svg' || tag === 'path' ? document.createElementNS(SVG, tag) : document.createElement(tag);
        node.wfOn = {};
        Object.assign(node, kid.props.init);
      }
      setProps(node, kid.props);
      if (!kid.props.raw) patch(node, kid.kids);
    }
    node.wfKey = key;
    return node;
  });
  const keep = new Set(nodes);
  for (const node of [...el.childNodes]) if (!keep.has(node)) node.remove();
  nodes.forEach((node, i) => { if (el.childNodes[i] !== node) el.insertBefore(node, el.childNodes[i] ?? null); });
}

function setProps(el, { key, init, raw, on = {}, ...attrs }) {
  for (const type of Object.keys(on)) {
    if (!(type in el.wfOn)) el.addEventListener(type, (ev) => el.wfOn[type]?.(ev));
  }
  el.wfOn = on;
  for (const name of el.wfAttrs ?? []) if (!(name in attrs)) el.removeAttribute(name);
  el.wfAttrs = Object.keys(attrs);
  for (const [name, value] of Object.entries(attrs)) {
    if (value == null || value === false) el.removeAttribute(name);
    else if (el.getAttribute(name) !== (value === true ? '' : String(value))) el.setAttribute(name, value === true ? '' : value);
  }
}

function start() {
  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const state = {
    runs: null, run: null, got: 0, ...readUrl(location.search), // project null = all; view: home | runs | flows | rules
    lane: null, feedKind: 'all', // overview: lane on its own, kind of events
    books: [], bookBusy: false, bookError: null, // books = rules and memos per project; state.book = path of the one on screen
    flows: [], stats: null, flowOpen: false, flowError: null, flowBusy: false, // stats = {id, ...} of the flow on screen; flowOpen = panel beside a run
    visit: { since: null, left: 0 }, copied: null, // copied = {key, text, ok} of the last copy button
    step: null, hover: null, menu: false, feedAll: false, lost: false, error: null, before: 0, after: 0, // columns hidden on each side
  };
  const snaps = new Map(); // run id -> {run, got}: what the overview shows; null `run` = could not be read
  let snapped = false; // the overview has its data
  const diffs = new Map(); // address of a diff -> {files, open: paths, all} once read, {error} when it cannot be
  const drafts = new Map(); // decision id -> {text, sending, sent, error, request}
  const draft = (id) => { if (!drafts.has(id)) drafts.set(id, { text: '' }); return drafts.get(id); };
  let shown = ''; // decision ids on screen
  let calmUntil = 0; // clicks are ignored while decision cards have just moved
  let spoken = '';
  let placed = null; // graph that was scrolled to the current step
  let focusNext = false;

  const now = () => (state.view !== 'home' && state.run ? ms(state.run.now) + Math.max(0, Date.now() - state.got) : Date.now());

  // ---- data

  async function get(path) {
    const res = await fetch(path, { signal: AbortSignal.timeout(10000) });
    const body = await res.json();
    if (!res.ok) throw Object.assign(new Error(body.error?.message ?? `HTTP ${res.status}`), { code: body.error?.code });
    return body;
  }

  let busy = false;
  let again = null;
  let retry = null;
  /** Snapshots for the overview. A run that cannot be read is left out, the others still show. */
  async function loadSnaps(runs, force) {
    const wanted = watchedRuns(runs, Date.now(), state.visit.since);
    await Promise.all(wanted.filter((r) => force || !(snaps.get(r.id)?.seq >= r.seq)).map(async (r) => {
      try {
        const run = await get(`/api/runs/${encodeURIComponent(r.id)}`);
        if (force || !(snaps.get(r.id)?.seq > run.seq)) snaps.set(r.id, { run, seq: run.seq, got: Date.now() });
      } catch (err) {
        if (!isServerError(err)) throw err;
        snaps.set(r.id, { run: null, seq: r.seq });
      }
    }));
    const ids = new Set(wanted.map((r) => r.id));
    for (const id of snaps.keys()) if (!ids.has(id)) snaps.delete(id);
    snapped = true;
  }

  /** One refresh at a time; calls made meanwhile are merged into one more round. */
  async function refresh(force = false) {
    if (busy) { again = again || force; return; }
    busy = true;
    try {
      const { runs } = await get('/api/runs');
      if (state.view === 'home') await loadSnaps(runs, force);
      state.runs = runs;
      if (state.view === 'runs') state.sel ??= pickRun(inProject(runs));
      const sel = state.view === 'runs' ? state.sel : null;
      const item = runs.find((r) => r.id === sel);
      if (sel && (force || state.run?.id !== sel || !item || item.seq > state.run.seq)) {
        const run = await get(`/api/runs/${encodeURIComponent(sel)}`);
        const stale = state.run?.id === sel && run.seq < state.run.seq && !force;
        if (state.sel === sel && !stale) Object.assign(state, { run, got: Date.now() });
      }
      state.error = null;
    } catch (err) {
      if (isServerError(err)) { state.error = err.message; if (state.run?.id !== state.sel) state.run = null; }
      clearTimeout(retry);
      if (err.code !== 'E_NO_RUN') retry = setTimeout(refresh, 2000, force);
    }
    busy = false;
    render();
    if (state.view === 'flows') loadStats();
    if (again !== null) { const next = again; again = null; refresh(next); }
  }

  let source = null;
  function connect() {
    source = new EventSource('/api/events');
    const slow = setTimeout(() => { state.lost = true; render(); }, 1500);
    source.onopen = () => { clearTimeout(slow); state.lost = false; refresh(true); loadFlows(); loadBooks(); };
    source.onmessage = (ev) => {
      const { run, seq, flow, project } = JSON.parse(ev.data);
      if (project) { loadBooks(); return; }
      if (flow) { loadFlows(); return; }
      const known = Math.max(state.runs?.find((r) => r.id === run)?.seq ?? 0, state.run?.id === run ? state.run.seq : 0);
      if (seq > known) refresh();
    };
    source.onerror = () => {
      clearTimeout(slow);
      state.lost = true;
      render();
      if (source.readyState === EventSource.CLOSED) setTimeout(connect, 2000); // the browser gives up after a bad reply
    };
  }

  const inProject = (list) => (state.project ? list.filter((x) => x.project === state.project) : list);

  /** Every change of what is on screen goes through here: `to` = {project?, sel?, view?, flowId?}. */
  function go(to, push = true) {
    const before = pageUrl(state);
    Object.assign(state, to, { menu: false, flowOpen: false, step: null, hover: null, feedAll: false, error: null, flowError: null, bookError: null });
    if (state.view === 'rules') state.book ??= firstBook();
    else if (state.view === 'flows') state.flowId ??= inProject(state.flows)[0]?.id ?? null;
    else if (state.view === 'runs') state.sel ??= pickRun(inProject(state.runs ?? []));
    if (push && pageUrl(state) !== before) window.history.pushState(null, '', pageUrl(state));
    if (state.run?.id !== state.sel) state.run = null;
    const snap = state.view === 'runs' && snaps.get(state.sel);
    if (snap?.run && !(state.run?.seq >= snap.seq)) Object.assign(state, { run: snap.run, got: snap.got }); // no wait on the way from the overview
    if (state.stats?.id !== state.flowId) state.stats = null;
    render();
    refresh();
  }
  /** Keeps the open run or flow when it belongs to the project. */
  function chooseProject(project) {
    const stays = (list, id) => !project || list.find((x) => x.id === id)?.project === project;
    const none = project && !state.runs.some((r) => r.project === project);
    go({
      project: project || null, view: none && state.view === 'runs' ? 'flows' : state.view,
      sel: stays(state.runs, state.sel) ? state.sel : null, flowId: stays(state.flows, state.flowId) ? state.flowId : null, book: project || null,
    });
    focusOn('project');
  }

  async function loadFlows() {
    try { state.flows = (await get('/api/flows')).flows; } catch { return; } // the next open or change asks again
    if (state.view === 'flows') { state.flowId ??= inProject(state.flows)[0]?.id ?? null; loadStats(); }
    render();
  }
  const allProjects = () => projectList(state.runs ?? [], [...state.flows, ...state.books]);
  const bookOf = (path) => state.books.find((b) => b.project === path) ?? { project: path, rules: [], proposals: [], memos: [] };
  /** The project whose rules are shown first: the chosen one, one that waits for the owner, any. */
  const firstBook = () => state.project ?? openProposals(state.books)[0]?.book.project ?? allProjects()[0]?.path ?? null;
  async function loadBooks() {
    try { state.books = (await get('/api/projects')).projects; } catch { return; } // as above
    if (state.view === 'rules') state.book ??= firstBook();
    render();
  }
  async function loadStats() {
    const id = state.flowId;
    if (!id) return;
    try {
      const stats = await get(`/api/flows/${encodeURIComponent(id)}/stats`);
      if (state.flowId === id) Object.assign(state, { stats: { id, ...stats }, flowError: null });
    } catch (err) { state.flowError = isServerError(err) ? err.message : 'Could not load the numbers'; }
    render();
  }

  /** One POST by the owner. Throws an error with a message to show. */
  async function post(path, body) {
    const res = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', [HEADER]: '1' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    const reply = await res.json();
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    return reply.data;
  }
  const sendError = (err) => (isServerError(err) ? err.message : 'Not sent, press again to send');

  async function revertFlow(id, to, ev) {
    if (ev.detail > 1 || state.flowBusy) return;
    Object.assign(state, { flowBusy: true, flowError: null });
    render();
    try {
      const { flow } = await post(`/api/flows/${id}/revert`, { id: crypto.randomUUID(), to });
      state.flows = state.flows.map((f) => (f.id === id ? flow : f));
    } catch (err) { state.flowError = sendError(err); }
    state.flowBusy = false;
    render();
    focusOn('flow-head');
  }

  /** What the owner does to rules and memos. `mine` = the draft whose text goes with it. */
  async function act(project, body, ev, { mine = null, focus = 'goal' } = {}) {
    if (ev.detail > 1 || state.bookBusy || Date.now() < calmUntil) return;
    Object.assign(state, { bookBusy: true, bookError: null });
    if (mine) mine.error = null;
    render();
    try {
      const { project: book } = await post('/api/projects', { id: crypto.randomUUID(), project, ...body });
      state.books = [...state.books.filter((b) => b.project !== project), book];
      if (mine) Object.assign(mine, { text: '', open: false, round: (mine.round ?? 0) + 1 }); // a new, empty field
      calmUntil = Date.now() + 700; // the rows below have just moved
    } catch (err) { if (mine) mine.error = sendError(err); else state.bookError = sendError(err); }
    state.bookBusy = false;
    render();
    focusOn(focus);
  }

  async function answer(d, option, ev) {
    const mine = draft(d.id);
    // The second click of a double click, or a card that just slid under the pointer, must not approve anything.
    if (ev.detail > 1 || Date.now() < calmUntil || mine.sending || mine.sent) return;
    const key = ev.currentTarget.dataset.f;
    if (needsReason(d, option, mine.text)) {
      mine.error = `Write a reason, then press "${d.options[option].label}" again`;
      render();
      focusOn(`note-${d.id}`);
      return;
    }
    try {
      const body = answerBody(option, mine.text);
      const same = JSON.stringify(body);
      if (mine.request?.same !== same) mine.request = { same, id: crypto.randomUUID() };
      Object.assign(mine, { sending: true, error: null });
      render();
      await post(`/api/decisions/${d.id}/answer`, { id: mine.request.id, ...body });
      Object.assign(mine, { sending: false, sent: true, text: '' });
      focusNext = true;
    } catch (err) {
      Object.assign(mine, { sending: false, error: sendError(err) });
    }
    render();
    if (mine.error) focusOn(key);
    refresh();
  }

  const reopenKey = (s) => `reopen:${state.run.id}:${s.id}.${s.try}`;
  async function reopen(s, ev) {
    const mine = draft(reopenKey(s));
    if (ev.detail > 1 || mine.sending) return;
    try {
      const reason = checkText('ownerNote', cleanNote(mine.text));
      if (mine.request?.reason !== reason) mine.request = { reason, id: crypto.randomUUID() };
      Object.assign(mine, { sending: true, error: null });
      render();
      await post(`/api/runs/${state.run.id}/reopen`, { id: mine.request.id, step: s.id, reason });
      Object.assign(mine, { text: '', open: false });
    } catch (err) { mine.error = sendError(err); }
    mine.sending = false;
    render();
    focusOn(mine.error ? `text:${reopenKey(s)}` : 'detail');
    refresh();
  }

  // ---- view

  const focusOn = (key) => key && app.querySelector(`[data-f="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  const gateTag = () => h('span', { key: 'gate', class: 'tag gate' }, icon('gate'), 'Gate');
  /** One segment per step, so the bar needs no inline style. */
  const bar = (states) => h('span', { class: 'segments', 'aria-hidden': 'true' }, states.map((s, i) => h('i', { key: i, 'data-s': s })));
  const closeButton = (key, click) => h('button', { class: 'plain x', 'data-f': key, 'aria-label': 'Close', on: { click } }, icon('close'));
  const status = (s, label) => h('span', { class: 'status', 'data-s': s }, h('i', { class: 'mark' }, icon(s === 'lost' ? 'waiting' : s)), label);
  const evidence = (text) => linkParts(text).map((p) => (p.href
    ? h('a', { href: p.href, target: '_blank', rel: 'noopener noreferrer' }, p.text) : p.text));
  const fileHref = (run, f) => (f.gone ? null : `/api/files/${run.id}/${f.id}`);
  const fileItem = (run, f) => {
    const image = f.type.startsWith('image/') && !f.gone;
    const open = (...kids) => (f.gone ? h('span', null, ...kids) : h('a', { href: fileHref(run, f), target: '_blank', rel: 'noopener noreferrer', 'data-f': `file:${f.id}` }, ...kids));
    return h('li', { key: f.id, class: image ? 'file image' : 'file' },
      image && open(h('img', { src: fileHref(run, f), alt: f.name, width: '96', height: '96' })),
      h('div', null,
        h('span', { class: 'head' }, open(f.cmd ?? f.name), f.source === 'run' && h('b', { class: f.exit ? 'exit bad' : 'exit' }, `exit ${f.exit}`)),
        h('small', null, fileFacts(f)),
        f.old && h('b', { class: 'quiet' }, 'The file is older than the start of the step'),
        f.tail.length > 0 && h('details', null, h('summary', null, 'End of the log'), h('pre', null, f.tail.join('\n')))));
  };
  const fileList = (run, files) => files.length > 0 && h('ul', { class: 'files' }, files.map((f) => fileItem(run, f)));
  const titleOf = (id, run = state.run) => run.steps.find((s) => s.id === id)?.title ?? id;

  function openStep(id, run = state.run) {
    if (state.view !== 'runs') {
      go({ view: 'runs', sel: run.id });
      state.step = id;
      render();
      focusOn('detail');
      showStep(id);
      return;
    }
    state.step = state.step === id ? null : id;
    state.flowOpen = false;
    render();
    if (state.step) { focusOn('detail'); showStep(id); } else focusOn(`step:${id}`);
  }
  function closeStep() {
    const id = state.step;
    state.step = null;
    render();
    focusOn(`step:${id}`);
  }
  function toggleFlow() {
    Object.assign(state, { flowOpen: !state.flowOpen, step: null, flowError: null });
    render();
    focusOn(state.flowOpen ? 'flow-head' : 'flow');
  }
  function showStep(id) {
    const graph = app.querySelector('.graph');
    const box = app.querySelector(`[data-step="${CSS.escape(id)}"]`)?.getBoundingClientRect();
    if (!graph || !box) return;
    const view = graph.getBoundingClientRect();
    if (box.left < view.left) graph.scrollLeft -= view.left - box.left + 24;
    else if (box.right > view.right) graph.scrollLeft += box.right - view.right + 24;
  }

  /** A link that changes the view in place; with a modifier key the browser opens it as usual. */
  const link = (key, to, props, ...kids) => h('a', {
    key, href: pageUrl({ ...state, ...to }), 'data-f': key, ...props,
    on: { click: (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      ev.preventDefault();
      const { menu } = state;
      go(to);
      if (!app.querySelector(`[data-f="${CSS.escape(menu ? 'menu' : key)}"]`)) focusOn('goal'); else focusOn(menu ? 'menu' : key);
    } },
  }, ...kids);
  const flowTitle = (flow) => `${flow.kind} v${flow.versions.at(-1).n}`;

  const projectOf = (run) => state.runs?.find((r) => r.id === run.id)?.project ?? run.flow?.project ?? run.cwd;
  const nameOf = (path) => allProjects().find((p) => p.path === path)?.name ?? projectName(path);

  function sideBar(at) {
    const runs = inProject(state.runs);
    const flows = inProject(state.flows);
    const { sel, project, view } = state;
    const projects = allProjects();
    const books = inProject(state.books);
    const proposed = openProposals(books).length;
    const others = view === 'home' ? 0 : totalOpen(runs.filter((r) => r.id !== sel || view !== 'runs')); // the overview shows them itself
    const elsewhere = totalOpen(state.runs) - totalOpen(runs);
    const item = (r) => link(`run:${r.id}`, { view: 'runs', sel: r.id }, { 'aria-current': view === 'runs' && r.id === sel ? 'page' : null },
    h('span', { class: 'goal' }, r.goal),
    r.open > 0 && h('span', { class: 'badge' }, r.open),
    bar(Array.from({ length: r.progress.total }, (_, i) => (i < r.progress.done ? 'done' : 'pending'))),
    h('span', { class: 'meta' }, [!project && nameOf(r.project), r.status === 'cancelled' ? LABELS.run.cancelled : `${r.progress.done}/${r.progress.total}`, `${duration(at - ms(r.updatedAt))} ago`].filter(Boolean).join(' · ')));
    const flowItem = (f) => link(`flow:${f.id}`, { view: 'flows', flowId: f.id }, { 'aria-current': f.id === state.flowId ? 'page' : null },
      h('span', { class: 'goal' }, flowTitle(f)), h('span', { class: 'meta' }, `${plural(f.versions.at(-1).steps.length, 'step')} · changed ${clock(f.versions.at(-1).at, at)}`));
    const bookItem = (p) => {
      const book = bookOf(p.path);
      const waits = openProposals([book]).length;
      return link(`rules:${p.path}`, { view: 'rules', book: p.path }, { 'aria-current': p.path === state.book ? 'page' : null },
        h('span', { class: 'goal' }, p.name), waits > 0 && h('span', { class: 'badge' }, waits),
        h('span', { class: 'meta' }, `${plural(book.rules.at(-1)?.rules.length ?? 0, 'rule')} · ${plural(book.memos.filter((m) => ms(m.expiresAt) > at).length, 'memo')}`));
    };
    const groups = view === 'rules' ? [{ name: 'Projects', items: projects.filter((p) => !project || p.path === project).map(bookItem) }] : view !== 'flows'
      ? groupRuns(runs).map((g) => ({ name: g.name, items: g.runs.map(item) }))
      : projects.map((p) => ({ name: p.name, items: flows.filter((f) => f.project === p.path).map(flowItem) })).filter((g) => g.items.length);
    return h('header', { key: 'side', class: state.menu ? 'side open' : 'side' },
      h('div', { class: 'brand' }, h('b', null, APP),
        state.lost ? h('span', { key: 'lost', class: 'lost', role: 'status' }, 'Connection lost') : h('span', { key: 'live', class: 'online' }, 'Live'),
        h('button', {
          key: 'menu', class: 'menu', 'data-f': 'menu', 'aria-expanded': String(state.menu), 'aria-controls': 'runs',
          on: { click: () => { state.menu = !state.menu; render(); } },
        }, project ? nameOf(project) : 'All projects', others + elsewhere > 0 && h('span', { class: 'badge' }, others + elsewhere), icon('down'))),
      h('nav', { key: 'runs', id: 'runs', class: 'runs', 'aria-label': 'Projects, runs, flows and rules' },
        h('label', { key: 'project', class: 'project' }, icon('folder'), h('span', { class: 'sr' }, 'Project'),
          h('select', { 'data-f': 'project', on: { change: (ev) => chooseProject(ev.target.value) } },
            h('option', { key: 'all', value: '' }, 'All projects'),
            projects.map((p) => h('option', { key: p.path, value: p.path }, `${p.name}${p.open ? ` (${p.open} waiting)` : ''}`))), icon('down')),
        elsewhere > 0 && h('button', { key: 'elsewhere', class: 'elsewhere', 'data-f': 'elsewhere', on: { click: () => go({ project: null, view: 'home' }) } },
          'Other projects wait for you', h('span', { class: 'badge' }, elsewhere)),
        link('home', { view: 'home' }, { class: 'to-home', 'aria-current': view === 'home' ? 'page' : null }, icon('home'), 'Overview'),
        h('div', { key: 'tabs', class: 'tabs' },
          link('tab:runs', { view: 'runs' }, { 'aria-current': view === 'runs' ? 'true' : null }, `Run ${runs.length}`),
          link('tab:flows', { view: 'flows' }, { 'aria-current': view === 'flows' ? 'true' : null }, `Flow ${flows.length}`),
          link('tab:rules', { view: 'rules' }, { 'aria-current': view === 'rules' ? 'true' : null }, 'Rules', proposed > 0 && h('span', { class: 'badge' }, proposed))),
        groups.map((g) => h('section', { key: g.name }, h('h2', null, g.name), g.items))));
  }

  const proofTags = (kinds) => kinds.map((kind) => h('span', { key: kind, class: 'tag' }, icon(kind === 'image' ? 'image' : 'note'), LABELS.proof[kind]));

  function proofBox(run, proof) {
    const { steps, files, bare } = proof;
    if (!files && !bare.length) return null;
    const failed = failedCommands(proof);
    return h('section', { key: 'proof', class: 'proofs' },
      files > 0 && h('h4', { key: 'head' }, `Evidence: ${plural(files, 'file')}`),
      failed.length > 0 && h('p', { key: 'failed', class: 'warn' }, icon('alert'), h('span', null, `Commands that still fail: ${failed.join(', ')}`)),
      steps.map(({ step, files: list }) => h('div', { key: step.id }, h('span', { class: 'from' }, step.title), fileList(run, list))),
      bare.length > 0 && (files
        ? h('p', { key: 'bare', class: 'bare' }, `Only the agent's word: ${bare.join(', ')}`)
        : h('p', { key: 'none', class: 'warn' }, icon('alert'), h('span', null, `No files, only the agent's word: ${bare.join(', ')}`))));
  }

  /** An idle agent does not wake up by itself: the owner pastes this into its session. */
  async function copyText(key, text) {
    let ok = true;
    try { await navigator.clipboard.writeText(text); } catch { ok = false; }
    state.copied = { key, text, ok };
    render();
    if (!ok) { // no clipboard access: the older way needs the text selected on the page
      app.querySelector(`[data-f="${CSS.escape(`text:${key}`)}"]`)?.select();
      if (!document.execCommand('copy')) return;
      state.copied.ok = true;
      render();
      focusOn(key);
    }
    setTimeout(() => { if (state.copied?.key === key && state.copied.ok) { state.copied = null; render(); } }, 4000);
  }
  function nudge(run, at) {
    const text = nudgeText(run, at);
    if (!text) return null;
    const key = `nudge:${run.id}`;
    const mine = state.copied?.key === key ? state.copied : null;
    return h('div', { key: 'nudge', class: 'nudge' },
      h('button', { class: 'second', 'data-f': key, title: text, on: { click: () => copyText(key, text) } }, icon(mine?.ok ? 'done' : 'copy'), mine?.ok ? 'Copied' : 'Copy message'),
      h('span', { key: 'hint', class: 'hint', role: 'status' }, mine ? (mine.ok ? 'Paste it into the session of the agent' : 'The browser does not allow it, copy it yourself:') : 'A stopped agent does not go on by itself'),
      mine?.ok === false && h('textarea', { key: 'text', readonly: true, rows: '3', 'data-f': `text:${key}`, init: { value: mine.text } }));
  }

  async function loadDiff(href) {
    diffs.set(href, {});
    try {
      const res = await fetch(href, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      diffs.set(href, { files: parseDiff(await res.text()), open: new Set(), all: false });
      calmUntil = Math.max(calmUntil, Date.now() + 700); // the buttons below have just moved
    } catch { diffs.set(href, { error: true }); }
    render();
  }

  const DIFF_FILES = 8;
  const DIFF_LINES = 300;
  const DIFF_KINDS = { new: 'new', deleted: 'deleted' };
  /** What changed in the code since the run began: every file with its numbers, a click shows the lines. */
  function diffBox(run, f) {
    const href = fileHref(run, f);
    if (href && f.size && !diffs.has(href)) loadDiff(href);
    const diff = diffs.get(href) ?? {};
    const files = diff.files ?? [];
    const row = (x) => {
      const shown = diff.open.has(x.path);
      return h('li', { key: x.path }, h('details', { on: { toggle: (ev) => { if (ev.target.open !== shown) { diff.open[ev.target.open ? 'add' : 'delete'](x.path); render(); } } } },
        h('summary', { 'data-f': `diff:${f.id}:${x.path}` }, h('span', { class: 'path' }, x.path), DIFF_KINDS[x.kind] && h('span', { key: 'kind', class: 'tag' }, DIFF_KINDS[x.kind]),
          x.binary ? h('span', { key: 'binary', class: 'count' }, 'binary') : h('span', { key: 'count', class: 'count' }, h('b', { class: 'plus' }, `+${x.add}`), ' ', h('b', { class: 'minus' }, `−${x.del}`))),
        shown && x.lines.length > 0 && h('pre', null, x.lines.slice(0, DIFF_LINES).map((l, i) => h('span', { key: i, 'data-d': l[0] }, l || ' '))),
        shown && x.lines.length > DIFF_LINES && h('p', { class: 'hint' }, `${x.lines.length - DIFF_LINES} more lines in the full diff`)));
    };
    return h('section', { key: 'diff', class: 'proofs diff' },
      h('h4', { key: 'head' }, `Code changed since the job began: ${f.size ? f.name : 'nothing'}`, href && f.size > 0 && h('a', { key: 'all', href, target: '_blank', rel: 'noopener noreferrer', 'data-f': `diff:${f.id}` }, 'Open the full diff')),
      f.tail[0] && h('p', { key: 'mixed', class: 'bare' }, f.tail[0]),
      f.gone && h('p', { key: 'gone', class: 'bare' }, 'The diff was cleaned up'),
      diff.error && h('p', { key: 'error', class: 'error' }, 'Could not load the diff'),
      files.length > 0 && h('ul', { key: 'files' }, (diff.all ? files : files.slice(0, DIFF_FILES)).map(row)),
      files.length > DIFF_FILES && h('button', { key: 'more', class: 'plain more', 'data-f': `diff-more:${f.id}`, on: { click: () => { diff.all = !diff.all; render(); } } }, diff.all ? 'Show less' : `Show all ${files.length} files`));
  }

  /** `far`: the card stands outside the page of its run, so it names the run. */
  function decisionCard(run, d, at, far = false) {
    const mine = draft(d.id);
    const gone = d.status !== 'open';
    const off = Boolean(mine.sending || mine.sent);
    const length = noteLength(mine.text);
    const id = `note-${d.id}`;
    const send = (option) => ({ click: (ev) => answer(d, option, ev) });
    const known = run.steps.some((s) => s.id === d.step);
    const permit = d.kind !== 'ask';
    const proof = d.kind === 'gate' && known && proofBefore(run, d.step);
    const changed = diffOf(run, d);
    // Approve stands out only when nothing speaks against it.
    const weak = proof && (failedCommands(proof).length > 0 || (proof.bare.length > 0 && !proof.files));
    return h('article', { key: d.id, class: 'decision', 'aria-labelledby': `q-${d.id}`, 'aria-busy': mine.sending ? 'true' : null },
      h('span', { key: 'icon', class: 'sign' }, icon(permit ? 'gate' : 'waiting')),
      h('p', { key: 'where', class: 'where' },
        far && h('span', { key: 'run', class: 'from-run' }, !state.project && h('b', null, nameOf(projectOf(run))), link(`from:${d.id}`, { view: 'runs', sel: run.id }, null, run.goal)),
        known ? h('button', { class: 'plain link', 'data-f': `where:${d.id}`, on: { click: () => openStep(d.step, run) } }, titleOf(d.step, run)) : h('span', null, d.step),
        d.try > 1 && h('span', { class: 'tag' }, `Try ${d.try}`),
        !gone && h('span', { class: 'age' }, icon('clock'), `waiting ${duration(at - ms(d.askedAt))}`)),
      h('h3', { key: 'q', id: `q-${d.id}`, tabindex: '-1', 'data-f': `q:${d.id}` }, d.q),
      h('p', { key: 'why', class: 'why' }, d.why),
      proof && proofBox(run, proof),
      changed && diffBox(run, changed),
      gone
        ? h('p', { key: 'gone', class: 'error' }, d.status === 'answered' ? `Decided somewhere else: ${answerText(d)}` : 'No longer needs a decision')
        : h('div', { key: 'options', class: permit ? 'options permit' : 'options' }, d.options.map((o, i) => h('button', {
          key: i, class: `option${d.rec === i ? ' rec' : ''}${permit && i === 0 && !weak ? ' yes' : ''}`, disabled: off, 'data-f': `${d.id}:${i}`, on: send(i),
        }, h('span', { class: 'label' }, h('b', null, o.label), d.rec === i && h('em', null, 'Recommended')), h('span', { class: 'effect' }, o.effect)))),
      h('div', { key: 'note', class: 'note' },
        h('label', { for: id }, gone ? 'Your unsent text' : 'Note', !gone && h('small', null, permit ? 'a reason is needed to decline' : 'sent with your choice')),
        h('span', { class: length > LIMITS.ownerNote ? 'count over' : 'count', id: `count-${d.id}` }, `${length}/${LIMITS.ownerNote}`),
        h('textarea', {
          id, rows: '2', 'data-f': id, readonly: off || gone, 'aria-describedby': `count-${d.id}`, init: { value: mine.text },
          'aria-invalid': length > LIMITS.ownerNote ? 'true' : null,
          on: { input: (ev) => { mine.text = ev.target.value; mine.error = null; render(); } },
        }),
        gone ? h('button', { class: 'second', 'data-f': `drop:${d.id}`, on: { click: () => { mine.text = ''; focusNext = true; render(); } } }, 'Discard')
          : d.kind === 'ask' && h('button', { class: 'second', disabled: off || length === 0, 'data-f': `${d.id}:x`, on: send(null) }, 'Other answer')),
      (mine.sending || mine.sent) && h('p', { key: 'state', class: 'sent', role: 'status' }, mine.sent ? 'Sent' : 'Sending'),
      mine.error && h('p', { key: 'error', class: 'error', role: 'alert' }, mine.error));
  }

  function stepCard(s, at, near) {
    const { run } = state;
    const cards = liveCards(run, s);
    const quiet = silentMinutes(run, s, at);
    const live = run.status === 'active' && s.status === 'running';
    return h('li', {
      key: s.id, class: `step${live ? ' live' : ''}${near.get(s.id) ?? ''}`, 'data-step': s.id, 'data-s': stepState(s),
    },
    h('div', { class: 'head' },
      status(stepState(s), stepLabel(s)),
      s.try > 1 && h('span', { key: 'try', class: 'tag' }, `Try ${s.try}`),
      s.gate && gateTag(),
      live && h('span', { key: 'age', class: 'age' }, duration(at - ms(s.startedAt)))),
    h('button', { class: 'plain title', 'data-f': `step:${s.id}`, 'aria-expanded': String(state.step === s.id), on: { click: () => openStep(s.id) } }, s.title),
    quiet !== null && h('p', { key: 'quiet', class: 'quiet' }, `quiet for ${quiet} min`),
    staleText(run, s) && h('p', { key: 'stale', class: 'quiet' }, `Approval expired. ${staleText(run, s)}`),
    reopenReason(run, s) && h('p', { key: 'reopen', class: 'quiet' }, `You reopened it: ${reopenReason(run, s)}`),
    live && s.note && h('p', { key: 'note', class: 'text' }, s.note),
    live && missingProof(run, s).length > 0 && h('p', { key: 'missing', class: 'missing' }, `Still missing: ${missingProof(run, s).map((kind) => LABELS.proof[kind]).join(', ')}`),
    s.status === 'failed' && s.reason && h('p', { key: 'reason', class: 'text reason' }, s.reason),
    cards.length > 0 && h('ul', { key: 'agents', class: 'agents', 'aria-label': `${cards.length} agent` }, cards.map((a) => h('li', { key: a.id },
      h('b', null, a.name), h('span', { class: 'age' }, duration(at - ms(a.startedAt))),
      h('span', { class: 'doing' }, a.doing ?? 'has not said what it is doing')))));
  }

  /** The owner sends a closed step back. */
  function reopenBox(s) {
    const { run } = state;
    const mine = draft(reopenKey(s));
    const again = reopenReason(run, s);
    if (again && s.status === 'pending' && run.status === 'active') {
      return nudge(run, now());
    }
    if (run.status === 'cancelled' || !['done', 'skipped'].includes(s.status)) return null;
    if (!mine.open) {
      return h('button', { key: 'reopen', class: 'second reopen', 'data-f': 'reopen', on: { click: () => { mine.open = true; render(); focusOn(`text:${reopenKey(s)}`); } } }, icon('back'), 'Reopen this step');
    }
    const id = `text:${reopenKey(s)}`;
    const length = noteLength(mine.text);
    const later = rerunBy(run, s.id);
    return h('div', { key: 'reopen-form', class: 'note reopen-form' },
      h('label', { for: id }, 'Why reopen it?'),
      h('span', { class: length > LIMITS.ownerNote ? 'count over' : 'count' }, `${length}/${LIMITS.ownerNote}`),
      h('textarea', { id, rows: '2', 'data-f': id, readonly: Boolean(mine.sending), init: { value: mine.text }, on: { input: (ev) => { mine.text = ev.target.value; mine.error = null; render(); } } }),
      later.length > 0 && h('p', { key: 'later', class: 'hint' }, `Also run again: ${later.map((x) => x.title).join(', ')}`),
      mine.error && h('p', { key: 'error', class: 'error', role: 'alert' }, mine.error),
      h('div', { key: 'buttons', class: 'buttons' },
        h('button', { class: 'second go', disabled: Boolean(mine.sending) || length === 0, 'data-f': 'reopen-send', on: { click: (ev) => reopen(s, ev) } }, 'Reopen'),
        h('button', { class: 'plain link', 'data-f': 'reopen-cancel', on: { click: () => { mine.open = false; render(); focusOn('reopen'); } } }, 'Cancel')));
  }

  function detail(at) {
    const { run, step: id } = state;
    const s = run.steps.find((x) => x.id === id);
    const fact = (name, ...value) => h('div', { key: name }, h('dt', null, name), h('dd', null, ...value));
    const links = (ids) => ids.map((x) => h('button', { key: x, class: 'plain link', 'data-f': `to:${x}`, on: { click: () => openStep(x) } },
      status(stepState(run.steps.find((y) => y.id === x)), titleOf(x))));
    const cards = run.agents.filter((a) => a.step === id).sort((a, b) => b.try - a.try || ms(a.startedAt) - ms(b.startedAt));
    const decisions = run.decisions.filter((d) => d.step === id);
    const after = run.steps.filter((x) => x.deps.includes(id)).map((x) => x.id);
    const many = (s?.try ?? 1) > 1;
    return h('aside', { key: `detail:${run.id}:${id}`, class: 'detail', 'aria-label': 'Step details' },
      h('div', { class: 'bar' },
        h('h2', { tabindex: '-1', 'data-f': 'detail' }, s?.title ?? id),
        closeButton('close', closeStep)),
      s ? h('p', { key: 'state', class: 'head' }, status(stepState(s), stepLabel(s)), many && h('span', { class: 'tag' }, `Try ${s.try}`),
        s.gate && gateTag(),
        s.startedAt && (s.endedAt || run.status === 'active') && h('span', { class: 'age' }, duration((s.endedAt ? ms(s.endedAt) : at) - ms(s.startedAt))))
        : h('p', { key: 'state', class: 'text' }, 'This step was dropped from the plan'),
      s && h('dl', { key: 'facts' },
        s.accept && fact('Done when', s.accept),
        s.proof.length > 0 && fact('Needs', h('ul', { class: 'needs' }, s.proof.map((kind) => {
          const has = !missingProof(run, s).includes(kind);
          return h('li', { key: kind }, status(has ? 'done' : 'pending', LABELS.proof[kind]));
        }))),
        reopenReason(run, s) && fact('You reopened it because', reopenReason(run, s)),
        s.note && fact(s.status === 'done' ? 'Result' : 'Note', s.note),
        (s.evidence || filesOf(run, s).length > 0) && fact('Evidence', s.evidence && evidence(s.evidence), fileList(run, filesOf(run, s))),
        s.reason && fact('Reason', s.reason),
        s.actor && s.actor !== 'main' && fact('Done by', s.actor),
        s.deps.length > 0 && fact('Needs first', links(s.deps)),
        after.length > 0 && fact('Next steps', links(after))),
      s && reopenBox(s),
      decisions.length > 0 && h('section', { key: 'decisions' }, h('h3', null, 'Your decisions'), h('ul', { class: 'rows' }, decisions.map((d) => h('li', { key: d.id },
        h('span', null, d.q),
        h('b', { class: d.status === 'open' ? 'wait' : null }, d.status === 'open' ? LABELS.waiting : d.status === 'void' ? 'No longer needs a decision' : answerText(d)),
        d.status !== 'open' && diffOf(run, d) && diffBox(run, diffOf(run, d)))))),
      cards.length > 0 && h('section', { key: 'cards' }, h('h3', null, 'Agent'), h('ul', { class: 'rows' }, cards.map((a) => h('li', { key: a.id },
        h('span', { class: 'head' }, h('b', null, a.name), status(a.status, LABELS.agent[a.status]), many && h('span', { class: 'tag' }, `Try ${a.try}`),
          (a.endedAt || run.status === 'active') && h('span', { class: 'age' }, duration((a.endedAt ? ms(a.endedAt) : at) - ms(a.startedAt)))),
        a.doing && h('span', { class: 'doing' }, a.doing))))),
      h('section', { key: 'history' }, history(run, id).map((t) => [
        h('h3', { key: `t${t.try}` }, `Activity${many ? `, try ${t.try}` : ''}`),
        h('ol', { key: `l${t.try}`, class: 'events' }, t.items.map((ev) => h('li', { 'data-e': ev.type },
          h('time', { datetime: ev.at }, clock(ev.at, at)),
          h('div', null, h('b', null, ev.label), ev.text && h('span', null, ev.text), ev.evidence && h('span', { class: 'proof' }, evidence(ev.evidence)))))),
        t.try !== s?.try && h('div', { key: `f${t.try}` }, fileList(run, run.files.filter((f) => f.step === id && f.try === t.try && f.source !== DIFF_SOURCE))),
      ])));
  }

  const flowSteps = (flow, stats = null) => h('ol', { key: 'steps', class: 'flow-steps' }, flow.versions.at(-1).steps.map((s) => {
    const mine = stats && statText(stats.steps.find((x) => x.id === s.id), stats.used);
    return h('li', { key: s.id },
      h('span', { class: 'head' }, h('b', null, s.title), s.gate && gateTag(), proofTags(s.proof),
        stats && slowestStep(stats) === s.id && h('span', { key: 'slow', class: 'tag slow' }, icon('clock'), 'Slowest')),
      s.accept && h('span', { key: 'accept', class: 'accept' }, `Done when: ${s.accept}`),
      mine && h('span', { key: 'stat', class: 'stat' }, mine));
  }));
  function flowVersions(flow, at) {
    const newest = [...flow.versions].reverse();
    return h('ul', { key: 'versions', class: 'rows' }, newest.map((v, i) => h('li', { key: v.n },
      h('span', { class: 'head' }, h('b', null, `v${v.n}`), i === 0 && h('span', { class: 'tag' }, 'Current'), h('time', { datetime: v.at }, clock(v.at, at))),
      h('span', null, v.why),
      flowChanges(newest[i + 1], v).map((text) => h('span', { class: 'change' }, text)),
      i > 0 && h('button', { class: 'second', disabled: state.flowBusy, 'data-f': `revert:${v.n}`, on: { click: (ev) => revertFlow(flow.id, v.n, ev) } }, `Go back to v${v.n}`))));
  }

  /** The flow beside the run that follows it. */
  function flowPanel(at) {
    const flow = state.flows.find((f) => f.id === state.run.flow.id);
    return h('aside', { key: `flow:${state.run.flow.id}`, class: 'detail', 'aria-label': 'Flow' },
      h('div', { class: 'bar' },
        h('h2', { tabindex: '-1', 'data-f': 'flow-head' }, flow ? `Flow ${flowTitle(flow)}` : 'Flow'),
        closeButton('flow-close', toggleFlow)),
      state.flowError && h('p', { key: 'error', class: 'error', role: 'alert' }, state.flowError),
      !flow && h('p', { key: 'load', class: 'text' }, 'Loading'),
      flow && link('flow-page', { view: 'flows', flowId: flow.id }, { class: 'all' }, 'Numbers and runs'),
      flow && flowSteps(flow),
      flow && h('section', { key: 'versions' }, h('h3', null, 'Versions'), flowVersions(flow, at)));
  }

  /** One flow on its own page: steps with their numbers, versions, and the runs behind it. */
  function flowView(at) {
    const flow = state.flows.find((f) => f.id === state.flowId);
    if (!flow) return h('p', { key: 'empty', class: 'empty', role: 'status' }, inProject(state.flows).length ? 'No such flow' : 'No flows yet. An agent saves one when it closes a run.');
    const stats = state.stats?.id === flow.id ? state.stats : null;
    const version = flow.versions.at(-1);
    return [
      h('section', { key: 'goal', class: 'run' },
        h('p', { class: 'crumb' }, icon('folder'), projectName(flow.project)),
        h('h1', { tabindex: '-1', 'data-f': 'flow-head' }, `Flow ${flowTitle(flow)}`),
        h('p', { class: 'meta' }, h('span', { class: 'tag' }, plural(version.steps.length, 'step')),
          stats && h('span', { key: 'used', class: 'spent' }, stats.used ? `Used by ${plural(stats.used, 'run')}` : 'Not used yet'))),
      state.flowError && h('p', { key: 'error', class: 'error', role: 'alert' }, state.flowError),
      h('div', { key: 'work', class: 'flow-page' },
        h('section', { class: 'panel', 'aria-labelledby': 'flow-steps' },
          h('div', { class: 'title-bar' }, h('h2', { id: 'flow-steps' }, 'Steps')),
          stats?.used > 0 && stats.used < STATS_MIN && h('p', { key: 'few', class: 'hint' }, `Only ${plural(stats.used, 'run')} so far; steps are compared from ${STATS_MIN} on.`),
          flowSteps(flow, stats)),
        h('div', { key: 'aside' },
          h('section', { class: 'panel', 'aria-labelledby': 'flow-runs' },
            h('div', { class: 'title-bar' }, h('h2', { id: 'flow-runs' }, 'Runs')),
            stats && h('ul', { class: 'rows' }, stats.runs.map((r) => h('li', { key: r.id },
              link(`used:${r.id}`, { view: 'runs', sel: r.id }, null, r.goal),
              h('span', { class: 'change' }, [LABELS.run[r.status], r.base ? `from v${r.base}` : 'first time', r.saved && `saved v${r.saved}`, clock(r.updatedAt, at)].filter(Boolean).join(' · ')))))),
          h('section', { class: 'panel', 'aria-labelledby': 'flow-versions' },
            h('div', { class: 'title-bar' }, h('h2', { id: 'flow-versions' }, 'Versions')), flowVersions(flow, at)))),
    ];
  }

  const PROPOSAL_NAMES = { add: 'Add a rule', change: 'Change a rule', drop: 'Drop a rule' };
  const ownerField = (mine, id, label, max, hint) => [
    h('label', { key: 'label', for: id }, label, hint && h('small', null, hint)),
    h('span', { key: 'count', class: noteLength(mine.text) > max ? 'count over' : 'count' }, `${noteLength(mine.text)}/${max}`),
    h('textarea', { key: `text${mine.round ?? 0}`, id, rows: '2', 'data-f': id, readonly: state.bookBusy, init: { value: mine.text }, on: { input: (ev) => { mine.text = ev.target.value; mine.error = null; render(); } } }),
  ];
  const runLink = (key, id) => link(key, { view: 'runs', sel: id }, null, state.runs?.find((r) => r.id === id)?.goal ?? `run ${id}`);

  /** An agent proposes, only the owner decides. Nothing waits for it. */
  function proposalCard({ book, x }, at, far = false) {
    const key = `proposal:${book.id}:${x.id}`;
    const mine = draft(key);
    const send = (action) => ({ click: (ev) => {
      const note = cleanNote(mine.text);
      if (action === 'refuse' && !note) { mine.error = 'Write a reason, then press "Decline" again'; render(); focusOn(`text:${key}`); return; }
      act(book.project, { action, proposal: x.id, note: action === 'refuse' ? note : null }, ev, { mine });
    } });
    return h('article', { key, class: 'decision proposal', 'aria-labelledby': `q-${key}` },
      h('span', { key: 'icon', class: 'sign' }, icon('rule')),
      h('p', { key: 'where', class: 'where' }, far && h('b', { key: 'project' }, nameOf(book.project)), h('span', { class: 'tag' }, PROPOSAL_NAMES[x.action]), runLink(`from:${key}`, x.run), h('span', null, `${duration(at - ms(x.at))} ago`)),
      h('h3', { key: 'q', id: `q-${key}` }, x.text ?? x.was),
      x.action === 'change' && h('p', { key: 'was', class: 'why' }, `Now: ${x.was}`),
      h('p', { key: 'why', class: 'why' }, x.why),
      h('div', { key: 'options', class: 'options permit' },
        h('button', { class: 'option yes', disabled: state.bookBusy, 'data-f': `${key}:yes`, on: send('accept') }, h('b', null, 'Approve')),
        h('button', { class: 'option', disabled: state.bookBusy, 'data-f': `${key}:no`, on: send('refuse') }, h('b', null, 'Decline'))),
      h('div', { key: 'note', class: 'note' }, ownerField(mine, `text:${key}`, 'Reason', LIMITS.ownerNote, 'only needed to decline')),
      mine.error && h('p', { key: 'error', class: 'error', role: 'alert' }, mine.error));
  }
  const proposalSection = (list, at, far) => list.length > 0 && h('section', { key: 'proposals', class: 'decide', 'aria-labelledby': 'proposals' },
    h('h2', { id: 'proposals' }, 'Rules proposed by agents', list.length > 1 && h('span', { class: 'badge' }, list.length)),
    h('div', { class: 'decisions' }, list.map((item) => proposalCard(item, at, far))));

  function ruleRow(book, r) {
    const key = `rule:${book.project}:${r.id}`;
    const mine = draft(key);
    const text = cleanNote(mine.text);
    if (!mine.open) {
      return h('li', { key: r.id }, h('span', { class: 'head' }, h('b', null, r.text),
        h('span', { class: 'acts' },
          h('button', { class: 'plain more', 'data-f': key, 'aria-label': `Edit: ${r.text}`, on: { click: () => { Object.assign(mine, { open: true, text: r.text }); render(); focusOn(`text:${key}`); } } }, 'Edit'),
          h('button', { class: 'plain more', disabled: state.bookBusy, 'data-f': `drop:${key}`, 'aria-label': `Dropped: ${r.text}`, on: { click: (ev) => act(book.project, { action: 'drop', rule: r.id }, ev) } }, 'Drop'))));
    }
    return h('li', { key: `${r.id}:edit` }, h('div', { class: 'note reopen-form' }, ownerField(mine, `text:${key}`, 'Edit the rule', LIMITS.rule),
      mine.error && h('p', { key: 'error', class: 'error', role: 'alert' }, mine.error),
      h('div', { key: 'buttons', class: 'buttons' },
        h('button', { class: 'second go', disabled: state.bookBusy || !text || text === r.text, 'data-f': `save:${key}`, on: { click: (ev) => act(book.project, { action: 'change', rule: r.id, text }, ev, { mine, focus: key }) } }, 'Save'),
        h('button', { class: 'plain link', 'data-f': `stop:${key}`, on: { click: () => { Object.assign(mine, { open: false, error: null }); render(); focusOn(key); } } }, 'Cancel'))));
  }

  /** Rules and memos of one project. */
  function rulesView(at) {
    const path = state.book;
    if (!path) return h('p', { key: 'empty', class: 'empty', role: 'status' }, 'No projects yet');
    const book = bookOf(path);
    const rules = book.rules.at(-1)?.rules ?? [];
    const versions = [...book.rules].reverse();
    const memos = [...book.memos].sort((a, b) => ms(b.expiresAt) - ms(a.expiresAt));
    const mine = draft(`new-rule:${path}`);
    const text = cleanNote(mine.text);
    return [
      h('section', { key: 'goal', class: 'run' },
        h('p', { class: 'crumb' }, icon('folder'), nameOf(path)),
        h('h1', { tabindex: '-1', 'data-f': 'goal' }, 'Rules and memos')),
      state.bookError && h('p', { key: 'error', class: 'error', role: 'alert' }, state.bookError),
      proposalSection(openProposals([book]), at),
      h('div', { key: 'work', class: 'flow-page' },
        h('div', { key: 'main' },
          h('section', { class: 'panel', 'aria-labelledby': 'rules' },
            h('div', { class: 'title-bar' }, h('h2', { id: 'rules' }, 'Rules'), h('span', { class: 'hint' }, 'Every agent of the project follows them')),
            rules.length > 0 && h('ol', { key: 'list', class: 'flow-steps rules' }, rules.map((r) => ruleRow(book, r))),
            h('div', { key: 'add', class: 'note reopen-form' }, ownerField(mine, 'new-rule', 'New rule', LIMITS.rule),
              mine.error && h('p', { key: 'error', class: 'error', role: 'alert' }, mine.error),
              h('div', { key: 'buttons', class: 'buttons' }, h('button', { class: 'second go', disabled: state.bookBusy || !text, 'data-f': 'add-rule', on: { click: (ev) => act(path, { action: 'add', text }, ev, { mine, focus: 'new-rule' }) } }, 'Add')))),
          versions.length > 0 && h('section', { key: 'versions', class: 'panel', 'aria-labelledby': 'rule-versions' },
            h('div', { class: 'title-bar' }, h('h2', { id: 'rule-versions' }, 'Versions')),
            h('ul', { class: 'rows' }, versions.map((v, i) => h('li', { key: v.n },
              h('span', { class: 'head' }, h('b', null, `v${v.n}`), i === 0 && h('span', { class: 'tag' }, 'Current'), h('time', { datetime: v.at }, clock(v.at, at))),
              h('span', null, v.why),
              (i + 1 < versions.length || v.n === 1) && ruleChanges(versions[i + 1], v).map((line) => h('span', { class: 'change' }, line)),
              i > 0 && h('button', { class: 'second', disabled: state.bookBusy, 'data-f': `rules-revert:${v.n}`, on: { click: (ev) => act(path, { action: 'revert', to: v.n }, ev) } }, `Go back to v${v.n}`)))))),
        h('section', { key: 'memos', class: 'panel', 'aria-labelledby': 'memos' },
          h('div', { class: 'title-bar' }, h('h2', { id: 'memos' }, 'Memos of agents'), h('span', { class: 'hint' }, `Expire when unopened for ${MEMO_DAYS} days`)),
          memos.length === 0 && h('p', { key: 'none', class: 'hint' }, 'Nothing yet'),
          h('ul', { key: 'list', class: 'rows' }, memos.map((m) => {
            const left = ms(m.expiresAt) - at;
            return h('li', { key: m.id },
              h('span', { class: 'head' }, h('b', null, m.title), left <= 0 && h('span', { key: 'old', class: 'tag' }, 'Expired'),
                h('span', { class: 'acts' }, left <= 0 && h('button', { key: 'keep', class: 'plain more', disabled: state.bookBusy, 'data-f': `keep:${m.id}`, 'aria-label': `Keep: ${m.title}`, on: { click: (ev) => act(path, { action: 'memo-keep', memo: m.id }, ev) } }, 'Keep'), h('button', { class: 'plain more', disabled: state.bookBusy, 'data-f': `memo:${m.id}`, 'aria-label': `Dropped: ${m.title}`, on: { click: (ev) => act(path, { action: 'memo-drop', memo: m.id }, ev) } }, 'Drop'))),
              h('span', null, m.text),
              h('span', { class: 'change' }, [`opened ${plural(m.reads, 'time')}`, left > 0 && `expires in ${duration(left)}`].filter(Boolean).join(' · '), ' · ', runLink(`memo-run:${m.id}`, m.run)));
          })))),
    ];
  }

  /** Class of each step near the hovered, focused or selected one. */
  function neighbours() {
    const near = new Map();
    const id = state.hover ?? state.step;
    const s = state.run.steps.find((x) => x.id === id);
    if (state.step) near.set(state.step, ' open');
    if (!s) return near;
    for (const x of state.run.steps) {
      if (s.deps.includes(x.id) || x.deps.includes(id)) near.set(x.id, `${near.get(x.id) ?? ''} near`);
    }
    return near;
  }

  /** Decision cards of these runs, oldest first: open ones, and closed ones with a text not sent yet. Cards that just moved ignore clicks. */
  function askedIn(runs, scope) {
    const asked = runs.flatMap((run) => run.decisions.map((d) => ({ run, d })))
      .filter(({ d }) => d.status === 'open' || (drafts.get(d.id)?.text.trim() && !drafts.get(d.id).sent))
      .sort((a, b) => ms(a.d.askedAt) - ms(b.d.askedAt) || a.run.id.localeCompare(b.run.id) || number(a.d) - number(b.d));
    const order = `${scope}|${asked.map(({ d }) => d.id)}`;
    if (order !== shown) { if (shown.startsWith(`${scope}|`) && asked.length) calmUntil = Date.now() + 700; shown = order; }
    return { asked, open: asked.filter(({ d }) => d.status === 'open').length };
  }

  const FEED_SHORT = 8;
  const HOME_FEED_MAX = 100;
  const LIVE_MS = 60000; // a sign of life in the last minute lights the dot
  const CARD_AGENTS = 4;
  const LANE_SHORT = 4;
  const snapsInProject = () => inProject([...snaps.values()].filter((x) => x.run).map(({ run }) => ({ run, project: projectOf(run) }))).map((x) => x.run);

  /** One run on the overview: where it is, who works on it, what is wrong. */
  function runCard(run, lane, at) {
    const idle = idleMinutes(run, at);
    const steps = cardSteps(run);
    const agents = steps.flatMap((s) => liveCards(run, s));
    const facts = [!state.project && nameOf(projectOf(run)), flowText(run)?.name ?? run.kind];
    return h('li', { key: run.id, class: 'card', 'data-lane': lane },
      h('p', { class: 'facts' }, h('span', null, facts.filter(Boolean).join(' · ')),
        lane !== 'done' && at - ms(run.updatedAt) < LIVE_MS && h('i', { key: 'beat', class: 'beat', title: 'Active just now' })),
      link(`card:${run.id}`, { view: 'runs', sel: run.id }, { class: 'goal' }, run.goal),
      lane !== 'done' && bar(columns(run.steps).flat().map(stepState)),
      idle !== null && h('p', { key: 'idle', class: 'quiet' }, `Maybe stuck: ${steps.some((s) => s.status === 'failed') ? '' : 'no step is running, '}quiet for ${duration(idle * MIN)}`),
      steps.length > 0 && h('ul', { key: 'steps', class: 'now' }, steps.map((s) => {
        const quiet = silentMinutes(run, s, at);
        return h('li', { key: s.id },
          h('button', { class: 'plain', 'data-f': `cardstep:${run.id}:${s.id}`, on: { click: () => openStep(s.id, run) } }, status(stepState(s), s.title), h('span', { class: 'sr' }, stepLabel(s))),
          s.status === 'running' && !s.waiting && h('span', { key: 'age', class: 'age' }, duration(at - ms(s.startedAt))),
          quiet !== null && h('p', { key: 'quiet', class: 'quiet' }, `Maybe stuck: quiet for ${duration(quiet * MIN)}`),
          s.status === 'failed' && s.reason && h('p', { key: 'reason', class: 'reason' }, s.reason));
      })),
      agents.length > 0 && h('ul', { key: 'agents', class: 'agents', 'aria-label': `${agents.length} agent` }, agents.slice(0, CARD_AGENTS).map((a) => h('li', { key: a.id },
        h('b', null, a.name), h('span', { class: 'age' }, duration(at - ms(a.startedAt))),
        h('span', { class: 'doing' }, a.doing ?? 'has not said what it is doing')))),
      agents.length > CARD_AGENTS && h('p', { key: 'more', class: 'hint' }, `+${agents.length - CARD_AGENTS} agent`),
      nudge(run, at),
      h('p', { class: 'foot' }, `${run.progress.done}/${plural(run.progress.total, 'step')} · ${duration(spent(run, at))}`,
        lane === 'done' && h('time', { key: 'end', datetime: finishedAt(run) }, clock(finishedAt(run), at))));
  }

  function homeView(at) {
    const runs = snapsInProject();
    const byLane = lanes(runs, at);
    const { asked, open } = askedIn(runs, 'home');
    const only = state.lane;
    const pick = (id) => { Object.assign(state, { lane: state.lane === id ? null : id, feedAll: false }); render(); };
    const shownLanes = LANES.filter(({ id }) => !only || id === only);
    const lost = [...snaps.values()].filter((x) => !x.run).length;
    return [
      h('section', { key: 'goal', class: 'run' },
        h('p', { class: 'crumb' }, icon('folder'), state.project ? nameOf(state.project) : 'All projects'),
        h('h1', { tabindex: '-1', 'data-f': 'goal' }, 'Overview')),
      newsLine(runs, at),
      h('div', { key: 'tiles', class: 'tiles', role: 'group', 'aria-label': 'Filter by state' }, LANES.map(({ id, name }) => h('button', {
        key: id, class: 'tile', 'data-lane': id, 'data-some': byLane.get(id).length > 0, 'data-f': `lane:${id}`, 'aria-pressed': String(only === id), on: { click: () => pick(id) },
      }, h('b', null, byLane.get(id).length), h('span', null, name)))),
      lost > 0 && h('p', { key: 'unread', class: 'error', role: 'status' }, `Could not read ${plural(lost, 'run')}`),
      asked.length > 0 && h('section', { key: 'decide', class: 'decide', 'aria-labelledby': 'decide' },
        h('h2', { id: 'decide' }, 'Needs your decision', open > 1 && h('span', { class: 'badge' }, open)),
        h('div', { class: 'decisions' }, asked.map(({ run, d }) => decisionCard(run, d, at, true)))),
      !only && proposalSection(openProposals(inProject(state.books)), at, !state.project),
      h('div', { key: 'board', class: only ? 'board one' : 'board' }, shownLanes.map(({ id, name }) => {
        const all = byLane.get(id);
        const list = only ? all : all.slice(0, LANE_SHORT);
        return h('section', { key: id, class: all.length ? 'lane' : 'lane none', 'aria-label': name },
          h('h2', null, name),
          all.length > 0 ? h('ul', null, list.map((run) => runCard(run, id, at))) : only && h('p', { key: 'none', class: 'hint' }, 'No runs'),
          list.length < all.length && h('button', { key: 'more', class: 'plain more', 'data-f': `more:${id}`, on: { click: () => { pick(id); focusOn(`lane:${id}`); } } }, `Show all ${all.length}`));
      })),
      homeFeed(only ? byLane.get(only) : runs, at),
    ];
  }

  const VISIT = 'lazyflow.visit';
  /** Called while the page can be seen. A gap between two calls is an absence, also when the computer slept. */
  function seen(reset = false) {
    if (document.hidden) return;
    const before = state.visit.since;
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(VISIT)); } catch { /* no storage: nothing to compare with */ }
    state.visit = visit(Number.isFinite(stored?.left) ? stored : null, Date.now());
    if (reset) state.visit.since = Date.now();
    try { localStorage.setItem(VISIT, JSON.stringify(state.visit)); } catch { /* same */ }
    if (state.visit.since !== before) refresh();
  }

  const NEWS_MAX = 5;
  /** One line on what happened while the owner was away, with links. */
  function newsLine(runs, at) {
    const { since } = state.visit;
    const { done, failed, asked } = missed(runs, since);
    const counts = [done.length && `${done.length} done`, failed.length && `${failed.length} failed`, asked && `${asked} waiting for you`].filter(Boolean);
    if (!counts.length) return null;
    const links = [
      ...failed.map(({ run, step }) => link(`news:${run.id}:${step.id}`, { view: 'runs', sel: run.id }, { 'data-s': 'failed' }, `${run.goal}: ${step.title}`)),
      ...done.map((run) => link(`news:${run.id}`, { view: 'runs', sel: run.id }, { 'data-s': 'done' }, run.goal)),
    ];
    return h('section', { key: 'news', class: 'news', 'aria-label': 'Since your last visit' },
      h('p', null, h('span', null, `Since your last visit, ${duration(at - since)} ago: `), h('b', null, counts.join(', '))),
      closeButton('news-close', () => { seen(true); render(); focusOn('goal'); }),
      links.length > 0 && h('ul', null, links.slice(0, NEWS_MAX).map((x) => h('li', { key: x.props.key }, x)), links.length > NEWS_MAX && h('li', { key: 'more', class: 'hint' }, `and ${links.length - NEWS_MAX} more`)));
  }

  function homeFeed(runs, at) {
    const all = mergedFeed(runs, state.feedKind);
    const list = all.slice(0, state.feedAll ? HOME_FEED_MAX : FEED_SHORT);
    const kinds = { all: 'All', ask: 'Decisions', fail: 'Failures' };
    return h('section', { key: 'feed', class: 'panel', 'aria-labelledby': 'feed' },
      h('div', { class: 'title-bar' }, h('h2', { id: 'feed' }, 'Activity'),
        h('div', { class: 'tabs', role: 'group', 'aria-label': 'Filter the activity' }, Object.entries(kinds).map(([kind, name]) => h('button', {
          key: kind, class: 'plain', 'data-f': `kind:${kind}`, 'aria-pressed': String(state.feedKind === kind), on: { click: () => { Object.assign(state, { feedKind: kind, feedAll: false }); render(); } },
        }, name)))),
      all.length === 0 && h('p', { key: 'none', class: 'hint' }, 'Nothing yet'),
      h('ol', { key: 'list', class: 'feed' }, list.map((ev) => h('li', { key: ev.key, 'data-e': ev.type },
        h('i', { class: 'mark' }, icon(EVENT_ICONS[ev.type] ?? 'note')),
        h('p', null, h('b', null, ev.label),
          ev.step ? h('button', { class: 'plain link', 'data-f': `feed:${ev.key}`, on: { click: () => openStep(ev.step, ev.run) } }, ev.title) : ev.title && h('span', null, ev.title),
          ev.text && h('span', { class: 'text' }, ev.text),
          h('span', { class: 'of' }, !state.project && `${nameOf(projectOf(ev.run))} · `, link(`of:${ev.key}`, { view: 'runs', sel: ev.run.id }, null, ev.run.goal))),
        h('time', { datetime: ev.at }, clock(ev.at, at))))),
      all.length > FEED_SHORT && h('button', { key: 'more', class: 'plain more', 'data-f': 'feed', on: { click: () => { state.feedAll = !state.feedAll; render(); } } },
        state.feedAll ? 'Show less' : all.length > HOME_FEED_MAX ? `Show the newest ${HOME_FEED_MAX}` : `Show all ${all.length}`));
  }

  function runView() {
    const { run } = state;
    const at = now();
    const { asked, open } = askedIn([run], run.id);
    const near = neighbours();
    const why = cancelText(run);
    const flow = flowText(run);
    const panel = state.step ? detail(at) : flow && state.flowOpen && flowPanel(at);
    const cols = columns(run.steps);
    return [
      h('section', { key: 'goal', class: 'run' },
        h('p', { class: 'crumb' }, icon('folder'), projectName(projectOf(run)), h('span', { class: 'id' }, run.id)),
        h('h1', { tabindex: '-1', 'data-f': 'goal' }, run.goal),
        h('p', { class: 'meta' },
          h('span', { class: 'pill', 'data-run': asked.length && run.status === 'active' ? 'waiting' : run.status }, asked.length && run.status === 'active' ? LABELS.waiting : LABELS.run[run.status]),
          flow
            ? h('button', { class: 'tag flow', 'data-f': 'flow', 'aria-expanded': String(state.flowOpen), on: { click: toggleFlow } }, icon('flow'), flow.name)
            : h('span', { class: 'tag' }, run.kind),
          h('span', { class: 'spent' }, icon('clock'), duration(spent(run, at))),
          h('b', { class: 'count' }, `${run.progress.done}/${plural(run.progress.total, 'step')}`)),
        bar(cols.flat().map(stepState)),
        flow?.change && h('p', { key: 'change', class: 'text change' }, flow.change),
        why && h('p', { key: 'why', class: 'text reason' }, why),
        !state.step && nudge(run, at)),
      asked.length > 0 && h('section', { key: 'decide', class: 'decide', 'aria-labelledby': 'decide' },
        h('h2', { id: 'decide' }, 'Needs your decision', open > 1 && h('span', { class: 'badge' }, open)),
        h('div', { class: 'decisions' }, asked.map(({ d }) => decisionCard(run, d, at)))),
      h('div', { key: 'work', class: panel ? 'work split' : 'work' },
        h('div', { key: 'body', class: 'body' },
          h('section', { class: 'panel', 'aria-labelledby': 'steps' },
            h('div', { class: 'title-bar' }, h('h2', { id: 'steps' }, 'Steps'),
              state.before > 0 && h('button', { key: 'before', class: 'plain more', 'data-f': 'before', on: { click: showFirst } }, `← ${state.before} earlier`),
              state.after > 0 && h('button', { key: 'after', class: 'plain more', 'data-f': 'after', on: { click: showLast } }, `${state.after} later →`)),
            h('div', { key: 'graph', class: 'graph', on: { scroll: countHidden } }, h('div', { class: 'canvas' },
              h('svg', { raw: true, class: 'edges', 'aria-hidden': 'true' }),
              h('ol', { class: 'cols' }, cols.map((col, i) => h('li', {
                key: i, class: columnClass(col), 'aria-label': `Stage ${i + 1}`,
              }, h('ul', null, col.map((s) => stepCard(s, at, near))))))))),
          feedPanel(at)),
        panel),
    ];
  }

  function feedPanel(at) {
    const all = feed(state.run);
    const list = state.feedAll ? all : all.slice(0, FEED_SHORT);
    return h('section', { key: 'feed', class: 'panel', 'aria-labelledby': 'feed' },
      h('div', { class: 'title-bar' }, h('h2', { id: 'feed' }, 'Activity'),
        all.length > FEED_SHORT && h('button', { class: 'plain more', 'data-f': 'feed', on: { click: () => { state.feedAll = !state.feedAll; render(); } } },
          state.feedAll ? 'Show less' : `Show all ${all.length}`)),
      h('ol', { class: 'feed' }, list.map((ev) => h('li', { key: ev.key, 'data-e': ev.type },
        h('i', { class: 'mark' }, icon(EVENT_ICONS[ev.type] ?? 'note')),
        h('p', null, h('b', null, ev.label),
          ev.step ? h('button', { class: 'plain link', 'data-f': `feed:${ev.key}`, on: { click: () => openStep(ev.step) } }, ev.title) : ev.title && h('span', null, ev.title),
          ev.text && h('span', { class: 'text' }, ev.text)),
        h('time', { datetime: ev.at }, clock(ev.at, at))))));
  }

  function render() {
    const active = document.activeElement;
    const key = active?.dataset?.f;
    const onHome = state.view === 'home';
    const run = onHome ? null : state.run;
    const runs = state.runs ?? [];
    const onFlows = state.view === 'flows' && state.runs !== null;
    const onRules = state.view === 'rules' && state.runs !== null;
    const empty = onFlows || onRules ? null : emptyText(onHome ? { ...state, runs: snapped ? state.runs : null, run: null, sel: null } : state);
    patch(app, [
      state.runs !== null && (runs.length > 0 || state.flows.length > 0 || state.books.length > 0) && sideBar(now()),
      onRules ? h('main', { key: `rules:${state.book}` }, rulesView(now())) : onFlows ? h('main', { key: `flow:${state.flowId}` }, flowView(now())) : h('main', { key: onHome ? 'home' : run?.id ?? 'main' },
        state.error && empty === null && h('p', { key: 'error', class: 'error', role: 'alert' }, state.error),
        empty !== null && h('p', { key: 'empty', class: 'empty', role: 'status' }, empty),
        run && runView(),
        onHome && empty === null && snapped && homeView(now())),
    ]);
    const picker = app.querySelector('.project select'); // its options are new after a patch
    if (picker && picker.value !== (state.project ?? '')) picker.value = state.project ?? '';
    if (key && document.activeElement !== active) focusOn(key);
    const open = (onHome ? snapsInProject() : run ? [run] : []).flatMap(openDecisions).sort((a, b) => ms(a.askedAt) - ms(b.askedAt));
    if (focusNext && (onHome || run) && !open.some((d) => drafts.get(d.id)?.sent)) {
      focusNext = false;
      focusOn(open[0] ? `q:${open[0].id}` : 'goal');
    }
    const graph = app.querySelector('.graph');
    if (graph && placed !== graph) {
      placed = graph;
      place();
      watch.disconnect();
      watch.observe(graph); // a canvas wider than the page keeps its size when the window changes
      watch.observe(graph.firstChild);
    }
    drawEdges();
    countHidden();
    const title = pageTitle(runs, run);
    if (document.title !== title) document.title = title;
    const count = totalOpen(runs);
    setIcon(count);
    const say = count ? `Needs your decision: ${count}` : '';
    if (say !== spoken) { spoken = say; $('say').textContent = say; }
  }

  /** First view of a run: bring the current step into the scroller, with a bit of what came before. */
  function place() {
    const graph = app.querySelector('.graph');
    const col = graph.querySelector('[data-s=waiting], [data-s=running]') ?? graph.querySelector('[data-s=failed], [data-s=ready]');
    if (col) graph.scrollLeft += col.getBoundingClientRect().left - graph.getBoundingClientRect().left - 150;
  }

  /** Hidden columns may end exactly at a gap, so their number is written out. */
  function countHidden() {
    const graph = app.querySelector('.graph');
    if (!graph) return;
    const { before, after } = hiddenColumns(graph.getBoundingClientRect(), [...graph.querySelectorAll('.col')].map((col) => col.getBoundingClientRect()));
    if (before !== state.before || after !== state.after) { Object.assign(state, { before, after }); render(); }
  }
  function showFirst() {
    app.querySelector('.graph').scrollLeft = 0;
    focusOn(`step:${columns(state.run.steps)[0][0].id}`);
  }
  function showLast() {
    const graph = app.querySelector('.graph');
    graph.scrollLeft = graph.scrollWidth;
    focusOn(`step:${columns(state.run.steps).at(-1)[0].id}`);
  }

  function drawEdges() {
    const svg = app.querySelector('.edges');
    if (!svg || !state.run || state.view !== 'runs' || getComputedStyle(svg).display === 'none') return;
    const base = svg.getBoundingClientRect();
    const cols = [...app.querySelectorAll('.col')].map((col) => [...col.querySelectorAll('.step')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.dataset.step, x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height };
    }));
    const id = state.hover ?? state.step;
    const edges = state.run.steps.flatMap((s) => s.deps.map((dep) => ({ hot: s.id === id || dep === id, d: edgePath(cols, dep, s.id) })))
      .sort((a, b) => a.hot - b.hot);
    while (svg.childNodes.length > edges.length) svg.lastChild.remove();
    edges.forEach((edge, i) => {
      const path = svg.childNodes[i] ?? svg.appendChild(document.createElementNS(SVG, 'path'));
      if (path.getAttribute('d') !== edge.d) path.setAttribute('d', edge.d);
      path.classList.toggle('hot', edge.hot);
    });
  }

  let badge = null;
  function setIcon(open) {
    if (badge === open) return;
    badge = open;
    const mark = open
      ? `<circle cx="16" cy="16" r="16" fill="#c2410c"/><text x="16" y="23" font-family="system-ui" font-size="20" font-weight="700" text-anchor="middle" fill="#fff">${open > 9 ? '9+' : open}</text>`
      : '<path d="M5 17l7 7L27 8" fill="none" stroke="#3b74d8" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>';
    $('icon').href = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="${SVG}" viewBox="0 0 32 32">${mark}</svg>`)}`;
  }

  // ---- events

  const watch = new ResizeObserver(() => { drawEdges(); countHidden(); });
  const hover = (id) => { if (state.hover !== id) { state.hover = id; render(); } };
  const stepAt = (target) => target.closest?.('[data-step]')?.dataset.step ?? null;
  app.addEventListener('mouseover', (ev) => hover(stepAt(ev.target)));
  app.addEventListener('mouseleave', () => hover(null));
  app.addEventListener('focusin', (ev) => hover(stepAt(ev.target)));
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.isComposing) return;
    if (state.menu) { state.menu = false; render(); focusOn('menu'); } else if (state.step) closeStep(); else if (state.flowOpen) toggleFlow();
  });
  document.addEventListener('click', (ev) => {
    if (state.menu && !ev.composedPath().some((el) => el.classList?.contains('side'))) { state.menu = false; render(); }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { seen(); refresh(true); } });
  // Chrome may keep a page that was left, with its stream: six of those and no request to this host gets through.
  window.addEventListener('pagehide', () => source.close());
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) connect(); });
  window.addEventListener('popstate', () => go(readUrl(location.search), false));
  setInterval(() => { seen(); render(); }, 5000);
  setTimeout(render, 300); // a slow first load says so instead of staying empty
  seen();
  connect();
  refresh();
}

if (typeof document !== 'undefined') start();
