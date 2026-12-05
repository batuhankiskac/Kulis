// limits.js - pure helpers for the Limits view and the "closest limit" KPI (no DOM, tested from Node).
// Invariant: every input field may be null or missing; functions return strings/objects, never throw.
import { fmtDuration, fmtAgo } from './format.js';

const ok = (n) => typeof n === 'number' && Number.isFinite(n);
export const clampPct = (p) => (ok(p) ? Math.max(0, Math.min(100, p)) : null);

/** 'resets in 2h 10m' / 'reset time unknown' / 'resetting now'. */
export function fmtReset(resetsAt, now = Date.now()) {
  if (!ok(resetsAt)) return 'reset time unknown';
  const d = resetsAt - now;
  return d <= 0 ? 'resetting now' : `resets in ${fmtDuration(d)}`;
}

/** Fraction (0..1) of the window already elapsed, or null when unknown. */
export function elapsedFrac(w, now = Date.now()) {
  if (!ok(w?.resetsAt) || !ok(w?.windowMs) || w.windowMs <= 0) return null;
  return Math.max(0, Math.min(1, 1 - (w.resetsAt - now) / w.windowMs));
}

/** ok | warn | hot | unknown. Hot: nearly full, or projected to fill before the window resets. */
export function windowLevel(w, now = Date.now()) {
  const p = clampPct(w?.usedPct);
  if (p === null) return 'unknown';
  const proj = w.projection;
  const beforeReset = ok(proj?.fullAt) && (!ok(w.resetsAt) || proj.fullAt < w.resetsAt);
  if (p >= 90 || (beforeReset && p >= 50)) return 'hot';
  if (p >= 70 || beforeReset) return 'warn';
  return 'ok';
}

/** The pace sentence: when it fills, how that compares with the reset, or why there is none. */
export function paceText(w, now = Date.now()) {
  const p = clampPct(w?.usedPct);
  if (p === null) return 'No usage reading for this window.';
  if (p >= 100) return 'Full. Waiting for the reset.';
  const proj = w.projection;
  if (!proj || !ok(proj.pctPerHour)) return 'Not enough recent activity to project a pace.';
  if (proj.pctPerHour <= 0) return 'Idle: no change at the current pace.';
  if (!ok(proj.fullAt)) return 'At this pace it will not fill before it resets.';
  const toFull = Math.max(0, proj.fullAt - now);
  if (ok(w.resetsAt)) {
    const gap = w.resetsAt - proj.fullAt;
    if (gap > 0) return `At this pace full in ${fmtDuration(toFull)}, ${fmtDuration(gap)} before it resets.`;
    return `At this pace full in ${fmtDuration(toFull)}, after the reset. Safe.`;
  }
  return `At this pace full in ${fmtDuration(toFull)}.`;
}

/** Where the numbers came from, in words that never overstate. */
export function sourceText(p, now = Date.now()) {
  const age = ok(p?.asOf) ? fmtAgo(p.asOf, now) : null;
  switch (p?.source) {
    case 'official': return age ? `Official reading, ${age}` : 'Official reading';
    case 'estimate': return age ? `Estimate. Last official reading ${age}` : 'Estimate. No official reading yet';
    case 'transcript': return age ? `Read from session transcripts, ${age}` : 'Read from session transcripts';
    case 'local': return 'Counted from local logs';
    default: return 'No local limit data';
  }
}

export const hasLimitData = (p) => !!p && p.source !== 'none' && ((p.windows?.length ?? 0) > 0 || (p.rates?.length ?? 0) > 0 || !!p.value);

/** Plan price line: 'Max 5x, $100/month' or ''. */
export function planText(p) {
  const pl = p?.plan;
  if (!pl?.name) return '';
  return ok(pl.monthlyUsd) ? `${pl.name} · $${pl.monthlyUsd}/month` : pl.name;
}

/** Value multiple: API-equivalent over plan price, or null. */
export function valueMultiple(v) {
  return ok(v?.apiEquivalentUsd30d) && ok(v?.planUsd) && v.planUsd > 0 ? v.apiEquivalentUsd30d / v.planUsd : null;
}

const LEVEL_RANK = { unknown: 0, ok: 1, warn: 2, hot: 3 };
/**
 * The window most worth glancing at: highest level first, then highest used percent.
 * Returns {provider, window, pct, level} or null when nothing has a reading.
 */
export function mostUrgent(limits, now = Date.now()) {
  let best = null;
  for (const p of limits?.providers ?? []) {
    for (const w of p.windows ?? []) {
      const pct = clampPct(w.usedPct);
      if (pct === null) continue;
      const level = windowLevel(w, now);
      const cand = { provider: p, window: w, pct, level };
      if (!best || LEVEL_RANK[level] > LEVEL_RANK[best.level] || (level === best.level && pct > best.pct)) best = cand;
    }
  }
  return best;
}
