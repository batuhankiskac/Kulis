/**
 * pricing.js - API-equivalent cost engine.
 *
 * Maintainer notes (invariants):
 *  - Costs are NOTIONAL unless basis === 'billed'. 'billed' is only produced when a paid provider
 *    reported a cost itself (e.g. omp reportedCost). Free providers (nvidia-nim, ollama, ...) always
 *    have billedUsd === 0 while still showing an apiEquivalentUsd ("would have cost").
 *  - Unknown models are 'unpriced' with apiEquivalentUsd === null. NEVER price unknown as 0.
 *  - First matching model entry wins; user override entries are placed before bundled ones.
 *  - Token semantics: tokens.in EXCLUDES cache read/write tokens (Claude/omp convention).
 *  - createPricer may take an optional `fallback(model, provider)` (OpenRouter public prices, see core/extras.js).
 *    It is consulted ONLY after matchModel (override + bundled) found nothing, its result is stamped
 *    source:'openrouter', and priceUsage itself never sees it. A fallback that returns null/garbage leaves the
 *    usage unpriced (apiEquivalentUsd null, never 0). Fallback-priced models are NOT in unpricedModels().
 *  - Pure module apart from reading the two JSON files in loadPricing. No network, never throws on bad
 *    user input: problems become table.warnings.
 */
import fs from 'node:fs';

const norm = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

export function globToRegExp(glob) {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

/** Compile an entry's `match`: "/re/flags" is a regex (default flag i), anything else is a glob. */
export function compileMatcher(match) {
  if (match.length > 2 && match[0] === '/' && match.lastIndexOf('/') > 0) {
    const end = match.lastIndexOf('/');
    // g/y make RegExp.test() stateful (lastIndex); matchModel reuses compiled regexes, so drop them.
    const flags = match.slice(end + 1).replace(/[gy]/g, '');
    return new RegExp(match.slice(1, end), flags || 'i');
  }
  return globToRegExp(match);
}

function readJson(p) {
  try {
    // A FIFO or device at the path would block the synchronous read (and startup) forever; 4 MiB is far above any real table.
    const st = fs.statSync(p);
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
    if (st.size > 4 * 1024 * 1024) throw Object.assign(new Error('file too large'), { code: 'EFBIG' });
    return { value: JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) }; // tolerate a UTF-8 BOM
  } catch (err) {
    return { error: err };
  }
}

function prepareEntries(list, source, warnings) {
  const out = [];
  if (list === undefined) return out;
  if (!Array.isArray(list)) {
    warnings.push(`${source}: "models" must be an array`);
    return out;
  }
  list.forEach((e, i) => {
    try {
      if (!e || typeof e.match !== 'string' || !e.match) throw new Error('missing "match"');
      if (!Number.isFinite(e.inputPerM) || !Number.isFinite(e.outputPerM)) throw new Error('inputPerM/outputPerM must be numbers');
      const entry = { ...e };
      Object.defineProperty(entry, '_re', { value: compileMatcher(e.match), enumerable: false });
      Object.defineProperty(entry, '_providers', {
        value: e.provider === undefined ? null : [].concat(e.provider).map(norm),
        enumerable: false,
      });
      Object.defineProperty(entry, 'source', { value: source, enumerable: false });
      out.push(entry);
    } catch (err) {
      warnings.push(`${source}: models[${i}] skipped (${err.message})`);
    }
  });
  return out;
}

/**
 * Load bundled table and merge optional user override ahead of it.
 * A missing override file is silent; an unreadable/invalid one is ignored with a warning.
 */
export function loadPricing({ bundledPath, overridePath } = {}) {
  const warnings = [];
  let bundled = {};
  if (bundledPath) {
    const r = readJson(bundledPath);
    if (r.error) warnings.push(`bundled pricing unreadable: ${r.error.message}`);
    else if (r.value && typeof r.value === 'object') bundled = r.value;
    else warnings.push('bundled pricing is not an object');
  }
  let override = {};
  if (overridePath) {
    const r = readJson(overridePath);
    if (r.error) {
      if (r.error.code !== 'ENOENT') warnings.push(`override ignored: ${r.error.message}`);
    } else if (r.value && typeof r.value === 'object' && !Array.isArray(r.value)) override = r.value;
    else warnings.push('override ignored: not a JSON object');
  }
  const providers = {};
  for (const src of [bundled.providers, override.providers]) {
    if (!src || typeof src !== 'object') continue;
    for (const [id, v] of Object.entries(src)) {
      if (v && typeof v === 'object') providers[norm(id)] = { ...v };
    }
  }
  const models = [
    ...prepareEntries(override.models, 'override', warnings),
    ...prepareEntries(bundled.models, 'bundled', warnings),
  ];
  return { updated: bundled.updated ?? null, overrideUpdated: override.updated ?? null, providers, models, warnings };
}

/** First matching entry (override first) or null. Entry.provider, when set, must include `provider` if one is given. */
export function matchModel(table, model, provider) {
  if (typeof model !== 'string' || !model) return null;
  const p = norm(provider);
  for (const e of table.models) {
    if (e._providers && p && !e._providers.includes(p)) continue;
    if (e._re.test(model)) return e;
  }
  return null;
}

export function billingOf(table, provider) {
  const b = table.providers[norm(provider)]?.billing;
  return b === 'paid' || b === 'free' || b === 'subscription' ? b : 'unknown';
}

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/**
 * @returns {{apiEquivalentUsd:number|null, billedUsd:number|null, basis:'billed'|'notional'|'unpriced'}}
 */
const rate = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export function priceUsage(table, { model, provider, tokens, reportedCost } = {}) {
  const entry = matchModel(table, model, provider);
  const billing = billingOf(table, provider);
  let api = null;
  if (entry) {
    const t = tokens || {};
    const tin = t.in ?? t.input;
    const tout = t.out ?? t.output;
    const inP = entry.inputPerM;
    // cacheWrite1h is the part of cacheWrite written with a one-hour TTL (Anthropic: 2x input, vs 1.25x for the
    // five-minute default) (R44-04). An entry may name its own cacheWrite1hPerM.
    const cw = n(t.cacheWrite);
    const cw1h = Math.min(cw, n(t.cacheWrite1h));
    api =
      (n(tin) * inP +
        n(tout) * entry.outputPerM +
        n(t.cacheRead) * (rate(entry.cacheReadPerM) ?? inP) +
        (cw - cw1h) * (rate(entry.cacheWritePerM) ?? inP) +
        // 2x input only for an entry with its own (Anthropic-style) cache-write price; otherwise no 1h surcharge (R45-05).
        cw1h * (rate(entry.cacheWrite1hPerM) ?? (rate(entry.cacheWritePerM) !== null ? 2 * inP : inP))) /
      1e6;
  }
  if (billing === 'free') return { apiEquivalentUsd: api, billedUsd: 0, basis: entry ? 'notional' : 'unpriced' };
  if (billing === 'paid' && Number.isFinite(reportedCost) && reportedCost >= 0) return { apiEquivalentUsd: api, billedUsd: reportedCost, basis: 'billed' };
  if (!entry) return { apiEquivalentUsd: null, billedUsd: null, basis: 'unpriced' };
  return { apiEquivalentUsd: api, billedUsd: null, basis: 'notional' };
}

/**
 * Stateful wrapper that remembers which models could not be priced.
 * If rec.key is given, token totals are tracked per key with replace semantics (idempotent re-pricing).
 */
export function createPricer(table, { fallback } = {}) {
  const fb = typeof fallback === 'function' ? fallback : null;
  const okRate = (v) => Number.isFinite(v) && v >= 0;
  /** Fallback entry in matchModel's shape, or null when absent/invalid. Never throws. */
  const fallbackEntry = (model, provider) => {
    if (!fb || typeof model !== 'string' || !model) return null;
    try {
      const r = fb(model, provider);
      if (!r || !okRate(r.in) || !okRate(r.out)) return null;
      const e = { inputPerM: r.in, outputPerM: r.out };
      if (okRate(r.cacheRead)) e.cacheReadPerM = r.cacheRead;
      if (okRate(r.cacheWrite)) e.cacheWritePerM = r.cacheWrite;
      return e;
    } catch {
      return null;
    }
  };
  // `${model}\u0000${provider}` -> {model, provider, perKey:Map<key,tokens>, anon:number (keyless sum)}
  const unpriced = new Map();
  const keyOwner = new Map(); // record key -> unpriced id currently holding it (so a re-price can move/remove it)
  const forgetKey = (key) => {
    const owner = keyOwner.get(key);
    if (owner === undefined) return;
    keyOwner.delete(key);
    const u = unpriced.get(owner);
    if (!u) return;
    u.perKey.delete(key);
    if (u.perKey.size === 0 && u.anon === 0) unpriced.delete(owner);
  };
  return {
    price(rec) {
      let res = priceUsage(table, rec || {});
      if (res.basis === 'unpriced' && !matchModel(table, rec?.model, rec?.provider)) {
        const fe = fallbackEntry(rec?.model, rec?.provider);
        if (fe) {
          // Wrap the fallback entry in a one-model table so the arithmetic and billing rules stay in priceUsage.
          res = { ...priceUsage({ providers: table.providers, models: [{ _re: /^/, _providers: null, ...fe }] }, rec), source: 'openrouter' };
        }
      }
      const key = rec?.key;
      if (key !== undefined && key !== null) forgetKey(key); // replace semantics: drop any earlier verdict for this key
      if (res.basis === 'unpriced') {
        const model = rec?.model || '(unknown)';
        const provider = rec?.provider ?? null;
        const id = `${model}\u0000${provider}`;
        let u = unpriced.get(id);
        if (!u) unpriced.set(id, (u = { model, provider, perKey: new Map(), anon: 0 }));
        const t = rec?.tokens || {};
        const total = n(t.in ?? t.input) + n(t.out ?? t.output) + n(t.cacheRead) + n(t.cacheWrite);
        if (key !== undefined && key !== null) {
          u.perKey.set(key, total);
          keyOwner.set(key, id);
        } else u.anon += total; // keyless calls cannot be deduped: one running sum per model keeps memory bounded
      }
      return res;
    },
    /**
     * Matched entry's per-M input and cache-read prices (null when the entry omits a field; NO fallback to
     * inputPerM here, unlike priceUsage, so callers can tell "unknown" from "same as input"). Returns null for an
     * unmatched model. Uses matchModel, so first-match/provider semantics are identical to price(). Basis is always
     * 'notional': these are list prices, billed amounts only come from harness-reported costs.
     */
    rates(model, provider) {
      const e = matchModel(table, model, provider) || fallbackEntry(model, provider);
      if (!e) return null;
      const f = (v) => (Number.isFinite(v) ? v : null);
      return { inputPerM: f(e.inputPerM), cacheReadPerM: f(e.cacheReadPerM), basis: 'notional' };
    },
    unpricedModels() {
      return [...unpriced.values()]
        .map((u) => ({ model: u.model, provider: u.provider, tokens: [...u.perKey.values()].reduce((a, b) => a + b, u.anon) }))
        .sort((a, b) => b.tokens - a.tokens);
    },
  };
}
