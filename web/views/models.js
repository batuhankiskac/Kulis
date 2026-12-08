// views/models.js - model comparison table + provider health block.
// Data: GET /api/models?window=today|7d|30d -> {window, rows[], providers[]} (shape defined by src/core/stats.js compare()/providerHealth()).
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; text only via textContent (error text comes from the
//    server already sanitised, but is still never put in innerHTML).
//  - Every optional field may be missing: absent numbers render as an em dash, never 'NaN'/'undefined'.
//  - Speeds with basis 'estimated' or 'mixed' carry an 'est.' tag: they are lower bounds derived from timestamps.
//  - cacheSavedUsd null means the model has no cache-read price: shown as a dash, never $0.
//  - The view fetches on show() and on window change only (no polling).
import { el, harnessChip, costChip } from '../lib/charts.js';
import { fmtTokens, fmtUsd, fmtPct, fmtTps, fmtMs, fmtAgo, shortModel } from '../lib/format.js';

const REFETCH_MS = 10_000;
const WINDOWS = [['today', 'Today'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']];
const DASH = '—';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const tokTotal = (t) => (t && typeof t === 'object' ? ['in', 'out', 'cacheRead', 'cacheWrite'].reduce((a, k) => a + (num(t[k]) ?? 0), 0) : num(t));

/** Cost chip kind from a comparison row: billed money wins, then notional API-equivalent, else unpriced (never $0). */
export function rowCost(r) {
  const partial = r.partial === true;
  if (num(r.billedUsd) > 0) return { basis: 'billed', billedUsd: r.billedUsd, partial };
  if (num(r.apiEquivalentUsd) !== null) return { basis: 'notional', apiEquivalentUsd: r.apiEquivalentUsd, partial };
  return { basis: 'unpriced' };
}

/** Speed cell: 'p50 / p90' with an est. tag for estimated and mixed bases. */
function speedCell(r) {
  const td = el('td', 'num');
  const p50 = num(r.tpsP50);
  if (p50 === null) { td.textContent = DASH; return td; }
  const est = r.speedBasis === 'estimated' || r.speedBasis === 'mixed';
  td.textContent = `${fmtTps(p50).replace(' tok/s', '')} / ${num(r.tpsP90) === null ? DASH : fmtTps(r.tpsP90).replace(' tok/s', '')}`;
  if (est) {
    const t = el('span', 'tag-est', 'est.'); t.title = r.speedBasis === 'mixed' ? 'Some calls are measured, some estimated from timestamps (lower bound).' : 'Estimated from timestamps (lower bound): this harness does not record call durations.';
    td.append(' ', t);
  }
  return td;
}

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

/** Provider health table. Shared with views/health.js. providers: [{provider, calls, errors, errorRate, lastErrorAt, byStatus, byKind, lastErrorText}]. statuses: optional /api/provider-status payload. */
export function providerTable(providers, now = Date.now(), statuses = null) {
  const list = Array.isArray(providers) ? providers : [];
  if (!list.length) return el('div', 'empty', 'No provider calls in this window.');
  const t = el('table', 'tbl');
  const hr = el('tr'); for (const h of ['Provider', 'Calls', 'Error rate', 'Last error', 'Status codes', 'Last error text']) hr.append(el('th', '', h));
  const th = el('thead'); th.append(hr); t.append(th);
  const tb = el('tbody');
  for (const p of list) {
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
    tb.append(tr);
  }
  t.append(tb);
  return t;
}

export function createModelsView(root, { fetchJson, fetchStatus = null }) {
  let win = '7d', data = null, failed = false, status = null, lastFetch = 0, inflight = false, visible = false, gen = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Models'));
  const seg = el('div', 'seg');
  for (const [k, l] of WINDOWS) {
    const b = el('button', k === win ? 'on' : '', l); b.type = 'button';
    b.addEventListener('click', () => { win = k; for (const x of seg.children) x.classList.toggle('on', x === b); data = null; failed = false; draw(); refetch(true); });
    seg.append(b);
  }
  head.append(seg, el('span', 'sub', 'Speed is decode tok/s per call (p50 / p90). Cost is API-equiv. unless billed. Est. = derived from timestamps.'));
  const body = el('div');
  root.append(head, body);

  async function refetch(force) {
    const now = Date.now();
    if (!visible || inflight || (!force && now - lastFetch < REFETCH_MS)) return;
    inflight = true; lastFetch = now;
    const my = ++gen, w = win;
    let d = null;
    try { d = await fetchJson(`/api/models?window=${encodeURIComponent(w)}`); } catch { /* keep the previous table */ }
    // Best-effort and independent: the endpoint may be absent (older server) or have nothing cached yet.
    // It never holds the table back: a stalled status request would otherwise leave "Loading…" up for good.
    if (fetchStatus) {
      Promise.resolve().then(fetchStatus).then((st) => { if (st && typeof st === 'object') { status = st; if (data) draw(); } }, () => { /* no chip */ });
    }
    inflight = false;
    if (my === gen && w === win && d && Array.isArray(d.rows)) { data = d; failed = false; draw(); }
    else if (w !== win) refetch(true);
    // A failed load after a switch (data was cleared) must not leave "Loading…" up for good.
    else if (my === gen && !data) { failed = true; draw(); }
  }

  function draw() {
    body.replaceChildren();
    if (!data) { body.append(el('div', 'empty', !visible ? '' : failed ? 'Could not load. Choose it again to retry.' : 'Loading…')); return; }
    const now = Date.now();
    const rows = [...data.rows].sort((a, b) => (num(b.calls) ?? 0) - (num(a.calls) ?? 0));
    const card = el('div', 'card');
    if (!rows.length) card.append(el('div', 'empty', 'No model calls in this window.'));
    else {
      const t = el('table', 'tbl');
      const hr = el('tr');
      for (const [h, tip] of [['Model', ''], ['Calls', ''], ['tok/s p50 / p90', 'Decode tokens per second per call'], ['TTFT p50', 'Median time to first token'], ['Errors', 'Failed calls / calls'], ['Cache hit', 'cacheRead / (input + cacheRead + cacheWrite)'], ['Tokens', ''], ['Cost', ''], ['Cache savings', 'Notional: cache reads priced as fresh input minus the cache-read price']]) {
        const th = el('th', '', h); if (tip) th.title = tip; hr.append(th);
      }
      const th = el('thead'); th.append(hr); t.append(th);
      const tb = el('tbody');
      for (const r of rows) {
        const tr = el('tr');
        const name = el('td'); const w = el('div', 'name');
        const hs = Array.isArray(r.harnesses) ? r.harnesses : r.harness ? [r.harness] : [];
        for (const h of hs) w.append(harnessChip(h));
        const label = el('span', 't', shortModel(r.model)); label.title = [r.provider, r.model].filter(Boolean).join(' / ');
        w.append(label, el('span', 'sub', String(r.provider ?? '')));
        name.append(w);
        const err = num(r.errorRate);
        tr.append(name, el('td', 'num', String(num(r.calls) ?? DASH)), speedCell(r), el('td', 'num', fmtMs(r.ttftP50)),
          el('td', `num${err > 0.1 ? ' lv-hot' : err > 0 ? ' lv-warn' : ''}`, num(r.errors) ? `${fmtPct(err)} (${r.errors})` : '0%'),
          el('td', 'num', fmtPct(r.cacheRatio)), el('td', 'num', fmtTokens(tokTotal(r.tokens))));
        const cost = el('td'); cost.append(costChip(rowCost(r)));
        const sav = el('td', 'num', num(r.cacheSavedUsd) === null ? DASH : fmtUsd(r.cacheSavedUsd));
        if (num(r.cacheSavedUsd) !== null) sav.title = 'API-equiv.: notional saving, not necessarily real money.';
        tr.append(cost, sav);
        tb.append(tr);
      }
      t.append(tb); card.append(t);
    }
    body.append(card);
    body.append(el('div', 'section-title', 'Provider health'));
    const pc = el('div', 'card'); pc.append(providerTable(data.providers, now, status));
    const inc = incidentList(status, now); if (inc) pc.append(inc);
    body.append(pc);
  }

  return {
    show() { visible = true; draw(); refetch(true); },
    hide() { visible = false; },
    update() { /* no timer-driven refetch: data loads on show() and on window change only */ },
  };
}
