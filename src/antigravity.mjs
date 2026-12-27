// Antigravity hooks in the form of Claude Code hooks, and the replies back. The rules stay in hook-server.mjs. docs/ANTIGRAVITY.md.
import { AGENT_REF_RE } from './contract.mjs';

const firstText = (args, keys) => keys.map((k) => args[k]).find((v) => typeof v === 'string' && v) ?? null;
const BRIEF_RE = /\bwf\s+brief\s+(\S+?)[,.;]?(?:\s|$)(?:.*?--as\s+(?:"([^"]+)"|'([^']+)'|([^\s,.;]+)))?/u;

/** "[run/step.try] Name" of a new subagent: its role when written that way, else what the first line of its prompt says. */
function describe({ Role: role = '', Prompt: prompt = '' }) {
  if (AGENT_REF_RE.test(role)) return role;
  const [, ref, a, b, c] = BRIEF_RE.exec(String(prompt).split('\n')[0]) ?? [];
  return ref ? `[${ref}] ${a ?? b ?? c ?? role}` : role;
}

/** One hook payload -> the payload Claude Code would send, or null when lazyflow has nothing to do. */
export function fromAntigravity(p) {
  const session = p.rootConversationId || p.conversationId;
  const inside = p.conversationId !== session; // a subagent has its own conversation under the one of the main agent
  const base = { session_id: session, cwd: p.cwd ?? p.workspacePaths?.[0] ?? null, agent_id: inside ? p.conversationId : null };
  const event = (hook_event_name, more) => ({ ...base, hook_event_name, ...more });
  const { id, name, args = {} } = p.toolCall ?? {};
  const isAgent = name === 'invoke_subagent';
  const tool = {
    tool_name: { run_command: 'Bash', invoke_subagent: 'Agent' }[name] ?? name, tool_use_id: id,
    tool_input: isAgent
      ? { description: describe(args), subagent_type: args.TypeName }
      : {
        command: args.CommandLine, file_path: firstText(args, ['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'DirectoryPath', 'SearchPath']),
        pattern: firstText(args, ['Pattern', 'Query']), url: args.Url, description: args.toolSummary,
      },
  };
  switch (p.hookEventName) {
    case 'SessionStart': return event(inside ? 'SubagentStart' : 'SessionStart');
    // Fires before every model call. The first one of a turn is a message of the owner, or a subagent or background command that reports.
    case 'PreInvocation': return inside || p.invocationNum ? null : event('UserPromptSubmit');
    case 'PreToolUse': return event('PreToolUse', tool);
    case 'PostToolUse': {
      if (!isAgent) return event('PostToolUse', tool);
      const [, agentId] = /"conversationId":\s*"([^"]+)"/.exec(p.result ?? '') ?? [];
      if (!agentId) return event('PostToolUseFailure', tool);
      return event('PostToolUse', { ...tool, tool_response: { status: 'async_launched', agentId } });
    }
    case 'Stop':
      if (inside) return event('SubagentStop');
      return event('Stop', {
        // Cancelled by the owner, out of budget, an error: never pushed on.
        stop_hook_active: p.continuationActive === true || p.terminationReason !== 'NO_TOOL_CALL',
        background_tasks: p.fullyIdle === false ? ['?'] : [],
      });
    default: return null;
  }
}

/** Reply for Claude Code -> stdout for Antigravity. It parses strictly: one unknown key and the whole answer is dropped. */
export function toAntigravity(reply) {
  const out = reply?.hookSpecificOutput;
  if (out?.permissionDecision === 'deny') return { decision: 'deny', reason: out.permissionDecisionReason };
  if (reply?.decision === 'block') return { decision: 'continue', reason: reply.reason };
  if (!out?.additionalContext) return {};
  const text = out.additionalContext.replaceAll('.claude/skills/', '.agents/skills/');
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}
