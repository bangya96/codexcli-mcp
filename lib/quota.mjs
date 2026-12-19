// Quota (`account/rateLimits/read`) and models (`model/list`) from `codex app-server`. Neither
// spends model quota. The account id and e-mail the API returns are dropped, never passed on.

const USAGE_FAILURE_TTL_MS = 30_000;
const MODELS_TTL_MS = 5 * 60_000;
const MAX_MODEL_PAGES = 10;
export const QUOTA_THRESHOLDS = Object.freeze({ low: 25, critical: 5 }); // percent left

export function levelFor(percent, thresholds = QUOTA_THRESHOLDS) {
  if (typeof percent !== 'number' || Number.isNaN(percent)) return 'unknown';
  if (percent <= 0) return 'exhausted';
  if (percent < thresholds.critical) return 'critical';
  if (percent < thresholds.low) return 'low';
  return 'ok';
}

export function windowLabel(minutes) {
  if (typeof minutes !== 'number') return null;
  if (minutes === 10_080) return 'weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function bucket(id, raw, now) {
  const reset = typeof raw.resetsAt === 'number' ? raw.resetsAt * 1000 : null;
  return {
    id,
    window: windowLabel(raw.windowDurationMins),
    remaining_percent: typeof raw.usedPercent === 'number' ? Math.max(0, Math.floor(100 - raw.usedPercent)) : null,
    reset_time: reset ? new Date(reset).toISOString() : null,
    // A reset time in the past means the window has refilled since this reading.
    expired: reset !== null && reset <= now,
  };
}

export function parseRateLimits(data, now = Date.now()) {
  const byId = Object.values(data?.rateLimitsByLimitId || {});
  const limits = byId.length ? byId : data?.rateLimits ? [data.rateLimits] : [];
  if (!limits.length) throw new Error('codex returned no rate limits');
  const groups = limits.map((limit) => {
    const buckets = ['primary', 'secondary'].filter((k) => limit[k]).map((k) => bucket(k, limit[k], now));
    const live = buckets.filter((b) => !b.expired && b.remaining_percent !== null);
    const tightest = live.reduce((min, b) => (min && min.remaining_percent <= b.remaining_percent ? min : b), null);
    return {
      name: limit.limitName || limit.limitId || 'codex',
      model: limit.normalModelSlug || null, // set when the limit belongs to one model
      level: limit.rateLimitReachedType && !(buckets.length && buckets.every((b) => b.expired)) ? 'exhausted' : levelFor(tightest?.remaining_percent),
      remaining_percent: tightest?.remaining_percent ?? null,
      window: tightest?.window ?? null,
      reset_time: tightest?.reset_time ?? null,
      buckets,
    };
  });
  const main = data.rateLimits || limits[0];
  return {
    plan: main.planType || null,
    ...(typeof data.ordinaryUsageAllowed === 'boolean' && { usage_allowed: data.ordinaryUsageAllowed }),
    ...(main.credits && { credits: { available: Boolean(main.credits.hasCredits || main.credits.unlimited), unlimited: Boolean(main.credits.unlimited), balance: main.credits.balance ?? null } }),
    groups,
  };
}

export function parseModels(rows) {
  return (rows || []).filter((m) => m?.id && !m.hidden).map((m) => ({
    id: m.model || m.id,
    label: m.displayName || m.id,
    description: m.description || '',
    is_default: Boolean(m.isDefault),
    efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort),
    default_effort: m.defaultReasoningEffort || null,
  }));
}

/** The limit a model counts against: its own when it has one, otherwise the shared Codex limit. */
export function groupForModel(groups, id) {
  if (!groups?.length) return null;
  return (groups.find((g) => g.model === id) || groups.find((g) => !g.model))?.name ?? null;
}

function hinted(err) {
  if (err.code === 'auth_required' && !/codex login/.test(err.message)) {
    err.message += '\nQuota and models need a ChatGPT sign-in: run `codex login` on this machine.';
  }
  return err;
}

/** query(method, params, {launch, timeout_ms}) -> result; getLaunch() -> launch spec. */
export function createQuota({ getLaunch, query, now = Date.now }) {
  let usage = null; // {data, at} | {error, at}; data is the raw reading, parsed again on each read
  let inflight = null;
  let models = null; // {value, at}

  // Parsed against the current clock: a window may have reset since the reading.
  const view = (cached) => ({ checked_at: new Date(usage.at).toISOString(), ...parseRateLimits(usage.data, now()), cached, age_ms: now() - usage.at });

  async function readUsage() {
    try {
      const data = await query('account/rateLimits/read', undefined, { launch: await getLaunch(), timeout_ms: 45_000 });
      parseRateLimits(data, now()); // an unusable reading is a failure, not a cache entry
      usage = { data, at: now() };
    } catch (err) {
      usage = { error: hinted(err), at: now() };
      throw usage.error;
    }
  }

  async function getUsage({ max_age_ms = 60_000 } = {}) {
    const maxAge = Math.max(10_000, Number(max_age_ms) || 60_000);
    if (usage) {
      const age = now() - usage.at;
      if (usage.data && age <= maxAge) return view(true);
      if (usage.error && age <= USAGE_FAILURE_TTL_MS) throw usage.error;
    }
    inflight ||= readUsage().finally(() => { inflight = null; });
    await inflight;
    return view(false);
  }

  async function readModels() {
    const rows = [];
    let cursor = null;
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const data = await query('model/list', cursor ? { cursor } : {}, { launch: await getLaunch(), timeout_ms: 45_000 }).catch((err) => { throw hinted(err); });
      rows.push(...(data?.data || []));
      cursor = data?.nextCursor;
      if (!cursor) break;
    }
    const value = parseModels(rows);
    if (!value.length) throw new Error('codex returned no models');
    return value;
  }

  async function listModels() {
    if (!models || now() - models.at > MODELS_TTL_MS) models = { value: await readModels(), at: now() };
    // Quota is optional decoration for the model list (an API-key sign-in has none).
    const u = await getUsage().catch(() => null);
    return {
      models: models.value.map((m) => ({ ...m, quota_group: groupForModel(u?.groups, m.id) })),
      quota_checked_at: u?.checked_at ?? null,
    };
  }

  return { getUsage, listModels };
}
