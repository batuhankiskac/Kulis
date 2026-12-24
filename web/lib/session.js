// lib/session.js - what every part of the UI says about a session or a row of usage: its name, token total, cost and end.
// Invariants: no DOM; tolerant of missing and odd fields.
import { fmtUsd, shortModel, isNum, num } from './format.js';

const text = (v) => (typeof v === 'string' ? v : '');

/**
 * Display name: title, project, short model, id prefix. `project: false` where the rows already share or show the
 * project, `model: false` where the model has its own column, `fullId` for headings and tooltips.
 */
export function sessionLabel(s, { project = true, model = true, fullId = false } = {}) {
  const id = String(s?.id ?? '');
  return text(s?.title) || (project && text(s?.project)) || (model && text(s?.model) && shortModel(s.model)) || (fullId ? id : id.slice(0, 8));
}

/** All tokens of a {in, out, cacheRead, cacheWrite} object (a `total` sent with it wins) or of a plain count. */
export function totalTokens(t) {
  if (isNum(t)) return Math.max(0, t);
  if (!t || typeof t !== 'object') return 0;
  if (isNum(t.total)) return Math.max(0, t.total);
  let sum = 0;
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) if (isNum(t[k]) && t[k] > 0) sum += t[k];
  return sum;
}

/** A session's API-equivalent cost, or null when it is unpriced (unknown, never $0). */
// basis first: the server sends apiEquivalentUsd 0 (a number) for an unpriced-only session.
export const costUsd = (s) => (s?.cost?.basis === 'unpriced' ? null : isNum(s?.cost?.apiEquivalentUsd) ? Math.max(0, s.cost.apiEquivalentUsd) : 0);

/** A cost as text; `partial` marks a lower bound, null (never $0) reads `none`. */
export const costText = (usd, partial = false, none = 'unpriced') => (isNum(usd) ? fmtUsd(usd) + (partial ? '+' : '') : none);

/**
 * The cost of a row that sums calls (a window, day, model or workflow phase), as costChip takes it; null when nothing is
 * known. `mixed`: the row spans providers, so the API-equivalent total leads and what was billed is only part of it.
 */
// billedUsd is a plain sum on the server: 0 beside a null apiEquivalentUsd means unpriced, not free. Only a row that
// counts its priced calls can say that a real $0.00 was billed.
export function rowCost(r, { mixed = false } = {}) {
  if (!r) return null;
  const partial = r.partial === true || r.unpricedCalls > 0;
  const api = isNum(r.apiEquivalentUsd) ? { basis: 'notional', apiEquivalentUsd: r.apiEquivalentUsd, partial } : null;
  const billed = r.billedUsd > 0 || (r.billedUsd === 0 && r.pricedCalls > 0) ? { basis: 'billed', billedUsd: r.billedUsd, partial } : null;
  return (mixed || !(r.billedUsd > 0) ? api ?? billed : billed) ?? (r.calls === 0 ? null : { basis: 'unpriced' });
}

/** One row's API-equivalent and billed sums, 0 when missing, and whether nothing in it was priced (unknown, never $0). */
export const apiOf = (r) => num(r?.apiEquivalentUsd) ?? 0;
export const billedOf = (r) => num(r?.billedUsd) ?? 0;
export const unpricedOf = (r) => r?.apiEquivalentUsd === null && r.calls > 0;

/** When a session's run ends: its last activity once it finished, else `now`. */
export const sessionEnd = (s, now) => (s.status === 'finished' ? s.lastActivityAt : now);
