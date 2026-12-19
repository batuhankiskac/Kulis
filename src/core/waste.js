/**
 * waste.js - in-memory failed / retry / stuck usage tracking for the Waste report.
 *
 * Maintainer notes (invariants):
 *  - observe() accepts the normalized usage info (key, sid, ts, harness, model, provider, project, tokens,
 *    apiEquivalentUsd, billedUsd, basis, stopReason, errorStatus, errorText, stuck) and never throws.
 *    Malformed entries are ignored. `key` dedupes observations (bounded map): a repeated key is ignored.
 *  - failed = Boolean(errorStatus) || stopReason === 'error'; failed calls are bucketed into one category
 *    (rate_limit | auth | server | timeout | network | other). Raw error text is only used for the category
 *    and never stored/returned.
 *  - retry = a call whose session's previous observed usage (by ts) was failed and ts - prevTs is within
 *    retryWindowMs (inclusive). Sessions are held in a bounded Map; the last ts/failed state drives retries.
 *  - stuck = a call observed while the parent-provided stuck reason was active (repeat | error | burn). The
 *    session state remembers the active reason/since until a later observation for it arrives without stuck;
 *    snapshot().stuck is derived from the latest session state. `cost` stays null unless the caller supplies
 *    a finite `cost` (or `stuck.cost`); parent may merge its own session cost.
 *  - Unpriced usage (apiEquivalentUsd null, or basis 'unpriced') still adds calls/tokens but USD sums stay
 *    null when no call in that bucket was priced (never $0). failedPartial is true whenever a failed set has
 *    at least one unpriced call (all-unpriced and mixed both flag it). billedUsd sums known billed values and
 *    is null when none were known.
 *  - Windows use local calendar days (like budget): today = local day of snapshot `at`, d7 = today plus 6
 *    previous local days, d30 = today plus 29; future-dated observations are excluded. Entity rows cover the
 *    30d window, capped at 50 each; observations are capped at maxRows and sessions at maxSessions.
 *  - Pure in-memory; side-effect free; never returns raw error text or paths.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const STUCK_REASONS = ['repeat', 'error', 'burn'];
const MAX_LABEL = 120;
const MAX_ENTITY_ROWS = 50;

const r9 = (x) => Math.round(x * 1e9) / 1e9;
const finNonNeg = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const count = (v) => {
  const n = finNonNeg(v);
  return n === null ? 0 : n;
};

function label(v, fallback = 'unknown') {
  try {
    if (typeof v === 'string') return v.slice(0, MAX_LABEL) || fallback;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, MAX_LABEL);
    return fallback;
  } catch {
    return fallback;
  }
}

function sidOf(v) {
  try {
    if (typeof v === 'string' && v) return v.slice(0, 120);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, 120);
    return null;
  } catch {
    return null;
  }
}

/** Token total of an observe record: accepts a number, an object with component counts, or {total}. */
function tokenTotal(v) {
  if (typeof v === 'number') return count(v);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 0;
  let sum = 0;
  let any = false;
  for (const k of ['in', 'input', 'out', 'output', 'cacheRead', 'cacheWrite']) {
    if (v[k] !== undefined) {
      any = true;
      sum += count(v[k]);
    }
  }
  if (any) return sum;
  return count(v.total);
}

/** Normalise the stuck input: a reason string or an object {reason, since?, cost?}; unknown reasons ignored. */
function stuckOf(v) {
  if (typeof v === 'string') return { reason: STUCK_REASONS.includes(v) ? v : null, since: null, cost: null };
  if (v && typeof v === 'object') {
    const reason = typeof v.reason === 'string' && STUCK_REASONS.includes(v.reason) ? v.reason : null;
    const since = typeof v.since === 'number' && Number.isFinite(v.since) ? v.since : null;
    const cost = finNonNeg(v.cost);
    return { reason, since, cost };
  }
  return { reason: null, since: null, cost: null };
}

/** Classify a failed call into the waste categories using status first, then text; never returns raw text. */
function categoryOf(status, errorText) {
  const st = typeof status === 'number' && Number.isFinite(status) ? Math.trunc(status) : null;
  if (st === 429) return 'rate_limit';
  if (st === 401 || st === 403) return 'auth';
  if (st === 408) return 'timeout';
  if (st !== null && st >= 500 && st <= 599) return 'server';
  const txt = typeof errorText === 'string' ? errorText.slice(0, 500) : '';
  if (/rate[\s_-]?limit|too many requests|quota|throttl/i.test(txt)) return 'rate_limit';
  if (/unauthori[sz]ed|forbidden|invalid api key|api[\s_-]?key|authenticat|permission denied/i.test(txt)) return 'auth';
  if (/time(d)?[\s-]?out|etimedout|deadline exceeded/i.test(txt)) return 'timeout';
  if (/network|econn(reset|refused|aborted)|enotfound|eai_again|\bdns\b|socket hang up|fetch failed|connection (reset|refused|closed|error)|offline/i.test(txt)) return 'network';
  if (/overloaded|internal server|bad gateway|service unavailable|server error/i.test(txt)) return 'server';
  return 'other';
}

/** Local calendar day index (UTC-epoch days of the local Y/M/D), DST safe for day comparison. */
function localDayNum(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  const d = new Date(ts);
  const t = d.getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

export function createWasteTracker({
  now = Date.now,
  maxRows = 2500,
  maxSessions = 1000,
  retryWindowMs = 10 * 60 * 1000,
} = {}) {
  const rowsCap = Number.isFinite(maxRows) && maxRows > 0 ? Math.min(100000, Math.floor(maxRows)) : 2500;
  const sessCap = Number.isFinite(maxSessions) && maxSessions > 0 ? Math.min(100000, Math.floor(maxSessions)) : 1000;
  const retryMs = Number.isFinite(retryWindowMs) && retryWindowMs >= 0 ? retryWindowMs : 10 * 60 * 1000;
  const keysCap = Math.max(1000, rowsCap * 4);
  /** @type {Array<object>} bounded newest observations */
  const records = [];
  /** key -> ts, bounded dedupe map */
  const seen = new Map();
  /** sid -> {id, lastTs, lastFailed, reason, since, cost} */
  const sessions = new Map();

  function observe(info) {
    try {
      if (!info || typeof info !== 'object') return;
      const ts = typeof info.ts === 'number' && Number.isFinite(info.ts) ? info.ts : null;
      if (ts === null) return;
      const rawKey = info.key;
      const key = typeof rawKey === 'string' && rawKey ? rawKey.slice(0, 200) : typeof rawKey === 'number' && Number.isFinite(rawKey) ? String(rawKey) : null;
      if (key !== null) {
        if (seen.has(key)) return;
        seen.set(key, ts);
        if (seen.size > keysCap) seen.delete(seen.keys().next().value);
      }

      const sid = sidOf(info.sid ?? info.sessionId);
      const harness = label(info.harness);
      const model = label(info.model);
      const project = label(info.project);
      const tokens = tokenTotal(info.tokens);
      const api = info.basis === 'unpriced' ? null : finNonNeg(info.apiEquivalentUsd);
      const billed = finNonNeg(info.billedUsd);
      const failed = Boolean(info.errorStatus) || info.stopReason === 'error';
      let status = null;
      if (typeof info.errorStatus === 'number' && Number.isFinite(info.errorStatus)) status = info.errorStatus;
      else if (typeof info.errorStatus === 'string' && info.errorStatus.trim() !== '' && Number.isFinite(Number(info.errorStatus))) status = Number(info.errorStatus);
      const kind = failed ? categoryOf(status, info.errorText) : null;
      const stk = stuckOf(info.stuck);
      const stuckReason = stk.reason;
      const explicitCost = finNonNeg(info.cost);
      const cost = explicitCost !== null ? explicitCost : stk.cost;

      let retry = false;
      if (sid !== null) {
        let st = sessions.get(sid);
        if (!st) {
          if (sessions.size >= sessCap) sessions.delete(sessions.keys().next().value);
          st = { id: sid, lastTs: null, lastFailed: false, reason: null, since: null, cost: null };
          sessions.set(sid, st);
        } else {
          sessions.delete(sid); // LRU touch so active sessions are evicted after idle ones
          sessions.set(sid, st);
        }
        if (st.lastTs !== null && st.lastFailed && ts >= st.lastTs && ts - st.lastTs <= retryMs) retry = true;
        if (st.lastTs === null || ts >= st.lastTs) {
          st.lastTs = ts;
          st.lastFailed = failed;
        }
        if (stuckReason !== null) {
          if (st.reason !== stuckReason) {
            st.reason = stuckReason;
            st.since = stk.since !== null && stk.since <= ts ? stk.since : ts;
            st.cost = null;
          } else if (st.since === null) {
            st.since = ts;
          }
          if (cost !== null) st.cost = cost;
        } else if (st.reason !== null) {
          st.reason = null;
          st.since = null;
          st.cost = null;
        }
      }

      records.push({ ts, sid, harness, model, project, tokens, api, billed, failed, kind, retry, stuck: stuckReason });
      if (records.length > rowsCap) records.splice(0, records.length - rowsCap);
    } catch {
      /* malformed input never escapes */
    }
  }

  function windowOf(list) {
    let failedCalls = 0;
    let failedTokens = 0;
    let failedApi = 0;
    let failedPriced = 0;
    let failedUnpriced = 0;
    let failedBilled = 0;
    let failedBilledCount = 0;
    let retryCalls = 0;
    let retryTokens = 0;
    let retryApi = 0;
    let retryPriced = 0;
    let stuckCalls = 0;
    let stuckTokens = 0;
    let stuckApi = 0;
    let stuckPriced = 0;
    const cats = new Map();
    for (const r of list) {
      if (r.failed) {
        failedCalls++;
        failedTokens += r.tokens;
        if (r.api !== null) {
          failedPriced++;
          failedApi += r.api;
        } else {
          failedUnpriced++;
        }
        if (r.billed !== null) {
          failedBilledCount++;
          failedBilled += r.billed;
        }
        const k = r.kind || 'other';
        let c = cats.get(k);
        if (!c) cats.set(k, (c = { calls: 0, tokens: 0, api: 0, priced: 0 }));
        c.calls++;
        c.tokens += r.tokens;
        if (r.api !== null) {
          c.priced++;
          c.api += r.api;
        }
      }
      if (r.retry) {
        retryCalls++;
        retryTokens += r.tokens;
        if (r.api !== null) {
          retryPriced++;
          retryApi += r.api;
        }
      }
      if (r.stuck !== null) {
        stuckCalls++;
        stuckTokens += r.tokens;
        if (r.api !== null) {
          stuckPriced++;
          stuckApi += r.api;
        }
      }
    }
    const categories = [...cats.entries()]
      .map(([kind, c]) => ({ kind, calls: c.calls, tokens: c.tokens, apiUsd: c.priced > 0 ? r9(c.api) : null }))
      .sort((a, b) => b.calls - a.calls || b.tokens - a.tokens || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
    return {
      failedCalls,
      failedTokens,
      failedApiUsd: failedPriced > 0 ? r9(failedApi) : null,
      failedBilledUsd: failedBilledCount > 0 ? r9(failedBilled) : null,
      failedPartial: failedCalls > 0 && failedUnpriced > 0,
      retryCalls,
      retryTokens,
      retryApiUsd: retryPriced > 0 ? r9(retryApi) : null,
      stuckCalls,
      stuckTokens,
      stuckApiUsd: stuckPriced > 0 ? r9(stuckApi) : null,
      categories,
    };
  }

  function entityRows(list, field) {
    const map = new Map();
    for (const r of list) {
      const name = r[field];
      let a = map.get(name);
      if (!a) {
        map.set(
          name,
          (a = {
            name,
            failedCalls: 0,
            failedTokens: 0,
            failedApi: 0,
            failedPriced: 0,
            failedUnpriced: 0,
            retryCalls: 0,
            retryApi: 0,
            retryPriced: 0,
            stuckCalls: 0,
            stuckApi: 0,
            stuckPriced: 0,
            totalCalls: 0,
          }),
        );
      }
      a.totalCalls++;
      if (r.failed) {
        a.failedCalls++;
        a.failedTokens += r.tokens;
        if (r.api !== null) {
          a.failedPriced++;
          a.failedApi += r.api;
        } else {
          a.failedUnpriced++;
        }
      }
      if (r.retry) {
        a.retryCalls++;
        if (r.api !== null) {
          a.retryPriced++;
          a.retryApi += r.api;
        }
      }
      if (r.stuck !== null) {
        a.stuckCalls++;
        if (r.api !== null) {
          a.stuckPriced++;
          a.stuckApi += r.api;
        }
      }
    }
    return [...map.values()]
      .map((a) => ({
        name: a.name,
        failedCalls: a.failedCalls,
        failedTokens: a.failedTokens,
        failedApiUsd: a.failedPriced > 0 ? r9(a.failedApi) : null,
        failedPartial: a.failedCalls > 0 && a.failedUnpriced > 0,
        retryCalls: a.retryCalls,
        retryApiUsd: a.retryPriced > 0 ? r9(a.retryApi) : null,
        stuckCalls: a.stuckCalls,
        stuckApiUsd: a.stuckPriced > 0 ? r9(a.stuckApi) : null,
        totalCalls: a.totalCalls,
      }))
      .sort(
        (x, y) =>
          y.failedCalls - x.failedCalls ||
          y.failedTokens - x.failedTokens ||
          y.stuckCalls - x.stuckCalls ||
          y.totalCalls - x.totalCalls ||
          (x.name < y.name ? -1 : x.name > y.name ? 1 : 0),
      )
      .slice(0, MAX_ENTITY_ROWS);
  }

  function snapshot(at = now()) {
    const ref = Number.isFinite(at) ? at : now();
    const generatedAt = Number.isFinite(ref) ? ref : Date.now();
    const today = localDayNum(generatedAt);
    const r30 = [];
    const r7 = [];
    const rToday = [];
    if (today !== null) {
      const min30 = today - 29;
      const min7 = today - 6;
      for (const r of records) {
        const d = localDayNum(r.ts);
        if (d === null || d < min30 || d > today) continue;
        r30.push(r);
        if (d >= min7) r7.push(r);
        if (d === today) rToday.push(r);
      }
    }
    const activeSessions = [];
    const reasons = { repeat: 0, error: 0, burn: 0 };
    for (const st of sessions.values()) {
      if (!st.reason) continue;
      if (STUCK_REASONS.includes(st.reason)) reasons[st.reason]++;
      activeSessions.push({ id: st.id, reason: st.reason, since: st.since, cost: st.cost === null ? null : r9(st.cost) });
    }
    activeSessions.sort((a, b) => (b.since ?? 0) - (a.since ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {
      generatedAt,
      windows: {
        today: windowOf(rToday),
        d7: windowOf(r7),
        d30: windowOf(r30),
      },
      rows: {
        byHarness: entityRows(r30, 'harness'),
        byModel: entityRows(r30, 'model'),
        byProject: entityRows(r30, 'project'),
      },
      stuck: {
        active: activeSessions.length,
        reasons,
        sessions: activeSessions,
      },
    };
  }

  /** Remove observations and stuck state for one session (late hidden-project discovery). */
  function forgetSession(sid) {
    try {
      const id = sidOf(sid);
      if (id === null) return;
      sessions.delete(id);
      for (let i = records.length - 1; i >= 0; i--) if (records[i].sid === id) records.splice(i, 1);
    } catch { /* cleanup is best effort */ }
  }

  return { observe, snapshot, forgetSession };
}
