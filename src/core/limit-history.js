/**
 * limit-history.js - rolling samples of plan-limit percentages per provider/window.
 *
 * Why: the limits panel wants a short sparkline of how fast each window fills between reset times.
 * Samples live in memory and persist through history.js as JSON-safe state (provider/window ids, reset
 * timestamps and [timestamp, percent] pairs only).
 *
 * Maintainer notes (invariants):
 *  - Pure module: never throws; malformed payloads are ignored and returned unchanged by attach().
 *  - A window instance is identified by resetsAt. When resetsAt changes (or appears/disappears), the
 *    sample list restarts: old samples belong to the previous window and are never mixed in.
 *  - Samples are appended at most once per minGapMs and never out of order; capped at maxSamples oldest-
 *    dropped. State keeps at most 64 keys (least recently sampled evicted first).
 *  - attach(payload) returns a shallow clone with per-window `samples` copies and never mutates input;
 *    stale samples (resetsAt mismatch) are not attached.
 */
const MAX_KEYS = 64;
const KEY_MAX = 160;
const LABEL_MAX = 80;
const SAMPLE_PAIR = 2;

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const idStr = (v) => {
  if (typeof v === 'string') { const s = v.trim(); return s && s.length <= KEY_MAX ? s : null; }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};
const label = (v) => (typeof v === 'string' ? v.slice(0, LABEL_MAX) : null);
const resetOf = (v) => finiteNum(v);
const keyOf = (providerId, windowId) => `${providerId}|${windowId}`;

function validSamples(arr, maxSamples) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (!Array.isArray(item) || item.length < SAMPLE_PAIR) continue;
    const ts = finiteNum(item[0]);
    const pct = finiteNum(item[1]);
    if (ts === null || pct === null || pct < 0) continue;
    out.push([ts, pct]);
  }
  out.sort((a, b) => a[0] - b[0]);
  // Drop non-increasing timestamps (keep the last value seen for a repeated ts).
  const dedup = [];
  for (const pair of out) {
    if (dedup.length && pair[0] <= dedup[dedup.length - 1][0]) dedup[dedup.length - 1] = pair;
    else dedup.push(pair);
  }
  return dedup.length > maxSamples ? dedup.slice(dedup.length - maxSamples) : dedup;
}

function sanitizeEntry(raw, maxSamples) {
  if (!isObj(raw)) return null;
  const p = label(raw.p);
  const w = label(raw.w);
  const r = resetOf(raw.r);
  const s = validSamples(raw.s, maxSamples);
  if (!s.length) return null;
  return { p, w, r, s };
}

export function createLimitHistory({ maxSamples = 288, minGapMs = 300_000, state = null } = {}) {
  const capSamples = Number.isFinite(maxSamples) && maxSamples > 0 ? Math.floor(maxSamples) : 288;
  const gapMs = Number.isFinite(minGapMs) && minGapMs >= 0 ? minGapMs : 300_000;

  /** @type {Map<string, {p:string|null,w:string|null,r:number|null,s:Array<[number,number]>}>} */
  let map = new Map();

  function loadState(raw) {
    try {
      const next = new Map();
      const src = isObj(raw) && isObj(raw.keys) ? raw.keys : null;
      if (!src) { map = next; return; }
      for (const [key, val] of Object.entries(src)) {
        if (typeof key !== 'string' || !key || key.length > KEY_MAX) continue;
        const entry = sanitizeEntry(val, capSamples);
        if (!entry) continue;
        next.set(key, entry);
        if (next.size >= MAX_KEYS) break;
      }
      map = next;
    } catch {
      map = new Map();
    }
  }

  if (state !== null && state !== undefined) loadState(state);

  /** Drop least recently sampled key when the map is at the key cap. */
  function evictIfNeeded(keepKey) {
    if (map.size < MAX_KEYS || map.has(keepKey)) return;
    let victim = null;
    let victimTs = Infinity;
    for (const [k, e] of map) {
      const ts = e.s.length ? e.s[e.s.length - 1][0] : -Infinity;
      if (ts < victimTs || (ts === victimTs && (victim === null || k < victim))) {
        victim = k;
        victimTs = ts;
      }
    }
    if (victim !== null) map.delete(victim);
  }

  function observe(payload, at = Date.now()) {
    try {
      if (!isObj(payload) || !Array.isArray(payload.providers)) return false;
      const t = finiteNum(at);
      let changed = false;
      for (const prov of payload.providers) {
        if (!isObj(prov) || !Array.isArray(prov.windows)) continue;
        const pid = idStr(prov.id);
        if (!pid) continue;
        const pLabel = label(prov.label);
        for (const win of prov.windows) {
          if (!isObj(win)) continue;
          const wid = idStr(win.id);
          if (!wid) continue;
          const pctRaw = finiteNum(win.usedPct);
          if (pctRaw === null || pctRaw < 0) continue;
          const pct = pctRaw;
          const r = resetOf(win.resetsAt);
          const wLabel = label(win.label);
          const key = keyOf(pid, wid);
          const prev = map.get(key);
          if (!prev || prev.r !== r) {
            if (t === null) continue;
            evictIfNeeded(key);
            map.delete(key);
            map.set(key, { p: pLabel, w: wLabel, r, s: [[t, pct]] });
            changed = true;
            continue;
          }
          if (prev.p !== pLabel || prev.w !== wLabel) {
            prev.p = pLabel;
            prev.w = wLabel;
            changed = true;
          }
          if (t === null) continue;
          const last = prev.s.length ? prev.s[prev.s.length - 1] : null;
          if (last && t - last[0] < gapMs) continue;
          if (last && t <= last[0]) continue;
          prev.s.push([t, pct]);
          if (prev.s.length > capSamples) prev.s.splice(0, prev.s.length - capSamples);
          // Refresh insertion order so the key cap evicts least recently observed windows.
          map.delete(key);
          map.set(key, prev);
          changed = true;
        }
      }
      return changed;
    } catch {
      return false;
    }
  }

  function attach(payload) {
    if (!isObj(payload) || !Array.isArray(payload.providers)) return payload;
    try {
      const providers = payload.providers.map((prov) => {
        if (!isObj(prov)) return prov;
        const nextProv = { ...prov };
        if (Array.isArray(prov.windows)) {
          const pid = idStr(prov.id);
          nextProv.windows = prov.windows.map((win) => {
            if (!isObj(win)) return win;
            const nextWin = { ...win };
            const wid = idStr(win.id);
            if (!pid || !wid) return nextWin;
            const entry = map.get(keyOf(pid, wid));
            if (!entry || entry.r !== resetOf(win.resetsAt)) return nextWin;
            if (entry.s.length >= 1) nextWin.samples = entry.s.map(([t, v]) => [t, v]);
            return nextWin;
          });
        }
        return nextProv;
      });
      return { ...payload, providers };
    } catch {
      return payload;
    }
  }

  function exportState() {
    try {
      if (!map.size) return null;
      const keys = {};
      let n = 0;
      for (const [key, e] of map) {
        if (n >= MAX_KEYS) break;
        n++;
        keys[key] = {
          p: e.p,
          w: e.w,
          r: e.r,
          s: e.s.slice(-capSamples).map(([t, v]) => [t, v]),
        };
      }
      return { v: 1, keys };
    } catch {
      return null;
    }
  }

  return { observe, attach, exportState };
}
