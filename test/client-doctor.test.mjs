import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDoctor, formatDoctor, compareVersions } from '../lib/doctor.mjs';
import { loadConfig } from '../lib/contracts.mjs';

const stateDir = mkdtempSync(join(tmpdir(), 'codexcli-doctor-'));
const config = loadConfig({ CODEXCLI_MCP_STATE_DIR: stateDir });
const POSIX_ENV = { PATH: '/usr/bin', HOME: '/home/u' };
const WIN_ENV = { Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', APPDATA: 'a', LOCALAPPDATA: 'l', TEMP: 't' };

const run = ({ version = '0.179.0', signedIn = true, home = true, ...overrides } = {}) => runDoctor({
  config, platform: 'darwin', env: POSIX_ENV,
  resolveLaunch: () => ({ file: '/usr/bin/codex', argsPrefix: [], source: 'path' }),
  resolveCodexHome: () => ({ dir: '/home/u/.codex', exists: home, source: 'default' }),
  getUsage: async () => ({ groups: [{ name: 'codex', level: 'ok', remaining_percent: 90, window: '5h' }] }),
  probeCodex: async (kind) => (kind === 'version'
    ? { exit_code: 0, stdout: `codex-cli ${version}\n`, stderr: '' }
    : signedIn ? { exit_code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' } : { exit_code: 1, stdout: '', stderr: 'Not logged in\n' }),
  ...overrides,
});
const check = (report, name) => report.checks.find((c) => c.name === name);

test('compareVersions', () => {
  assert.equal(compareVersions('0.179.0', '0.99.0'), 1);
  assert.equal(compareVersions('0.99.0', '0.179.0'), -1);
  assert.equal(compareVersions('0.179.0', '0.179.0'), 0);
});

test('healthy setup passes', async () => {
  const r = await run();
  assert.equal(r.ok, true);
  assert.ok(r.checks.every((c) => c.status === 'ok'), formatDoctor(r));
  assert.match(check(r, 'edit sandbox').detail, /system temp.*network.*extra writable roots/i);
});

test('an old version, a missing codex home and a wide edit sandbox only warn', async () => {
  const r = await run({ version: '0.99.0', home: false, config: loadConfig({ CODEXCLI_MCP_STATE_DIR: stateDir, CODEXCLI_MCP_EDIT_SANDBOX: 'danger-full-access' }) });
  assert.equal(r.ok, true);
  for (const name of ['codex version', 'codex home', 'edit sandbox']) assert.equal(check(r, name).status, 'warn', name);
});

test('missing codex and signed-out codex fail', async () => {
  const missing = () => { throw Object.assign(new Error('codex not found'), { code: 'codex_not_found', searched: ['/a/codex', '/b/codex'] }); };
  const r1 = await run({ resolveLaunch: missing });
  assert.equal(r1.ok, false);
  assert.match(formatDoctor(r1), /\[FAIL\] codex binary: .*\/a\/codex/);
  const r2 = await run({ signedIn: false });
  assert.equal(r2.ok, false);
  assert.match(formatDoctor(r2), /codex login/);
});

test('quota is read live: a failure or a low level warns but does not fail', async () => {
  const broken = await run({ getUsage: async () => { throw new Error('token expired'); } });
  assert.equal(broken.ok, true);
  assert.match(check(broken, 'codex quota').detail, /token expired.*sign-in may have expired/);
  const low = await run({ getUsage: async () => ({ groups: [{ name: 'codex', level: 'critical', remaining_percent: 3, window: '5h' }] }) });
  assert.equal(check(low, 'codex quota').status, 'warn');
});

test('environment and platform checks', async () => {
  const win = await run({ platform: 'win32', env: WIN_ENV }); // mixed-case names count
  assert.equal(check(win, 'environment').status, 'ok');
  assert.equal(check(win, 'platform').status, 'warn');
  const filtered = await run({ platform: 'win32', env: { PATH: 'C:\\Windows' } });
  assert.match(check(filtered, 'environment').detail, /SystemRoot, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP/);
  assert.equal(filtered.ok, true);
  assert.match(check(await run({ env: { PATH: '/usr/bin' } }), 'environment').detail, /^HOME not set/);
});
