/**
 * core/session-usage.js - bounded per-session usage records keyed by event key.
 *
 * Invariants:
 *  - record() ignores malformed records (missing key/sid, non-finite ts) and never throws.
 *  - Tokens are normalized to finite non-negative numbers; unknown prices stay null, never 0.
 *  - Replacing a key refreshes its insertion order; the oldest inserted entry is dropped past maxPerSession.
 *  - list() returns fresh copies sorted by ts ascending, ties in insertion order; internal objects never escape.
 */
const MAX_KEY_LEN = 200;
const MAX_SID_LEN = 200;
const MAX_MODEL_LEN = 120;
const MAX_BASIS_LEN = 60;

const fin = (n) => typeof n === 'number' && Number.isFinite(n);

function cleanString(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, max);
  return s || null;
}

function token(n) {
  return fin(n) && n >= 0 ? n : 0;
}

function optNumber(n) {
  return fin(n) ? n : null;
}

export function createSessionUsage({ maxPerSession = 240 } = {}) {
  const cap = fin(maxPerSession) && maxPerSession >= 1 ? Math.floor(maxPerSession) : 240;
  /** sid -> Map<key, record> */
  const sessions = new Map();

  function record(rec) {
    try {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
      const key = cleanString(rec.key, MAX_KEY_LEN);
      const sid = cleanString(rec.sid, MAX_SID_LEN);
      if (!key || !sid || !fin(rec.ts)) return;
      const t = rec.tokens && typeof rec.tokens === 'object' && !Array.isArray(rec.tokens) ? rec.tokens : {};
      const row = {
        key,
        sid,
        ts: rec.ts,
        model: cleanString(rec.model, MAX_MODEL_LEN),
        provider: cleanString(rec.provider, MAX_MODEL_LEN),
        tokens: {
          in: token(t.in),
          out: token(t.out),
          cacheRead: token(t.cacheRead),
          cacheWrite: token(t.cacheWrite),
        },
        apiEquivalentUsd: optNumber(rec.apiEquivalentUsd),
        billedUsd: optNumber(rec.billedUsd),
        basis: cleanString(rec.basis, MAX_BASIS_LEN),
        durationMs: optNumber(rec.durationMs),
        ttftMs: optNumber(rec.ttftMs),
      };
      let m = sessions.get(sid);
      if (!m) {
        m = new Map();
        sessions.set(sid, m);
      }
      if (m.has(key)) m.delete(key);
      m.set(key, row);
      while (m.size > cap) m.delete(m.keys().next().value);
    } catch {
      /* record must never throw into ingest */
    }
  }

  function list(sid) {
    if (typeof sid !== 'string' || !sid) return [];
    const m = sessions.get(sid);
    if (!m) return [];
    const rows = [];
    let i = 0;
    for (const r of m.values()) rows.push({ r, i: i++ });
    rows.sort((a, b) => a.r.ts - b.r.ts || a.i - b.i);
    return rows.map(({ r }) => ({
      key: r.key,
      sid: r.sid,
      ts: r.ts,
      model: r.model,
      provider: r.provider,
      tokens: { ...r.tokens },
      apiEquivalentUsd: r.apiEquivalentUsd,
      billedUsd: r.billedUsd,
      basis: r.basis,
      durationMs: r.durationMs,
      ttftMs: r.ttftMs,
    }));
  }

  return { record, list };
}
