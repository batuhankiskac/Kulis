// lib/compare.js - pure side-by-side comparison model for two sessions.
// Invariants: no DOM, no clock (now is passed in); every cell is a display string (never NaN/undefined);
// missing or odd fields become '—'; no raw filesystem paths are shown.
import { fmtDuration, fmtTokens, fmtTps, fmtPct, shortModel, hLabel, isNum, DASH } from './format.js';
import { fmtPctUsed } from './limits.js';
import { badgesOf } from './attention.js';
import { totalTokens, costText } from './session.js';

function durationOf(s, now) {
  const end = s.status === 'finished' ? s.lastActivityAt : now;
  if (!isNum(s.startedAt) || !isNum(end)) return DASH;
  return fmtDuration(Math.max(0, end - s.startedAt));
}

function costOf(s) {
  const c = s?.cost && typeof s.cost === 'object' ? s.cost : {};
  const priced = c.basis === 'billed' || c.basis === 'notional';
  return costText(priced ? c.apiEquivalentUsd : null, c.partial);
}

function speedOf(s) {
  const sp = s?.speed;
  if (!sp || !isNum(sp.tps)) return DASH;
  return fmtTps(sp.tps, sp.basis);
}

function cacheOf(s) {
  const r = s?.cache?.ratio;
  return isNum(r) ? fmtPct(r) : DASH;
}

function contextOf(s) {
  const ctx = s?.ctx;
  if (!ctx || typeof ctx !== 'object') return DASH;
  if (isNum(ctx.pct)) return fmtPctUsed(ctx.pct);
  if (isNum(ctx.tokens)) return fmtTokens(ctx.tokens);
  return DASH;
}

function badgeText(s, now, kind) {
  const badge = badgesOf(s, now).find((b) => b.kind === kind);
  return badge ? badge.text : DASH;
}

/** Rows for a and b, or null when either session is missing. */
export function compareModel(a, b, now = Date.now()) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return null;
  const row = (label, fa, fb) => ({ label, a: String(fa), b: String(fb) });
  const both = (fn) => [fn(a), fn(b)];
  const value = (s, key) => (typeof s[key] === 'string' && s[key] ? s[key] : DASH);
  const rows = [
    row('Harness', ...both((s) => (typeof s.harness === 'string' && s.harness ? hLabel(s.harness) : DASH))),
    row('Model', ...both((s) => (typeof s.model === 'string' && s.model ? shortModel(s.model) : DASH))),
    row('Project', ...both((s) => value(s, 'project'))),
    row('Status', ...both((s) => value(s, 'status'))),
    row('Run time', ...both((s) => durationOf(s, now))),
    row('Tokens total', ...both((s) => fmtTokens(totalTokens(s.tokens)))),
    row('Cost', ...both(costOf)),
    row('Speed', ...both(speedOf)),
    row('Cache', ...both(cacheOf)),
    row('Context', ...both(contextOf)),
    row('Subagents', ...both((s) => String(Array.isArray(s.children) ? s.children.length : 0))),
  ];
  const stuck = both((s) => badgeText(s, now, 'stuck'));
  if (stuck[0] !== DASH || stuck[1] !== DASH) rows.push(row('Stuck', ...stuck));
  const conflict = both((s) => badgeText(s, now, 'conflict'));
  if (conflict[0] !== DASH || conflict[1] !== DASH) rows.push(row('Conflicts', ...conflict));
  return { rows };
}
