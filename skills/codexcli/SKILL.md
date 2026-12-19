---
name: codexcli
description: Delegate study, planning, questions or implementation to the OpenAI Codex CLI (codex) through the codexcli MCP server (tools codex_run, codex_wait, codex_status, codex_usage, codex_models). Use when the user asks to use Codex, e.g. "use codex", "ask codex", "guna codex", "suruh codex", "tanya codex", "minta codex buat plan".
---

# codexcli: delegating to the Codex CLI

The codexcli MCP server runs `codex` as background jobs. You (the calling agent) stay the planner and
reviewer; Codex does the delegated study or implementation.

This skill works in any MCP client. Clients prefix MCP tool names differently
(`mcp__codexcli__codex_run`, `mcp_codexcli_codex_run`, ...): use whatever names your client exposes for the
codexcli server's `codex_*` tools.

## Pick the mode

| Situation | Mode |
|---|---|
| Understand a codebase, investigate a bug, design a change | `plan` |
| Quick question about code or docs; review without changes | `ask` |
| Implement an **approved** plan, or a change the user explicitly asked Codex to make | `edit` |

- `plan` and `ask` run in a read-only sandbox.
- `edit` writes in `cwd`, `dirs`, and system temp directories, and refuses the state directory and
  Codex home (do not keep `CODEXCLI_MCP_STATE_DIR` in a temp directory). Unless the owner set
  `danger-full-access`, the server forces network off and ignores extra writable roots from Codex
  config, and commits are blocked: install packages and commit yourself, outside the job.

## Plan-first workflow (default for anything non-trivial)

1. `codex_run` with `mode: "plan"`, an absolute `cwd`, and a self-contained prompt.
2. Collect it with `codex_wait`, calling it again while the state is still `running`. (Claude Code
   with the optional completion-wake hook is woken when the job ends instead.)
3. Show the user the plan (summarise; quote key steps). Point out risks you see.
4. Only after the user approves: `codex_run` with `mode: "edit"`, the **same** `conversation_id`, and
   a prompt like "The plan is approved. Implement it." Add any changes the user asked for.
5. Review the result yourself: `git status`, `git diff`, run tests. Report what was verified.

If the plan job fails with `plan_incomplete`, retry with a narrower prompt or continue the same
conversation in plan mode. Never switch to `edit` to "finish" a plan.

## Writing the prompt

Codex has no memory of this conversation and cannot ask questions during a run. Include: the goal,
absolute paths of relevant files, constraints and decisions already made, what not to touch, and the
answer shape you want.

## Models and effort

Omit `model` to use Codex's default. Call `codex_models` to see current ids and the efforts each one
accepts; do not guess ids from memory. Use a smaller model or lower effort for lookups and mechanical
edits, a larger one with `high` or above for multi-file changes and subtle bugs. An explicit model
from the user always wins.

## Quota and failures

- Before a long or high-effort job, check `codex_usage`. If the level is `low` or worse, tell the user
  before starting.
- `quota_exhausted`: report the reset time from `codex_usage`. Do not retry until then.
- `auth_required`: the user must run `codex login`. Do not retry.
- `timeout`: `timeout_ms` covers the Codex run (with git snapshots before and after it on top).
  Continue the same `conversation_id` with a longer `timeout_ms` if the work is useful.
- `denied_actions`: commands and MCP tool calls (not patches) Codex refused. If an `edit` job needed
  one, do that step yourself or ask the user; do not work around the sandbox.
- `changes`: jobs in different folders of one git repository can appear in each other's `changes`.
- `busy_workspace`: another ask/edit job is running in that or an overlapping directory; wait for it
  or cancel it.
- On Windows, a Codex process can outlive a crashed supervisor.

## Waiting

`codex_run_sync` waits about 90 s. For anything longer use `codex_run` and then `codex_wait`.

Every result starts with `job_id`, `state`, `conversation_id`, `cwd`, the plan path and a `next:`
line saying what to do next; read those before the long response body.

Cancelling or timing out a tool call does not stop the job. To stop it, call `codex_cancel`. After a
lost connection, use `codex_jobs` / `codex_status` to find the job before starting another one.

## Account

Codex runs on the user's own OpenAI account. Never route other people's requests through it and never
use it to resell access.
