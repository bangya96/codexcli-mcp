import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildArgs, buildPrompt, runCodex, probeCodex, queryCodex } from '../lib/codex.mjs';
import { envGet, resolveLaunch, resolveCodexHome, isAlive, atomicWriteJson, readJson } from '../lib/platform.mjs';
import { snapshot, compare } from '../lib/change-detection.mjs';
import { createJobStore, lockNames } from '../lib/jobs.mjs';
import { supervise } from '../lib/supervisor.mjs';
import { loadConfig, PLAN_PREAMBLE, ASK_PREAMBLE, EDIT_RESUME_PREAMBLE } from '../lib/contracts.mjs';

const launch = { file: process.execPath, argsPrefix: [fileURLToPath(new URL('../fixtures/fake-codex.mjs', import.meta.url))], source: 'env' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'codex-runtime-')));
  // Windows keeps a folder busy for a moment after the last process in it has ended.
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const request = { prompt: 'Do a thing', mode: 'ask', cwd: dir, dirs: [], timeout_ms: 15_000 };
  const options = { launch, max_output_chars: 10_000, env: { ...process.env, FAKE_CODEX_SCENARIO: 'ok', FAKE_CODEX_LOG: join(dir, 'calls.jsonl') } };
  const calls = async () => (await fs.readFile(options.env.FAKE_CODEX_LOG, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  return { dir, request, options, calls };
}

function setEnv(t, vars) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

test('envGet: exact lookup, Windows casing and unset values', () => {
  assert.equal(envGet('PATH', { PATH: '/bin' }, 'linux'), '/bin');
  assert.equal(envGet('PATH', { PATH: '' }, 'linux'), undefined);
  assert.equal(envGet('PATH', { Path: 'mixed' }, 'linux'), undefined);
  assert.equal(envGet('PATH', { Path: 'mixed' }, 'win32'), 'mixed');
  assert.equal(envGet('PATH', { Path: 'mixed', PATH: 'exact' }, 'win32'), 'exact');
});

test('buildArgs: read-only modes never get write access', () => {
  for (const mode of ['plan', 'ask']) {
    const args = buildArgs({ mode, prompt: 'secret prompt', cwd: '/w', dirs: ['/extra'] }, { edit_sandbox: 'danger-full-access' });
    assert.deepEqual(args, ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '--sandbox', 'read-only', '--cd', '/w',
      '-c', 'approval_policy="never"', '-c', 'features.apps=false', '-']);
  }
});

test('buildArgs: edit sandbox, extra dirs, model, effort and resume', () => {
  const request = { mode: 'edit', prompt: 'x', cwd: '/w', dirs: ['/extra'], model: 'm', effort: 'high', conversation_id: 'abcdefgh' };
  assert.deepEqual(buildArgs(request), ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--cd', '/w',
    '-c', 'approval_policy="never"', '-c', 'features.apps=false', '--add-dir', '/extra', '--model', 'm', '-c', 'model_reasoning_effort="high"', 'resume', 'abcdefgh', '-']);
  const wide = buildArgs(request, { edit_sandbox: 'danger-full-access' });
  assert.equal(wide[wide.indexOf('--sandbox') + 1], 'danger-full-access');
});

test('buildPrompt: preambles and extra dirs', () => {
  const base = { prompt: 'hello', dirs: [] };
  assert.equal(buildPrompt({ ...base, mode: 'plan' }), `${PLAN_PREAMBLE}\n\nhello`);
  assert.equal(buildPrompt({ ...base, mode: 'ask' }), `${ASK_PREAMBLE}\n\nhello`);
  assert.equal(buildPrompt({ ...base, mode: 'edit' }), 'hello');
  assert.equal(buildPrompt({ ...base, mode: 'edit', conversation_id: 'abcdefgh' }), `${EDIT_RESUME_PREAMBLE}\n\nhello`);
  assert.match(buildPrompt({ ...base, mode: 'ask', dirs: ['/extra'] }), /- \/extra\n\nhello$/);
});

for (const [scenario, reason] of [['ok'], ['quota', 'quota_exhausted'], ['auth', 'auth_required'], ['error', 'codex_error'], ['late_auth', 'auth_required'], ['vague_quota', 'quota_exhausted'], ['malformed'], ['no_result'], ['denied'], ['reconnect']]) {
  test(`runCodex ${scenario}`, async (t) => {
    const { request, options } = await fixture(t);
    options.env.FAKE_CODEX_SCENARIO = scenario;
    const result = await runCodex(request, options);
    assert.equal(result.failure_reason, reason, JSON.stringify(result));
    if (reason) assert.equal(result.partial, true);
    if (scenario !== 'auth') assert.ok(result.conversation_id);
    if (scenario === 'ok') {
      assert.equal(result.text, 'OK from fake codex ✓ é');
      assert.equal(result.partial, false);
      assert.equal(result.usage.output_tokens, 10);
      assert.equal(Object.hasOwn(result, 'text_truncated'), false);
    }
    if (scenario === 'no_result') {
      assert.equal(result.partial, true);
      assert.match(result.text, /look at the workspace/);
      assert.match(result.error, /without completing/);
    }
    if (scenario === 'malformed') assert.equal(result.malformed_lines, 1);
    if (scenario === 'auth') assert.match(result.error, /^Not logged in/);
    if (scenario === 'late_auth') assert.match(result.error, /sign in again/);
    // Only refusals count; an ordinary failing command does not.
    if (scenario === 'denied') assert.deepEqual(result.denied_actions.map((a) => a.display_name), ["/bin/zsh -lc 'touch x'", 'files.write']);
  });
}

test('a successful run that mentions quota on stderr is not a quota failure', async (t) => {
  const { request, options } = await fixture(t);
  options.env.FAKE_CODEX_STDERR = 'note: usage limit at 80%; rate limit headroom ok';
  assert.equal((await runCodex(request, options)).failure_reason, undefined);
});

test('the prompt goes to stdin, never to argv, however long it is', async (t) => {
  const { request, options, calls } = await fixture(t);
  const prompt = `${'x'.repeat(300_000)} ✓`;
  assert.equal((await runCodex({ ...request, mode: 'edit', prompt }, options)).failure_reason, undefined);
  const [call] = await calls();
  assert.equal(call.prompt, prompt);
  assert.ok(call.argv.join(' ').length < 1000);
});

test('codex_home reaches the child', async (t) => {
  const { dir, request, options, calls } = await fixture(t);
  await runCodex(request, { ...options, codex_home: dir });
  assert.equal((await calls())[0].codex_home, dir);
});

test('plan: the final message becomes the plan and is saved', async (t) => {
  const { dir, request, options } = await fixture(t);
  options.env.FAKE_CODEX_RESPONSE = '# Plan\n\n1. Do the thing ✓';
  const plan_path = join(dir, 'implementation_plan.md');
  const result = await runCodex({ ...request, mode: 'plan' }, { ...options, plan_path, max_output_chars: 6 });
  assert.equal(result.failure_reason, undefined);
  assert.deepEqual(result.plan, { path: plan_path, content: '# Plan', truncated: true });
  assert.equal(result.text, ''); // not sent twice
  assert.equal(await fs.readFile(plan_path, 'utf8'), options.env.FAKE_CODEX_RESPONSE); // the file is complete
});

for (const scenario of ['commentary_only', 'no_result']) {
  test(`plan without a final message is plan_incomplete (${scenario})`, async (t) => {
    const { dir, request, options } = await fixture(t);
    options.env.FAKE_CODEX_SCENARIO = scenario;
    const plan_path = join(dir, 'implementation_plan.md');
    const result = await runCodex({ ...request, mode: 'plan' }, { ...options, plan_path });
    assert.equal(result.failure_reason, 'plan_incomplete');
    assert.equal(result.plan, null);
    await assert.rejects(fs.access(plan_path));
  });
}

test('a failed plan keeps its real reason', async (t) => {
  const { request, options } = await fixture(t);
  options.env.FAKE_CODEX_SCENARIO = 'quota';
  const result = await runCodex({ ...request, mode: 'plan' }, options);
  assert.equal(result.failure_reason, 'quota_exhausted');
  assert.equal(result.plan, null);
});

test('long answers are cut at the cap and flagged', async (t) => {
  const { request, options } = await fixture(t);
  options.env.FAKE_CODEX_RESPONSE = 'exact';
  assert.equal(Object.hasOwn(await runCodex(request, { ...options, max_output_chars: 5 }), 'text_truncated'), false);
  const cut = await runCodex(request, { ...options, max_output_chars: 4 });
  assert.equal(cut.text, 'exac');
  assert.equal(cut.text_truncated, true);
});

test('probes, app-server queries and spawn failure', async (t) => {
  const { request, options } = await fixture(t);
  assert.match((await probeCodex('version', { launch })).stdout, /0\.179\.0/);
  assert.equal((await probeCodex('login', { launch })).exit_code, 0);
  assert.equal((await probeCodex('login', { launch, env: { ...process.env, FAKE_CODEX_SCENARIO: 'auth' } })).exit_code, 1);
  assert.equal((await queryCodex('account/rateLimits/read', undefined, { launch })).rateLimits.planType, 'plus');
  await assert.rejects(queryCodex('account/rateLimits/read', undefined, { launch, env: { ...process.env, FAKE_CODEX_SCENARIO: 'auth' } }), { code: 'auth_required' });
  await assert.rejects(queryCodex('model/list', {}, { launch, env: { ...process.env, FAKE_CODEX_SCENARIO: 'rpc_exit' } }), { code: 'auth_required' });
  await assert.rejects(queryCodex('model/list', {}, { launch, timeout_ms: 500, env: { ...process.env, FAKE_CODEX_SCENARIO: 'rpc_hang' } }), /timed out/);
  const missing = { file: join(request.cwd, 'missing'), argsPrefix: [] };
  assert.equal((await runCodex(request, { ...options, launch: missing })).failure_reason, 'spawn_failed');
  await assert.rejects(queryCodex('model/list', {}, { launch: missing }), { code: 'spawn_failed' });
});

test('deadline kills a hung run and its descendants', async (t) => {
  const { dir, request, options } = await fixture(t);
  options.env.FAKE_CODEX_SCENARIO = 'hang';
  const hung = await runCodex({ ...request, timeout_ms: 1500 }, options);
  assert.equal(hung.failure_reason, 'timeout');
  assert.ok(hung.conversation_id, 'a timed-out run can be resumed');
  if (process.platform === 'win32') return;
  options.env.FAKE_CODEX_SCENARIO = 'descendant';
  options.env.FAKE_CODEX_CHILD_PID_FILE = join(dir, 'child.pid');
  assert.equal((await runCodex({ ...request, timeout_ms: 1500 }, options)).failure_reason, 'timeout');
  const pid = Number(await fs.readFile(options.env.FAKE_CODEX_CHILD_PID_FILE, 'utf8'));
  for (let i = 0; i < 30 && isAlive(pid); i++) await sleep(100);
  assert.equal(isAlive(pid), false);
});

test('resolveLaunch: explicit path, PATH symlink to codex.js, and not found', async (t) => {
  const { dir } = await fixture(t);
  assert.deepEqual(await resolveLaunch({ codex_path: launch.argsPrefix[0] }), launch);
  await assert.rejects(resolveLaunch({ codex_path: join(dir, 'typo.js') }), { code: 'codex_not_found' });
  await assert.rejects(resolveLaunch({ codex_path: join(dir, 'missing') }), (e) => e.code === 'codex_not_found' && e.searched.length === 1);
  if (process.platform === 'win32') return;
  const script = join(dir, 'codex.js'), bin = join(dir, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(script, '', { mode: 0o755 });
  await fs.symlink(script, join(bin, 'codex'));
  // Run with this Node, so `node` need not be on the PATH the client passes.
  assert.deepEqual(await resolveLaunch({}, { env: { PATH: bin } }), { file: process.execPath, argsPrefix: [script], source: 'path' });
});

test('resolveLaunch: Windows npm shim runs codex.js without a shell', async (t) => {
  const { dir } = await fixture(t);
  const script = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await fs.mkdir(join(script, '..'), { recursive: true });
  await fs.writeFile(script, '');
  await fs.writeFile(join(dir, 'codex.cmd'), '');
  const expected = { file: process.execPath, argsPrefix: [script] };
  assert.deepEqual(await resolveLaunch({}, { env: { Path: dir }, platform: 'win32' }), { ...expected, source: 'path' });
  assert.deepEqual(await resolveLaunch({ codex_path: join(dir, 'codex.cmd') }, { platform: 'win32' }), { ...expected, source: 'env' });
  // A project install keeps its shims in node_modules/.bin.
  const local = join(dir, 'node_modules', '.bin');
  await fs.mkdir(local);
  assert.deepEqual(await resolveLaunch({}, { env: { Path: local }, platform: 'win32' }), { ...expected, source: 'path' });
  await assert.rejects(resolveLaunch({ codex_path: join(dir, 'elsewhere', 'codex.cmd') }, { platform: 'win32' }), /codex\.exe or codex\.js/);
});

test('codex home and atomic JSON', async (t) => {
  const { dir } = await fixture(t);
  assert.deepEqual(await resolveCodexHome({ codex_home: dir }), { dir, exists: true, source: 'env' });
  assert.equal((await resolveCodexHome({}, { CODEX_HOME: dir })).dir, dir);
  assert.equal((await resolveCodexHome({}, {})).source, 'default');
  const path = join(dir, 'atomic.json');
  await atomicWriteJson(path, { a: 1 });
  assert.deepEqual(await readJson(path), { a: 1 });
  assert.equal(await readJson(join(dir, 'absent')), null);
});

test('change detection unavailable outside git', async (t) => {
  const { dir } = await fixture(t);
  const changes = await compare(await snapshot([dir]), await snapshot([dir]));
  assert.equal(changes.coverage, 'none');
  assert.equal(changes.changes_detected, null);
});

test('change detection sees new files and changes to already-dirty files', async (t) => {
  if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) return t.skip('git unavailable');
  const { dir, request, options } = await fixture(t);
  delete options.env.FAKE_CODEX_LOG;
  assert.equal(spawnSync('git', ['init', dir], { windowsHide: true }).status, 0);
  const before = await snapshot([dir]);
  options.env.FAKE_CODEX_SCENARIO = 'mutate';
  await runCodex({ ...request, mode: 'edit' }, options);
  const after = await snapshot([dir]);
  const changes = await compare(before, after);
  assert.equal(changes.changes_detected, true);
  assert.deepEqual(changes.files, [join(dir, 'fake-codex-wrote.txt')]);
  await fs.writeFile(join(dir, 'fake-codex-wrote.txt'), 'different');
  assert.equal((await compare(after, await snapshot([dir]))).changes_detected, true);
  assert.equal((await compare(after, after)).changes_detected, false);
});

test('store: detached execution, restart, locks, idempotency, cancel and gc', async (t) => {
  const { dir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: join(dir, 'state'), job_ttl_ms: 10 };
  const make = (binary = launch) => createJobStore({ config, launch: binary });
  setEnv(t, { FAKE_CODEX_SCENARIO: 'ok' });
  const store = make();
  const started = await store.start(request);
  assert.ok(started.conversation_id);
  const done = await make(null).wait(started.job_id, { wait_ms: 15_000 });
  assert.equal(done.state, 'done');
  assert.match(done.result.text, /✓ é/);
  assert.equal(done.result.changes.changes_detected, null);
  await store.cancel(done.job_id);
  assert.equal((await store.status(done.job_id)).state, 'done');
  await store.markCollected(done.job_id);
  await fs.access(join(config.state_dir, 'jobs', done.job_id, 'collected'));

  process.env.FAKE_CODEX_SCENARIO = 'hang';
  const req = { ...request, timeout_ms: 30_000, idempotency_key: 'retry' };
  const hanging = await store.start(req);
  t.after(async () => { await store.cancel(hanging.job_id).catch(() => {}); });
  assert.equal((await make().start(req)).job_id, hanging.job_id);
  await assert.rejects(store.start({ ...req, prompt: 'changed' }), { code: 'idempotency_conflict' });
  await assert.rejects(store.start(request), (e) => e.code === 'busy_workspace' && e.message.includes(hanging.job_id));
  assert.equal((await make(null).status(hanging.job_id)).state, 'running');
  const abort = new AbortController();
  abort.abort();
  assert.equal((await store.wait(hanging.job_id, { wait_ms: 10_000, signal: abort.signal })).state, 'running');
  await store.cancel(hanging.job_id);
  const cancelled = await store.wait(hanging.job_id, { wait_ms: 10_000 });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.result.error, undefined);
  assert.equal((await store.list({ limit: 1 })).jobs[0].job_id, hanging.job_id);
  await sleep(100);
  assert.equal((await store.gc()).removed, 2);
  assert.equal((await fs.readdir(join(config.state_dir, 'idem'))).length, 0);
  await assert.rejects(make(null).start(request), { code: 'codex_not_found' });
});

test('store: a plan job saves implementation_plan.md in its job directory', async (t) => {
  const { dir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: join(dir, 'state') };
  setEnv(t, { FAKE_CODEX_SCENARIO: 'ok' });
  const store = createJobStore({ config, launch });
  const { job_id } = await store.start({ ...request, mode: 'plan' });
  const done = await store.wait(job_id, { wait_ms: 15_000 });
  assert.equal(done.state, 'done', JSON.stringify(done));
  assert.equal(done.result.plan.path, join(config.state_dir, 'jobs', job_id, 'implementation_plan.md'));
  assert.equal(await fs.readFile(done.result.plan.path, 'utf8'), done.result.plan.content);
});

test('store: a new job owns its conversation once Codex names it; edit jobs lock their extra dirs', async (t) => {
  const { dir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: join(dir, 'state') };
  const store = createJobStore({ config, launch });
  setEnv(t, { FAKE_CODEX_SCENARIO: 'hang' });
  const running = await store.start({ ...request, mode: 'plan', timeout_ms: 30_000 });
  t.after(async () => { await store.cancel(running.job_id).catch(() => {}); });
  assert.ok(running.conversation_id);
  await assert.rejects(store.start({ ...request, mode: 'plan', conversation_id: running.conversation_id }), (e) => e.code === 'busy_conversation' && e.message.includes(running.job_id));
  const [a, b, shared] = ['/a', '/b', '/shared'];
  const locks = (mode, cwd) => lockNames({ mode, cwd, dirs: [shared] });
  assert.equal(locks('edit', a).filter((n) => locks('edit', b).includes(n)).length, 1);
  assert.equal(locks('ask', a).length, 1);
  assert.equal(locks('plan', a).length, 0);
  await store.cancel(running.job_id);
  assert.equal((await store.wait(running.job_id, { wait_ms: 10_000 })).state, 'cancelled');
});

test('store: a job cancelled before Codex starts never starts it', async (t) => {
  const { dir, request, options } = await fixture(t);
  const jobDir = join(dir, 'state', 'jobs', 'early-cancel');
  await fs.mkdir(jobDir, { recursive: true });
  const job = { job_id: 'early-cancel', created_at: Date.now() };
  await atomicWriteJson(join(jobDir, 'meta.json'), { ...job, request: { ...request, mode: 'plan' }, runtime: { launch } });
  await atomicWriteJson(join(jobDir, 'status.json'), { ...job, state: 'starting', mode: 'plan', cwd: dir, token: 't' });
  await fs.writeFile(join(jobDir, 'cancel'), '');
  setEnv(t, { FAKE_CODEX_LOG: options.env.FAKE_CODEX_LOG });
  await supervise(jobDir);
  assert.equal((await readJson(join(jobDir, 'result.json'))).state, 'cancelled');
  await assert.rejects(fs.access(options.env.FAKE_CODEX_LOG));
});

test('store: job files are private to the user', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: join(dir, 'state') };
  setEnv(t, { FAKE_CODEX_SCENARIO: 'ok' });
  const store = createJobStore({ config, launch });
  await store.wait((await store.start(request)).job_id, { wait_ms: 15_000 });
  assert.equal((await fs.stat(config.state_dir)).mode & 0o077, 0);
});

test('store: interrupted recovery and result.json precedence', async (t) => {
  const { dir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: join(dir, 'state') };
  const store = createJobStore({ config, launch: null });
  const id = 'dead-job', jobDir = join(config.state_dir, 'jobs', id);
  await fs.mkdir(jobDir, { recursive: true });
  const initial = { job_id: id, state: 'running', mode: request.mode, cwd: dir, created_at: Date.now() - 60_000, heartbeat_at: Date.now() - 60_000, pid: 2147483647 };
  await atomicWriteJson(join(jobDir, 'status.json'), initial);
  const result = await store.status(id);
  assert.equal(result.state, 'failed');
  assert.equal(result.result.failure_reason, 'interrupted');
  await fs.unlink(join(jobDir, 'done'));
  await atomicWriteJson(join(jobDir, 'status.json'), { ...initial, heartbeat_at: Date.now(), pid: process.pid });
  assert.equal((await store.status(id)).state, 'failed');
  await assert.rejects(store.status('../escape'), { code: 'not_found' });
});

test('store: conversation lock, concurrency limit and stale-lock takeover', async (t) => {
  const { dir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: join(dir, 'state'), max_concurrency: 1 };
  const store = createJobStore({ config, launch });
  setEnv(t, { FAKE_CODEX_SCENARIO: 'hang' });
  const req = { ...request, mode: 'plan', conversation_id: 'abcdefgh', timeout_ms: 30_000 };
  const running = await store.start(req);
  t.after(async () => { await store.cancel(running.job_id).catch(() => {}); });
  await assert.rejects(store.start(req), { code: 'busy_conversation' });
  await assert.rejects(store.start({ ...req, conversation_id: 'ijklmnop' }), { code: 'concurrency_limit' });
  await store.cancel(running.job_id);
  assert.equal((await store.wait(running.job_id, { wait_ms: 10_000 })).state, 'cancelled');
  // An orphan lock with a dead owner and an old heartbeat is reclaimable.
  await fs.writeFile(join(config.state_dir, 'locks', lockNames(request)[0]), JSON.stringify({ job_id: 'orphan', pid: 2147483647, token: 'old', created_at: Date.now() - 60_000 }));
  process.env.FAKE_CODEX_SCENARIO = 'ok';
  const next = await store.start(request);
  assert.equal((await store.wait(next.job_id, { wait_ms: 15_000 })).state, 'done');
});
