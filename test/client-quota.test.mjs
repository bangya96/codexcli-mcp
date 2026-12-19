import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuota, parseRateLimits, parseModels, levelFor, windowLabel, groupForModel } from '../lib/quota.mjs';

const NOW = 1_800_000_000_000;
const window = (usedPercent, windowDurationMins, inSeconds = 3600) => ({ usedPercent, windowDurationMins, resetsAt: NOW / 1000 + inSeconds });
const limit = (extra) => ({ limitId: 'codex', limitName: null, normalModelSlug: null, primary: window(0, 300), secondary: window(0, 10080), planType: 'plus', credits: null, rateLimitReachedType: null, ...extra });
const response = (...limits) => ({ ordinaryUsageAllowed: true, rateLimits: limits[0], rateLimitsByLimitId: Object.fromEntries(limits.map((l) => [l.limitId, l])), accountId: 'acct-secret' });
const MODELS = [
  { id: 'm1', model: 'm1', displayName: 'M One', description: 'd', hidden: false, isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
  { id: 'secret', model: 'secret', displayName: 'Hidden', hidden: true },
];

test('levels and window labels', () => {
  assert.deepEqual([0, 4, 20, 90, undefined].map((p) => levelFor(p)), ['exhausted', 'critical', 'low', 'ok', 'unknown']);
  assert.deepEqual([300, 10080, 1440, 45, undefined].map(windowLabel), ['5h', 'weekly', '1d', '45m', null]);
});

test('parseRateLimits picks the tightest live window and drops the account id', () => {
  const u = parseRateLimits(response(limit({ primary: window(90, 300), secondary: window(40, 10080) })), NOW);
  assert.equal(u.plan, 'plus');
  assert.equal(u.usage_allowed, true);
  const [g] = u.groups;
  assert.deepEqual([g.name, g.level, g.remaining_percent, g.window], ['codex', 'low', 10, '5h']); // 10, not 9: no float drift
  assert.ok(!JSON.stringify(u).includes('acct-secret'));
});

test('a window whose reset time has passed does not count; a reached limit is exhausted', () => {
  const expired = parseRateLimits(response(limit({ primary: window(100, 300, -60), secondary: null })), NOW).groups[0];
  assert.equal(expired.level, 'unknown');
  assert.equal(expired.buckets[0].expired, true);
  assert.equal(parseRateLimits(response(limit({ rateLimitReachedType: 'rate_limit_reached' })), NOW).groups[0].level, 'exhausted');
});

test('older responses with a single limit still parse; none at all is an error', () => {
  assert.equal(parseRateLimits({ rateLimits: limit() }, NOW).groups.length, 1);
  assert.equal(parseRateLimits({ rateLimits: limit(), rateLimitsByLimitId: {} }, NOW).groups.length, 1);
  assert.throws(() => parseRateLimits({}, NOW), /no rate limits/);
});

test('models: hidden ones are dropped; a model with its own limit maps to it', () => {
  assert.deepEqual(parseModels(MODELS), [{ id: 'm1', label: 'M One', description: 'd', is_default: true, efforts: ['low', 'high'], default_effort: 'low' }]);
  const { groups } = parseRateLimits(response(limit(), limit({ limitId: 'x', limitName: 'Luna', normalModelSlug: 'luna' })), NOW);
  assert.equal(groupForModel(groups, 'luna'), 'Luna');
  assert.equal(groupForModel(groups, 'm1'), 'codex');
  assert.equal(groupForModel(null, 'm1'), null);
});

function harness(answer) {
  const calls = [];
  let t = NOW;
  const quota = createQuota({ getLaunch: async () => ({}), query: async (method, params) => { calls.push({ method, params }); return answer(method, params); }, now: () => t });
  return { quota, calls, tick: (ms) => { t += ms; } };
}

test('createQuota caches readings and follows the model cursor', async () => {
  const { quota, calls, tick } = harness((method, params) => (method === 'model/list'
    ? params.cursor ? { data: [{ ...MODELS[0], id: 'm2', model: 'm2' }], nextCursor: null } : { data: MODELS, nextCursor: 'c' }
    : response(limit())));
  assert.equal((await quota.getUsage()).cached, false);
  tick(5_000);
  assert.equal((await quota.getUsage()).cached, true);
  const { models } = await quota.listModels();
  assert.deepEqual(models.map((m) => [m.id, m.quota_group]), [['m1', 'codex'], ['m2', 'codex']]);
  await quota.listModels();
  assert.equal(calls.filter((c) => c.method === 'model/list').length, 2);
  assert.equal(calls.filter((c) => c.method !== 'model/list').length, 1);
});

test('a cached reading is judged against the current clock', async () => {
  const { quota, tick } = harness(() => response(limit({ primary: window(100, 300, 30), secondary: null, rateLimitReachedType: 'rate_limit_reached' })));
  assert.equal((await quota.getUsage()).groups[0].level, 'exhausted');
  tick(31_000); // the window reset one second ago
  const later = await quota.getUsage();
  assert.equal(later.cached, true);
  assert.equal(later.groups[0].level, 'unknown');
});

test('models still list without quota (API-key sign-in); the failure is cached briefly and hints at codex login', async () => {
  const { quota, calls, tick } = harness((method) => {
    if (method === 'model/list') return { data: MODELS, nextCursor: null };
    throw Object.assign(new Error('authentication required'), { code: 'auth_required' });
  });
  await assert.rejects(quota.getUsage(), (e) => e.code === 'auth_required' && /codex login/.test(e.message));
  tick(1_000);
  const out = await quota.listModels();
  assert.deepEqual([out.models[0].id, out.models[0].quota_group, out.quota_checked_at], ['m1', null, null]);
  assert.equal(calls.filter((c) => c.method !== 'model/list').length, 1);
});
