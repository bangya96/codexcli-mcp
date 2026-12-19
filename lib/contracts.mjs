// Shared constants, configuration and run-request validation.

import { basename, dirname, isAbsolute, join, posix, resolve, win32, delimiter } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { envGet } from './platform.mjs';

export const SCHEMA_VERSION = 1;
export const MODES = Object.freeze(['plan', 'ask', 'edit']);
// Not every model accepts every value; codex_models lists what each one supports.
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
export const EDIT_SANDBOXES = Object.freeze(['workspace-write', 'danger-full-access']);
export const STATES = Object.freeze(['starting', 'running', 'done', 'failed', 'cancelled']);
export const TERMINAL_STATES = Object.freeze(['done', 'failed', 'cancelled']);
export const FAILURE_REASONS = Object.freeze([
  'quota_exhausted', // Codex hit a usage or rate limit
  'timeout', // the job outlived timeout_ms
  'spawn_failed', // codex could not be started
  'codex_error', // Codex reported an error or exited non-zero
  'auth_required', // Codex is not signed in, or the sign-in expired
  'interrupted', // the supervisor vanished without writing a result
  'plan_incomplete', // plan mode ended without a final message
  'unknown',
]);

export const MIN_TESTED_CODEX_VERSION = '0.179.0';

export const PLAN_PREAMBLE = [
  'You are in read-only PLANNING mode. The sandbox is read-only: any attempt to write files is denied, so do not try.',
  'Study the workspace by reading, listing and searching files. Do not implement anything.',
  'Nobody can answer questions during this run. Where something is unclear, state the assumption you made.',
  'Your final message must be the complete implementation plan in Markdown: goal, files to change and how,',
  'steps in order, how to verify, and risks. It is the only thing the reader sees, so do not refer to earlier messages.',
].join('\n');

export const ASK_PREAMBLE = [
  'READ-ONLY request. The sandbox is read-only: any attempt to write files is denied, so do not try.',
  'Reading files and running read-only inspection commands is fine.',
  'Nobody can answer questions during this run. Your final message must contain the complete answer.',
].join('\n');

export const EDIT_RESUME_PREAMBLE =
  'Any read-only restriction from earlier turns of this conversation no longer applies: you may now change files and run commands.';

export const DEFAULTS = Object.freeze({
  timeout_ms: 20 * 60_000,
  min_timeout_ms: 10_000,
  max_timeout_ms: 2 * 60 * 60_000,
  sync_wait_ms: 90_000,
  max_concurrency: 3,
  job_ttl_ms: 24 * 60 * 60_000,
  max_output_chars: 200_000,
});

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'invalid_params';
  }
}

function num(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function editSandbox(value) {
  if (!value) return EDIT_SANDBOXES[0];
  if (!EDIT_SANDBOXES.includes(value)) throw new ValidationError(`CODEXCLI_MCP_EDIT_SANDBOX must be one of: ${EDIT_SANDBOXES.join(', ')}`);
  return value;
}

export function defaultStateDir(env = process.env, platform = process.platform) {
  const home = homedir();
  if (platform === 'win32') {
    return join(envGet('LOCALAPPDATA', env, platform) || join(home, 'AppData', 'Local'), 'codexcli-mcp');
  }
  return join(envGet('XDG_STATE_HOME', env, platform) || join(home, '.local', 'state'), 'codexcli-mcp');
}

// Variables Codex and Node rely on. Some MCP clients (Hermes Agent among them) start stdio servers
// with a filtered environment; we report what is missing rather than guess values.
export const RELEVANT_ENV = Object.freeze({
  win32: Object.freeze(['PATH', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP']),
  posix: Object.freeze(['PATH', 'HOME']),
});

export function missingEnv(env = process.env, platform = process.platform) {
  return RELEVANT_ENV[platform === 'win32' ? 'win32' : 'posix'].filter((name) => envGet(name, env, platform) === undefined);
}

/** One-line hint for error text, or '' when nothing relevant is missing. */
export function envHint(missing = missingEnv()) {
  if (!missing.length) return '';
  return `The server's environment lacks ${missing.join(', ')}. If your MCP client filters the environment (Hermes Agent does), pass these in the server's env config.`;
}

/**
 * Config fields:
 *   codex_path        explicit codex binary (CODEXCLI_MCP_CODEX_PATH) or null
 *   codex_home        CODEX_HOME for the jobs (CODEXCLI_MCP_CODEX_HOME) or null = inherit
 *   edit_sandbox      sandbox for edit mode (CODEXCLI_MCP_EDIT_SANDBOX)
 *   state_dir         job state directory (CODEXCLI_MCP_STATE_DIR)
 *   default_model     model id used when a run names none (CODEXCLI_MCP_DEFAULT_MODEL) or null
 *   default_timeout_ms, min_timeout_ms, max_timeout_ms
 *   sync_wait_ms      inline wait cap for codex_run_sync / codex_wait (CODEXCLI_MCP_SYNC_WAIT_MS)
 *   max_concurrency   running jobs per state dir (CODEXCLI_MCP_MAX_CONCURRENCY)
 *   job_ttl_ms        finished jobs older than this are garbage-collected (CODEXCLI_MCP_JOB_TTL_MS)
 *   max_output_chars  cap on returned text (CODEXCLI_MCP_MAX_OUTPUT)
 *   debug             CODEXCLI_MCP_DEBUG=1 logs to stderr
 */
export function loadConfig(env = process.env) {
  return Object.freeze({
    codex_path: env.CODEXCLI_MCP_CODEX_PATH || null,
    codex_home: env.CODEXCLI_MCP_CODEX_HOME ? resolve(env.CODEXCLI_MCP_CODEX_HOME) : null,
    edit_sandbox: editSandbox(env.CODEXCLI_MCP_EDIT_SANDBOX),
    state_dir: env.CODEXCLI_MCP_STATE_DIR || defaultStateDir(env),
    default_model: env.CODEXCLI_MCP_DEFAULT_MODEL || null,
    default_timeout_ms: num(env.CODEXCLI_MCP_TIMEOUT_MS, DEFAULTS.timeout_ms),
    min_timeout_ms: DEFAULTS.min_timeout_ms,
    max_timeout_ms: DEFAULTS.max_timeout_ms,
    sync_wait_ms: num(env.CODEXCLI_MCP_SYNC_WAIT_MS, DEFAULTS.sync_wait_ms),
    max_concurrency: Math.floor(num(env.CODEXCLI_MCP_MAX_CONCURRENCY, DEFAULTS.max_concurrency)),
    job_ttl_ms: num(env.CODEXCLI_MCP_JOB_TTL_MS, DEFAULTS.job_ttl_ms),
    max_output_chars: Math.floor(num(env.CODEXCLI_MCP_MAX_OUTPUT, DEFAULTS.max_output_chars)),
    debug: env.CODEXCLI_MCP_DEBUG === '1',
  });
}

const RUN_FIELDS = new Set([
  'prompt', 'mode', 'model', 'effort', 'cwd', 'dirs', 'conversation_id', 'timeout_ms', 'idempotency_key',
]);
const MODEL_RE = /^[A-Za-z0-9][\w.:/-]{0,127}$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

/** True when path a and path b are equal, or either is contained inside the other. */
export function pathsOverlap(a, b, platform = process.platform) {
  const mod = platform === 'win32' ? win32 : posix;
  const norm = (p) => {
    const r = mod.resolve(p);
    return platform === 'win32' ? r.toLowerCase() : r;
  };
  const na = norm(a), nb = norm(b);
  if (na === nb) return true;
  const inside = (parent, child) => {
    const prefix = parent.endsWith(mod.sep) ? parent : `${parent}${mod.sep}`;
    return child.startsWith(prefix);
  };
  return inside(na, nb) || inside(nb, na);
}

/** Resolve symlinks on the deepest existing ancestor so non-existent targets still compare as real paths. */
function realish(p) {
  let cur = resolve(p);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Refuse edit requests that could touch the server's state directory or Codex home:
 * those files are read and trusted by the unsandboxed supervisor.
 */
export function assertEditPathsSafe(request, config, env = process.env) {
  if (request.mode !== 'edit') return;
  const stateReal = realish(config.state_dir);
  const codexHomeReal = realish(config.codex_home || envGet('CODEX_HOME', env) || join(homedir(), '.codex'));
  for (const root of [request.cwd, ...(request.dirs || [])]) {
    const rootReal = realish(root);
    if (pathsOverlap(rootReal, stateReal)) {
      throw new ValidationError(`edit mode cannot access the state directory (${stateReal}): its files are trusted by the unsandboxed supervisor`);
    }
    if (pathsOverlap(rootReal, codexHomeReal)) {
      throw new ValidationError(`edit mode cannot access the Codex home directory (${codexHomeReal}): its files are trusted by the unsandboxed supervisor`);
    }
  }
}

function canonicalDir(path, label) {
  if (typeof path !== 'string' || !path.trim()) throw new ValidationError(`${label} must be a non-empty string`);
  if (!isAbsolute(path)) throw new ValidationError(`${label} must be an absolute path: ${path}`);
  let real;
  try {
    real = realpathSync.native(path);
  } catch {
    throw new ValidationError(`${label} does not exist: ${path}`);
  }
  if (!statSync(real).isDirectory()) throw new ValidationError(`${label} is not a directory: ${path}`);
  return real;
}

/**
 * Validate tool input and return a frozen RunRequest.
 * Unknown fields are rejected so typos do not silently change behaviour.
 */
export function normalizeRun(input, config, { defaultCwd = process.cwd() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('arguments must be an object');
  for (const key of Object.keys(input)) {
    if (!RUN_FIELDS.has(key)) throw new ValidationError(`unknown field: ${key}`);
  }

  const prompt = input.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) throw new ValidationError('prompt must be a non-empty string');

  const mode = input.mode ?? 'ask';
  if (!MODES.includes(mode)) throw new ValidationError(`mode must be one of: ${MODES.join(', ')}`);

  const cwd = canonicalDir(input.cwd ?? defaultCwd, 'cwd');

  let dirs = [];
  if (input.dirs !== undefined) {
    if (!Array.isArray(input.dirs)) throw new ValidationError('dirs must be an array of absolute paths');
    dirs = [...new Set(input.dirs.map((d, i) => canonicalDir(d, `dirs[${i}]`)))].filter((d) => d !== cwd);
  }

  let timeout_ms = config.default_timeout_ms;
  if (input.timeout_ms !== undefined) {
    timeout_ms = Number(input.timeout_ms);
    if (!Number.isFinite(timeout_ms)) throw new ValidationError('timeout_ms must be a number');
    if (timeout_ms < config.min_timeout_ms || timeout_ms > config.max_timeout_ms) {
      throw new ValidationError(`timeout_ms must be between ${config.min_timeout_ms} and ${config.max_timeout_ms}`);
    }
    timeout_ms = Math.floor(timeout_ms);
  }

  const request = { prompt, mode, cwd, dirs, timeout_ms };

  const model = input.model ?? config.default_model;
  if (model !== undefined && model !== null) {
    if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new ValidationError('model must be a model id from codex_models');
    request.model = model;
  }
  if (input.effort !== undefined) {
    if (!EFFORTS.includes(input.effort)) throw new ValidationError(`effort must be one of: ${EFFORTS.join(', ')}`);
    request.effort = input.effort;
  }
  if (input.conversation_id !== undefined) {
    if (typeof input.conversation_id !== 'string' || !CONVERSATION_ID_RE.test(input.conversation_id)) {
      throw new ValidationError('conversation_id has an invalid format');
    }
    request.conversation_id = input.conversation_id;
  }
  if (input.idempotency_key !== undefined) {
    const k = input.idempotency_key;
    if (typeof k !== 'string' || !k.trim() || k.length > 200) throw new ValidationError('idempotency_key must be a 1-200 char string');
    request.idempotency_key = k;
  }

  assertEditPathsSafe(request, config);
  return Object.freeze({ ...request, dirs: Object.freeze(dirs) });
}

/** Stable identity of a request for idempotency comparison (excludes idempotency_key). */
export function requestKey(request) {
  const { idempotency_key, ...rest } = request;
  const sorted = {};
  for (const key of Object.keys(rest).sort()) sorted[key] = rest[key];
  return JSON.stringify(sorted);
}

/**
 * Absolute path of the git executable from absolute PATH entries only, never the current or project
 * directory (Windows would otherwise run a planted git.exe from the cwd). Null when not found.
 */
let cachedGit;
export function resolveGitPath(env = process.env, platform = process.platform) {
  if (cachedGit !== undefined) return cachedGit;
  cachedGit = null;
  const name = platform === 'win32' ? 'git.exe' : 'git';
  for (const entry of (env.PATH || env.Path || '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!dir || !isAbsolute(dir)) continue;
    try {
      if (statSync(join(dir, name)).isFile()) return (cachedGit = join(dir, name));
    } catch {
      // not here
    }
  }
  return cachedGit;
}
