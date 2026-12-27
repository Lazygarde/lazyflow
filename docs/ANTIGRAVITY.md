# Antigravity

`wf install --agent antigravity` gives Antigravity (app, IDE, `agy`) the same hooks, guard and skill as Claude Code. Code: `src/antigravity.mjs` translates payloads and replies; the rules stay in `src/hook-server.mjs`. Payloads checked with `agy` 1.6.4; reference: antigravity.google/docs/hooks.

| Antigravity | Becomes |
|---|---|
| `rootConversationId` | session; a different `conversationId` is a subagent |
| `ANTIGRAVITY_CONVERSATION_ID` in the commands it runs | session of a `wf` call, before `CLAUDE_CODE_SESSION_ID` |
| `SessionStart` | SessionStart, of a subagent SubagentStart |
| `PreInvocation` with `invocationNum` 0 | UserPromptSubmit; the later ones end without a request |
| `run_command`, `invoke_subagent` | Bash, Agent. Ref and name: `Role` `[r7k2/s2.1] Name`, else `wf brief ... --as` in the first line of `Prompt` |
| `PostToolUse` of `invoke_subagent` | the id of the new subagent, read from the result text |
| `Stop` | Stop, of a subagent SubagentStop. `fullyIdle` false = background work; any `terminationReason` but `NO_TOOL_CALL` is never pushed on |

- Replies: `{decision: 'deny', reason}`, `{decision: 'continue', reason}`, `{injectSteps: [{systemMessage: {systemMessage}}]}` or `{}`. Unknown keys make it drop the whole reply.
- Files: `.agents/hooks.json`, all of ours under the key `lazyflow` (install removes our old key `stepgate`), and `.agents/skills/wf/SKILL.md` = `skill/SKILL.md` + `skill/antigravity.md`. They hold paths of this computer: install says so when git does not ignore them.
- Node is written with its full path, since an app has no shell `PATH`.
- **Guard**: Antigravity lets a call through when a hook crashes, so the command ends with `|| echo <refusal>`. It refuses when the server, the payload or Node is gone. Left open: a hook killed by Antigravity's own timeout, and text typed into a terminal that is already open.
