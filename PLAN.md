# codexcli-mcp: design notes

The Codex CLI counterpart of agycli-mcp: same eight tools, three modes, job store, hook and doctor.
Node.js 18+, ESM, no dependencies, JSON-RPC 2.0 over newline-delimited stdio.

## Facts measured (codex 0.179.0, macOS, 2026-12-19)

- `codex exec --json` prints JSONL: `thread.started {thread_id}`, `turn.started`, `item.started` /
  `item.completed {item}`, `error {message}`, then `turn.completed {usage}` or `turn.failed {error}`.
- `agent_message` items carry `phase`: `commentary` for progress notes, `final_answer` for the answer.
- A prompt of `-` is read from stdin, so its length is not limited by the command line.
- Without `approval_policy="never"`, a blocked command becomes an approval request, which headless
  runs reject (`status: "failed"`, `exit_code: null`). With it, the sandbox answers directly
  (`aggregated_output: "Command denied by sandbox"`).
- `--sandbox read-only` blocks shell writes and `apply_patch`, including in `--add-dir` directories.
- `--sandbox workspace-write` allows writes in `--cd`, `--add-dir`, and system temp directories
  (`/tmp`, `$TMPDIR`); it blocks writes elsewhere, DNS/network, and `git commit` (`.git` is
  protected). For `edit` with `workspace-write`, the server passes
  `-c sandbox_workspace_write.network_access=false -c sandbox_workspace_write.writable_roots=[]` so
  user Codex config cannot widen it unless `danger-full-access` is set.
- `codex exec <flags> resume <id> -` honours `--sandbox` and `--cd` placed before `resume`. The sandbox
  can be widened (plan -> edit) and narrowed again on the same conversation.
- MCP servers from the user's Codex config run outside the sandbox. With approvals off, a tool annotated
  as writing is refused ("requires approval, but approval policy is never"); a tool annotated
  `readOnlyHint: true` runs.
- Signed out: exit 1 and "Not logged in. Run `codex login`..." on stderr, no events.
- Unknown model: `turn.failed`, exit 1. Unknown conversation: "no rollout found" on stderr, exit 1.
- `codex app-server` (JSONL JSON-RPC: `initialize`, `initialized`, then requests) answers
  `account/rateLimits/read` and `model/list` without a model call. Rate limits need a ChatGPT sign-in;
  `model/list` works signed out. The responses include the account id, which is dropped.
- `error` events are not always fatal (reconnect notices), so only `turn.failed` or a non-zero exit
  counts as a failure.

Not measured: the exact usage-limit error, and everything on Windows.

## Modes

Common flags: `exec --json --color never --skip-git-repo-check --sandbox <s> --cd <cwd>
-c approval_policy="never" -c features.apps=false [--model] [-c model_reasoning_effort] [resume <id>] -`.

| Mode | Sandbox | Extra | Prompt preamble | Lock |
|---|---|---|---|---|
| `plan` | `read-only` | | `PLAN_PREAMBLE` | conversation |
| `ask` | `read-only` | | `ASK_PREAMBLE` | conversation + cwd |
| `edit` | `CODEXCLI_MCP_EDIT_SANDBOX` | `--add-dir` per extra dir | only when resuming | conversation + cwd + dirs |

## Differences from agycli-mcp

- `ask` is a real lock here; agy can only be asked nicely.
- `edit` is sandboxed by default. Full access is an owner setting, not a tool parameter.
- Codex has no plan file of its own. The final message is the plan; the supervisor's job directory
  keeps it as `implementation_plan.md`, and `text` is left empty so the plan is not returned twice.
- No plan continuation: a denied command does not end a Codex run.
- No `background_aborted` reason and no Windows prompt-length limit.
- `edit` refuses any `cwd` or `dirs` overlapping the state directory or Codex home. Do not keep
  `CODEXCLI_MCP_STATE_DIR` in a temp directory, because `edit` jobs can write there.
- `timeout_ms` covers the Codex run, with git snapshots before and after it on top.
- Snapshots run outside the sandbox, so repository config must not be able to start a program (filters,
  hooks, fsmonitor). `status` and `diff` use a private git directory in the job folder that borrows the
  repository's index and objects and copies only a few harmless `core.*` values. Listing and disabling
  the repository's filters by name is not enough: names can be empty, and config can change in between.
- `denied_actions` covers commands and MCP tool calls (not patches).
- `ask` keeps the workspace lock so that `changes` is not blamed on a neighbouring `edit` job; jobs
  in different folders of one git repository can still appear in each other's `changes`.

## Job state

`<state>/jobs/<uuid>/`: `meta.json` (request and runtime), `status.json` (live view, heartbeat every
5 s), `events.jsonl` and `stderr.log` (raw, first 1 MB), `implementation_plan.md` (plan mode),
`result.json` (final view, always wins), and the markers `done`, `cancel`, `collected`.
`<state>/locks/` holds conversation and workspace locks, `<state>/idem/` the idempotency keys.

The supervisor (`lib/supervisor.mjs <job-dir>`) is detached: an MCP disconnect never cancels a job. A job
whose heartbeat is older than 30 s and whose process is gone is reported as `interrupted` (on POSIX,
recovery kills the recorded `codex_pid` if it still matches `codex` + `exec --json`; on Windows, a
Codex process can outlive a crashed supervisor).

## Modules

`codexcli-mcp.mjs` entry and subcommands; `lib/mcp.mjs` protocol; `lib/tools.mjs` schemas and text;
`lib/contracts.mjs` config and validation; `lib/codex.mjs` running Codex and app-server queries;
`lib/quota.mjs` limits and models; `lib/jobs.mjs`, `lib/supervisor.mjs` job store;
`lib/change-detection.mjs` git snapshots; `lib/platform.mjs` lookup, process kill, atomic files;
`lib/hook.mjs` completion wake; `lib/doctor.mjs` preflight.
