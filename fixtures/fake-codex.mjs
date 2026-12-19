#!/usr/bin/env node
// Fake `codex` for tests. Mimics the flags and output shapes measured against codex 0.179.0, so
// tests run anywhere without an OpenAI account.
//
// Launch it as {file: process.execPath, argsPrefix: [<path to this file>]}.
//
// Env:
//   FAKE_CODEX_SCENARIO    ok (default) | slow | hang | descendant | quota | auth | error | denied |
//                          mutate | malformed | no_result | commentary_only | reconnect | rpc_hang |
//                          rpc_exit | late_auth | vague_quota
//   FAKE_CODEX_RESPONSE    final message (default "OK from fake codex ✓ é")
//   FAKE_CODEX_DELAY_MS    delay for "slow" (default 1500)
//   FAKE_CODEX_MUTATE_FILE file written (relative to cwd) by "mutate" (default fake-codex-wrote.txt)
//   FAKE_CODEX_CHILD_PID_FILE  where "descendant" writes its child's pid
//   FAKE_CODEX_LOG         append one JSON line per invocation: {argv, cwd, prompt, codex_home}
//   FAKE_CODEX_VERSION     printed by --version (default 0.179.0)
//   FAKE_CODEX_LIMITS_FILE JSON file returned by account/rateLimits/read instead of the sample
//   FAKE_CODEX_STDERR      text written to stderr at the start of a run

import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const env = process.env;
const argv = process.argv.slice(2);
const scenario = env.FAKE_CODEX_SCENARIO || 'ok';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const forever = () => { setInterval(() => {}, 1 << 30); };
const value = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };

function log(prompt) {
  if (env.FAKE_CODEX_LOG) appendFileSync(env.FAKE_CODEX_LOG, `${JSON.stringify({ argv, cwd: process.cwd(), prompt, codex_home: env.CODEX_HOME ?? null })}\n`);
}

const EFFORTS = ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort, description: '' }));
const MODELS = [
  { id: 'gpt-fake-astra', model: 'gpt-fake-astra', displayName: 'GPT Fake Astra', description: 'Most capable.', hidden: false, supportedReasoningEfforts: EFFORTS, defaultReasoningEffort: 'low', isDefault: true },
  { id: 'gpt-fake-hidden', model: 'gpt-fake-hidden', displayName: 'Hidden', description: '', hidden: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'low', isDefault: false },
  { id: 'gpt-fake-luna', model: 'gpt-fake-luna', displayName: 'GPT Fake Luna', description: 'Fast.', hidden: false, supportedReasoningEfforts: EFFORTS, defaultReasoningEffort: 'medium', isDefault: false },
];

function limitsSample() {
  if (env.FAKE_CODEX_LIMITS_FILE) return JSON.parse(readFileSync(env.FAKE_CODEX_LIMITS_FILE, 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const window = (usedPercent, windowDurationMins, left) => ({ usedPercent, windowDurationMins, resetsAt: now + left });
  const codex = {
    limitId: 'codex', limitName: null, normalModelSlug: null, primary: window(80, 300, 3600), secondary: window(10, 10080, 86400),
    credits: { hasCredits: false, unlimited: false, balance: '0' }, planType: 'plus', rateLimitReachedType: null,
  };
  const luna = { ...codex, limitId: 'codex_luna', limitName: 'Luna', normalModelSlug: 'gpt-fake-luna', primary: window(0, 300, 3600), secondary: null };
  return { ordinaryUsageAllowed: true, rateLimits: codex, rateLimitsByLimitId: { codex, codex_luna: luna }, accountId: 'acct-secret' };
}

function appServer() {
  const reply = (id, result) => out({ id, result });
  createInterface({ input: process.stdin }).on('line', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      if (scenario === 'rpc_exit') {
        process.stderr.write('Error: Not logged in. Run `codex login`.\n');
        process.exit(1);
      }
      process.stdout.write('null\n'); // stray output must be ignored
      reply(msg.id, { userAgent: 'fake' });
      out({ id: 2, method: 'account/chatgptAuthTokens/refresh', params: {} }); // a server request, not our answer
      out({ method: 'remoteControl/status/changed', params: {} });
    } else if (scenario === 'rpc_hang') {
      // never answers
    } else if (msg.method === 'account/rateLimits/read') {
      if (scenario === 'auth') out({ id: msg.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } });
      else reply(msg.id, limitsSample());
    } else if (msg.method === 'model/list') {
      // Two pages, to exercise the cursor.
      if (msg.params?.cursor) reply(msg.id, { data: MODELS.slice(2), nextCursor: null });
      else reply(msg.id, { data: MODELS.slice(0, 2), nextCursor: 'page-2' });
    }
  }).on('close', () => process.exit(0));
}

async function exec() {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) prompt += chunk;
  log(prompt);
  if (env.FAKE_CODEX_STDERR) process.stderr.write(`${env.FAKE_CODEX_STDERR}\n`);
  if (scenario === 'auth') {
    process.stderr.write('Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n');
    process.exitCode = 1;
    return;
  }

  const thread_id = value('resume') || randomUUID();
  const readOnly = value('--sandbox') === 'read-only';
  const response = env.FAKE_CODEX_RESPONSE || 'OK from fake codex ✓ é';
  const item = (fields) => out({ type: 'item.completed', item: { id: 'item_0', ...fields } });
  const message = (text, phase) => item({ type: 'agent_message', text, phase });
  const finish = () => out({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10, reasoning_output_tokens: 5 } });
  const fail = (text) => {
    out({ type: 'error', message: text });
    out({ type: 'turn.failed', error: { message: text } });
    process.exitCode = 1;
  };

  out({ type: 'thread.started', thread_id });
  out({ type: 'turn.started' });
  message('I will look at the workspace first.', 'commentary');

  switch (scenario) {
    case 'hang':
      return forever();
    case 'descendant': {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
      if (env.FAKE_CODEX_CHILD_PID_FILE) writeFileSync(env.FAKE_CODEX_CHILD_PID_FILE, String(child.pid));
      return forever();
    }
    case 'quota':
      return fail("You've hit your usage limit. Try again at 3:00 PM.");
    case 'error':
      return fail("The 'nope' model is not supported when using Codex with a ChatGPT account.");
    case 'late_auth': // a stale reconnect notice, then the real cause on stderr only
      out({ type: 'error', message: 'Reconnecting... 1/5' });
      process.stderr.write('Your access token could not be refreshed. Please log out and sign in again.\n');
      process.exitCode = 1;
      return;
    case 'vague_quota': // the cause is in the error event, not in turn.failed
      out({ type: 'error', message: "You've hit your usage limit." });
      out({ type: 'turn.failed', error: {} });
      process.exitCode = 1;
      return;
    case 'malformed':
      process.stdout.write('this is not json\n');
      break;
    case 'no_result':
      return;
    case 'commentary_only':
      return finish();
    case 'reconnect':
      out({ type: 'error', message: 'Reconnecting... 1/5 (429 Too Many Requests)' });
      break;
    case 'denied':
      item({ type: 'command_execution', command: "/bin/zsh -lc 'touch x'", aggregated_output: 'Command denied by sandbox', exit_code: 1, status: 'failed' });
      item({ type: 'mcp_tool_call', server: 'files', tool: 'write', arguments: {}, result: null, error: { message: 'MCP tool call requires approval, but approval policy is never' }, status: 'failed' });
      item({ type: 'command_execution', command: "/bin/zsh -lc 'false'", aggregated_output: '', exit_code: 1, status: 'failed' });
      break;
    case 'mutate':
      if (!readOnly) writeFileSync(resolve(process.cwd(), env.FAKE_CODEX_MUTATE_FILE || 'fake-codex-wrote.txt'), 'written by fake codex\n');
      break;
    case 'slow':
      await sleep(Number(env.FAKE_CODEX_DELAY_MS || 1500));
      break;
    default:
      break;
  }

  // Split the UTF-8 bytes across writes so a multi-byte character straddles two chunks.
  const bytes = Buffer.from(`${JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: response, phase: 'final_answer' } })}\n`);
  const cut = bytes.indexOf(Buffer.from('✓')) + 1 || Math.floor(bytes.length / 2);
  process.stdout.write(bytes.subarray(0, cut));
  await sleep(20);
  process.stdout.write(bytes.subarray(cut));
  finish();
}

if (argv[0] === '--version') process.stdout.write(`codex-cli ${env.FAKE_CODEX_VERSION || '0.179.0'}\n`);
else if (argv[0] === 'login') {
  process.stderr.write(scenario === 'auth' ? 'Not logged in\n' : 'Logged in using ChatGPT\n');
  if (scenario === 'auth') process.exitCode = 1;
} else if (argv[0] === 'app-server') appServer();
else if (argv[0] === 'exec') await exec();
else {
  process.stderr.write(`fake codex: unsupported arguments: ${argv.join(' ')}\n`);
  process.exitCode = 2;
}
