// views/provider-health.js - errors per provider and what the provider's status page says; part of Models and Health.
// Invariants: render only; text via textContent (error text comes from the server already sanitised, but is still never
// put in innerHTML); absent numbers render as an em dash.
import { fmtPct, fmtAgo, DASH, num } from '../lib/format.js';
import { el, table } from '../lib/dom.js';

const STATUS_LEVEL = { none: 'ok', minor: 'warn', major: 'bad', critical: 'bad' };
const clipText = (v, n) => { const t = String(v ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * Public status-page chip for one provider ({indicator, description, incidents, fetchedAt} from GET /api/provider-status),
 * or null when there is nothing for it. The status page is only asked when the provider shows an error spike, so a
 * missing entry means "not checked", never "all good". Text via textContent only; clipped again here.
 */
export function statusChip(st, now = Date.now()) {
  if (!st || typeof st !== 'object') return null;
  const level = STATUS_LEVEL[st.indicator] ?? 'unknown';
  const label = st.indicator === 'none' ? 'status page: operational' : `status page: ${clipText(st.description || st.indicator || 'unknown', 60)}`;
  const c = el('span', `status-chip st-${level}`, label);
  const n = Array.isArray(st.incidents) ? st.incidents.length : 0;
  c.title = `${n} open incident${n === 1 ? '' : 's'}${num(st.fetchedAt) ? ` · checked ${fmtAgo(st.fetchedAt, now)}` : ''}. Source: the provider's public status page.`;
  return c;
}

/** Open incidents of every provider status, as a small list under the error table; null when none. */
export function incidentList(statuses, now = Date.now()) {
  const items = [];
  for (const [prov, st] of Object.entries(statuses && typeof statuses === 'object' ? statuses : {})) {
    for (const i of Array.isArray(st?.incidents) ? st.incidents : []) items.push({ prov, ...i });
  }
  if (!items.length) return null;
  const ul = el('ul', 'incidents');
  for (const i of items.slice(0, 8)) {
    const li = el('li');
    li.append(el('b', '', clipText(i.prov, 20)), el('span', `st-${STATUS_LEVEL[i.impact] ?? 'warn'}`, ` ${clipText(i.name, 120)}`), el('small', '', ` · ${clipText(i.status, 24)}${num(i.updatedAt) ? ` · ${fmtAgo(i.updatedAt, now)}` : ''}`));
    ul.append(li);
  }
  return ul;
}

/** Provider health table. providers: [{provider, calls, errors, errorRate, lastErrorAt, byStatus, byKind, lastErrorText}]. statuses: optional /api/provider-status payload. */
export function providerTable(providers, now = Date.now(), statuses = null) {
  const list = Array.isArray(providers) ? providers : [];
  if (!list.length) return el('div', 'empty', 'No provider calls in this window.');
  const trs = list.map((p) => {
    const tr = el('tr');
    const rate = num(p.errorRate);
    const rateTd = el('td', `num${rate > 0.1 ? ' lv-hot' : rate > 0 ? ' lv-warn' : ''}`, `${fmtPct(rate)}${num(p.errors) !== null ? ` (${p.errors})` : ''}`);
    const codes = Object.entries(p.byStatus ?? {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(' ');
    const kinds = Object.entries(p.byKind ?? {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(' ');
    const codeTd = el('td', 'mono', codes || DASH); if (kinds) codeTd.title = kinds;
    const provTd = el('td', '', String(p.provider ?? '?'));
    const chip = statusChip(statuses?.[p.provider], now);
    if (chip) provTd.append(' ', chip);
    tr.append(provTd, el('td', 'num', String(num(p.calls) ?? DASH)), rateTd,
      el('td', '', num(p.lastErrorAt) ? fmtAgo(p.lastErrorAt, now) : DASH), codeTd, el('td', 'err-text', p.lastErrorText ? String(p.lastErrorText) : DASH));
    return tr;
  });
  return table('tbl', ['Provider', 'Calls', 'Error rate', 'Last error', 'Status codes', 'Last error text'], trs);
}

/** The card both views show: the table and, under it, the open incidents. */
export function providerCard(providers, now = Date.now(), statuses = null) {
  const card = el('div', 'card');
  card.append(providerTable(providers, now, statuses));
  const inc = incidentList(statuses, now);
  if (inc) card.append(inc);
  return card;
}
