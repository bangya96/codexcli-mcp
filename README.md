# codexcli-mcp

A dependency-free [MCP](https://modelcontextprotocol.io) server for the **OpenAI Codex CLI** (`codex`).
It lets Claude Code, Hermes Agent or any other MCP client hand work to Codex in three explicit modes:

| Mode | What Codex may do | How it is enforced |
|---|---|---|
| `plan` | Read and search the workspace, then return an implementation plan | Codex's `read-only` sandbox |
| `ask` | Read the workspace and answer a question | Codex's `read-only` sandbox |
| `edit` | Change files in the workspace and run commands | Codex's `workspace-write` sandbox: workspace and system temp directories only; network and extra Codex-config writable roots forced off, no git commits ([can be widened](#edit-sandbox)) |

On top of that: background jobs that survive client disconnects, file-change detection, quota checks,
a completion-wake hook for Claude Code, and a `doctor` command.

- Pure Node.js 18+, no `npm install`, no build step: clone and run `node codexcli-mcp.mjs`.
- macOS, Windows and Linux from one file.
- MIT licence.

It is the Codex sibling of [agycli-mcp](https://github.com/bangya96/agycli-mcp) (Google Antigravity
CLI): same tools, same modes, same job model.

The intended workflow is plan first:

1. `plan`: Codex studies the code and returns a plan, without touching files.
2. You review and approve the plan.
3. `edit` with the same `conversation_id`: Codex implements the approved plan.

## Requirements

- Node.js 18 or newer.
- The Codex CLI, signed in: `npm install -g @openai/codex`, then `codex login`.
  Tested with codex **0.179.0** on macOS.
- Git (optional, used for change detection in `ask` and `edit`).

## Install

```bash
git clone https://github.com/bangya96/codexcli-mcp.git
cd codexcli-mcp
node codexcli-mcp.mjs doctor
```

`doctor` checks Node, finds `codex`, checks your sign-in and quota, and verifies the directories. Fix anything
marked `[FAIL]`.

### Claude Code

```bash
claude mcp add -s user codexcli -- node /absolute/path/to/codexcli-mcp/codexcli-mcp.mjs
```

### Other MCP clients

Clients that use the common `mcpServers` JSON format:

```json
{
  "mcpServers": {
    "codexcli": { "command": "node", "args": ["/absolute/path/to/codexcli-mcp/codexcli-mcp.mjs"] }
  }
}
```

Every result is also plain text, so clients that ignore `structuredContent` work too.

### Optional: skill

`skills/codexcli/SKILL.md` teaches the calling agent when to use each mode. Copy the folder to
`~/.claude/skills/codexcli/` (Windows: `%USERPROFILE%\.claude\skills\codexcli\`).

### Optional: completion-wake hook (Claude Code)

Claude Code does not wake the model when a background MCP job finishes. This hook does: after every
`codex_run`, it waits for the job in the background and wakes Claude when the job ends (unless the
result was already read). Add to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "mcp__codexcli__codex_run(_sync)?",
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/codexcli-mcp/codexcli-mcp.mjs hook-wait",
            "asyncRewake": true,
            "timeout": 3700
          }
        ]
      }
    ]
  }
}
```

- The `codexcli` in the matcher must match the name you used in `claude mcp add`.
- The hook's `timeout` (seconds) must exceed hook-wait's own limit (1 hour by default,
  `--timeout-ms` or `CODEXCLI_MCP_HOOK_TIMEOUT_MS` to change).
- Hooks run with your shell environment, not the MCP server's. If you set `CODEXCLI_MCP_STATE_DIR`
  for the server, set it for the hook too.

### Hermes Agent

Add the server to `~/.hermes/config.yaml`, then run `/reload-mcp` in a Hermes chat:

```yaml
mcp_servers:
  codexcli:
    command: "/usr/local/bin/node"   # absolute path to node: `which node`
    args: ["/absolute/path/to/codexcli-mcp/codexcli-mcp.mjs"]
    timeout: 300                     # per tool call; codex_run_sync and codex_wait return within ~90 s
```

- **No completion wake-up.** Start long jobs with `codex_run` and collect them with `codex_wait`
  (call it again while the state is `running`).
- **Filtered environment.** Hermes gives MCP servers only a few variables plus what you list under
  `env`. Put any `CODEXCLI_MCP_*` setting there. On Windows also pass `SystemRoot`, `USERPROFILE`,
  `APPDATA`, `LOCALAPPDATA` and `TEMP`.
- **Skill.** Copy `skills/codexcli` to `~/.hermes/skills/codexcli/`.
- Cancelling a tool call in Hermes does not stop the Codex job; use `codex_cancel`.

## Tools

| Tool | Purpose |
|---|---|
| `codex_run` | Start a job in the background; returns `job_id` (and `conversation_id` once Codex reports it) |
| `codex_run_sync` | Start and wait inline up to about 90 s; returns the result or a running `job_id` |
| `codex_wait` | Block until a job finishes (up to about 90 s per call) |
| `codex_status` | State and result of a job |
| `codex_cancel` | Cancel a job and its whole process tree |
| `codex_jobs` | Recent jobs, newest first |
| `codex_usage` | Quota per limit (5-hour and weekly windows), level `ok` / `low` / `critical` / `exhausted` / `unknown`. Spends no model quota |
| `codex_models` | Model ids for the `model` parameter, with the reasoning efforts each one supports |

Run parameters: `prompt` (required), `mode` (`plan` / `ask` / `edit`, default `ask`), `model`,
`effort` (`low` / `medium` / `high` / `xhigh` / `max` / `ultra` / `persistent`, depending on the model),
`cwd` (absolute), `dirs` (extra absolute dirs: writable in `edit`, read-only otherwise),
`conversation_id`, `timeout_ms` (10 s to 2 h, default 20 min; covers the Codex run, with git snapshots before and after it on top), `idempotency_key`.

The inline wait is capped at 90 s because MCP clients such as Claude Code give up on a tool call after
roughly 120 s. Jobs keep running regardless; collect them with `codex_wait` or `codex_status`.

### Results

A finished job reports `state` (`done`, `failed`, `cancelled`) and, when it failed, a
`failure_reason`: `quota_exhausted`, `timeout`, `auth_required`, `spawn_failed`, `codex_error`,
`plan_incomplete`, `interrupted` or `unknown`.

- `plan` jobs return `plan` (`path`, `content`, `truncated`). The plan is also saved as
  `implementation_plan.md` in the job directory until the job is cleaned up (24 hours by default).
- `ask` and `edit` jobs include `changes`: the files that changed during the run (via git), or `null`
  when that could not be checked (it needs git 2.32 or newer). Jobs in different folders of one git
  repository can appear in each other's `changes`.
- `denied_actions` lists commands and MCP tool calls Codex refused (not patches).
- `partial: true` means Codex did not finish its turn. A timed-out job can be continued with its
  `conversation_id`.

## Safety notes

- **`plan` and `ask` cannot write files.** Codex runs them in its `read-only` sandbox with approvals
  off, so a refused write stays refused. Connected ChatGPT apps are turned off in every mode.
- **MCP servers from your own `~/.codex/config.toml` still load, and they run outside the sandbox.**
  Codex refuses their tools that need approval, such as ones marked as writing, but it runs tools that
  call themselves read-only, and it trusts that label. If one of your servers is mislabelled, point
  `CODEXCLI_MCP_CODEX_HOME` at a separate Codex home.
- Read-only still means Codex can **read** everything your user account can, and send it to OpenAI. Be
  careful with repositories you do not trust: text in them can try to steer the job.
- The calling agent chooses `cwd` and `dirs`, and an `edit` job can write in all of them as well as
  the system temp directories (`/tmp`, `$TMPDIR`, Windows temp). `edit` refuses any `cwd` or `dirs`
  overlapping the state directory or Codex home.
- An `edit` job in this server's own folder can change the server. Review the diff before you restart it.
- Only one `ask` or `edit` job runs per overlapping directory tree, and one job per conversation, at
  a time. `plan` jobs can run next to them.
- Prompts and Codex output are stored in the job state directory (readable only by you) for 24 hours.
  Do not keep `CODEXCLI_MCP_STATE_DIR` in a temp directory, because `edit` jobs can write there.
  Codex also keeps its own session files under `~/.codex`.
- On Windows, a Codex process can outlive a crashed supervisor (on POSIX, recovery verifies and kills
  it).
- Use your own account for your own work, within OpenAI's terms. Do not use this to resell or share
  access.

### Edit sandbox

By default (`workspace-write`) an `edit` job cannot reach the network or commit to git, so `npm install`
and `git commit` fail inside it. The server keeps it that way even if your Codex config allows network
access or extra writable roots. If you need full access, set
`CODEXCLI_MCP_EDIT_SANDBOX=danger-full-access` on the server. Edit jobs can then do anything your
user account can do. It is a server setting on purpose: the calling agent cannot turn it on by
itself. `plan` and `ask` are not affected.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CODEXCLI_MCP_CODEX_PATH` | auto | Path to the codex binary |
| `CODEXCLI_MCP_CODEX_HOME` | `CODEX_HOME` or `~/.codex` | Codex home (sign-in, config, sessions) for the jobs |
| `CODEXCLI_MCP_EDIT_SANDBOX` | `workspace-write` | Sandbox for `edit`: `workspace-write` or `danger-full-access` |
| `CODEXCLI_MCP_STATE_DIR` | `~/.local/state/codexcli-mcp`, Windows `%LOCALAPPDATA%\codexcli-mcp` | Job state (do not place in a temp directory; `edit` jobs can write there) |
| `CODEXCLI_MCP_DEFAULT_MODEL` | Codex's default | Model id used when a run names none |
| `CODEXCLI_MCP_TIMEOUT_MS` | `1200000` | Default job timeout |
| `CODEXCLI_MCP_SYNC_WAIT_MS` | `90000` | Inline wait cap for `codex_run_sync` / `codex_wait` |
| `CODEXCLI_MCP_MAX_CONCURRENCY` | `3` | Running jobs per state dir |
| `CODEXCLI_MCP_JOB_TTL_MS` | `86400000` | Finished jobs are deleted after this |
| `CODEXCLI_MCP_MAX_OUTPUT` | `200000` | Max characters of text returned |
| `CODEXCLI_MCP_HOOK_TIMEOUT_MS` | `3600000` | hook-wait limit |
| `CODEXCLI_MCP_DEBUG` | off | `1` logs to stderr |

codex is looked up in `CODEXCLI_MCP_CODEX_PATH`, then `PATH`, then next to the Node that runs the
server, then `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin` (Windows: `%APPDATA%\npm`). An npm
install is started with the server's own Node, so `node` does not have to be on the client's `PATH`.

## Tested

- Real codex 0.179.0 on macOS, through the MCP server: `doctor`, `codex_usage`, `codex_models`, a
  `plan` job (plan returned, working tree untouched), an `edit` job that continued the plan's
  conversation and implemented it, an `ask` job told to write a file (nothing written), an unknown
  model, an unknown conversation, and a signed-out Codex home.
- **Not yet seen for real: a usage-limit error.** `quota_exhausted` is recognised from the wording of
  the error message.
- The automated suite uses a fake codex; the CI workflow runs it on Linux, macOS and Windows with
  Node 18 and 22.
- **Windows has not been smoke-tested against a real codex.** Reports welcome.

## Development

```bash
npm test            # or: node --test
```

Tests use `fixtures/fake-codex.mjs`, which mimics Codex's flags and output, so they need no OpenAI
account. `PLAN.md` documents the design and the measured Codex behaviour.

## Credits

Adapted from [agycli-mcp](https://github.com/bangya96/agycli-mcp) (MIT), whose job supervision, quota
and hook ideas came from [tphakala/agy-mcp](https://github.com/tphakala/agy-mcp) (MIT).

## Licence

MIT. See [LICENSE](LICENSE).
