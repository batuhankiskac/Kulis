// views/models.js - model comparison table + provider health block (views/provider-health.js).
// Data: GET /api/models?window=today|7d|30d -> {window, rows[], providers[]} (shape defined by go/internal/stats).
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; text only via textContent.
//  - Every optional field may be missing: absent numbers render as an em dash, never 'NaN'/'undefined'.
//  - Speeds with basis 'estimated' or 'mixed' carry an 'est.' tag: they are lower bounds derived from timestamps.
//  - cacheSavedUsd null means the model has no cache-read price: shown as a dash, never $0.
//  - The view fetches on show() and on window change only (no polling).
import { totalTokens, rowCost } from '../lib/session.js';
import { harnessChip, costChip } from '../lib/charts.js';
import { fmtTokens, fmtUsd, fmtPct, fmtTps, fmtMs, shortModel, DASH, num } from '../lib/format.js';
import { el, table, segmented } from '../lib/dom.js';
import { pollView } from '../lib/view.js';
import { providerCard } from './provider-health.js';

const WINDOWS = [['today', 'Today'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']];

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

export function createModelsView(root, { fetchJson }) {
  let win = '7d', status = null;
  const view = pollView(root, {
    path: () => `/api/models?window=${encodeURIComponent(win)}`, fetchJson,
    title: 'Models',
    controls: [segmented(WINDOWS, win, (k) => { win = k; view.reload(); refreshStatus(); })],
    sub: 'Speed is decode tok/s per call (p50 / p90). Cost is API-equiv. unless billed. Est. = derived from timestamps.',
    errorText: 'Could not load. Choose it again to retry.',
    accept: (d) => (Array.isArray(d?.rows) ? d : null),
    render,
  });

  // Best-effort and apart from the table: a stalled status request must not leave "Loading…" up for good.
  async function refreshStatus() {
    let st = null;
    try { st = await fetchJson('/api/provider-status'); } catch { /* no chip */ }
    if (st && typeof st === 'object') { status = st; if (view.data) view.redraw(); }
  }

  function render(body, data) {
    const rows = [...data.rows].sort((a, b) => (num(b.calls) ?? 0) - (num(a.calls) ?? 0));
    const card = el('div', 'card');
    if (!rows.length) card.append(el('div', 'empty', 'No model calls in this window.'));
    else {
      const trs = rows.map((r) => {
        const tr = el('tr');
        const name = el('td'); const w = el('div', 'name');
        const hs = Array.isArray(r.harnesses) ? r.harnesses : [];
        for (const h of hs) w.append(harnessChip(h));
        const label = el('span', 't', shortModel(r.model)); label.title = [r.provider, r.model].filter(Boolean).join(' / ');
        w.append(label, el('span', 'sub', String(r.provider ?? '')));
        name.append(w);
        const err = num(r.errorRate);
        tr.append(name, el('td', 'num', String(num(r.calls) ?? DASH)), speedCell(r), el('td', 'num', fmtMs(r.ttftP50)),
          el('td', `num${err > 0.1 ? ' lv-hot' : err > 0 ? ' lv-warn' : ''}`, num(r.errors) ? `${fmtPct(err)} (${r.errors})` : '0%'),
          el('td', 'num', fmtPct(r.cacheRatio)), el('td', 'num', fmtTokens(totalTokens(r.tokens))));
        const cost = el('td'); cost.append(costChip(rowCost(r)));
        const sav = el('td', 'num', num(r.cacheSavedUsd) === null ? DASH : fmtUsd(r.cacheSavedUsd));
        if (num(r.cacheSavedUsd) !== null) sav.title = 'API-equiv.: notional saving, not necessarily real money.';
        tr.append(cost, sav);
        return tr;
      });
      card.append(table('tbl', [['Model', ''], ['Calls', ''], ['tok/s p50 / p90', 'Decode tokens per second per call'], ['TTFT p50', 'Median time to first token'], ['Errors', 'Failed calls / calls'], ['Cache hit', 'cacheRead / (input + cacheRead + cacheWrite)'], ['Tokens', ''], ['Cost', ''], ['Cache savings', 'Notional: cache reads priced as fresh input minus the cache-read price']], trs));
    }
    body.append(card);
    body.append(el('div', 'section-title', 'Provider health'), providerCard(data.providers, Date.now(), status));
  }

  return { show() { view.show(); refreshStatus(); }, hide: view.hide };
}
