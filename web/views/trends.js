// views/trends.js - usage trends: 7d/30d comparisons, daily series chart and model movers.
// Data: GET /api/trends -> {generatedAt, series:[{day, tokens, apiEquivalentUsd, calls, errorRate,
//   cacheHit, speedTps}], comparisons:{d7:{current,previous,deltas:{tokensPct,apiPct,callsPct,
//   errorRatePts,cacheHitPts,speedPct}}, d30:{...}}, models:[{model, tokens, previousTokens,
//   tokenSharePct, shareDeltaPts, apiEquivalentUsd}]}.
// Metrics = {tokens, apiEquivalentUsd, calls, errors, errorRate, cacheHit, speedTps}.
// Invariants:
//  - Read-only; same-origin fetch; text and SVG labels via textContent / createElementNS only.
//  - Polls only while visible (10 s) with a generation guard; hide() clears the timer and stale responses drop.
//  - The metric toggle is local state: it redraws the inline SVG from the last payload, no refetch.
//  - Null metrics are em dashes; never NaN, never $0 for unknown cost.
import { el, svg } from '../lib/charts.js';
import { fmtUsd, fmtTokens, fmtPct, fmtTps, clip } from '../lib/format.js';

const POLL_MS = 10000;
const DASH = '\u2014';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
const count = (v) => { const n = num(v); return n === null ? DASH : String(Math.max(0, Math.trunc(n))); };

const METRICS = [
  { id: 'tokens', label: 'Tokens', pick: (p) => num(p.tokens), fmt: (v) => fmtTokens(v) },
  { id: 'cost', label: 'Cost', pick: (p) => num(p.apiEquivalentUsd), fmt: (v) => fmtUsd(v) },
  { id: 'cache', label: 'Cache hit', pick: (p) => num(p.cacheHit), fmt: (v) => fmtPct(v) },
  { id: 'speed', label: 'Speed', pick: (p) => num(p.speedTps), fmt: (v) => fmtTps(v) },
];

function signedPct(v) {
  const n = num(v);
  if (n === null) return DASH;
  if (n === 0) return '0%';
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
}

function signedPts(v) {
  const n = num(v);
  if (n === null) return DASH;
  if (n === 0) return '0 pts';
  return `${n > 0 ? '+' : ''}${n.toFixed(1)} pts`;
}

function pct100(v) {
  const n = num(v);
  return n === null ? DASH : `${n.toFixed(1)}%`;
}

function comparisonCard(title, comp) {
  const card = el('div', 'card trend-comp');
  card.append(el('h3', '', title));
  const c = comp && typeof comp === 'object' ? comp : {};
  const cur = c.current && typeof c.current === 'object' ? c.current : {};
  const prev = c.previous && typeof c.previous === 'object' ? c.previous : {};
  const deltas = c.deltas && typeof c.deltas === 'object' ? c.deltas : {};
  const rows = [
    ['Tokens', fmtTokens(cur.tokens), fmtTokens(prev.tokens), signedPct(deltas.tokensPct)],
    ['API-equiv. USD', fmtUsd(cur.apiEquivalentUsd), fmtUsd(prev.apiEquivalentUsd), signedPct(deltas.apiPct)],
    ['Calls', count(cur.calls), count(prev.calls), signedPct(deltas.callsPct)],
    ['Error rate', fmtPct(cur.errorRate), fmtPct(prev.errorRate), signedPts(deltas.errorRatePts)],
    ['Cache hit', fmtPct(cur.cacheHit), fmtPct(prev.cacheHit), signedPts(deltas.cacheHitPts)],
    ['Speed', fmtTps(cur.speedTps), fmtTps(prev.speedTps), signedPct(deltas.speedPct)],
  ];
  const list = el('div', 'trend-metrics');
  for (const [label, nowV, prevV, delta] of rows) {
    const row = el('div', 'trend-metric-row');
    row.append(
      el('span', 'trend-metric-label', label),
      el('span', 'trend-metric-now mono', nowV),
      el('span', 'trend-metric-prev sub', `prev ${prevV}`),
      el('span', 'trend-metric-delta mono', delta),
    );
    list.append(row);
  }
  card.append(list);
  return card;
}

function svgText(x, y, text, anchor = 'middle') {
  const t = svg('text', { x: String(x), y: String(y), 'text-anchor': anchor });
  t.textContent = text;
  return t;
}

function chartSvg(series, config) {
  const points = series.map((p) => ({ day: str(p.day), v: config.pick(p) }));
  const finite = points.filter((p) => p.v !== null);
  if (!finite.length) {
    const box = el('div', 'empty', `No ${config.label.toLowerCase()} samples yet.`);
    return box;
  }
  const W = 560, H = 160, padL = 52, padR = 12, padT = 14, padB = 24;
  const max = Math.max(...finite.map((p) => p.v), 0);
  const top = max > 0 ? max : 1;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const root = svg('svg', {
    viewBox: `0 0 ${W} ${H}`, class: 'trend-chart', role: 'img',
    'aria-label': `Daily ${config.label.toLowerCase()} trend`,
  });
  root.append(svg('line', { x1: padL, y1: H - padB, x2: W - padR, y2: H - padB, stroke: '#ffffff22', 'stroke-width': 1 }));
  root.append(svgText(padL - 8, padT + 4, config.fmt(top), 'end'));
  root.append(svgText(padL - 8, H - padB, config.fmt(0), 'end'));

  const n = points.length;
  const xAt = (i) => (n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
  const yAt = (v) => padT + (1 - Math.max(0, v) / top) * plotH;

  let path = '';
  let pen = false;
  points.forEach((p, i) => {
    if (p.v === null) { pen = false; return; }
    const x = xAt(i).toFixed(1), y = yAt(p.v).toFixed(1);
    path += `${pen ? 'L' : 'M'}${x} ${y} `;
    pen = true;
    const dot = svg('circle', { cx: x, cy: y, r: 2, fill: '#f08a5d', class: 'trend-point' });
    const title = svg('title');
    title.textContent = `${p.day}: ${config.fmt(p.v)}`;
    dot.append(title);
    root.append(dot);
  });
  if (path) root.append(svg('path', { d: path.trim(), fill: 'none', stroke: '#f08a5d', 'stroke-width': 1.8, 'stroke-linejoin': 'round', class: 'trend-line' }));

  if (n) {
    root.append(svgText(padL, H - 6, clip(str(points[0].day), 10), 'start'));
    if (n > 1) root.append(svgText(W - padR, H - 6, clip(str(points[n - 1].day), 10), 'end'));
  }
  return root;
}

function modelsTable(models) {
  const card = el('div', 'card an-table-card trend-models');
  card.append(el('h3', '', 'Model movers (last 7 days)'));
  if (!models.length) {
    card.append(el('div', 'empty', 'No model movement data yet.'));
    return card;
  }
  const t = el('table', 'tbl trend-model-tbl');
  const hr = el('tr');
  for (const h of ['Model', 'Tokens', 'Prev tokens', 'Share', 'Share delta', 'API-equiv. USD']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const row of models.slice(0, 10)) {
    const tr = el('tr');
    const model = str(row.model);
    const mSpan = el('span', 'mono trend-model', model ? clip(model, 80) : DASH);
    if (model) mSpan.title = model;
    const td = el('td'); td.append(mSpan);
    tr.append(
      td,
      el('td', 'num', fmtTokens(row.tokens)),
      el('td', 'num', fmtTokens(row.previousTokens)),
      el('td', 'num', pct100(row.tokenSharePct)),
      el('td', 'num', signedPts(row.shareDeltaPts)),
      el('td', 'num', fmtUsd(row.apiEquivalentUsd)),
    );
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

export function createTrendsView(root, { fetchJson } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;
  let metric = 'tokens';
  const metricButtons = [];

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Trends'));
  head.append(el('span', 'sub', 'Daily usage trend, 7d/30d comparisons and model movers. Read-only.'));
  const seg = el('div', 'seg trend-seg');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'Chart metric');
  for (const m of METRICS) {
    const btn = el('button', null, m.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      if (metric === m.id) return;
      metric = m.id;
      syncSeg();
      draw();
    });
    metricButtons.push([m.id, btn]);
    seg.append(btn);
  }
  head.append(seg);
  const body = el('div', 'an-body trends-body');
  root.append(head, body);

  function syncSeg() {
    for (const [id, btn] of metricButtons) {
      btn.className = id === metric ? 'on' : '';
      btn.setAttribute('aria-pressed', String(id === metric));
    }
  }
  syncSeg();

  function schedule() {
    clearTimeout(timer); timer = 0;
    if (!visible) return;
    timer = setTimeout(() => { timer = 0; refetch(); }, POLL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function refetch() {
    if (!visible) return;
    const my = ++gen;
    let d = null;
    try { d = await fetchJson('/api/trends'); } catch { d = null; }
    if (my !== gen || !visible) return;
    const ok = d && typeof d === 'object' && !Array.isArray(d)
      && (Array.isArray(d.series) || (d.comparisons && typeof d.comparisons === 'object'));
    if (ok) { data = d; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', failed ? 'Could not load trends.' : loading ? 'Loading\u2026' : ''));
      body.append(card);
      return;
    }
    const series = (Array.isArray(data.series) ? data.series : []).filter((p) => p && typeof p === 'object');
    const comps = data.comparisons && typeof data.comparisons === 'object' ? data.comparisons : {};
    const models = (Array.isArray(data.models) ? data.models : []).filter((m) => m && typeof m === 'object');
    const config = METRICS.find((m) => m.id === metric) ?? METRICS[0];

    const hasComp = (comps.d7 && typeof comps.d7 === 'object') || (comps.d30 && typeof comps.d30 === 'object');
    if (!series.length && !hasComp && !models.length) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', 'No trend data yet.'));
      body.append(card);
      return;
    }

    const compGrid = el('div', 'grid g2 trends-comps');
    compGrid.append(comparisonCard('Last 7 days', comps.d7), comparisonCard('Last 30 days', comps.d30));
    body.append(compGrid);

    const chartCard = el('div', 'card trend-chart-card');
    chartCard.append(el('h3', '', `Daily ${config.label.toLowerCase()}`));
    chartCard.append(chartSvg(series, config));
    body.append(chartCard);

    body.append(modelsTable(models));
  }

  return {
    show() {
      visible = true;
      root.hidden = false;
      if (!data) { loading = true; failed = false; }
      draw();
      refetch();
    },
    hide() {
      visible = false;
      root.hidden = true;
      gen++;
      clearTimeout(timer); timer = 0;
    },
    update() { /* polled while visible; no extra refetch needed */ },
  };
}
