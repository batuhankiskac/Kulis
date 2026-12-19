/**
 * trends.js - pure trend summaries over stats.daily() rows (no I/O, no clock outside the injected `at`).
 *
 * Maintainer notes (invariants):
 *  - Input is `{rows:[DayRow]}` from stats.daily(60+) (a bare array is accepted too). Rows are sorted by day
 *    and malformed entries are skipped; anything missing produces an empty series/comparisons with zero
 *    counts and null rates/costs, never a throw and never a fabricated number.
 *  - Comparisons d7/d30 compare the last N rows with the N rows immediately before them. Counts that are
 *    unknown are 0; costs/rates/speeds stay null when no row had data. Percent deltas are null when the
 *    previous base is null/zero (or the current side is null); point deltas are null when either side is null
 *    and are expressed in percentage points (rate fractions are multiplied by 100).
 *  - Per-period cacheHit/speedTps average only non-null daily values: token-weighted when every contributing
 *    row has tokens > 0 (total tokens per row), else calls-weighted when every contributing row has calls > 0,
 *    else a plain mean. Unknown stays null; nothing is invented for rows without a sample.
 *  - Model movers compare current 7d with previous 7d across the row.models lists (union, so vanishing models
 *    remain visible), sorted by current tokens desc then previous tokens desc then name, capped at 10.
 *    tokenSharePct is a share of the period's total tokens; shareDeltaPts is the percentage-point change in
 *    share (previous share 0 when the period had no tokens). apiEquivalentUsd is the current priced sum or
 *    null when no current model entry was priced.
 */

const MAX_ROWS = 1000;
const MAX_MODELS = 10;
const MAX_LABEL = 120;

const r2 = (x) => Math.round(x * 100) / 100;
const r9 = (x) => Math.round(x * 1e9) / 1e9;
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nonNeg = (v) => {
  const n = fin(v);
  return n !== null && n >= 0 ? n : null;
};
const count = (v) => {
  const n = nonNeg(v);
  return n === null ? 0 : n;
};
const ratio = (v) => {
  const n = nonNeg(v);
  return n === null ? null : Math.min(1, n);
};
const label = (v) => {
  try {
    if (typeof v === 'string') return v.slice(0, MAX_LABEL) || 'unknown';
    if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, MAX_LABEL);
    return 'unknown';
  } catch {
    return 'unknown';
  }
};

const nullMetrics = () => ({
  tokens: 0,
  apiEquivalentUsd: null,
  calls: 0,
  errors: 0,
  errorRate: null,
  cacheHit: null,
  speedTps: null,
});
const nullDeltas = () => ({
  tokensPct: null,
  apiPct: null,
  callsPct: null,
  errorRatePts: null,
  cacheHitPts: null,
  speedPct: null,
});
const emptyComparison = () => ({ current: nullMetrics(), previous: nullMetrics(), deltas: nullDeltas() });
const emptyResult = (generatedAt) => ({
  generatedAt,
  series: [],
  comparisons: { d7: emptyComparison(), d30: emptyComparison() },
  models: [],
});

/** Total tokens of a DayRow (tokens.total when components are absent; otherwise the component sum). */
function tokenTotal(tokens) {
  if (typeof tokens === 'number') return count(tokens);
  if (!tokens || typeof tokens !== 'object') return 0;
  let sum = 0;
  let any = false;
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) {
    const v = nonNeg(tokens[k]);
    if (v !== null) {
      sum += v;
      any = true;
    }
  }
  if (any) return sum;
  return count(tokens.total);
}

/** Normalise one DayRow into the fields trends need; null for unusable rows. */
function rowView(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) return null;
  const day = raw.day;
  const tokens = tokenTotal(raw.tokens);
  const calls = count(raw.calls);
  const errorRate = ratio(raw.errorRate);
  let errors = nonNeg(raw.errors);
  if (errors === null) errors = errorRate !== null ? calls * errorRate : 0;
  const apiEquivalentUsd = nonNeg(raw.apiEquivalentUsd);
  const cacheHit = ratio(raw.cacheHit);
  const speedTps = nonNeg(raw.speedTps);
  const models = [];
  if (Array.isArray(raw.models)) {
    for (const m of raw.models) {
      if (!m || typeof m !== 'object') continue;
      models.push({
        model: label(m.model),
        tokens: count(m.tokens),
        apiEquivalentUsd: nonNeg(m.apiEquivalentUsd),
        calls: count(m.calls),
      });
    }
  }
  return { day, tokens, calls, errors, errorRate, apiEquivalentUsd, cacheHit, speedTps, models };
}

function weightedMetric(rows, pick) {
  const vals = [];
  for (const r of rows) {
    const v = pick(r);
    if (v !== null) vals.push({ v, tokens: r.tokens, calls: r.calls });
  }
  if (!vals.length) return null;
  if (vals.every((x) => x.tokens > 0)) {
    let sum = 0;
    let weight = 0;
    for (const x of vals) {
      sum += x.v * x.tokens;
      weight += x.tokens;
    }
    if (weight > 0) return r9(sum / weight);
  }
  if (vals.every((x) => x.calls > 0)) {
    let sum = 0;
    let weight = 0;
    for (const x of vals) {
      sum += x.v * x.calls;
      weight += x.calls;
    }
    if (weight > 0) return r9(sum / weight);
  }
  let sum = 0;
  for (const x of vals) sum += x.v;
  return r9(sum / vals.length);
}

function metricsOf(rows) {
  let tokens = 0;
  let calls = 0;
  let errors = 0;
  let apiSum = 0;
  let priced = false;
  for (const r of rows) {
    tokens += r.tokens;
    calls += r.calls;
    errors += r.errors;
    if (r.apiEquivalentUsd !== null) {
      priced = true;
      apiSum += r.apiEquivalentUsd;
    }
  }
  const m = {
    tokens,
    apiEquivalentUsd: priced ? r9(apiSum) : null,
    calls,
    errors: r9(errors),
    errorRate: calls > 0 ? errors / calls : null,
    cacheHit: weightedMetric(rows, (r) => r.cacheHit),
    speedTps: weightedMetric(rows, (r) => r.speedTps),
  };
  return m;
}

function pctDelta(cur, prev) {
  if (cur === null || prev === null || prev === 0) return null;
  const v = ((cur - prev) / prev) * 100;
  return Number.isFinite(v) ? r2(v) : null;
}

function pointDelta(cur, prev) {
  if (cur === null || prev === null) return null;
  const v = (cur - prev) * 100;
  return Number.isFinite(v) ? r2(v) : null;
}

function comparisonOf(rows, len) {
  const currentRows = rows.slice(-len);
  const previousRows = rows.length > len ? rows.slice(-2 * len, -len) : [];
  const current = metricsOf(currentRows);
  const previous = metricsOf(previousRows);
  return {
    current,
    previous,
    deltas: {
      tokensPct: pctDelta(current.tokens, previous.tokens),
      apiPct: pctDelta(current.apiEquivalentUsd, previous.apiEquivalentUsd),
      callsPct: pctDelta(current.calls, previous.calls),
      errorRatePts: pointDelta(current.errorRate, previous.errorRate),
      cacheHitPts: pointDelta(current.cacheHit, previous.cacheHit),
      speedPct: pctDelta(current.speedTps, previous.speedTps),
    },
  };
}

function modelMovers(rows) {
  const curRows = rows.slice(-7);
  const prevRows = rows.length > 7 ? rows.slice(-14, -7) : [];
  const agg = new Map();
  const get = (name) => {
    let a = agg.get(name);
    if (!a) agg.set(name, (a = { model: name, tokens: 0, previousTokens: 0, apiSum: 0, apiPriced: false }));
    return a;
  };
  let curModelTokens = 0;
  for (const r of curRows) {
    for (const m of r.models) {
      const a = get(m.model);
      a.tokens += m.tokens;
      curModelTokens += m.tokens;
      if (m.apiEquivalentUsd !== null) {
        a.apiPriced = true;
        a.apiSum += m.apiEquivalentUsd;
      }
    }
  }
  let prevModelTokens = 0;
  for (const r of prevRows) {
    for (const m of r.models) {
      const a = get(m.model);
      a.previousTokens += m.tokens;
      prevModelTokens += m.tokens;
    }
  }
  let curTotal = 0;
  for (const r of curRows) curTotal += r.tokens;
  if (curTotal <= 0) curTotal = curModelTokens;
  let prevTotal = 0;
  for (const r of prevRows) prevTotal += r.tokens;
  if (prevTotal <= 0) prevTotal = prevModelTokens;
  const share = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
  return [...agg.values()]
    .sort((a, b) => b.tokens - a.tokens || b.previousTokens - a.previousTokens || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
    .slice(0, MAX_MODELS)
    .map((a) => {
      const curShare = share(a.tokens, curTotal);
      const prevShare = share(a.previousTokens, prevTotal);
      return {
        model: a.model,
        tokens: a.tokens,
        previousTokens: a.previousTokens,
        tokenSharePct: r2(curShare),
        shareDeltaPts: r2(curShare - prevShare),
        apiEquivalentUsd: a.apiPriced ? r9(a.apiSum) : null,
      };
    });
}

/**
 * @param {{rows?: any[]}|any[]} daily output of stats.daily()
 * @param {{at?:number, seriesDays?:number}} [o]
 */
export function buildTrends(daily, { at = Date.now(), seriesDays = 30 } = {}) {
  const generatedAt = Number.isFinite(at) ? at : Date.now();
  try {
    const rawRows = Array.isArray(daily) ? daily : daily && typeof daily === 'object' && Array.isArray(daily.rows) ? daily.rows : null;
    if (!rawRows || rawRows.length === 0) return emptyResult(generatedAt);
    // Sort ascending by day; duplicate labels keep the last entry. Cap the input work bounded.
    const byDay = new Map();
    for (const raw of rawRows) {
      const r = rowView(raw);
      if (r) byDay.set(r.day, r);
    }
    if (byDay.size === 0) return emptyResult(generatedAt);
    const rows = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)).slice(-MAX_ROWS);

    const sdRaw = typeof seriesDays === 'number' ? seriesDays : typeof seriesDays === 'string' && seriesDays.trim() !== '' ? Number(seriesDays) : NaN;
    const sd = Number.isFinite(sdRaw) ? Math.min(365, Math.max(0, Math.floor(sdRaw))) : 30;
    const seriesRows = sd === 0 ? [] : rows.slice(-sd);
    const series = seriesRows.map((r) => ({
      day: r.day,
      tokens: r.tokens,
      apiEquivalentUsd: r.apiEquivalentUsd,
      calls: r.calls,
      errorRate: r.errorRate,
      cacheHit: r.cacheHit,
      speedTps: r.speedTps,
    }));

    const d7 = comparisonOf(rows, 7);
    const d30 = comparisonOf(rows, 30);
    return {
      generatedAt,
      series,
      comparisons: { d7, d30 },
      models: modelMovers(rows),
    };
  } catch {
    return emptyResult(generatedAt);
  }
}
