// Runs the Codex CLI: `codex exec --json` for jobs, `codex app-server` (JSON-RPC over stdio) for
// quota and models, which spends no model quota.

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { PLAN_PREAMBLE, ASK_PREAMBLE, EDIT_RESUME_PREAMBLE } from './contracts.mjs';
import { killTree } from './platform.mjs';

const MAX_DENIED = 20;

/** Arguments for `codex`. The prompt is never one of them: it goes to stdin ("-"). */
export function buildArgs(request, { edit_sandbox = 'workspace-write' } = {}) {
  const readOnly = request.mode !== 'edit';
  const args = ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '--sandbox', readOnly ? 'read-only' : edit_sandbox, '--cd', request.cwd];
  // Nobody can answer an approval prompt in a headless run. "never" denies instead of asking, so
  // the sandbox is the final word.
  args.push('-c', 'approval_policy="never"');
  // ChatGPT apps (Gmail, Drive, ...) act outside the sandbox, and a delegated coding job needs none.
  args.push('-c', 'features.apps=false');
  // Override any user config that widens workspace-write with network access or extra writable roots.
  if (!readOnly && edit_sandbox === 'workspace-write') {
    args.push('-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]');
  }
  // --add-dir grants write access. Read-only runs can read everywhere, so the prompt names the dirs.
  if (!readOnly) for (const dir of request.dirs || []) args.push('--add-dir', dir);
  if (request.model) args.push('--model', request.model);
  if (request.effort) args.push('-c', `model_reasoning_effort="${request.effort}"`);
  if (request.conversation_id) args.push('resume', request.conversation_id);
  args.push('-');
  return args;
}

export function buildPrompt(request) {
  const parts = [];
  if (request.mode === 'plan') parts.push(PLAN_PREAMBLE);
  else if (request.mode === 'ask') parts.push(ASK_PREAMBLE);
  else if (request.conversation_id) parts.push(EDIT_RESUME_PREAMBLE);
  if (request.dirs?.length) parts.push(`Additional directories for this task:\n${request.dirs.map((d) => `- ${d}`).join('\n')}`);
  parts.push(request.prompt);
  return parts.join('\n\n');
}

export function childEnv(codex_home, env = process.env) {
  return codex_home ? { ...env, CODEX_HOME: codex_home } : env;
}

async function execute(args, { launch, cwd, input, timeout_ms, signal, env = process.env, on_stdout, on_stderr, on_spawn, close_grace_ms = 5_000 }) {
  let stdout = '', stderr = '', timed_out = false, spawnError, killing, callbackError, stopped = false;
  const child = spawn(launch.file, [...(launch.argsPrefix || []), ...args], {
    cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
  });
  let closed = false, resolveClose, closeTimer;
  const closePromise = new Promise((done) => {
    resolveClose = (code) => {
      if (closed) return;
      closed = true;
      clearTimeout(closeTimer);
      done(code);
    };
    child.once('close', (code) => resolveClose(code));
  });
  const stop = (cause) => {
    if (!stopped) {
      stopped = true;
      if (cause === 'timeout') timed_out = true;
    }
    if (killing) return;
    killing = killTree(child.pid).catch(() => {}).finally(() => {
      // A leaked descendant may still hold stdout/stderr open after killTree finishes.
      if (!closed) {
        closeTimer = setTimeout(() => {
          resolveClose(null);
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, close_grace_ms);
        closeTimer.unref?.();
      }
    });
  };
  const onAbort = () => stop('abort');
  const timer = setTimeout(() => { if (!signal?.aborted) stop('timeout'); }, timeout_ms);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) stop('abort');
  const outDecoder = new StringDecoder('utf8'), errDecoder = new StringDecoder('utf8');
  const notify = (fn, s) => { try { fn?.(s); } catch (e) { callbackError = e; stop('error'); } };
  child.once('spawn', () => { if (child.pid) notify(on_spawn, child.pid); });
  child.stdout.on('data', (b) => { const s = outDecoder.write(b); if (on_stdout) notify(on_stdout, s); else stdout = (stdout + s).slice(-4_000_000); });
  child.stderr.on('data', (b) => { const s = errDecoder.write(b); stderr = (stderr + s).slice(-65536); notify(on_stderr, s); });
  child.once('error', (e) => { spawnError = e; });
  if (input !== undefined) {
    child.stdin.on('error', () => {}); // codex may exit (not signed in, bad flag) before reading the prompt
    child.stdin.end(input);
  }
  const exit_code = await closePromise;
  const tail = outDecoder.end();
  if (on_stdout) notify(on_stdout, tail); else stdout += tail;
  stderr = (stderr + errDecoder.end()).slice(-65536);
  clearTimeout(timer);
  clearTimeout(closeTimer);
  signal?.removeEventListener('abort', onAbort);
  await killing;
  if (callbackError) throw callbackError;
  return { exit_code, stdout, stderr, ...(timed_out && { timed_out }), spawnError };
}

/** A command or MCP call Codex refused, or null. Ordinary command failures are not denials. */
function denial(item) {
  if (item.type === 'command_execution' && item.status === 'failed' && (item.exit_code === null || /denied by sandbox/i.test(item.aggregated_output || ''))) {
    return { action: 'command', display_name: String(item.command || 'command').replace(/\s+/g, ' ').slice(0, 160) };
  }
  if (item.type === 'mcp_tool_call' && item.status === 'failed' && /requires approval/i.test(item.error?.message || '')) {
    return { action: 'mcp_tool', display_name: `${item.server}.${item.tool}` };
  }
  return null;
}

const QUOTA_RE = /usage.?limit|rate.?limit|quota\s+(?:exceeded|exhausted|reached)|exceeded\s+your\b.{0,60}?\bquota|insufficient_quota|too many requests|\b429\b|out of credits/i;
const AUTH_RE = /not logged in|(?:log|sign) ?in again|401 unauthorized|could not be refreshed|authentication required|(?:invalid|incorrect) api key/i;
const RECONNECT_RE = /^Reconnecting/i;

function failureReason({ execution, failed, candidates }) {
  if (execution.spawnError) return 'spawn_failed';
  if (execution.timed_out) return 'timeout';
  // Quota and auth wording is only trusted on a failed run: a successful answer may mention "quota".
  if (!failed) return undefined;
  for (const text of candidates) {
    if (QUOTA_RE.test(text)) return 'quota_exhausted';
    if (AUTH_RE.test(text)) return 'auth_required';
  }
  return 'codex_error';
}

/**
 * Run one job. options: {launch, codex_home?, edit_sandbox?, plan_path?, max_output_chars?, signal?,
 * env?, on_event?, on_stdout?, on_stderr?, on_spawn?, close_grace_ms?}. In plan mode the final
 * message is the plan: it is written to plan_path and returned as `plan`, and `text` stays empty so
 * it is not sent twice.
 */
export async function runCodex(request, options) {
  const cap = options.max_output_chars ?? 200_000;
  let pending = '', answer = null, commentary = '', usage, turnFailed = false, turnError, lastError, lastReconnect, completed = false, malformed_lines = 0;
  let conversation_id = request.conversation_id;
  const denied_actions = [];

  const line = (raw) => {
    if (!raw.trim()) return;
    let event;
    try { event = JSON.parse(raw); } catch { malformed_lines++; return; }
    if (!event || typeof event !== 'object') { malformed_lines++; return; }
    const item = event.item || {};
    if (event.type === 'thread.started' && event.thread_id) conversation_id = event.thread_id;
    else if (event.type === 'turn.completed') { completed = true; usage = event.usage; }
    else if (event.type === 'turn.failed') { turnFailed = true; turnError = event.error?.message; }
    else if (event.type === 'error' && event.message) {
      // Reconnect notices are kept separate so a stale one cannot mask a real error or stderr.
      if (RECONNECT_RE.test(event.message)) lastReconnect = event.message;
      else lastError = event.message;
    }
    else if (event.type === 'item.completed') {
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        // Progress notes are phase "commentary"; a message without a phase counts as an answer.
        if (item.phase === 'commentary') commentary = item.text; else answer = item.text;
      }
      const denied = denial(item);
      if (denied && denied_actions.length < MAX_DENIED) denied_actions.push(denied);
    }
    options.on_event?.(event);
  };

  const execution = await execute(buildArgs(request, options), {
    launch: options.launch, cwd: request.cwd, input: buildPrompt(request), timeout_ms: request.timeout_ms, signal: options.signal,
    env: childEnv(options.codex_home, options.env), on_stderr: options.on_stderr, on_spawn: options.on_spawn,
    ...(options.close_grace_ms !== undefined && { close_grace_ms: options.close_grace_ms }),
    on_stdout: (chunk) => {
      options.on_stdout?.(chunk);
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) { line(pending.slice(0, end)); pending = pending.slice(end + 1); }
      if (pending.length > Math.max(16_000_000, cap * 4)) { malformed_lines++; pending = ''; }
    },
  });
  line(pending);

  const full = answer ?? commentary;
  const result = { text: full.slice(0, cap), partial: !completed, exit_code: execution.exit_code, denied_actions, malformed_lines };
  if (full.length > cap) result.text_truncated = true;
  if (conversation_id) result.conversation_id = conversation_id;
  if (usage) result.usage = usage;

  const failed = execution.exit_code !== 0 || turnFailed;
  const candidates = turnError?.trim()
    ? [turnError.trim()]
    : [execution.stderr.trim().slice(-2000), lastError, lastReconnect].map((s) => (s || '').trim()).filter(Boolean);
  let reason = failureReason({ execution, failed, candidates });
  if (!reason && !completed) reason = request.mode === 'plan' ? 'plan_incomplete' : 'codex_error';

  if (reason) {
    result.failure_reason = reason;
    result.partial = true;
    const fallback = !completed && !failed ? 'codex exited without completing the turn' : reason;
    const message = reason === 'timeout'
      ? `Stopped after ${Math.round(request.timeout_ms / 1000)} s (timeout_ms).`
      : execution.spawnError?.message || candidates[0] || fallback;
    result.error = String(message).replace(/^Error: /, '').slice(0, cap);
  } else if (!answer?.trim()) {
    result.partial = true;
    result.error = 'Codex completed the turn without a final message.';
  }

  if (request.mode === 'plan') {
    result.plan = null;
    if (!reason && completed && answer?.trim()) {
      if (options.plan_path) await fs.writeFile(options.plan_path, answer, { mode: 0o600 });
      result.plan = { path: options.plan_path ?? null, content: answer.slice(0, cap), truncated: answer.length > cap };
      result.text = '';
      delete result.text_truncated;
    } else if (!reason) {
      result.failure_reason = 'plan_incomplete';
      result.partial = true;
      result.error = 'Codex finished without writing a plan.';
    }
  }
  return result;
}

/** Cheap CLI probes: 'version' and 'login'. */
export async function probeCodex(kind, { launch, codex_home, timeout_ms = 15_000, env }) {
  const args = { version: ['--version'], login: ['login', 'status'] }[kind];
  if (!args) throw new Error(`Unknown probe: ${kind}`);
  const { spawnError, ...result } = await execute(args, { launch, timeout_ms, env: childEnv(codex_home, env) });
  if (spawnError) result.stderr = spawnError.message;
  return result;
}

/** One request to `codex app-server` (JSON-RPC, one message per line). Returns its result or throws. */
export async function queryCodex(method, params, { launch, codex_home, timeout_ms = 30_000, env }) {
  const child = spawn(launch.file, [...(launch.argsPrefix || []), 'app-server'], {
    // The home directory, not the project: no project config is needed for account queries.
    cwd: homedir(), env: childEnv(codex_home, env), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
  });
  let pending = '', stderr = '', timer;
  const decoder = new StringDecoder('utf8');
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`codex app-server timed out on ${method}`)), timeout_ms);
      child.once('error', (e) => reject(Object.assign(e, { code: 'spawn_failed' })));
      const fail = (text) => reject(Object.assign(new Error(text), AUTH_RE.test(text) && { code: 'auth_required' }));
      child.once('close', (code) => fail(`codex app-server exited (${code}) before answering ${method}${stderr ? `: ${stderr.trim().slice(-400)}` : ''}`));
      child.stdin.on('error', () => {}); // reported through 'close'
      child.stderr.on('data', (b) => { stderr = (stderr + b).slice(-8192); });
      child.stdout.on('data', (b) => {
        pending += decoder.write(b);
        let end;
        while ((end = pending.indexOf('\n')) !== -1) {
          const raw = pending.slice(0, end);
          pending = pending.slice(end + 1);
          let message;
          try { message = JSON.parse(raw); } catch { continue; }
          // Notifications and the server's own requests (which have ids too) carry a method.
          if (!message || message.method || (message.id !== 1 && message.id !== 2)) continue;
          if (message.error) return fail(`codex ${method}: ${String(message.error.message || 'failed').slice(0, 400)}`);
          if (message.id === 2) return resolve(message.result);
          send({ method: 'initialized' });
          send({ id: 2, method, params });
        }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codexcli-mcp', title: null, version: '0' } } });
    });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    await killTree(child.pid, { grace_ms: 200 }).catch(() => {});
  }
}
