
## 7. In Antigravity
Sections 4 and 5 are written for Claude Code. Three things differ here:
- Wait for the owner: `run_command` with `wf wait <decision>`, `WaitMsBeforeAsync` 1000: it goes to the background and you are told once it is answered. Do not poll.
- Subagent: `invoke_subagent` with `Role` = `[r7k2/s2.1] Fix cart merge`, first line of `Prompt` = `Run wf brief r7k2/s2.1, report with --as "Fix cart merge"`.
- JSON files: `write_file` to a temporary folder, pass `-f`.
