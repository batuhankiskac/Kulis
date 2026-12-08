// views/heatmap.js - activity heat map: local days (rows) x hours of day (columns), coloured by tokens or API-equivalent cost.
// Data: GET /api/activity?days=N (src/core/stats.js activity()); all bucketing and colour logic lives in lib/heatmap.js.
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; every piece of text reaches the DOM via textContent / el().
//    Project and model names are the labels the Stats and Projects views already show (never absolute paths).
//  - Fetches on show() and on range change only (no polling); the metric and the project/model filters are applied client-side
//    to the one payload, so toggling them never refetches. Stale responses are dropped.
//  - Cells are plain divs with an aria-label; the hover tooltip is one shared element filled with textContent. Cell colour comes from
//    CSS classes (.hm-l0..hm-l5), never inline strings built from data. No animation here; heatmap.css honours prefers-reduced-motion.
//  - Cost is API-equivalent (list price of the same tokens), not money billed; the note says so.
import { el } from '../lib/charts.js';
import { fmtTokens, fmtUsd } from '../lib/format.js';
import { METRICS, RANGES, DEFAULT_DAYS, WEEKDAYS, buildHeat, level, cellLevel, hourTicks, formatValue, cellLines } from '../lib/heatmap.js';
import { roundPct } from '../lib/limits.js';

const fmt = { fmtTokens, fmtUsd };

export function createHeatmapView(root, { fetchJson }) {
  let days = DEFAULT_DAYS, metric = 'tokens', project = '', model = '', data = null, visible = false, gen = 0, loading = false, failed = false;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Activity'));
  const segOf = (items, current, pick) => {
    const seg = el('div', 'seg');
    for (const [k, l] of items) {
      const b = el('button', k === current ? 'on' : '', l); b.type = 'button';
      b.addEventListener('click', () => { pick(k); for (const x of seg.children) x.classList.toggle('on', x === b); });
      seg.append(b);
    }
    return seg;
  };
  const rangeSeg = segOf(RANGES, days, (k) => { days = k; data = null; failed = false; draw(); refetch(); }); // R43-01: no stale failure
  const metricSeg = segOf(METRICS, metric, (k) => { metric = k; draw(); });
  head.append(rangeSeg, metricSeg);
  const filters = el('div', 'hm-filters');
  const body = el('div', 'hm-body');
  const tip = el('div', 'tooltip hm-tip'); tip.hidden = true;
  root.append(head, filters, body, tip);

  async function refetch() {
    if (!visible) return;
    const my = ++gen, d = days;
    loading = true; failed = false;
    let r = null;
    try { r = await fetchJson(`/api/activity?days=${encodeURIComponent(d)}`); } catch { /* keep previous grid */ }
    if (my !== gen) return;
    loading = false;
    if (r && Array.isArray(r.rows)) { data = r; project = data.projects.includes(project) ? project : ''; model = data.models.includes(model) ? model : ''; }
    else failed = true;
    draw();
  }

  function select(label, items, current, set) {
    const wrap = el('label', 'hm-select', `${label} `);
    const s = el('select'); s.setAttribute('aria-label', label);
    const all = el('option', '', 'All'); all.value = ''; s.append(all);
    for (const n of items) { const o = el('option', '', n); o.value = n; s.append(o); }
    s.value = current;
    s.addEventListener('change', () => { set(s.value); draw(); });
    wrap.append(s);
    return wrap;
  }

  function showTip(cell, lines) {
    tip.replaceChildren(el('b', '', lines[0] ?? ''), ...lines.slice(1).map((t) => el('div', '', t)));
    tip.hidden = false;
    const rr = root.getBoundingClientRect(), cr = cell.getBoundingClientRect();
    const x = Math.min(Math.max(0, cr.left - rr.left + cr.width / 2 - 70), Math.max(0, rr.width - 200));
    tip.style.left = `${Math.round(x)}px`;
    tip.style.top = `${Math.round(cr.bottom - rr.top + 6)}px`;
  }

  function breakdown(title, rows, grid) {
    const card = el('div', 'card hm-card');
    card.append(el('div', 'section-title', title));
    if (!rows.length) { card.append(el('div', 'empty', 'Nothing in this range.')); return card; }
    const top = rows[0].value || 1;
    // Share of what this card lists: the other-axis list ignores the active filter, so grid.total (the selection)
    // is not its whole.
    const sum = rows.reduce((t, r) => t + (r.value > 0 ? r.value : 0), 0);
    const ul = el('ul', 'hm-bars');
    for (const r of rows.slice(0, 8)) {
      const li = el('li');
      const bar = el('i'); bar.style.width = `${Math.max(2, Math.round((r.value / top) * 100))}%`;
      const name = el('span', 't', r.name); name.title = r.name;
      li.append(name, el('b', '', formatValue(metric, r.value, fmt)), el('span', 'hm-pct', sum > 0 ? `${roundPct((r.value / sum) * 100)}%` : ''), bar);
      ul.append(li);
    }
    card.append(ul);
    return card;
  }

  function draw() {
    filters.replaceChildren();
    body.replaceChildren();
    tip.hidden = true;
    if (!data) { body.append(el('div', 'empty', failed ? 'Activity data is not available from this server.' : visible || loading ? 'Loading…' : '')); return; }
    filters.append(
      select('Project', data.projects, project, (v) => { project = v; }),
      select('Model', data.models, model, (v) => { model = v; }),
      el('span', 'sub', `Local time, hours of the day. Cost is API-equiv., not money billed.${data.projects.includes('other') ? ' “other” groups the smaller ones.' : ''}`),
    );
    const grid = buildHeat(data, { metric, project, model });
    if (grid.total <= 0 && !grid.active) { body.append(el('div', 'empty', 'No activity for this selection in the last ' + grid.days.length + ' days.')); return; }

    const sum = el('div', 'hm-sum');
    const pk = grid.peak;
    const busiest = grid.hourTotals.reduce((bi, v, h, a) => (v > a[bi] ? h : bi), 0);
    for (const [k, v] of [
      ['Total', metric === 'usd' && grid.total <= 0 ? 'unpriced' : formatValue(metric, grid.total, fmt)],
      ['Peak hour', pk ? `${grid.days[pk.day].label ?? ''} ${String(pk.hour).padStart(2, '0')}:00 · ${formatValue(metric, pk.value, fmt)}` : '—'],
      ['Busiest hour of day', grid.total > 0 ? `${String(busiest).padStart(2, '0')}:00` : '—'],
    ]) { const s = el('div', 'hm-stat'); s.append(el('small', '', k), el('b', '', v)); sum.append(s); }
    body.append(sum);

    const card = el('div', 'card hm-grid-card');
    const g = el('div', 'hm-grid'); g.setAttribute('role', 'grid'); g.setAttribute('aria-label', 'Activity by day and hour of day');
    g.append(el('span', 'hm-corner'));
    for (const t of hourTicks(1)) g.append(el('span', `hm-hour${t.hour % 3 === 0 ? '' : ' hm-minor'}`, t.hour % 3 === 0 ? t.label : ''));
    g.append(el('span', 'hm-corner'));
    for (const day of grid.days) {
      const lab = el('span', 'hm-day', `${day.weekday === null ? '' : WEEKDAYS[day.weekday] + ' '}${(day.label ?? '').slice(5)}`);
      g.append(lab);
      for (let h = 0; h < 24; h++) {
        const c = grid.cells[day.idx][h];
        const cell = el('span', `hm-cell hm-l${cellLevel(c, grid.max)}`);
        const lines = cellLines(grid, day.idx, h, fmt);
        cell.setAttribute('role', 'gridcell');
        cell.setAttribute('aria-label', lines.join(', '));
        cell.addEventListener('mouseenter', () => showTip(cell, lines));
        cell.addEventListener('mouseleave', () => { tip.hidden = true; });
        g.append(cell);
      }
      g.append(el('span', 'hm-day-total', c0(grid.dayTotals[day.idx]) ? formatValue(metric, grid.dayTotals[day.idx], fmt) : ''));
    }
    card.append(g);
    const legend = el('div', 'hm-legend');
    legend.append(el('span', '', 'Less'));
    for (let l = 0; l <= 5; l++) legend.append(el('span', `hm-cell hm-l${l}`));
    legend.append(el("span", "", grid.max > 0 ? `More (max ${formatValue(metric, grid.max, fmt)} per hour)` : "More"));
    card.append(legend);
    body.append(card);

    const two = el('div', 'hm-two');
    two.append(breakdown(project || model ? 'Projects (for this selection)' : 'Projects', grid.byProject, grid), breakdown(project || model ? 'Models (for this selection)' : 'Models', grid.byModel, grid));
    body.append(two);
  }
  const c0 = (v) => v > 0;

  return {
    show() { visible = true; draw(); refetch(); },
    hide() { visible = false; tip.hidden = true; },
    update() { /* no timer-driven refetch: data loads on show() and on range change only */ },
  };
}
