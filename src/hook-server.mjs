// Turns one Claude Code hook event into commands for the store and a reply for Claude Code.
// Pure and synchronous: no clock, no I/O. Contract: docs/SPEC.md section 8.
import {
  AGENT_REF_RE, HELD_MS, LIMITS, SIGNAL_MS, WfError,
  checkText, clip, deriveSteps, formatRef, openCount, parseRef, progressOf, reopenReason,
} from './contract.mjs';
import { hideSecrets } from './secrets.mjs';

const RULES = [
  'Prompt có "wf brief": bạn là worker, chỉ làm brief đó, không wf new, không wf take.',
  'Việc khác từ 3 bước (sửa, test, commit đều là bước): trước khi sửa file, đọc .claude/skills/wf/SKILL.md hoặc chạy wf guide, rồi wf new, làm đúng từng bước. Cổng và câu hỏi: chỉ chủ chốt, trên trang web.',
];
const RULE_MINE = 'Run chưa đóng, làm tiếp: wf status <run>.';
const RULE_OTHER = 'Run cùng thư mục, của phiên khác: wf status <run>. Không phải worker và đúng việc này thì wf take <run>.';
const ruleFlows = (flows) => `Dự án đã có flow: ${flows.join(', ')}. Việc cùng loại: wf flow <loại>, chỉnh theo việc này rồi wf new.`;
const RULE_SYNC = 'Đối chiếu trước khi làm: điều mới khiến bước xong hoặc đang làm hết đúng thì wf retry bước sớm nhất bị ảnh hưởng; phải làm khác đi thì wf plan; không thì làm tiếp.';
const RULE_DOWN = 'Làm tiếp việc cũ: xem run bằng wf status.';

export const denyReply = (err) => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: err.message,
  },
});
const context = (hookEventName, additionalContext) => ({ hookSpecificOutput: { hookEventName, additionalContext } });
/** SessionStart when no server answers: the first session of the day must still learn the rules. */
export const offlineStart = () => context('SessionStart', [...RULES, RULE_DOWN].join('\n'));

const refOf = (run, step) => formatRef({ run: run.id, step: step.id, try: step.try });
const refsOf = (runs, pick) => runs.flatMap((run) => {
  const derived = deriveSteps(run);
  return run.steps.filter((s) => pick(s, derived.get(s.id))).map((s) => refOf(run, s));
});
const isRunning = (step) => step.status === 'running';
const olderThan = (iso, now, ms) => Date.parse(now) - Date.parse(iso) >= ms;

/** The card with this toolUseId or agentId. A running card wins over a closed one. */
function findCard(runs, key, value) {
  if (!value) return null;
  const hits = runs.flatMap((run) => run.agents.filter((a) => a[key] === value).map((card) => ({ run: run.id, card })));
  return hits.find((h) => h.card.status === 'running') ?? hits[0] ?? null;
}

function shortUrl(url) {
  try {
    const { host, pathname } = new URL(url);
    return host + pathname; // no query: it may hold a token
  } catch {
    return url;
  }
}

/** The first `wf` and `cd` calls of a command line, with their quoted texts (a cut text may lack the last quote). */
const LEAD_RE = /^\s*(?:wf|cd)\s(?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|>&\d|[^"';&|\n])*(?:&&|\|\||[;|\n]|$)/;
function workOf(command) {
  let rest = command;
  for (;;) {
    const inner = /^\s*wf\s+run\s[^;&|\n]*?\s--\s+/.exec(rest); // `wf run` does the work itself
    if (inner) return rest.slice(inner[0].length).trim();
    if (!LEAD_RE.test(rest)) break;
    rest = rest.replace(LEAD_RE, '');
  }
  return rest.trim();
}

/** What a tool call works on; null for a pure `wf` call, which only reports. */
function doingText(payload) {
  const i = payload.tool_input ?? {};
  const command = i.command && workOf(i.command);
  if (command === '') return null;
  const target = i.file_path?.split('/').at(-1) || i.pattern || (i.url && shortUrl(i.url)) || i.query
    || command || i.description || '';
  return clip(hideSecrets(`${payload.tool_name} ${target}`), LIMITS.doing);
}

function statusLine(run) {
  const { done, total } = progressOf(run);
  return `${run.id} ${run.status} ${done}/${total} rev ${run.rev}: ${run.goal}`;
}

/** Steps the owner sent back and that are not done yet. */
const reopenLines = (runs) => runs.flatMap((run) => run.steps
  .map((s) => [s, reopenReason(run, s)]).filter(([, reason]) => reason !== null)
  .map(([s, reason]) => `Chủ mở lại ${refOf(run, s)} vì: ${reason}`));

function answerLine(d) {
  const label = d.answer.option === null ? null : d.options[d.answer.option].label;
  const text = label === null
    ? `${d.id} chủ trả lời: ${d.answer.note}`
    : `${d.id} chủ chọn: ${label}${d.answer.note ? `, dặn: ${d.answer.note}` : ''}`;
  return `${text} (${d.q})`;
}

export function handleHook({ mode, payload, pattern, step: gateName = null, active, flows = [], known = [], mem, now }) {
  const p = payload ?? {};
  const runs = active.map((a) => a.run);
  const mine = p.session_id ? runs.filter((r) => r.session === p.session_id) : [];
  const held = Object.fromEntries(Object.entries(mem?.held ?? {}).filter(([, h]) => !olderThan(h.at, now, HELD_MS)));
  const commands = [];
  const agent = (args) => commands.push({ cmd: 'agent', args });
  const out = (reply = null) => ({ commands, reply, mem: { held } });

  const touch = (pick) => {
    for (const run of mine) {
      const steps = run.steps
        .filter((s) => isRunning(s) && olderThan(s.updatedAt, now, SIGNAL_MS)
          && pick(run.agents.filter((a) => a.step === s.id && a.try === s.try && a.status === 'running')))
        .map((s) => s.id);
      if (steps.length) commands.push({ cmd: 'touch', args: { run: run.id, steps } });
    }
  };
  const loseCards = () => {
    for (const run of mine) {
      for (const a of run.agents) {
        if (a.status === 'running' && a.toolUseId) agent({ action: 'lost', run: run.id, card: a.id });
      }
    }
  };

  if (mode === 'guard') {
    // The title is what the owner read when approving, so the title decides what the approval opens.
    const named = new RegExp((gateName ?? '').normalize('NFC'), 'i');
    const open = mine.some((run) => run.steps.some((s) => s.gate && isRunning(s) && named.test(s.title)));
    return out(open ? null : denyReply(gateName === null ? new WfError('E_GUARD', { pattern }) : new WfError('E_GUARD_STEP', { pattern, step: gateName })));
  }
  if (mode !== 'event') return out();

  /** A tool call made inside a subagent. */
  const subagentTool = () => {
    const hit = findCard(runs, 'agentId', p.agent_id);
    const known = hit ? hit.card.doing : Object.hasOwn(held, p.agent_id) ? held[p.agent_id].doing : null;
    const doing = doingText(p) ?? known;
    if (!hit) {
      held[p.agent_id] = { stopped: false, doing, at: now };
      touch((cards) => cards.some((a) => a.toolUseId && !a.agentId));
    } else if (hit.card.status === 'running' && (hit.card.doing !== doing || olderThan(hit.card.updatedAt, now, SIGNAL_MS))) {
      agent({ action: 'doing', run: hit.run, card: hit.card.id, doing });
    }
    return out();
  };

  /** PreToolUse of Agent: check "[ref] name", then open the card. Throws WfError to deny. */
  const launch = () => {
    const [, refText, rawName] = AGENT_REF_RE.exec(p.tool_input?.description ?? '') ?? [];
    let ref = null;
    try { ref = parseRef(refText); } catch { /* handled as "no valid ref" */ }
    const run = ref && runs.find((r) => r.id === ref.run);
    if (!run) {
      if (!mine.length) return;
      const hint = refsOf(mine, isRunning)[0] ?? refsOf(mine, (s, d) => d.ready)[0] ?? `${mine[0].id}/<bước>`;
      throw new WfError('E_AGENT_REF', { ref: hint });
    }
    const step = run.steps.find((s) => s.id === ref.step);
    if (!step) throw new WfError('E_NO_STEP', { ref: refText, run: run.id });
    const current = refOf(run, step);
    if (ref.try !== null && ref.try !== step.try) throw new WfError('E_OLD_TRY', { ref: refText, current });
    if (!isRunning(step)) throw new WfError('E_STATE', { ref: current, status: step.status, need: 'running' });
    const name = checkText('agentName', rawName);
    if (run.agents.some((a) => a.step === step.id && a.try === step.try && a.status === 'running' && a.name === name)) {
      throw new WfError('E_AGENT_NAME', { ref: current, agent: name });
    }
    const kind = clip(p.tool_input.subagent_type || 'general-purpose', LIMITS.agentName);
    agent({ action: 'start', ref: current, name, kind, toolUseId: p.tool_use_id ?? null });
  };

  /** PostToolUse of Agent: the only event with both tool_use_id and the new agent id. */
  const launched = () => {
    const hit = findCard(runs, 'toolUseId', p.tool_use_id);
    const { status, agentId } = p.tool_response ?? {};
    const early = agentId && Object.hasOwn(held, agentId) ? held[agentId] : null;
    if (early && hit) delete held[agentId];
    if (hit?.card.status !== 'running') return;
    const at = { run: hit.run, card: hit.card.id };
    if (agentId) agent({ action: 'link', ...at, agentId });
    if (status === 'completed') agent({ action: 'done', ...at });
    if (status !== 'async_launched' || !early) return;
    if (early.doing) agent({ action: 'doing', ...at, doing: early.doing });
    if (early.stopped) agent({ action: 'done', ...at });
  };

  switch (p.hook_event_name) {
    case 'SessionStart': {
      const own = mine.length > 0;
      const shown = own ? mine : runs.filter((r) => p.cwd && r.cwd === p.cwd);
      const lines = [...RULES];
      if (flows.length) lines.push(ruleFlows(flows));
      lines.push(...known);
      if (shown.length) lines.push(own ? RULE_MINE : RULE_OTHER, ...shown.map(statusLine));
      for (const { run, delivered } of active) {
        if (!mine.includes(run)) continue;
        const fresh = run.decisions.filter((d) => d.status === 'answered' && !delivered.includes(d.id));
        if (!fresh.length) continue;
        lines.push(...fresh.map(answerLine));
        commands.push({ cmd: 'delivered', args: { run: run.id, decisions: fresh.map((d) => d.id) } });
      }
      lines.push(...reopenLines(mine));
      if (p.source === 'resume') loseCards();
      return out(context('SessionStart', lines.join('\n')));
    }
    case 'UserPromptSubmit': {
      // Also fires when a background subagent reports: every new fact is a moment to compare the workflow with reality.
      const lines = mine.map((run) => {
        const { done, total } = progressOf(run);
        const running = refsOf([run], isRunning);
        return `${run.id} ${done}/${total}${running.length ? `, đang làm ${running.join(', ')}` : ''}.`;
      });
      return out(lines.length ? context('UserPromptSubmit', [`${lines.join(' ')} ${RULE_SYNC}`, ...reopenLines(mine)].join('\n')) : null);
    }
    case 'PreToolUse':
      if (p.tool_name === 'Agent') {
        try {
          launch();
        } catch (err) {
          if (!(err instanceof WfError)) throw err;
          return out(denyReply(err));
        }
        return out();
      }
      return p.agent_id ? subagentTool() : out();
    case 'PostToolUse':
      if (p.tool_name === 'Agent') launched();
      else if (p.tool_name === 'TaskStop') {
        // A stopped subagent sends no SubagentStop; its card would look alive and hide the main agent's own signals.
        const hit = findCard(runs, 'agentId', p.tool_input?.task_id);
        if (hit?.card.status === 'running') agent({ action: 'lost', run: hit.run, card: hit.card.id });
      }
      else if (p.agent_id) return subagentTool();
      else touch((cards) => cards.length === 0);
      return out();
    case 'PostToolUseFailure': {
      const hit = p.tool_name === 'Agent' ? findCard(runs, 'toolUseId', p.tool_use_id) : null;
      if (hit?.card.status === 'running') agent({ action: 'fail', run: hit.run, card: hit.card.id });
      return out();
    }
    case 'SubagentStart': {
      if (!mine.length) return out();
      const running = refsOf(mine, isRunning);
      const tail = running.length ? ` Đang chạy: ${running.join(', ')}.` : '';
      return out(context('SubagentStart', `Xem việc: wf brief <ref ở đầu prompt>.${tail}`));
    }
    case 'SubagentStop': {
      if (!p.agent_id) return out();
      const hit = findCard(runs, 'agentId', p.agent_id);
      if (!hit) held[p.agent_id] = { stopped: true, doing: Object.hasOwn(held, p.agent_id) ? held[p.agent_id].doing : null, at: now };
      else if (hit.card.status === 'running') agent({ action: 'done', run: hit.run, card: hit.card.id });
      return out();
    }
    case 'Stop': {
      const tasks = p.background_tasks ?? null;
      if (Array.isArray(tasks) && tasks.length === 0) loseCards();
      if (p.stop_hook_active || tasks?.length) return out();
      const free = mine.filter((run) => openCount(run) === 0);
      const running = refsOf(free, isRunning);
      const ready = refsOf(free, (s, d) => d.ready);
      const over = free.filter((run) => progressOf(run).done === run.steps.length).map((run) => `wf finish ${run.id}`);
      if (!running.length && !ready.length && !over.length) return out();
      const left = [
        running.length ? `đang làm ${running.join(', ')}` : '',
        ready.length ? `làm được ${ready.join(', ')}` : '',
        over.length ? `hết bước nhưng chưa đóng, chạy ${over.join(', ')}` : '',
      ].filter(Boolean).join('; ');
      const again = reopenLines(free).map((line) => `\n${line}`).join('');
      return out({ decision: 'block', reason: `Chưa xong: ${left}. Xong rồi thì wf done; chưa thì làm tiếp, hoặc wf fail, wf ask, wf cancel.${again}` });
    }
    default:
      return out();
  }
}
