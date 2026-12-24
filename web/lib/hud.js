// hud.js - pure model for the mini HUD page (no DOM, tested from Node).
// Invariant: every input field may be missing or malformed; functions return plain data and never throw.
import { fmtReset, fmtPctUsed, pctLevel } from './limits.js';
import { fmtUsd, hLabel, isNum, str } from './format.js';
import { kindOfNotice } from './attention.js';

const count = (v) => (isNum(v) ? Math.max(0, Math.floor(v)) : 0);

const todayTextOf = (today) => {
  if (!today || typeof today !== 'object') return { todayUsd: null, todayText: '—' };
  const api = today.apiEquivalentUsd;
  if (api === null) return { todayUsd: null, todayText: 'unpriced' };
  if (!isNum(api)) return { todayUsd: null, todayText: '—' };
  const usd = Math.max(0, api);
  return { todayUsd: usd, todayText: fmtUsd(usd) };
};

const limitRow = (l, now) => {
  const usedPct = l.usedPct;
  if (!isNum(usedPct)) return null;
  const pct = Math.max(0, Math.min(100, usedPct));
  const rounded = Math.round(pct);
  const estimated = !!l.estimated;
  const resetsAt = isNum(l.resetsAt) ? l.resetsAt : null;
  const label = (typeof l.label === 'string' && l.label) || (typeof l.id === 'string' && l.id) || 'limit';
  const resetText = resetsAt === null ? '' : ` · ${fmtReset(resetsAt, now)}`;
  return {
    label,
    usedPct: rounded,
    pctText: fmtPctUsed(pct),
    estimated,
    level: pctLevel(usedPct),
    resetsAt,
    rawPct: usedPct,
    text: `${fmtPctUsed(pct)}${estimated ? ' est.' : ''}${resetText}`,
  };
};

/**
 * Build the HUD view model from /api/summary.
 * @param {object|null|undefined} summary
 * @param {number} [now]
 */
export function hudModel(summary, now = Date.now()) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const { todayUsd, todayText } = todayTextOf(s.today);

  const rawLimits = Array.isArray(s.limits) ? s.limits : [];
  const rows = [];
  for (const l of rawLimits) {
    if (!l || typeof l !== 'object') continue;
    const row = limitRow(l, isNum(now) ? now : Date.now());
    if (row) rows.push(row);
  }

  let worstRow = null;
  for (const r of rows) if (!worstRow || r.rawPct > worstRow.rawPct) worstRow = r;
  const worst = worstRow
    ? { label: worstRow.label, usedPct: worstRow.usedPct, pctText: worstRow.pctText, estimated: worstRow.estimated, level: worstRow.level, resetsAt: worstRow.resetsAt }
    : null;

  const attention = [];
  for (const a of Array.isArray(s.attention) ? s.attention : []) {
    if (!a || typeof a !== 'object') continue;
    const id = str(a.id);
    const kind = str(a.kind);
    attention.push({
      id,
      label: (typeof a.label === 'string' && a.label) || id || 'session',
      kind,
      kindText: kindOfNotice(kind).hudText ?? 'needs you',
    });
  }

  const active = [];
  for (const a of Array.isArray(s.active) ? s.active : []) {
    if (!a || typeof a !== 'object') continue;
    const id = str(a.id);
    const harness = str(a.harness);
    active.push({
      id,
      harness,
      label: (typeof a.label === 'string' && a.label) || hLabel(harness || 'agent'),
      status: (typeof a.status === 'string' && a.status) || 'active',
    });
  }

  return {
    running: count(s.running),
    waiting: count(s.waiting),
    todayUsd,
    todayText,
    worst,
    attention,
    active,
    limits: rows.map(({ label, usedPct, estimated, level, text }) => ({ label, usedPct, estimated, level, text })),
  };
}
