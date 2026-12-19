/**
 * session-archive.js - compact, privacy-safe archive of sessions for the dashboard's session list.
 *
 * Why: harnesses prune or rotate old transcripts, so the session list would lose anything older than the
 * scan window. Keeping only what the dashboard shows (hashed id, timestamps, harness/model/project names
 * clipped, token total and USD numbers) lets old sessions survive a rescan without persisting transcripts,
 * prompts, paths, raw session ids or credentials.
 *
 * Maintainer notes (invariants):
 *  - Pure module: no filesystem, no network, never throws on malformed input (returns safe defaults).
 *  - The raw session id is never stored. Dedupe key `h` is the first 12 hex chars of sha1(id).
 *  - Bounds: records older than keepDays are pruned on upsert; at most maxPerDay records per local day
 *    (newest ts first); at most maxSessions records overall (newest ts first).
 *  - Export/load round-trip through plain JSON: exportState() returns an array of plain records;
 *    loadState() sanitizes shapes and caps and replaces the internal state.
 */
import crypto from 'node:crypto';

const DAY = 86_400_000;
const HASH = /^[a-f0-9]{12}$/;
const BASES = new Set(['billed', 'notional', 'unpriced', 'none']);

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const clip = (v, max) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nonNeg = (v) => { const n = finiteNum(v); return n !== null && n >= 0 ? n : null; };
const posInt = (v, dflt, lo, hi) => {
  const n = finiteNum(v);
  if (n === null) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
};
const clampLimit = (v, dflt, lo, hi) => {
  const n = finiteNum(v);
  if (n === null) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
};

/** Sum of token counts; accepts a non-negative number or an object of token fields. */
function tokenTotal(tokens) {
  const n = finiteNum(tokens);
  if (n !== null && n >= 0) return n;
  if (!isObj(tokens)) return 0;
  let sum = 0;
  for (const [k, v] of Object.entries(tokens)) {
    if (k === 'input' || k === 'output' || k === 'cacheRead' || k === 'cacheWrite' || k === 'in' || k === 'out') {
      const x = finiteNum(v);
      if (x !== null && x >= 0) sum += x;
    }
  }
  return sum;
}

/** Local calendar day label (YYYY-MM-DD in the host's timezone); used only for the per-day cap. */
function localDay(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hashId(id) {
  return crypto.createHash('sha1').update(id).digest('hex').slice(0, 12);
}

/** Build a compact record from an input or stored record; null when invalid. */
function compactRecord(rec) {
  if (!isObj(rec)) return null;
  const h = typeof rec.h === 'string' && HASH.test(rec.h) ? rec.h : null;
  const ts = finiteNum(rec.ts);
  if (!h || ts === null) return null;
  const end = finiteNum(rec.end);
  const model = clip(rec.model, 120);
  const project = clip(rec.project, 120);
  const projectKey = clip(rec.projectKey, 200);
  const harness = clip(rec.harness, 40);
  const tokens = nonNeg(rec.tokens) ?? 0;
  const api = nonNeg(rec.api);
  const billed = nonNeg(rec.billed);
  const basis = typeof rec.basis === 'string' && BASES.has(rec.basis) ? rec.basis : null;
  const partial = rec.partial === true;
  return { h, ts, end: end !== null ? end : ts, harness, model, project, ...(projectKey ? { projectKey } : {}), tokens, api, billed, basis, partial };
}

export function createSessionArchive({ now = Date.now, maxSessions = 4000, maxPerDay = 80, keepDays = 400 } = {}) {
  const capSessions = posInt(maxSessions, 4000, 1, 100000);
  const capDay = posInt(maxPerDay, 80, 1, 10000);
  const capDays = posInt(keepDays, 400, 0, 10000);
  const clock = () => {
    try {
      const t = now();
      return Number.isFinite(t) ? t : Date.now();
    } catch {
      return Date.now();
    }
  };

  /** @type {Map<string, object>} h -> compact record */
  let map = new Map();

  /** Apply days/day/session caps. `ageNow` null skips the age prune (used for loaded state). */
  function prune(ageNow) {
    if (ageNow !== null) {
      const cutoff = ageNow - capDays * DAY;
      for (const [h, r] of map) if (r.ts < cutoff) map.delete(h);
    }
    if (map.size <= capDay && map.size <= capSessions) return;
    // Newest first; stable tie-break by hash so the result is deterministic.
    let all = [...map.entries()].sort((a, b) => b[1].ts - a[1].ts || a[0].localeCompare(b[0]));
    if (map.size > capDay) {
      const perDay = new Map();
      const next = new Map();
      for (const [h, r] of all) {
        const d = localDay(r.ts);
        const n = (perDay.get(d) ?? 0) + 1;
        if (n > capDay) continue;
        perDay.set(d, n);
        next.set(h, r);
      }
      map = next;
    }
    if (map.size > capSessions) {
      all = [...map.entries()].sort((a, b) => b[1].ts - a[1].ts || a[0].localeCompare(b[0]));
      map = new Map(all.slice(0, capSessions));
    }
  }

  function upsert(rec) {
    try {
      if (!isObj(rec)) return false;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id) return false;
      const ts = finiteNum(rec.startedAt);
      if (ts === null) return false;
      const h = hashId(id);
      const harness = clip(rec.harness, 40);
      const model = clip(rec.model, 120);
      const project = clip(rec.project, 120);
      const projectKey = clip(rec.projectKey, 200);
      const end = finiteNum(rec.lastActivityAt);
      const tokens = tokenTotal(rec.tokens);
      const basis = typeof rec.basis === 'string' && BASES.has(rec.basis) ? rec.basis : null;
      let api = nonNeg(rec.apiEquivalentUsd);
      if (basis === 'unpriced' || basis === 'none') api = null;
      const billed = nonNeg(rec.billedUsd);
      const partial = rec.partial === true;
      const row = {
        h, ts, end: end !== null ? end : ts, harness, model, project, ...(projectKey ? { projectKey } : {}), tokens, api, billed, basis, partial,
      };
      map.delete(h); // re-insert as newest for stable iteration order
      map.set(h, row);
      prune(clock());
      return map.has(h);
    } catch {
      return false;
    }
  }

  function list({ days = 30, at = clock(), limit = 200 } = {}) {
    try {
      const d = clampLimit(days, 30, 1, 400);
      const t = finiteNum(at) ?? clock();
      const lim = clampLimit(limit, 200, 1, 500);
      const cutoff = t - d * DAY;
      const out = [];
      for (const r of map.values()) if (r.ts >= cutoff) out.push(r);
      out.sort((a, b) => b.ts - a.ts || a.h.localeCompare(b.h));
      // projectKey is kept in persisted state for hidden-project scrubbing, not in the public archive payload.
      return out.slice(0, lim).map(({ projectKey: _pk, ...r }) => ({ ...r }));
    } catch {
      return [];
    }
  }

  function exportState() {
    try {
      const rows = [...map.values()].sort((a, b) => b.ts - a.ts || a.h.localeCompare(b.h)).slice(0, capSessions);
      return rows.map((r) => ({ ...r }));
    } catch {
      return [];
    }
  }

  function loadState(state) {
    try {
      const next = new Map();
      const rows = Array.isArray(state) ? state : [];
      for (const item of rows) {
        const r = compactRecord(item);
        if (!r) continue;
        // Duplicate hash in loaded state: keep the newest timestamp.
        const prev = next.get(r.h);
        if (!prev || r.ts >= prev.ts) next.set(r.h, r);
      }
      map = next;
      prune(null);
    } catch {
      map = new Map();
    }
  }

  function count() {
    try {
      return map.size;
    } catch {
      return 0;
    }
  }

  /** Drop the archived record for a raw session id (late hidden-project discovery). */
  function forget(id) {
    try {
      if (typeof id !== 'string' || !id.trim()) return false;
      return map.delete(hashId(id.trim()));
    } catch {
      return false;
    }
  }

  return { upsert, list, exportState, loadState, count, forget };
}
