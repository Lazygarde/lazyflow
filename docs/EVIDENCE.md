# Evidence

`--evidence` is what the agent says. A file is what the owner can open. Part of the contract, next to `SPEC.md`. Code: `src/recorder.mjs` and `src/secrets.mjs` (CLI), `src/evidence.mjs` and `src/server.mjs`, `addFile` in `src/core.mjs`.

```
run.files[]  id step try source(run|file|diff) name type size sha tail[] old cmd|null exit|null ms|null head|null dirty|null at gone
```

- A file belongs to one step and one try. After a retry the old ones stay in the history and no longer count.
- **Rule**: a step with `accept` closes only with a file in its current try (`E_PROOF`). Other steps need only the text. A non-zero exit does not block: "test red before the fix" is right evidence. The page shows it in red.
- **`step.proof`**: kinds the step must have, `log` (recorded by `wf run`) and `image` (a picture). Checked on `done`; `E_PROOF` names what is missing, the page shows the list. Left out in `plan` or a flow: kept; `null`: removed. Carried by flows like `accept`.
- `source` `run`: recorded by `wf run`. `file`: handed in by the agent, weaker. `old`: the file was last changed before the step started; a warning, not an error.
- **Diff of a gate** (`source` `diff`, `diffOf`): when a gate is asked, the server stores what changed in the code since `wf new`, next to the approve button. It is not evidence of the agent: `accept`, `proof` and `FILES_MAX` do not see it. `diffSince` compares content with the state kept at `wf new` (`meta.base`), new files included, commits or not. Of a file that was already edited before the run, git has no copy, so the diff holds those edits too and says so. At most `DIFF_MAX` characters, `DIFF_FILE_MAX` per file; secrets hidden first. No git repo, a run from before this, or git fails: no diff, the gate is asked all the same.

## CLI

- `wf run <ref> -- <command>`: the step must be running, checked before anything starts. No shell; `sh -c "..."` for pipes. Runs in the agent's folder and session, so its permissions stay. Output is shown live and kept without colours: first `LOG_HEAD` and last `LOG_TAIL` characters. Records exit code, time, commit and whether files differed from it. Last line `recorded f3: npm test, exit 1, 12 s`; exit code = that of the command, 128 + n after a signal. Recording failed: the `wf` error and its exit code.
- `--file <path>`, more than once, on `wf done` and `wf note`: copied at that moment. Files are stored before the command runs; when the command is refused they stay on the step, and sending the same content again adds nothing.
- Screenshots go outside the repo: a new file in it makes an open approval stale.

## Server

- POST `/api/files?meta=<JSON>`, body = the bytes, `Content-Type: application/octet-stream` and `X-Lazyflow: 1`. `{ok, data: {run, file}}`. At most `FILE_MAX` (`E_FILE_BIG`), `FILES_MAX` per try of a step (`E_FILES`, checked before `wf run` starts); a full step still takes a file of a kind it lacks, so it can always close.
- GET `/api/files/:run/:id`. Looked up in the run, never by name. The page that shows files also has the button that approves, so only PNG, JPEG, GIF and WebP, known by their first bytes, are sent as images. All else is `text/plain`, with `nosniff` and CSP `default-src 'none'; sandbox`. Unknown or cleaned up: `E_NO_FILE`.
- Stored in `files/<run>/<id>`, written before the run. Only the newest `CLOSED_RUNS_MAX` closed runs keep their files; older ones get `gone: true`. Swept at start, `finish` and `cancel`. Active runs are never touched.

## Page

Step detail: the files of the current try, earlier tries under their history. A gate card shows the files of every closed step before it, and names the steps that have only words. Image boxes have a fixed size, so a slow image never moves the approve button.

## Limits

- A file proves that something was done, not that it was right. The agent chooses the command and the picture.
- `wf run` runs any command: never allow `Bash(wf *)` in advance, and a `deny` or `ask` rule for a command does not see it behind `wf run`. The guard does (`WF_ONLY_RE` lists the reporting commands only).
- Secrets are replaced by `[secret hidden]` before anything is stored, in the output and command of `wf run`, in text files of `--file`, in what the agent writes and in the command on a subagent card (`src/secrets.mjs`). Only known token formats, private keys, passwords in URLs, cookies, and values named as a secret (`token=`, `--password x`). Long random text alone is never hidden: it may be a commit id. So a secret of unknown format without a name stays, as does one in an image or a binary file. The owner's own texts are kept as written. The terminal still shows the output as it is.
