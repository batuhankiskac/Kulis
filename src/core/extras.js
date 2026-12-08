/**
 * extras.js - best-effort public network extras: OpenRouter price auto-fill and provider status pages.
 *
 * Maintainer notes (invariants):
 *  - This module never touches the network itself: `fetchJson` is injected (core/net.js, the only fetch caller, with
 *    its host allowlist). Both extras are anonymous: NO credential is ever sent, and nothing user-specific is in a URL.
 *  - Nothing here rejects or throws. A failure keeps the previous value (or none) and schedules a backoff.
 *  - OpenRouter prices are a FALLBACK only: pricing.js consults lookup() after bundled/override matching failed, stamps
 *    the result source:'openrouter', and an unmatched model stays unpriced (null, never $0). Matching is deliberately
 *    conservative (exact id, or `<provider>/<exact name>` after lowercasing and '.'->'-'); ':free' variants are skipped
 *    because their 0 price is a promo, not an API-equivalent price.
 *  - OpenRouter is fetched at most once per 24 h (a young cached entry prevents the fetch), with exponential backoff
 *    after a failure capped at 24 h. Per-token prices are converted to USD per 1M tokens; non-finite or negative
 *    values are ignored. The full catalog stays in memory; exportCache() returns only entries for models Kulis has seen
 *    unpriced locally (<= 200) so history.json stays small.
 *  - Exception: while the catalog is only the partial persisted cache, a lookup miss allows one early refresh per 6 h
 *    (never during a failure backoff), so a model first seen after a restart gets priced without waiting for the 24 h timer.
 *  - Provider status is fetched only when the caller reports a spike (recentErrorCount >= 3), at most once per 5 min
 *    per provider (failures count as attempts, so the throttle also bounds retries); a fetched value stays served from cache
 *    (get()) until it is replaced or ages out. Text is clipped
 *    to 200 chars and passed through the injected redact. get() hides entries older than 15 min (STATUS_CACHE_MS) so a stale incident never
 *    lingers in the UI (R47-03: the comment said 1 h). The status cache is memory only.
 */

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const STATUS_URLS = {
  anthropic: 'https://status.anthropic.com/api/v2/summary.json',
  openai: 'https://status.openai.com/api/v2/summary.json',
};

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MIN = 60000;
const EARLY_REFRESH_MS = 6 * HOUR;
const MAX_CACHE_ENTRIES = 200;
const MAX_CATALOG = 5000;
const SPIKE_ERRORS = 3;
const STATUS_MIN_INTERVAL_MS = 5 * MIN;
const STATUS_CACHE_MS = 15 * MIN; // a fresh entry is served from cache and also hides once older than this
const TEXT_MAX = 200;

/** Lowercase and '.'->'-' so OpenRouter 'claude-sonnet-4.5' meets Anthropic 'claude-sonnet-4-5'. */
const normId = (s) => (typeof s === 'string' ? s.trim().toLowerCase().replace(/\./g, '-') : '');
/** Kulis provider ids -> OpenRouter vendor prefixes (identity for everything else). */
const VENDOR = { claude: 'anthropic', codex: 'openai', gemini: 'google' };
/** USD per token -> a finite per-1M rate, or null: plain decimals only (no 0x10), and no overflow to Infinity at *1e6. */
const rate = (v) => {
  const x = typeof v === 'string' ? (/^\s*\d+(?:\.\d+)?(?:e[-+]?\d+)?\s*$/i.test(v) ? Number(v) : NaN) : v;
  return Number.isFinite(x) && x >= 0 && Number.isFinite(x * 1e6) ? x : null;
};

export function createOpenRouterPrices({ fetchJson, now = Date.now, cached = null } = {}) {
  /** normalized id -> {id, in, out, cacheRead?} (USD per 1M tokens) */
  let catalog = new Map();
  let fetchedAt = null;
  let nextAt = 0;
  let nextSetAt = 0; // when nextAt was set: later than now means the clock stepped back
  let failures = 0;
  let inflight = null;
  let state = 'idle';
  // The in-memory catalog came from the persisted cache, which only holds models seen unpriced BEFORE the restart.
  // A model first seen afterwards would stay unpriced until the 24 h timer, so a lookup miss may pull the refresh
  // forward (early refresh): at most once per EARLY_REFRESH_MS and never while a failure backoff is running.
  let partial = false;
  let missed = false;
  let lastEarlyAt = -Infinity;

  function loadCached(c) {
    try {
      if (!c || typeof c !== 'object' || !Number.isFinite(c.fetchedAt) || !c.prices || typeof c.prices !== 'object') return;
      let n = 0;
      for (const [id, p] of Object.entries(c.prices)) {
        if (++n > MAX_CACHE_ENTRIES || !p || typeof p !== 'object') continue;
        const i = rate(p.inPerM);
        const o = rate(p.outPerM);
        if (i === null || o === null || typeof id !== 'string' || id.length > 200) continue;
        if (i === 0 && o === 0) continue; // an older cache may hold a 0/0 promo price: stays unpriced (R48-01, as R47-02)
        const e = { id, in: i, out: o };
        const cr = rate(p.cacheReadPerM);
        if (cr !== null) e.cacheRead = cr;
        catalog.set(normId(id), e);
      }
      // A negative or future stamp (corruption, clock skew) must not block refresh: keep prices, refetch now.
      const t = now();
      if (c.fetchedAt >= 0 && c.fetchedAt <= t) {
        fetchedAt = c.fetchedAt;
        nextAt = c.fetchedAt + DAY;
        nextSetAt = c.fetchedAt;
      }
      state = 'ok';
      partial = catalog.size > 0;
    } catch {
      catalog = new Map();
    }
  }
  loadCached(cached);

  function parse(json) {
    const out = new Map();
    const list = json && Array.isArray(json.data) ? json.data : null;
    if (!list) return null;
    for (const m of list) {
      if (out.size >= MAX_CATALOG) break;
      if (!m || typeof m.id !== 'string' || !m.id || m.id.length > 200 || m.id.endsWith(':free')) continue;
      const pr = m.pricing;
      if (!pr || typeof pr !== 'object') continue;
      const p = rate(pr.prompt);
      const c = rate(pr.completion);
      if (p === null || c === null) continue;
      if (p === 0 && c === 0) continue; // a 0/0 price is a promo or free tier, not an API price: stays unpriced (R47-02)
      const e = { id: m.id, in: p * 1e6, out: c * 1e6 };
      const cr = rate(pr.input_cache_read);
      if (cr !== null) e.cacheRead = cr * 1e6;
      out.set(normId(m.id), e);
    }
    // An empty or unusable catalog (schema change, bad response) is a failure: keep the old prices, back off.
    return out.size ? out : null;
  }

  async function doRefresh() {
    try {
      const r = await fetchJson(OPENROUTER_MODELS_URL, {});
      const parsed = r && r.ok ? parse(r.json) : null;
      if (!parsed) throw new Error('fail');
      catalog = parsed;
      fetchedAt = now();
      nextAt = fetchedAt + DAY;
      nextSetAt = fetchedAt;
      failures = 0;
      state = 'ok';
      partial = false;
      missed = false;
    } catch {
      failures++;
      nextSetAt = now();
      nextAt = nextSetAt + Math.min(15 * MIN * 2 ** (failures - 1), DAY);
      state = 'backoff';
    }
  }

  async function refresh() {
    try {
      if (inflight) return await inflight;
      const t = now();
      // nextAt is at most a day ahead; further means the clock stepped back since it was set: due now.
      if (t < nextAt && nextAt - t <= DAY && !(nextSetAt > t)) {
        // failures > 0 means nextAt is a failure backoff: it must not be bypassed.
        if (!(partial && missed && failures === 0 && (t - lastEarlyAt >= EARLY_REFRESH_MS || lastEarlyAt > t))) return;
        lastEarlyAt = t;
      }
      missed = false;
      inflight = doRefresh().finally(() => {
        inflight = null;
      });
      await inflight;
    } catch {
      /* never rejects */
    }
  }

  /** Matched catalog entry or null: exact id, else `<vendor>/<exact name>`. */
  function match(model, provider) {
    if (typeof model !== 'string' || !model || catalog.size === 0) return null;
    const m = normId(model);
    if (m.includes('/')) return catalog.get(m) ?? null;
    const prov = normId(provider);
    const vendor = VENDOR[prov] ?? prov;
    if (!vendor) return null;
    return catalog.get(`${vendor}/${m}`) ?? null;
  }

  function lookup(model, provider) {
    try {
      const e = match(model, provider);
      if (!e) {
        if (partial && typeof model === 'string' && model) missed = true;
        return null;
      }
      const r = { in: e.in, out: e.out };
      if (e.cacheRead !== undefined) r.cacheRead = e.cacheRead;
      return r;
    } catch {
      return null;
    }
  }

  /** @param {Iterable<string|{model:string, provider?:string|null}>} seenUnpriced */
  function exportCache(seenUnpriced) {
    const prices = {};
    try {
      let n = 0;
      for (const s of seenUnpriced ?? []) {
        if (n >= MAX_CACHE_ENTRIES) break;
        const model = typeof s === 'string' ? s : s && s.model;
        const e = match(model, typeof s === 'string' ? null : s && s.provider);
        if (!e || prices[e.id]) continue;
        prices[e.id] = { inPerM: e.in, outPerM: e.out, ...(e.cacheRead !== undefined ? { cacheReadPerM: e.cacheRead } : {}) };
        n++;
      }
    } catch {
      /* partial export is fine */
    }
    // A cache whose stamp was rejected on load still carries prices: export 0 ("refresh now") rather than null,
    // which loadCached would refuse after the next restart.
    return { fetchedAt: fetchedAt ?? 0, prices };
  }

  return { refresh, lookup, exportCache, status: () => ({ state, fetchedAt }) };
}

export function createProviderStatus({ fetchJson, now = Date.now, redact = (s) => s } = {}) {
  /** provider -> {indicator, description, incidents, fetchedAt} */
  const cache = new Map();
  const lastTry = new Map();
  const inflight = new Map();

  // Cut on a code-point boundary: a bare slice can leave half an emoji (R47-01).
  const cut = (s) => { const t = s.slice(0, TEXT_MAX); return /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t; };
  const clip = (v) => {
    if (typeof v !== 'string') return '';
    let t = cut(v.replace(/\s+/g, ' ').trim());
    try {
      t = cut(String(redact(t)));
    } catch {
      t = '';
    }
    return t;
  };

  function parse(json) {
    if (!json || typeof json !== 'object' || !json.status || typeof json.status !== 'object') return null;
    const incidents = (Array.isArray(json.incidents) ? json.incidents : []).slice(0, 5).map((i) => ({
      name: clip(i && i.name),
      status: clip(i && i.status),
      impact: clip(i && i.impact),
      updatedAt: clip(i && (i.updated_at ?? i.created_at)),
    }));
    return { indicator: clip(json.status.indicator) || 'none', description: clip(json.status.description), incidents, fetchedAt: now() };
  }

  async function doFetch(provider) {
    try {
      const r = await fetchJson(STATUS_URLS[provider], {});
      const v = r && r.ok ? parse(r.json) : null;
      if (v) cache.set(provider, v); // on failure the previous value stays
    } catch {
      /* keep previous value */
    }
  }

  async function maybeFetch(provider, recentErrorCount) {
    try {
      if (!STATUS_URLS[provider] || !(recentErrorCount >= SPIKE_ERRORS)) return;
      const t = now();
      if (inflight.has(provider)) return await inflight.get(provider);
      const hit = cache.get(provider);
      if (hit && t >= hit.fetchedAt && t - hit.fetchedAt < STATUS_CACHE_MS) return; // fresh cache: no fetch
      const lt = lastTry.get(provider) ?? -Infinity;
      if (lt <= t && t - lt < STATUS_MIN_INTERVAL_MS) return; // lt > t: the clock stepped back, try again
      lastTry.set(provider, t);
      const p = doFetch(provider).finally(() => inflight.delete(provider));
      inflight.set(provider, p);
      await p;
    } catch {
      /* never rejects */
    }
  }

  function get() {
    const out = {};
    const t = now();
    for (const [p, v] of cache) {
      if (t - v.fetchedAt > STATUS_CACHE_MS || v.fetchedAt > t + 60_000) continue; // future: clock stepped back
      out[p] = { ...v, incidents: v.incidents.map((i) => ({ ...i })) };
    }
    return out;
  }

  return { maybeFetch, get };
}
