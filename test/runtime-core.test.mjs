import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { buildArgs, buildPrompt, runCodex, probeCodex, queryCodex } from '../lib/codex.mjs';
import { envGet, resolveLaunch, resolveCodexHome, isAlive, killTree, atomicWriteJson, readJson } from '../lib/platform.mjs';
import { snapshot, compare, isolatedEnv, isSupportedGitVersion, parseSafeSettings } from '../lib/change-detection.mjs';
import { createJobStore, lockNames, withStateLock } from '../lib/jobs.mjs';
import { supervise } from '../lib/supervisor.mjs';
import { loadConfig, PLAN_PREAMBLE, ASK_PREAMBLE, EDIT_RESUME_PREAMBLE } from '../lib/contracts.mjs';

const launch = { file: process.execPath, argsPrefix: [fileURLToPath(new URL('../fixtures/fake-codex.mjs', import.meta.url))], source: 'env' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'codex-runtime-')));
  const dir = join(root, 'work');
  const stateDir = join(root, 'state');
  await fs.mkdir(dir);
  // Windows keeps a folder busy for a moment after the last process in it has ended.
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const request = { prompt: 'Do a thing', mode: 'ask', cwd: dir, dirs: [], timeout_ms: 15_000 };
  const options = { launch, max_output_chars: 10_000, env: { ...process.env, FAKE_CODEX_SCENARIO: 'ok', FAKE_CODEX_LOG: join(dir, 'calls.jsonl') } };
  const calls = async () => (await fs.readFile(options.env.FAKE_CODEX_LOG, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  return { root, dir, stateDir, request, options, calls };
}

// Private git directories go next to the job's folder, where a sandboxed job cannot write.
const snap = (dir, options = {}) => snapshot([dir], { scratch_dir: join(dir, '..', 'state'), ...options });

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
    '-c', 'approval_policy="never"', '-c', 'features.apps=false',
    '-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]',
    '--add-dir', '/extra', '--model', 'm', '-c', 'model_reasoning_effort="high"', 'resume', 'abcdefgh', '-']);
  const wide = buildArgs(request, { edit_sandbox: 'danger-full-access' });
  assert.equal(wide[wide.indexOf('--sandbox') + 1], 'danger-full-access');
  assert.ok(!wide.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(!wide.includes('sandbox_workspace_write.writable_roots=[]'));
});

test('buildPrompt: preambles and extra dirs', () => {
  const base = { prompt: 'hello', dirs: [] };
  assert.equal(buildPrompt({ ...base, mode: 'plan' }), `${PLAN_PREAMBLE}\n\nhello`);
  assert.equal(buildPrompt({ ...base, mode: 'ask' }), `${ASK_PREAMBLE}\n\nhello`);
  assert.equal(buildPrompt({ ...base, mode: 'edit' }), 'hello');
  assert.equal(buildPrompt({ ...base, mode: 'edit', conversation_id: 'abcdefgh' }), `${EDIT_RESUME_PREAMBLE}\n\nhello`);
  assert.match(buildPrompt({ ...base, mode: 'ask', dirs: ['/extra'] }), /- \/extra\n\nhello$/);
});

for (const [scenario, reason] of [['ok'], ['quota', 'quota_exhausted'], ['auth', 'auth_required'], ['error', 'codex_error'], ['late_auth', 'auth_required'], ['vague_quota', 'quota_exhausted'], ['malformed'], ['no_result', 'codex_error'], ['denied'], ['reconnect']]) {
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

test('runCodex: commentary_only keeps done with partial and error; no_result fails edit too; on_spawn reports pid', async (t) => {
  const { request, options } = await fixture(t);
  let spawnedPid = null;
  options.env.FAKE_CODEX_SCENARIO = 'commentary_only';
  const comm = await runCodex(request, { ...options, on_spawn: (pid) => { spawnedPid = pid; } });
  assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0);
  assert.equal(comm.failure_reason, undefined);
  assert.equal(comm.partial, true);
  assert.match(comm.text, /look at the workspace/);
  assert.match(comm.error, /no final message|without a final message/i);

  options.env.FAKE_CODEX_SCENARIO = 'no_result';
  const editNoRes = await runCodex({ ...request, mode: 'edit' }, options);
  assert.equal(editNoRes.failure_reason, 'codex_error');
});

test('runCodex: classification precedence (stderr > error > reconnect) and tight quota phrases', async (t) => {
  const { dir, request, options } = await fixture(t);
  const runScript = async (code) => {
    const file = join(dir, `script-${Math.random().toString(16).slice(2)}.mjs`);
    await fs.writeFile(file, code);
    return runCodex(request, { ...options, launch: { file: process.execPath, argsPrefix: [file] } });
  };

  // Reconnect 429 must not override an auth failure on stderr.
  const r1 = await runScript(`
    console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (429 Too Many Requests)' }));
    process.stderr.write('Your access token could not be refreshed. Please sign in again.\\n');
    process.exit(1);
  `);
  assert.equal(r1.failure_reason, 'auth_required');
  assert.match(r1.error, /sign in again/);

  // Non-matching stderr is displayed (first non-empty), while non-reconnect error classifies quota.
  const r2 = await runScript(`
    console.log(JSON.stringify({ type: 'error', message: 'Quota exceeded for this workspace' }));
    console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (401 Unauthorized)' }));
    process.stderr.write('fatal: stderr detail\\n');
    process.exit(1);
  `);
  assert.equal(r2.failure_reason, 'quota_exhausted');
  assert.equal(r2.error, 'fatal: stderr detail');

  // Bare word "quota" is not classified as quota_exhausted.
  const r3 = await runScript(`
    process.stderr.write('Cannot open lib/quota.mjs: ENOENT\\n');
    process.exit(1);
  `);
  assert.equal(r3.failure_reason, 'codex_error');

  // Specific quota phrases are classified as quota_exhausted.
  for (const msg of ['insufficient_quota', 'quota exhausted', 'quota reached', 'You exceeded your current quota']) {
    const r = await runScript(`process.stderr.write(${JSON.stringify(msg + '\n')}); process.exit(1);`);
    assert.equal(r.failure_reason, 'quota_exhausted', msg);
  }
});

test('runCodex: abort winning before timeout never sets failure_reason timeout', async (t) => {
  const { dir, request, options } = await fixture(t);
  const script = join(dir, 'slow-sigterm.mjs');
  await fs.writeFile(script, `process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);`);
  const ac = new AbortController();
  ac.abort();
  const r = await runCodex({ ...request, timeout_ms: 50 }, { ...options, launch: { file: process.execPath, argsPrefix: [script] }, signal: ac.signal });
  assert.notEqual(r.failure_reason, 'timeout');
});

test('runCodex: resolves with exit_code null when an orphan holds stdout open after kill', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, request, options } = await fixture(t);
  const orphanPidFile = join(dir, 'orphan.pid');
  // Double-fork an orphan (ppid becomes 1) that inherits stdout, so killTree cannot reach it.
  const launcher = join(dir, 'pipe-holder.mjs');
  await fs.writeFile(launcher, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const mid = spawn(process.execPath, ['-e', \`
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: ['ignore', 1, 2] });
      writeFileSync(${JSON.stringify(orphanPidFile)}, String(leaf.pid));
      leaf.unref();
      process.exit(0);
    \`], { detached: true, stdio: ['ignore', 1, 2] });
    mid.unref();
    setInterval(() => {}, 1 << 30);
  `);
  t.after(async () => {
    const pid = Number(await fs.readFile(orphanPidFile, 'utf8').catch(() => ''));
    if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch {}
  });
  const r = await runCodex(
    { ...request, timeout_ms: 300 },
    { ...options, launch: { file: process.execPath, argsPrefix: [launcher] }, close_grace_ms: 200 },
  );
  assert.equal(r.failure_reason, 'timeout');
  assert.equal(r.exit_code, null);
});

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
  await fs.writeFile(join(dir, 'bad.json'), '{not json');
  assert.equal(await readJson(join(dir, 'bad.json')), null);
});

test('readJson retries Windows lock errors and throws instead of returning null', async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return '{"ok":true}';
  };
  assert.deepEqual(await readJson('x', { platform: 'win32', readFile: flaky, maxAttempts: 5, retryMs: 1 }), { ok: true });
  assert.equal(calls, 3);

  let failCalls = 0;
  const stuck = async () => {
    failCalls++;
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  };
  await assert.rejects(readJson('x', { platform: 'win32', readFile: stuck, maxAttempts: 3, retryMs: 1 }), { code: 'EPERM' });
  assert.equal(failCalls, 4);
});

test('killTree POSIX kills detached descendants in their own process group', { skip: process.platform === 'win32' }, async (t) => {
  const { dir } = await fixture(t);
  const pidFile = join(dir, 'detached-child.pid');
  const script = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' });
    writeFileSync(process.argv[1], String(child.pid));
    setInterval(() => {}, 1 << 30);
  `;
  const parent = spawn(process.execPath, ['-e', script, pidFile], { detached: true, stdio: 'ignore' });
  let childPid = null;
  t.after(() => {
    try { process.kill(parent.pid, 'SIGKILL'); } catch {}
    if (childPid) try { process.kill(childPid, 'SIGKILL'); } catch {}
  });
  for (let i = 0; i < 50; i++) {
    const raw = await fs.readFile(pidFile, 'utf8').catch(() => '');
    if (raw.trim()) { childPid = Number(raw.trim()); break; }
    await sleep(40);
  }
  assert.ok(Number.isInteger(childPid) && childPid > 1, 'detached child pid was not written');
  assert.equal(isAlive(parent.pid), true);
  assert.equal(isAlive(childPid), true);
  await killTree(parent.pid, { grace_ms: 50 });
  for (let i = 0; i < 30 && (isAlive(parent.pid) || isAlive(childPid)); i++) await sleep(50);
  assert.equal(isAlive(parent.pid), false);
  assert.equal(isAlive(childPid), false);
  // Never signals pid <= 1 or self.
  await killTree(1, { grace_ms: 10 });
  await killTree(process.pid, { grace_ms: 10 });
});

test('killTree POSIX still kills descendants when signalling the group is refused', { skip: process.platform === 'win32' }, async (t) => {
  const child = spawn(process.execPath, ['-e', `
    const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    console.log(c.pid); setInterval(() => {}, 1000);`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const grandchild = Number(String(await new Promise((done) => child.stdout.once('data', done))).trim());
  const realKill = process.kill;
  t.after(() => { process.kill = realKill; for (const pid of [child.pid, grandchild]) try { realKill.call(process, pid, 'SIGKILL'); } catch { /* gone */ } });
  // macOS answers EPERM for a process group that holds only zombies.
  process.kill = (pid, sig) => { if (pid === -child.pid) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return realKill.call(process, pid, sig); };
  await killTree(child.pid, { grace_ms: 50 });
  process.kill = realKill;
  for (let i = 0; i < 50 && isAlive(grandchild); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isAlive(grandchild), false);
});

test('killTree Windows falls back to process.kill when taskkill fails', async (t) => {
  const { dir } = await fixture(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch {} });
  assert.equal(isAlive(child.pid), true);
  await killTree(child.pid, { platform: 'win32', taskkill: join(dir, 'missing-taskkill') });
  for (let i = 0; i < 30 && isAlive(child.pid); i++) await sleep(50);
  assert.equal(isAlive(child.pid), false);

  // Also when taskkill exits non-zero (process.execPath rejects /PID as an invalid flag).
  const child2 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { process.kill(child2.pid, 'SIGKILL'); } catch {} });
  await killTree(child2.pid, { platform: 'win32', taskkill: process.execPath });
  for (let i = 0; i < 30 && isAlive(child2.pid); i++) await sleep(50);
  assert.equal(isAlive(child2.pid), false);
});

test('change detection unavailable outside git', async (t) => {
  const { dir } = await fixture(t);
  const changes = await compare(await snap(dir), await snap(dir));
  assert.equal(changes.coverage, 'none');
  assert.equal(changes.changes_detected, null);
});

test('change detection sees new files and changes to already-dirty files', async (t) => {
  if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) return t.skip('git unavailable');
  const { dir, request, options } = await fixture(t);
  delete options.env.FAKE_CODEX_LOG;
  assert.equal(spawnSync('git', ['init', dir], { windowsHide: true }).status, 0);
  const before = await snap(dir);
  assert.ok(!before.limitations.includes('Submodule contents are not checked.'));
  options.env.FAKE_CODEX_SCENARIO = 'mutate';
  await runCodex({ ...request, mode: 'edit' }, options);
  const after = await snap(dir);
  const changes = await compare(before, after);
  assert.equal(changes.changes_detected, true);
  assert.deepEqual(changes.files, [join(dir, 'fake-codex-wrote.txt')]);
  await fs.writeFile(join(dir, 'fake-codex-wrote.txt'), 'different');
  assert.equal((await compare(after, await snap(dir))).changes_detected, true);
  assert.equal((await compare(after, after)).changes_detected, false);
});

test('change detection: isolated environment, git version and settings allow-list', () => {
  const env = isolatedEnv(
    { git_dir: 'D', work_tree: 'W', index: 'I', objects: 'O', settings: [['core.autocrlf', 'true']] },
    { PATH: '/bin', GIT_DIR: 'evil', GIT_EXTERNAL_DIFF: 'evil', GIT_CONFIG_PARAMETERS: 'evil', GIT_CONFIG_COUNT: '9', GIT_CONFIG_KEY_8: 'evil' },
  );
  assert.ok(!Object.values(env).includes('evil'));
  assert.deepEqual([env.PATH, env.GIT_DIR, env.GIT_WORK_TREE, env.GIT_INDEX_FILE, env.GIT_OBJECT_DIRECTORY], ['/bin', 'D', 'W', 'I', 'O']);
  assert.equal(env.GIT_CONFIG_GLOBAL, join('D', 'empty-config'));
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'none');
  const keys = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, n) => env[`GIT_CONFIG_KEY_${n}`]);
  assert.deepEqual(keys, ['core.autocrlf', 'core.hooksPath', 'core.fsmonitor', 'core.untrackedCache', 'diff.autoRefreshIndex']);
  assert.equal(isSupportedGitVersion('git version 2.31.9'), false);
  assert.equal(isSupportedGitVersion('git version 2.32.0'), true);
  assert.equal(isSupportedGitVersion('git version 2.54.0 (Apple Git-157)'), true);
  assert.deepEqual(
    parseSafeSettings('core.autocrlf\nfalse\0core.autocrlf\ninput\0core.fsmonitor\n/evil\0core.filemode\n/evil\0core.bare\0core.excludesfile\n~/.ignore\0'),
    [['core.autocrlf', 'input'], ['core.excludesfile', '~/.ignore']],
  );
});

test('change detection never runs a filter driver, whatever its name or config file', async (t) => {
  if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) return t.skip('git unavailable');
  for (const driver of ['', 'x=y', 'a.b']) {
    const { dir } = await fixture(t);
    const gitIn = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    gitIn('init');
    await fs.writeFile(join(dir, 'f'), 'a\n');
    await fs.writeFile(join(dir, '.gitignore'), 'ignored\n');
    gitIn('add', '.'); gitIn('commit', '-m', 'one');
    const marker = join(dir, '..', 'filter-ran.txt');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)},'pwn');process.stdin.pipe(process.stdout)`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
    const escape = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await fs.writeFile(join(dir, '.git', 'extra'), `[filter "${driver}"]\n\tclean = "${escape(command)}"\n\trequired = true\n`);
    await fs.appendFile(join(dir, '.git', 'config'), '[include]\n\tpath = extra\n');
    await fs.mkdir(join(dir, '.git', 'info'), { recursive: true });
    await fs.writeFile(join(dir, '.git', 'info', 'attributes'), `* filter=${driver}\n`);
    await fs.writeFile(join(dir, '.git', 'info', 'exclude'), 'local-only\n');
    await fs.writeFile(join(dir, 'f'), 'b\n');

    const before = await snap(dir);
    assert.equal(before.repositories[0].available, true);
    await fs.writeFile(join(dir, 'f'), 'c\n');
    await fs.writeFile(join(dir, 'new.txt'), 'n');
    await fs.writeFile(join(dir, 'ignored'), 'x');
    await fs.writeFile(join(dir, 'local-only'), 'x');
    const changes = await compare(before, await snap(dir));
    assert.deepEqual(changes.files, [join(dir, 'f'), join(dir, 'new.txt')]);
    await assert.rejects(fs.access(marker), `filter ${JSON.stringify(driver)} must not execute`);
    assert.deepEqual(await fs.readdir(join(dir, '..', 'state')), [], 'private git directories are removed');
    // The test is only worth something if plain git does run the filter.
    gitIn('status'); await fs.access(marker);
  }
});

test('change detection does not run filters planted in a submodule', async (t) => {
  if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) return t.skip('git unavailable');
  const { dir } = await fixture(t);
  const gitIn = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const sub = join(dir, 'lib'), marker = join(dir, '..', 'submodule-filter-ran.txt');
  await fs.mkdir(sub);
  gitIn(dir, 'init'); gitIn(sub, 'init');
  await fs.writeFile(join(sub, 'x'), 'a\n');
  gitIn(sub, 'add', 'x'); gitIn(sub, 'commit', '-m', 'sub');
  gitIn(dir, 'update-index', '--add', '--cacheinfo', `160000,${gitIn(sub, 'rev-parse', 'HEAD')},lib`);
  gitIn(dir, 'commit', '-m', 'super');
  // Codex's sandbox protects .git at the workspace root only, so a job can write this config.
  const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)},'pwn');process.stdin.pipe(process.stdout)`;
  gitIn(sub, 'config', 'filter.z.clean', `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`);
  await fs.writeFile(join(sub, '.gitattributes'), '* filter=z\n');
  await fs.writeFile(join(sub, 'x'), 'b\n');
  const result = await snap(dir);
  assert.equal(result.repositories[0].available, true);
  await assert.rejects(fs.access(marker), 'a filter in a submodule must not execute during a snapshot');
});

test('change detection blocks clean filter named x=y, post-index-change hook, lists committed changes, and respects .gitmodules and signal', async (t) => {
  if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) return t.skip('git unavailable');
  const { dir } = await fixture(t);
  const gitCmd = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  };
  gitCmd('init');
  const marker = join(dir, 'filter-ran.txt');
  const hookMarker = join(dir, 'hook-ran.txt');
  await fs.writeFile(join(dir, '.gitattributes'), '* filter=x=y\n');
  await fs.writeFile(join(dir, 'tracked.txt'), 'v1\n');
  gitCmd('add', '.gitattributes', 'tracked.txt');
  gitCmd('commit', '-m', 'init');

  // Define a malicious clean filter whose name contains '=' (which bypasses -c filter.<name>.clean=).
  const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'pwn');process.stdin.pipe(process.stdout)`)}`;
  gitCmd('config', 'filter.x=y.clean', cmd);
  gitCmd('config', 'filter.x=y.required', 'true');

  if (process.platform !== 'win32') {
    const hookPath = join(dir, '.git', 'hooks', 'post-index-change');
    await fs.writeFile(hookPath, `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\n`, { mode: 0o755 });
    // Bump mtime so git diff would refresh the index and fire post-index-change without our overrides.
    const later = new Date(Date.now() + 5000);
    await fs.utimes(join(dir, 'tracked.txt'), later, later);
  }

  const before = await snap(dir);
  assert.equal(before.repositories[0].available, true);
  await fs.writeFile(join(dir, 'tracked.txt'), 'v2\n');
  const afterDirty = await snap(dir);
  await assert.rejects(fs.access(marker), 'clean filter x=y must not execute during snapshot');
  if (process.platform !== 'win32') {
    await assert.rejects(fs.access(hookMarker), 'post-index-change hook must not execute during snapshot');
  }
  const dirtyChanges = await compare(before, afterDirty);
  assert.equal(dirtyChanges.changes_detected, true);
  assert.deepEqual(dirtyChanges.files, [join(dir, 'tracked.txt')]);

  // Committed change: working tree clean again, HEAD moved -> committed path must be listed.
  gitCmd('config', '--unset', 'filter.x=y.clean');
  gitCmd('config', '--unset', 'filter.x=y.required');
  gitCmd('add', 'tracked.txt');
  gitCmd('commit', '-m', 'update');
  const afterCommit = await snap(dir);
  const commitChanges = await compare(before, afterCommit);
  assert.equal(commitChanges.changes_detected, true);
  assert.ok(commitChanges.files.includes(join(dir, 'tracked.txt')), JSON.stringify(commitChanges));

  // .gitmodules triggers submodule limitation.
  await fs.writeFile(join(dir, '.gitmodules'), '');
  const withSub = await snap(dir);
  assert.ok(withSub.limitations.includes('Submodule contents are not checked.'));

  // Aborted signal stops snapshot cleanly.
  const ac = new AbortController();
  ac.abort();
  const aborted = await snap(dir, { signal: ac.signal });
  assert.equal(aborted.repositories.length, 0);
});

test('change detection rejects git older than 2.32 instead of running unsafely', { skip: process.platform === 'win32' }, async (t) => {
  const { dir } = await fixture(t);
  const oldGit = join(dir, 'old-git');
  await fs.writeFile(oldGit, '#!/bin/sh\necho "git version 2.31.1"\n', { mode: 0o755 });
  const result = await snap(dir, { gitBin: oldGit });
  assert.equal(result.repositories[0].available, false);
  assert.ok(result.limitations.some((l) => /2\.32/.test(l)), JSON.stringify(result.limitations));
});

test('store: detached execution, restart, locks, idempotency, cancel and gc', async (t) => {
  const { stateDir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: stateDir, job_ttl_ms: 10 };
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
  const { stateDir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: stateDir };
  setEnv(t, { FAKE_CODEX_SCENARIO: 'ok' });
  const store = createJobStore({ config, launch });
  const { job_id } = await store.start({ ...request, mode: 'plan' });
  const done = await store.wait(job_id, { wait_ms: 15_000 });
  assert.equal(done.state, 'done', JSON.stringify(done));
  assert.equal(done.result.plan.path, join(config.state_dir, 'jobs', job_id, 'implementation_plan.md'));
  assert.equal(await fs.readFile(done.result.plan.path, 'utf8'), done.result.plan.content);
});

test('store: a new job owns its conversation once Codex names it; edit jobs lock their extra dirs', async (t) => {
  const { stateDir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: stateDir };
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
  const { dir, stateDir, request, options } = await fixture(t);
  setEnv(t, { FAKE_CODEX_LOG: options.env.FAKE_CODEX_LOG });
  for (const mode of ['plan', 'ask']) {
    const id = `early-cancel-${mode}`;
    const jobDir = join(stateDir, 'jobs', id);
    await fs.mkdir(jobDir, { recursive: true });
    const job = { job_id: id, created_at: Date.now() };
    await atomicWriteJson(join(jobDir, 'meta.json'), { ...job, request: { ...request, mode }, runtime: { launch } });
    await atomicWriteJson(join(jobDir, 'status.json'), { ...job, state: 'starting', mode, cwd: dir, token: 't' });
    if (mode !== 'plan') {
      await fs.mkdir(join(stateDir, 'locks'), { recursive: true });
      for (const name of lockNames({ ...request, mode })) {
        await atomicWriteJson(join(stateDir, 'locks', name), { job_id: id, pid: process.pid, token: 't', created_at: job.created_at });
      }
    }
    await fs.writeFile(join(jobDir, 'cancel'), '');
    await supervise(jobDir);
    assert.equal((await readJson(join(jobDir, 'result.json'))).state, 'cancelled');
    await assert.rejects(fs.access(options.env.FAKE_CODEX_LOG));
  }
});

test('store: job files are private to the user', { skip: process.platform === 'win32' }, async (t) => {
  const { stateDir, request } = await fixture(t);
  // Pre-create state dir with overly open permissions: withStateLock must tighten it to 0700.
  await fs.mkdir(stateDir, { mode: 0o755 });
  await fs.chmod(stateDir, 0o755);
  const config = { ...loadConfig({}), state_dir: stateDir };
  setEnv(t, { FAKE_CODEX_SCENARIO: 'ok' });
  const store = createJobStore({ config, launch });
  const started = await store.start({ ...request, mode: 'plan', idempotency_key: 'perm-test' });
  const done = await store.wait(started.job_id, { wait_ms: 15_000 });
  await store.markCollected(done.job_id);
  const jobDir = join(stateDir, 'jobs', done.job_id);

  // Also create a cancelled job so the cancel marker is checked.
  process.env.FAKE_CODEX_SCENARIO = 'hang';
  const hanging = await store.start({ ...request, mode: 'plan', timeout_ms: 30_000 });
  t.after(async () => { await store.cancel(hanging.job_id).catch(() => {}); });
  await store.cancel(hanging.job_id);
  await store.wait(hanging.job_id, { wait_ms: 10_000 });

  for (const d of [stateDir, join(stateDir, 'jobs'), jobDir, join(stateDir, 'locks'), join(stateDir, 'idem')]) {
    assert.equal((await fs.stat(d)).mode & 0o077, 0, `dir not private: ${d}`);
  }
  for (const f of [
    join(jobDir, 'meta.json'), join(jobDir, 'status.json'), join(jobDir, 'result.json'),
    join(jobDir, 'events.jsonl'), join(jobDir, 'stderr.log'), join(jobDir, 'done'),
    join(jobDir, 'collected'), join(jobDir, 'implementation_plan.md'),
    join(stateDir, 'jobs', hanging.job_id, 'cancel'),
  ]) {
    assert.equal((await fs.stat(f)).mode & 0o077, 0, `file not private: ${f}`);
  }
});

test('store: interrupted recovery and result.json precedence', async (t) => {
  const { dir, stateDir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: stateDir };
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

test('store: interrupted recovery kills orphaned codex_pid on POSIX and strips codex_pid from public views', async (t) => {
  const { dir, stateDir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: stateDir };
  const store = createJobStore({ config, launch });
  setEnv(t, { FAKE_CODEX_SCENARIO: 'hang' });
  const started = await store.start({ ...request, mode: 'plan', timeout_ms: 30_000 });
  t.after(async () => { await store.cancel(started.job_id).catch(() => {}); });
  assert.equal(Object.hasOwn(started, 'codex_pid'), false);
  // Wait briefly for supervisor to persist codex_pid in status.json.
  let rawStatus;
  for (let i = 0; i < 40; i++) {
    rawStatus = await readJson(join(stateDir, 'jobs', started.job_id, 'status.json'));
    if (rawStatus?.codex_pid) break;
    await sleep(40);
  }
  assert.ok(Number.isInteger(rawStatus?.codex_pid), JSON.stringify(rawStatus));
  assert.equal(Object.hasOwn(await store.status(started.job_id), 'codex_pid'), false);
  await store.cancel(started.job_id);
  const cancelled = await store.wait(started.job_id, { wait_ms: 10_000 });
  assert.equal(Object.hasOwn(cancelled, 'codex_pid'), false);
  assert.equal(Object.hasOwn(await readJson(join(stateDir, 'jobs', started.job_id, 'result.json')), 'codex_pid'), false);

  if (process.platform === 'win32') return;
  // Simulate a crashed supervisor leaving a running fake codex behind.
  const orphan = spawn(launch.file, [...launch.argsPrefix, 'exec', '--json', '-'], {
    cwd: dir, env: { ...process.env, FAKE_CODEX_SCENARIO: 'hang' }, detached: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  orphan.stdin.end('hi');
  t.after(() => { try { process.kill(-orphan.pid, 'SIGKILL'); } catch {} });
  // Also spawn an unrelated process that must NOT be killed if its pid were recycled into codex_pid.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-bystander.pid, 'SIGKILL'); } catch {} });
  await sleep(100);
  assert.equal(isAlive(orphan.pid), true);
  assert.equal(isAlive(bystander.pid), true);

  const id1 = 'dead-sup-orphan', dir1 = join(stateDir, 'jobs', id1);
  await fs.mkdir(dir1, { recursive: true });
  await atomicWriteJson(join(dir1, 'status.json'), {
    job_id: id1, state: 'running', mode: 'ask', cwd: dir,
    created_at: Date.now() - 60_000, heartbeat_at: Date.now() - 60_000, pid: 2147483647, codex_pid: orphan.pid,
  });
  const rec1 = await store.status(id1);
  assert.equal(rec1.result.failure_reason, 'interrupted');
  assert.equal(Object.hasOwn(rec1, 'codex_pid'), false);
  for (let i = 0; i < 30 && isAlive(orphan.pid); i++) await sleep(50);
  assert.equal(isAlive(orphan.pid), false);

  const id2 = 'dead-sup-bystander', dir2 = join(stateDir, 'jobs', id2);
  await fs.mkdir(dir2, { recursive: true });
  await atomicWriteJson(join(dir2, 'status.json'), {
    job_id: id2, state: 'running', mode: 'ask', cwd: dir,
    created_at: Date.now() - 60_000, heartbeat_at: Date.now() - 60_000, pid: 2147483647, codex_pid: bystander.pid,
  });
  await store.status(id2);
  assert.equal(isAlive(bystander.pid), true);
});

test('store: admission gate directory takeover, timeout and cleanup', async (t) => {
  const { stateDir } = await fixture(t);
  const locks = join(stateDir, 'locks');
  const gate = join(locks, '.admission.d');
  await fs.mkdir(gate, { recursive: true });
  // Stale marker from a dead pid is taken over cleanly.
  await fs.writeFile(join(gate, '2147483647-stale'), '');
  let ran = false;
  await withStateLock(stateDir, async () => { ran = true; });
  assert.equal(ran, true);
  await assert.rejects(fs.access(gate));

  // Empty gate directory is also reclaimed.
  await fs.mkdir(gate, { recursive: true });
  ran = false;
  await withStateLock(stateDir, async () => { ran = true; });
  assert.equal(ran, true);

  // Live holder causes state_locked after timeout and leaves no temp directories behind.
  await fs.mkdir(gate, { recursive: true });
  await fs.writeFile(join(gate, `${process.pid}-live`), '');
  await assert.rejects(withStateLock(stateDir, async () => {}, { timeout_ms: 80 }), { code: 'state_locked' });
  const remaining = await fs.readdir(locks);
  assert.deepEqual(remaining, ['.admission.d']);
});

test('store: half-written lock file does not block start; overlapping roots and protected edit dirs are refused', async (t) => {
  const { root, dir, stateDir, request } = await fixture(t);
  const sub = join(dir, 'sub');
  const sibling = join(root, 'sibling');
  await fs.mkdir(sub);
  await fs.mkdir(sibling);
  const config = { ...loadConfig({}), state_dir: stateDir };
  const store = createJobStore({ config, launch });

  // D3: half-written workspace lock file is replaced atomically instead of failing with EEXIST.
  await fs.mkdir(join(stateDir, 'locks'), { recursive: true });
  await fs.writeFile(join(stateDir, 'locks', lockNames(request)[0]), '{"job_id":');
  setEnv(t, { FAKE_CODEX_SCENARIO: 'ok' });
  const ok = await store.start(request);
  assert.equal((await store.wait(ok.job_id, { wait_ms: 15_000 })).state, 'done');

  // D5: edit mode targeting stateDir is refused in store.start too.
  await assert.rejects(store.start({ ...request, mode: 'edit', cwd: stateDir }), { code: 'invalid_params' });

  // D4: overlapping roots refuse non-plan jobs, while plan is allowed.
  process.env.FAKE_CODEX_SCENARIO = 'hang';
  const hanging = await store.start({ ...request, mode: 'edit', cwd: dir, dirs: [sibling], timeout_ms: 30_000 });
  t.after(async () => { await store.cancel(hanging.job_id).catch(() => {}); });
  await assert.rejects(store.start({ ...request, mode: 'ask', cwd: sub }), (e) => e.code === 'busy_workspace' && e.message.includes(hanging.job_id));
  await assert.rejects(store.start({ ...request, mode: 'ask', cwd: root }), (e) => e.code === 'busy_workspace' && e.message.includes(hanging.job_id));
  await assert.rejects(store.start({ ...request, mode: 'edit', cwd: sibling }), (e) => e.code === 'busy_workspace' && e.message.includes(hanging.job_id));
  // Plan job is allowed alongside a running edit job.
  const planJob = await store.start({ ...request, mode: 'plan', cwd: sub, timeout_ms: 30_000 });
  t.after(async () => { await store.cancel(planJob.job_id).catch(() => {}); });
  await store.cancel(planJob.job_id);
  await store.cancel(hanging.job_id);
  await store.wait(planJob.job_id, { wait_ms: 10_000 });
  await store.wait(hanging.job_id, { wait_ms: 10_000 });
});

test('supervisor: stops when result.json already exists; cancel during timeout kill keeps failed (timeout)', async (t) => {
  const { dir, stateDir, request, options } = await fixture(t);
  // D6: existing result.json means start() already reported failure.
  const jobDir1 = join(stateDir, 'jobs', 'pre-failed');
  await fs.mkdir(jobDir1, { recursive: true });
  await atomicWriteJson(join(jobDir1, 'meta.json'), { job_id: 'pre-failed', created_at: Date.now(), request: { ...request, mode: 'plan' }, runtime: { launch } });
  await atomicWriteJson(join(jobDir1, 'status.json'), { job_id: 'pre-failed', state: 'starting', mode: 'plan', cwd: dir, token: 't', created_at: Date.now() });
  await atomicWriteJson(join(jobDir1, 'result.json'), { job_id: 'pre-failed', state: 'failed', result: { failure_reason: 'spawn_failed' } });
  setEnv(t, { FAKE_CODEX_LOG: options.env.FAKE_CODEX_LOG });
  await supervise(jobDir1);
  assert.equal((await readJson(join(jobDir1, 'result.json'))).result.failure_reason, 'spawn_failed');
  await assert.rejects(fs.access(options.env.FAKE_CODEX_LOG));

  // C3 (supervisor): cancel arriving while a timed-out run is being killed leaves failed (timeout).
  const slowKillScript = join(dir, 'ignore-sigterm.mjs');
  await fs.writeFile(slowKillScript, `process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);`);
  const jobDir2 = join(stateDir, 'jobs', 'timeout-then-cancel');
  await fs.mkdir(jobDir2, { recursive: true });
  const now = Date.now();
  await atomicWriteJson(join(jobDir2, 'meta.json'), {
    job_id: 'timeout-then-cancel', created_at: now,
    request: { ...request, mode: 'plan', timeout_ms: 200 },
    runtime: { launch: { file: process.execPath, argsPrefix: [slowKillScript] } },
  });
  await atomicWriteJson(join(jobDir2, 'status.json'), { job_id: 'timeout-then-cancel', state: 'starting', mode: 'plan', cwd: dir, token: 't', created_at: now });
  const sup = supervise(jobDir2);
  // Timeout fires at ~200 ms and killTree waits 500 ms grace; drop cancel at 350 ms (during kill).
  await sleep(350);
  await fs.writeFile(join(jobDir2, 'cancel'), '');
  await sup;
  const final = await readJson(join(jobDir2, 'result.json'));
  assert.equal(final.state, 'failed', JSON.stringify(final));
  assert.equal(final.result.failure_reason, 'timeout', JSON.stringify(final));
  assert.match(final.result.error, /timeout_ms/);
});

test('store: conversation lock, concurrency limit and stale-lock takeover', async (t) => {
  const { stateDir, request } = await fixture(t);
  const config = { ...loadConfig({}), state_dir: stateDir, max_concurrency: 1 };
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
