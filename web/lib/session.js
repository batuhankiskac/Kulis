// lib/session.js - what every part of the UI says about one session: its name, token total and cost.
// Invariants: no DOM; tolerant of missing and odd fields.
import { fmtUsd, shortModel, isNum } from './format.js';

const text = (v) => (typeof v === 'string' ? v : '');

/**
 * Display name: title, project, short model, id prefix. `project: false` where the rows already share or show the
 * project, `model: false` where the model has its own column, `fullId` for headings and tooltips.
 */
export function sessionLabel(s, { project = true, model = true, fullId = false } = {}) {
  const id = String(s?.id ?? '');
  return text(s?.title) || (project && text(s?.project)) || (model && text(s?.model) && shortModel(s.model)) || (fullId ? id : id.slice(0, 8));
}

/** All tokens of a {in, out, cacheRead, cacheWrite} object; a `total` sent with it wins. */
export function totalTokens(t) {
  if (!t || typeof t !== 'object') return 0;
  if (isNum(t.total)) return Math.max(0, t.total);
  let sum = 0;
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) if (isNum(t[k]) && t[k] > 0) sum += t[k];
  return sum;
}

/** A session's API-equivalent cost, or null when it is unpriced (unknown, never $0). */
// basis first: the server sends apiEquivalentUsd 0 (a number) for an unpriced-only session.
export const costUsd = (s) => (s?.cost?.basis === 'unpriced' ? null : isNum(s?.cost?.apiEquivalentUsd) ? Math.max(0, s.cost.apiEquivalentUsd) : 0);

/** A cost as text; `partial` marks a lower bound, null is unpriced. */
export const costText = (usd, partial = false) => (isNum(usd) ? fmtUsd(usd) + (partial ? '+' : '') : 'unpriced');
