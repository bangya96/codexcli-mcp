import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { loadConfig, normalizeRun, requestKey, ValidationError } from '../lib/contracts.mjs';

const config = loadConfig({ CODEXCLI_MCP_STATE_DIR: join(tmpdir(), 'codexcli-contracts-test') });
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'codexcli-contracts-')));

test('loadConfig: edit sandbox and codex home', () => {
  assert.equal(config.edit_sandbox, 'workspace-write');
  assert.equal(loadConfig({ CODEXCLI_MCP_EDIT_SANDBOX: 'danger-full-access' }).edit_sandbox, 'danger-full-access');
  assert.throws(() => loadConfig({ CODEXCLI_MCP_EDIT_SANDBOX: 'full' }), /CODEXCLI_MCP_EDIT_SANDBOX/);
  assert.equal(config.codex_home, null);
  assert.ok(isAbsolute(loadConfig({ CODEXCLI_MCP_CODEX_HOME: 'relative' }).codex_home)); // jobs run in another cwd
});

test('normalizeRun applies defaults', () => {
  const r = normalizeRun({ prompt: 'hello', cwd: dir }, config);
  assert.equal(r.mode, 'ask');
  assert.equal(r.cwd, dir);
  assert.deepEqual([...r.dirs], []);
  assert.equal(r.timeout_ms, config.default_timeout_ms);
  assert.ok(Object.isFrozen(r));
});

test('normalizeRun rejects unknown fields, bad modes and bad paths', () => {
  assert.throws(() => normalizeRun({ prompt: 'x', cwd: dir, nope: 1 }, config), ValidationError);
  assert.throws(() => normalizeRun({ prompt: 'x', cwd: dir, mode: 'yolo' }, config), /mode must be/);
  assert.throws(() => normalizeRun({ prompt: 'x', cwd: 'relative/path' }, config), /absolute/);
  assert.throws(() => normalizeRun({ prompt: '   ', cwd: dir }, config), /prompt/);
  assert.throws(() => normalizeRun({ prompt: 'x', cwd: join(dir, 'missing') }, config), /does not exist/);
});

test('timeout, effort, model, conversation id and idempotency key are validated', () => {
  const run = (extra) => normalizeRun({ prompt: 'x', cwd: dir, ...extra }, config);
  assert.throws(() => run({ timeout_ms: 5 }), /timeout_ms/);
  assert.throws(() => run({ effort: 'turbo' }), /effort/);
  assert.throws(() => run({ model: '--dangerously-bypass-approvals-and-sandbox' }), /model/); // never a flag
  assert.throws(() => run({ conversation_id: '--last' }), /conversation_id/);
  assert.throws(() => run({ idempotency_key: '' }), /idempotency_key/);
  const r = run({ timeout_ms: 60_000, effort: 'ultra', model: 'gpt-6.3-astra', conversation_id: '00000000-0000-7000-8000-000000000001', idempotency_key: 'k1' });
  assert.equal(r.timeout_ms, 60_000);
  assert.equal(r.effort, 'ultra');
  assert.equal(r.model, 'gpt-6.3-astra');
});

test('dirs are canonicalised, de-duplicated and exclude cwd', () => {
  const extra = realpathSync.native(mkdtempSync(join(tmpdir(), 'codexcli-extra-')));
  assert.deepEqual([...normalizeRun({ prompt: 'x', cwd: dir, dirs: [extra, extra, dir] }, config).dirs], [extra]);
});

test('requestKey ignores idempotency_key and key order', () => {
  const a = normalizeRun({ prompt: 'x', cwd: dir, idempotency_key: 'a' }, config);
  const b = normalizeRun({ cwd: dir, prompt: 'x', idempotency_key: 'b' }, config);
  assert.equal(requestKey(a), requestKey(b));
});
