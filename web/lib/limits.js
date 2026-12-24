// limits.js - pure helpers for the Limits view and the "closest limit" KPI (no DOM, tested from Node).
// Invariant: every input field may be null or missing; functions return strings/objects, never throw.
import { fmtDuration, fmtAgo, fmtUsd, isNum, DASH } from './format.js';

/** Whole percent for display that never shows 0 for a nonzero value or 100 short of full ('<1', '>99'). */
export const roundPct = (p) => (p > 0 && p < 0.5 ? '<1' : p >= 99.5 && p < 100 ? '>99' : String(Math.round(p)));
/** A used percentage as shown everywhere: '42%'; a dash without a reading. */
export const fmtPctUsed = (p) => (isNum(p) ? `${roundPct(p)}%` : DASH);
/** ok (<80) | warn (>=80) | crit (>=95): the top bar and the HUD. The Limits view colours by windowLevel instead. */
export const pctLevel = (p) => (!isNum(p) ? 'ok' : p >= 95 ? 'crit' : p >= 80 ? 'warn' : 'ok');
/** A value multiple for display: never '0.0' for real usage nor '10.0' for 9.96 (R90-01). */
export const fmtMultiple = (m) => (!isNum(m) ? '—' : m > 0 && m < 0.05 ? '<0.1' : m >= 9.95 ? String(Math.round(m)) : m.toFixed(1));
export const clampPct = (p) => (isNum(p) ? Math.max(0, Math.min(100, p)) : null);

/** 'resets in 2h 10m' / 'reset time unknown' / 'resetting now'. */
export function fmtReset(resetsAt, now = Date.now()) {
  if (!isNum(resetsAt)) return 'reset time unknown';
  const d = resetsAt - now;
  return d < 1000 ? 'resetting now' : `resets in ${fmtDuration(d)}`;
}

/** Fraction (0..1) of the window already elapsed, or null when unknown. */
export function elapsedFrac(w, now = Date.now()) {
  if (!isNum(w?.resetsAt) || !isNum(w?.windowMs) || w.windowMs <= 0) return null;
  return Math.max(0, Math.min(1, 1 - (w.resetsAt - now) / w.windowMs));
}

/** ok | warn | hot | unknown. Hot: nearly full, or projected to fill before the window resets. */
export function windowLevel(w, now = Date.now()) {
  const p = clampPct(w?.usedPct);
  if (p === null) return 'unknown';
  const proj = w.projection;
  const beforeReset = isNum(proj?.fullAt) && (!isNum(w.resetsAt) || proj.fullAt < w.resetsAt);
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
  if (!proj || !isNum(proj.pctPerHour)) return 'Not enough recent activity to project a pace.';
  if (proj.pctPerHour <= 0) return 'Idle: no change at the current pace.';
  if (!isNum(proj.fullAt)) return 'At this pace it will not fill before it resets.';
  const toFull = Math.max(0, proj.fullAt - now);
  if (isNum(w.resetsAt)) {
    const gap = w.resetsAt - proj.fullAt;
    if (gap > 0) return `At this pace full in ${fmtDuration(toFull)}, ${fmtDuration(gap)} before it resets.`;
    return `At this pace full in ${fmtDuration(toFull)}, after the reset. Safe.`;
  }
  return `At this pace full in ${fmtDuration(toFull)}.`;
}

/** Where the numbers came from, in words that never overstate. */
export function sourceText(p, now = Date.now()) {
  const age = isNum(p?.asOf) ? fmtAgo(p.asOf, now) : null;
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
  return isNum(pl.monthlyUsd) ? `${pl.name} · $${pl.monthlyUsd}/month` : pl.name;
}

/** Value multiple: API-equivalent over plan price, or null. */
export function valueMultiple(v) {
  return isNum(v?.apiEquivalentUsd30d) && isNum(v?.planUsd) && v.planUsd > 0 ? v.apiEquivalentUsd30d / v.planUsd : null;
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

// ---- live / cached / estimated labelling, planning and the top-bar indicator ------------------------

const SOURCE_WORD = { live: 'Live', cached: 'Cached', estimated: 'Estimated' };

/** Where a window's percentage came from, with its age: 'Live · 2m ago', 'Cached · 3h ago', 'Estimated'. '' when unknown. */
export function windowSourceText(w, now = Date.now(), generatedAt = null) {
  const word = SOURCE_WORD[w?.source];
  if (!word) return '';
  if (!isNum(w?.ageMs) || w.ageMs < 0) return word;
  // ageMs is relative to when the server built the payload: anchor it there, so an old payload keeps ageing.
  const readAt = (isNum(generatedAt) ? generatedAt : now) - w.ageMs;
  return `${word} · ${fmtAgo(Math.min(readAt, now), now)}`;
}

/** Plan fragments for the planning panel: [{key, label, text}] in display order; empty when there is nothing to say. */
export function planningRows(planning, now = Date.now()) {
  if (!planning || typeof planning !== 'object') return [];
  const rows = [];
  if (isNum(planning.remainingPct)) rows.push({ key: 'remaining', label: 'Remaining', text: `${fmtPctUsed(clampPct(planning.remainingPct))} left` });
  if (isNum(planning.remainingPct) && planning.remainingPct <= 0) {
    rows.push({ key: 'pace', label: 'Pace', text: 'Full. Waiting for the reset' }); // not "Full in 0s at this pace"
  } else if (isNum(planning.projectedFullAt)) {
    const toFull = fmtDuration(Math.max(0, planning.projectedFullAt - now));
    const text = planning.exhaustsBeforeReset === true ? `Full in ${toFull} at this pace, before the reset`
      : planning.exhaustsBeforeReset === false ? `Full in ${toFull} at this pace, after the reset (safe)` : `Full in ${toFull} at this pace`;
    rows.push({ key: 'pace', label: 'Pace', text });
  } else if (isNum(planning.remainingPct)) {
    rows.push({ key: 'pace', label: 'Pace', text: planning.exhaustsBeforeReset === false ? 'Will not fill before it resets'
      : planning.exhaustsBeforeReset === true ? 'Slow pace, but it fills before the reset' : 'No pace yet' });
  }
  if (isNum(planning.resetsAt)) rows.push({ key: 'reset', label: 'Reset', text: fmtReset(planning.resetsAt, now).replace(/^resets/, 'Resets').replace(/^reset time/, 'Reset time') });
  if (isNum(planning.remainingUsd)) rows.push({ key: 'usd', label: 'Budget left', text: `about ${fmtUsd(planning.remainingUsd)} API-equiv.` });
  if (isNum(planning.typicalSessions)) rows.push({ key: 'sessions', label: 'Typical sessions', text: `about ${Math.max(0, Math.floor(planning.typicalSessions))} typical session${Math.floor(planning.typicalSessions) === 1 ? '' : 's'}` });
  return rows;
}

function indicatorItems(summary) {
  let items = Array.isArray(summary) ? summary : Array.isArray(summary?.limits) ? summary.limits : null;
  if (!items && Array.isArray(summary?.providers)) items = summary.providers.flatMap((p) => (p.windows ?? []).map((w) => ({ ...w, label: `${p.label ?? p.id} · ${w.label ?? w.id}` })));
  return items ?? [];
}

/** The fullest window of a limits summary: {pct, item} or null. Accepts the /api/summary list, {limits:[...]} or a /api/limits payload. */
export function fullestWindow(summary) {
  let best = null;
  for (const it of indicatorItems(summary)) {
    const pct = clampPct(it?.usedPct);
    if (pct !== null && (!best || pct > best.pct)) best = { pct, item: it };
  }
  return best;
}

/**
 * Compact top-bar indicator: the highest used percent and its level. ok (<80), warn (>=80, amber), crit (>=95, red).
 * pct is 0 when nothing has a reading (callers hide the indicator via fullestWindow() === null).
 */
export function topIndicator(summary) {
  const b = fullestWindow(summary);
  const pct = b ? b.pct : 0;
  return { pct, level: pctLevel(pct) };
}

/**
 * One sentence about the Claude Code login Kulis uses for live Claude limits, from health.claudeAuth
 * ({enabled, source, tokenState, lastRefreshAt, reason?, warning?}; never a token). Null when there is nothing
 * worth saying (no login found, or a plainly valid one that Kulis never had to renew).
 */
export function claudeAuthText(a, now = Date.now()) {
  if (!a || typeof a !== 'object') return null;
  const where = a.source === 'keychain' ? 'the macOS Keychain' : a.source === 'file' ? '~/.claude/.credentials.json' : 'the Claude Code login';
  const when = isNum(a.lastRefreshAt) ? ` ${fmtAgo(a.lastRefreshAt, now)}` : '';
  switch (a.tokenState) {
    case 'refreshed':
      return `Kulis renewed the expired Claude Code login${when} and saved it back to ${where}, the way the claude CLI does.`;
    case 'write_failed':
      return typeof a.warning === 'string' && a.warning
        ? `Kulis renewed the Claude Code login${when} but could not save it to ${where}; it is used from memory for now. ${a.warning}.`
        : `Kulis renewed the Claude Code login${when} but could not save it to ${where}; it is used from memory for now.`;
    case 'refresh_failed':
      return a.reason === 'invalid_grant'
        ? 'The stored Claude Code login has expired and could not be renewed (the login was refused). Run /login in the claude CLI to sign in again.'
        : 'The stored Claude Code login has expired; renewing it failed and Kulis will retry later.';
    case 'expired':
      if (!a.enabled) return 'The stored Claude Code login has expired and automatic renewal is off (network.claudeTokenRefresh / KULIS_CLAUDE_TOKEN_REFRESH), so live Claude limits pause until the claude CLI renews it.';
      if (a.reason === 'refresh_token_expired' || a.reason === 'no_refresh_token') return 'The stored Claude Code login has expired and cannot be renewed. Run /login in the claude CLI to sign in again.';
      if (a.reason === 'not_writable') return 'The stored Claude Code login has expired; its file cannot be rewritten (read-only), so Kulis does not renew it. Running the claude CLI once renews it.';
      if (a.reason === 'too_large') return 'The stored Claude Code login has expired; it is unusually large (over 256 KiB), so Kulis does not renew it. Running the claude CLI once renews it.';
      return 'The stored Claude Code login has expired.';
    default:
      return null;
  }
}
