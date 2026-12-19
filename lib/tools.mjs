// MCP tool definitions and handlers. The job store, quota and model probes are injected.

import { EFFORTS, MODES, normalizeRun, TERMINAL_STATES, ValidationError, envHint } from './contracts.mjs';

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RUN_PROPERTIES = {
  prompt: {
    type: 'string',
    description: 'The full task. Codex has no memory of this conversation: include goals, file paths, constraints and the answer shape you want.',
  },
  mode: {
    type: 'string',
    enum: [...MODES],
    default: 'ask',
    description:
      'plan: read-only sandbox; returns an implementation plan. ' +
      'ask: read-only sandbox; answers a question and reports any file changes observed during the run. ' +
      'edit: may change files in cwd (and dirs) and run commands. By default the sandbox blocks writes elsewhere, network access and git commits. Default ask.',
  },
  model: { type: 'string', description: 'Model id from codex_models, e.g. gpt-6-sol. Omit to use the default.' },
  effort: { type: 'string', enum: [...EFFORTS], description: 'Reasoning effort. codex_models lists what each model accepts; omit unless needed.' },
  cwd: { type: 'string', description: 'Absolute project directory Codex works in. Defaults to the server\'s working directory.' },
  dirs: { type: 'array', items: { type: 'string' }, description: 'Extra absolute directories for the task: writable in edit mode, read-only otherwise.' },
  conversation_id: {
    type: 'string',
    description: 'Continue an earlier Codex conversation, e.g. a plan job\'s conversation_id with mode edit to implement an approved plan.',
  },
  timeout_ms: { type: 'number', description: 'Hard limit for the job in ms (10 s to 2 h). Default 20 min.' },
  idempotency_key: {
    type: 'string',
    description: 'Retry-safe start: the same key with the same request returns the existing job instead of starting a new one.',
  },
};

const JOB_ID_SCHEMA = { job_id: { type: 'string', description: 'Job id returned by codex_run or codex_run_sync.' } };

const RUN_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function requireJobId(args) {
  const id = args?.job_id;
  if (typeof id !== 'string' || !JOB_ID_RE.test(id)) throw new ValidationError('job_id must be a job id returned by codex_run');
  return id.toLowerCase();
}

function seconds(ms) {
  return typeof ms === 'number' ? `${(ms / 1000).toFixed(1)}s` : '?';
}

const MAX_LISTED_FILES = 30;

function summarizeChanges(changes) {
  if (!changes) return null;
  const limits = changes.limitations?.length ? `; ${changes.limitations.join('; ')}` : '';
  if (changes.changes_detected === null) return `unknown (${changes.coverage}${limits})`;
  if (!changes.changes_detected) return `none detected (${changes.coverage}${limits})`;
  const files = changes.files || [];
  if (!files.length) return `changes detected; file list unavailable (${changes.coverage}${limits})`;
  const more = files.length > MAX_LISTED_FILES ? `, and ${files.length - MAX_LISTED_FILES} more (run \`git status\` in cwd for the full list)` : '';
  return `${files.length} file(s) changed during the run (${changes.coverage}${limits}): ${files.slice(0, MAX_LISTED_FILES).join(', ')}${more}`;
}

function withEnvHint(text) {
  const hint = envHint();
  return hint ? `${text} ${hint}` : text;
}

/** What the caller should do next, or null. Shown in the text and as `next_step` in structuredContent. */
export function nextStep(view) {
  const r = view.result || {};
  if (!TERMINAL_STATES.includes(view.state)) {
    return `The job is ${view.state}. Call codex_wait (blocks up to ~90 s) or codex_status with this job_id.`;
  }
  if (view.state === 'done' && view.mode === 'plan' && r.plan) {
    const cid = view.conversation_id || r.conversation_id;
    return (
      `Show the plan to the user. After they approve, call codex_run with mode "edit", conversation_id "${cid}" ` +
      'and a prompt such as "The plan is approved. Implement it." Do not implement without approval.'
    );
  }
  if (r.failure_reason === 'plan_incomplete') return 'Codex stopped before writing a plan. Retry with a narrower prompt, or continue the conversation in plan mode.';
  if (r.failure_reason === 'quota_exhausted') return 'Usage limit reached. Check codex_usage for the reset time, and tell the user before retrying.';
  if (r.failure_reason === 'auth_required') return withEnvHint('A person must run `codex login` on this machine to sign in.');
  if (r.failure_reason === 'spawn_failed') return withEnvHint('codex could not be started. Run `node codexcli-mcp.mjs doctor` on this machine.');
  if (r.failure_reason === 'timeout' && view.conversation_id) return `The job hit timeout_ms. To carry on, call codex_run with conversation_id "${view.conversation_id}" and a longer timeout_ms.`;
  if (r.changes?.changes_detected && view.mode === 'ask') return 'Files changed during a read-only ask run. Tell the user and show `git diff`; do not revert automatically.';
  return null;
}

/** Human-readable text for a JobView; the full object goes in structuredContent. */
export function formatJobView(view) {
  const r = view.result || {};
  const lines = [`job_id: ${view.job_id}`];
  let state = `state: ${view.state}`;
  if (r.failure_reason) state += ` (${r.failure_reason})`;
  if (r.partial) state += ' [partial]';
  lines.push(state);
  const meta = [`mode: ${view.mode}`];
  if (view.conversation_id || r.conversation_id) meta.push(`conversation_id: ${view.conversation_id || r.conversation_id}`);
  if (view.model) meta.push(`model: ${view.model}`);
  meta.push(`elapsed: ${seconds(view.elapsed_ms)}`);
  lines.push(meta.join(' | '));
  if (view.cwd) lines.push(`cwd: ${view.cwd}`);
  // Clients that show only the text (not structuredContent) still need these before the long body.
  if (r.plan) lines.push(`plan: ${r.plan.path}${r.plan.truncated ? ' [truncated]' : ''}`);
  if (r.text_truncated) lines.push(`response: truncated to ${r.text.length} characters (raise CODEXCLI_MCP_MAX_OUTPUT for more)`);
  if (r.error) lines.push(`error: ${r.error}`);
  if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
    lines.push(`denied_actions (refused by Codex): ${r.denied_actions.map((a) => a.display_name || a.action).join('; ')}`);
  }
  const changes = summarizeChanges(r.changes);
  if (changes) lines.push(`changes: ${changes}`);
  const next = nextStep(view);
  if (next) lines.push(`next: ${next}`);

  if (r.text) lines.push('', `--- response${r.text_truncated ? ' [truncated]' : ''} ---`, r.text.trimEnd());
  if (r.plan) {
    lines.push('', `--- implementation_plan.md (${r.plan.path})${r.plan.truncated ? ' [truncated]' : ''} ---`, String(r.plan.content || '').trimEnd());
  }
  return lines.join('\n');
}

// Clients differ: Claude Code shows only structuredContent when it is present, others (Hermes
// Agent among them) may show only the text. Everything needed to continue is in both.
function jobResult(view) {
  const next = nextStep(view);
  return { content: [{ type: 'text', text: formatJobView(view) }], structuredContent: next ? { ...view, next_step: next } : view };
}

function formatUsage(u) {
  const lines = [`quota checked_at: ${u.checked_at}${u.cached ? ` (cached, ${Math.round(u.age_ms / 1000)}s old)` : ''}`];
  if (u.plan) lines.push(`plan: ${u.plan}`);
  if (u.usage_allowed === false) lines.push('usage_allowed: false');
  for (const g of u.groups) {
    lines.push(`- ${g.name}${g.model ? ` (${g.model} only)` : ''}: ${g.level}`);
    for (const b of g.buckets) {
      const left = b.expired ? 'has reset since this reading' : `${b.remaining_percent ?? '?'}% left`;
      lines.push(`  ${b.window || b.id}: ${left}${b.reset_time && !b.expired ? `, resets ${b.reset_time}` : ''}`);
    }
  }
  if (u.credits?.available) lines.push(`credits: ${u.credits.unlimited ? 'unlimited' : u.credits.balance}`);
  return lines.join('\n');
}

function formatModels(models) {
  return models.map((m) => [
    `${m.id}${m.is_default ? ' (default)' : ''}`, m.label,
    m.efforts.length ? `effort: ${m.efforts.map((e) => (e === m.default_effort ? `${e}*` : e)).join('/')}` : '',
    m.quota_group ? `[${m.quota_group}]` : '',
  ].filter(Boolean).join('\t')).join('\n');
}

/**
 * deps:
 *   config            from loadConfig()
 *   getStore({need_launch}) -> Promise<JobStore>
 *   quota             {getUsage, listModels} from createQuota()
 */
export function createTools({ config, getStore, quota }) {
  const clampWait = (ms) => {
    const n = Number(ms);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, config.sync_wait_ms) : config.sync_wait_ms;
  };
  const collectIfTerminal = async (store, view, signal) => {
    if (!signal?.aborted && TERMINAL_STATES.includes(view.state)) {
      await store.markCollected(view.job_id).catch(() => {});
    }
    return view;
  };

  return [
    {
      definition: {
        name: 'codex_run',
        description:
          'Start an OpenAI Codex CLI job in the background and return its job_id immediately. ' +
          'Use codex_wait or codex_status to collect the result. Choose mode carefully: plan (read-only, returns a plan), ask (read-only, answers a question), edit (can change files).',
        inputSchema: { type: 'object', properties: RUN_PROPERTIES, required: ['prompt'], additionalProperties: false },
        annotations: { title: 'Start Codex job', ...RUN_ANNOTATIONS },
      },
      handler: async (args, { signal } = {}) => {
        const request = normalizeRun(args, config);
        const store = await getStore({ need_launch: true });
        // Already finished (an instant failure, or a replayed idempotency_key)? Then this is the read.
        return jobResult(await collectIfTerminal(store, await store.start(request), signal));
      },
    },
    {
      definition: {
        name: 'codex_run_sync',
        description:
          'Start a Codex job and wait for it inline (up to wait_ms, capped at about 90 s). Returns the result, or a still-running job_id to pass to codex_wait.',
        inputSchema: {
          type: 'object',
          properties: { ...RUN_PROPERTIES, wait_ms: { type: 'number', description: 'Max inline wait in ms (capped by the server, default about 90 s).' } },
          required: ['prompt'],
          additionalProperties: false,
        },
        annotations: { title: 'Run Codex job and wait', ...RUN_ANNOTATIONS },
      },
      handler: async (args, { signal } = {}) => {
        const { wait_ms, ...rest } = args;
        const request = normalizeRun(rest, config);
        const store = await getStore({ need_launch: true });
        let view = await store.start(request);
        if (!TERMINAL_STATES.includes(view.state)) view = await store.wait(view.job_id, { wait_ms: clampWait(wait_ms), signal });
        return jobResult(await collectIfTerminal(store, view, signal));
      },
    },
    {
      definition: {
        name: 'codex_status',
        description: 'Current state of a Codex job; includes the result once it has finished.',
        inputSchema: { type: 'object', properties: JOB_ID_SCHEMA, required: ['job_id'], additionalProperties: false },
        annotations: { title: 'Codex job status', ...READ_ANNOTATIONS },
      },
      handler: async (args, { signal } = {}) => {
        const store = await getStore();
        return jobResult(await collectIfTerminal(store, await store.status(requireJobId(args)), signal));
      },
    },
    {
      definition: {
        name: 'codex_wait',
        description: 'Block until a Codex job finishes or wait_ms elapses (capped at about 90 s). Call again if it is still running.',
        inputSchema: {
          type: 'object',
          properties: { ...JOB_ID_SCHEMA, wait_ms: { type: 'number', description: 'Max wait in ms (capped by the server).' } },
          required: ['job_id'],
          additionalProperties: false,
        },
        annotations: { title: 'Wait for Codex job', ...READ_ANNOTATIONS },
      },
      handler: async (args, { signal } = {}) => {
        const store = await getStore();
        const view = await store.wait(requireJobId(args), { wait_ms: clampWait(args.wait_ms), signal });
        return jobResult(await collectIfTerminal(store, view, signal));
      },
    },
    {
      definition: {
        name: 'codex_cancel',
        description: 'Cancel a Codex job (kills its whole process tree). Cancellation is asynchronous; check codex_status afterwards.',
        inputSchema: { type: 'object', properties: JOB_ID_SCHEMA, required: ['job_id'], additionalProperties: false },
        annotations: { title: 'Cancel Codex job', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      handler: async (args) => jobResult(await (await getStore()).cancel(requireJobId(args))),
    },
    {
      definition: {
        name: 'codex_jobs',
        description: 'List recent Codex jobs (newest first), including ones still running.',
        inputSchema: {
          type: 'object',
          properties: { limit: { type: 'number', description: 'Max jobs to list (default 20).' } },
          additionalProperties: false,
        },
        annotations: { title: 'List Codex jobs', ...READ_ANNOTATIONS },
      },
      handler: async (args) => {
        const limit = Math.max(1, Math.min(200, Math.floor(Number(args.limit) || 20)));
        const { jobs } = await (await getStore()).list({ limit });
        const text = jobs.length
          ? jobs
              .map((j) => `${j.job_id}  ${j.state.padEnd(9)} ${String(j.mode).padEnd(4)} ${seconds(j.elapsed_ms).padStart(8)}  ${j.cwd || ''}`)
              .join('\n')
          : 'no jobs';
        return { content: [{ type: 'text', text }], structuredContent: { jobs } };
      },
    },
    {
      definition: {
        name: 'codex_usage',
        description: 'Remaining Codex quota per limit (5-hour and weekly windows) with a level of ok, low, critical, exhausted or unknown. Spends no model quota.',
        inputSchema: {
          type: 'object',
          properties: { max_age_ms: { type: 'number', description: 'Reuse a cached reading up to this age (min 10 s, default 60 s).' } },
          additionalProperties: false,
        },
        annotations: { title: 'Codex quota', ...READ_ANNOTATIONS },
      },
      handler: async (args) => {
        const u = await quota.getUsage({ max_age_ms: args.max_age_ms });
        return { content: [{ type: 'text', text: formatUsage(u) }], structuredContent: u };
      },
    },
    {
      definition: {
        name: 'codex_models',
        description: 'Models Codex offers, as ids for the model parameter, with labels, supported reasoning efforts (* = default) and quota groups.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { title: 'Codex models', ...READ_ANNOTATIONS },
      },
      handler: async () => {
        const out = await quota.listModels();
        const text = formatModels(out.models);
        return { content: [{ type: 'text', text }], structuredContent: out };
      },
    },
  ];
}
