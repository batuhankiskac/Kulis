// lib/heatmap.js - pure logic of the activity heat map: filtering, bucketing into a day x hour grid, colour scale, labels.
// Data: GET /api/activity?days=N -> {days, from:'YYYY-MM-DD', tz, projects[], models[], rows:[[dayIdx,hour,projectIdx,modelIdx,tokens,usd,calls]]}
// (src/core/stats.js activity()).
//
// Invariants (for the AI maintainer):
//  - Pure: no DOM, no clock, no network. Tested from Node (test/heatmap.test.js).
//  - Tolerant of missing or malformed input: bad rows are skipped, numbers are clamped to finite non-negative values, an empty
//    payload gives an empty grid (never NaN, never a throw).
//  - Output size is bounded by the payload: at most `days` (<= 90) x 24 cells; breakdown lists are the payload's own (<= 13 names each).
//  - A filter names a project/model label from the payload; an unknown name matches nothing (empty grid), it never falls back to "all".
//  - Colour level 0 means "no activity" and is the only level that may be drawn as an empty cell; any activity gets level >= 1.
//  - Cost is API-equivalent USD as sent by the server (not money billed); labels here say so.

export const METRICS = [['tokens', 'Tokens'], ['usd', 'Cost (API-equiv.)']];
export const RANGES = [[7, '7 days'], [14, '14 days'], [28, '28 days'], [56, '8 weeks'], [90, '90 days']];
export const DEFAULT_DAYS = 28;
export const LEVELS = 5; // colour levels 1..LEVELS for activity, 0 for none
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const fin = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const names = (a) => (Array.isArray(a) ? a.map((x) => String(x ?? '?')) : []);

/** Weekday (0 = Sunday) of an ISO local day label 'YYYY-MM-DD'; null when the label is malformed. */
export function weekdayOf(label) {
  const t = Date.parse(`${String(label)}T00:00:00Z`);
  return Number.isFinite(t) ? new Date(t).getUTCDay() : null;
}

/** ISO label of the day `offset` days after `from`; null when `from` is malformed. */
export function addDays(from, offset) {
  const t = Date.parse(`${String(from)}T00:00:00Z`);
  return Number.isFinite(t) ? new Date(t + offset * 86400000).toISOString().slice(0, 10) : null;
}

/** Colour level 0..LEVELS for a value against the grid maximum; square-root scale so quiet hours stay visible next to a peak. */
export function level(value, max) {
  const v = fin(value), m = fin(max);
  if (v <= 0 || m <= 0) return 0;
  return Math.min(LEVELS, Math.max(1, Math.ceil(Math.sqrt(v / m) * LEVELS)));
}

/** Level of a grid cell: any activity is at least 1, also when the metric is cost and the calls were unpriced. */
export function cellLevel(c, max) {
  const l = level(c?.value, max);
  return l > 0 ? l : fin(c?.calls) > 0 || fin(c?.tokens) > 0 ? 1 : 0;
}

/** Axis ticks: hours 0, 3, 6 ... as 2-digit strings. */
export function hourTicks(step = 3) {
  const out = [];
  for (let h = 0; h < 24; h += step) out.push({ hour: h, label: String(h).padStart(2, '0') });
  return out;
}

/**
 * Grid for a payload. opts: {metric:'tokens'|'usd', project:string|null, model:string|null}.
 * -> {days:[{idx,label,weekday}], cells:[day][hour] = {value,tokens,usd,calls}, max, total, hourTotals[24], dayTotals[],
 *     peak:{day,hour,value}|null, byProject:[{name,value}], byModel:[{name,value}], projects[], models[]}
 * byProject honours the model filter and byModel the project filter, so each list answers "on what" for the other selection.
 */
export function buildHeat(payload, opts = {}) {
  const metric = opts.metric === 'usd' ? 'usd' : 'tokens';
  const projects = names(payload?.projects), models = names(payload?.models);
  const n = Math.min(90, Math.max(0, Math.floor(Number(payload?.days)) || 0));
  const from = payload?.from;
  const pf = opts.project == null || opts.project === '' ? null : projects.indexOf(String(opts.project));
  const mf = opts.model == null || opts.model === '' ? null : models.indexOf(String(opts.model));
  const days = [];
  const cells = [];
  for (let i = 0; i < n; i++) {
    const label = addDays(from, i);
    days.push({ idx: i, label, weekday: label ? weekdayOf(label) : null });
    cells.push(Array.from({ length: 24 }, () => ({ value: 0, tokens: 0, usd: 0, calls: 0 })));
  }
  const hourTotals = new Array(24).fill(0);
  const dayTotals = new Array(n).fill(0);
  const pTot = new Array(projects.length).fill(0), mTot = new Array(models.length).fill(0);
  let max = 0, total = 0, peak = null;
  for (const r of Array.isArray(payload?.rows) ? payload.rows : []) {
    if (!Array.isArray(r)) continue;
    const [d, h, pi, mi] = r;
    if (!Number.isInteger(d) || d < 0 || d >= n || !Number.isInteger(h) || h < 0 || h > 23) continue;
    const tokens = fin(r[4]), usd = fin(r[5]), calls = fin(r[6]);
    const val = metric === 'usd' ? usd : tokens;
    const okP = pf === null || pf === pi, okM = mf === null || mf === mi;
    if (pf === -1 || mf === -1) continue; // unknown filter name: nothing matches
    if (okM && Number.isInteger(pi) && pi >= 0 && pi < pTot.length) pTot[pi] += val;
    if (okP && Number.isInteger(mi) && mi >= 0 && mi < mTot.length) mTot[mi] += val;
    if (!okP || !okM) continue;
    const c = cells[d][h];
    c.tokens += tokens; c.usd += usd; c.calls += calls; c.value += val;
  }
  let active = false; // any calls or tokens in the selection, whatever the metric (unpriced cost is still activity)
  for (let d = 0; d < n; d++) {
    for (let h = 0; h < 24; h++) {
      if (cells[d][h].calls > 0 || cells[d][h].tokens > 0) active = true;
      const v = cells[d][h].value;
      hourTotals[h] += v; dayTotals[d] += v; total += v;
      if (v > max) max = v;
      if (v > 0 && (!peak || v > peak.value)) peak = { day: d, hour: h, value: v };
    }
  }
  const rank = (arr, list) => list.map((name, i) => ({ name, value: arr[i] })).filter((x) => x.value > 0).sort((a, b) => b.value - a.value);
  return { days, cells, max, total, active, hourTotals, dayTotals, peak, byProject: rank(pTot, projects), byModel: rank(mTot, models), projects, models };
}

/** Value text for a metric: tokens compact ('1.2M'), cost as dollars with cents ('$3.40'); both injected so this module stays DOM- and format-free. */
export function formatValue(metric, v, { fmtTokens, fmtUsd }) {
  return metric === 'usd' ? fmtUsd(v) : fmtTokens(v);
}

/** Plain-text tooltip lines for one cell: ['Mon 2026-12-07, 14:00-15:00', '1.2M tokens', '$3.40 API-equiv.', '12 calls']. */
export function cellLines(grid, d, h, fmt) {
  const day = grid.days[d], c = grid.cells[d]?.[h];
  if (!day || !c) return [];
  const wd = day.weekday === null ? '' : `${WEEKDAYS[day.weekday]} `;
  const hh = (x) => `${String(x % 24).padStart(2, '0')}:00`;
  const lines = [`${wd}${day.label ?? ''}, ${hh(h)}-${hh(h + 1)}`];
  if (c.calls <= 0 && c.tokens <= 0 && !(c.usd > 0)) return [...lines, 'No activity'];
  return [...lines, `${fmt.fmtTokens(c.tokens)} tokens`, `${fmt.fmtUsd(c.usd)} API-equiv.`, `${Math.round(c.calls)} call${Math.round(c.calls) === 1 ? '' : 's'}`];
}
