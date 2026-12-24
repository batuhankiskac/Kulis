// views/film.js - session film card: merged calls/events charted as context fill and cumulative API-equivalent cost.
// Invariants: read-only; text reaches the DOM only through el()/textContent; SVG through charts.svg().
import { svg } from '../lib/charts.js';
import { fmtTokens, fmtUsd, shortModel } from '../lib/format.js';
import { buildFilm } from '../lib/film.js';
import { el } from '../lib/dom.js';

const W = 400, H = 90, PADL = 8, PADR = 8, PADT = 6, PADB = 6;
const xAt = (i, n) => (n <= 1 ? W / 2 : PADL + (i / (n - 1)) * (W - PADL - PADR));
const yAt = (v, max) => {
  const ratio = max > 0 ? Math.max(0, Math.min(1, v / max)) : 0;
  return PADB + (1 - ratio) * (H - PADT - PADB);
};

function linePath(frames, pick, max) {
  let d = '', pen = false;
  const n = frames.length;
  for (let i = 0; i < n; i++) {
    const v = pick(frames[i]);
    if (typeof v !== 'number' || !Number.isFinite(v)) { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${xAt(i, n).toFixed(1)} ${yAt(v, max).toFixed(1)} `;
    pen = true;
  }
  return d.trim();
}

const list = (v) => (typeof v === 'string' && v ? v : '—');

/** Film card for the session drawer, or null when the detail has no usable timeline/usage frames. */
export function filmCard(detail, now = Date.now()) {
  void now;
  const film = buildFilm(detail);
  if (!film) return null;
  const frames = film.frames;
  const n = frames.length;
  const maxCtx = film.peakContext ?? 0;
  const maxCost = film.totalUsd ?? 0;

  const card = el('div', 'card film-card');
  card.append(el('h3', '', 'Session film'));

  const summary = el('div', 'film-summary');
  const stat = (value, label) => {
    const s = el('span', 'film-stat');
    s.append(el('b', 'num', value), el('span', '', label));
    return s;
  };
  summary.append(
    stat(String(film.callCount), film.callCount === 1 ? 'call' : 'calls'),
    stat(String(film.eventCount), film.eventCount === 1 ? 'event' : 'events'),
    stat(film.peakContext === null ? '—' : fmtTokens(film.peakContext), 'peak context'),
    stat(film.totalUsd === null ? 'unpriced' : fmtUsd(film.totalUsd), 'API-equiv.'),
  );
  card.append(summary);
  if (film.unpricedCalls > 0) {
    card.append(el('div', 'note film-unpriced', `${film.unpricedCalls} unpriced call${film.unpricedCalls === 1 ? '' : 's'}: cost is unknown, not zero.`));
  }

  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'film-chart', role: 'img', 'aria-label': 'Session film: context and API-equivalent cost' });
  chart.append(svg('line', { x1: PADL, x2: W - PADR, y1: H - PADB, y2: H - PADB, class: 'film-grid' }));
  const ctxPath = linePath(frames, (f) => f.contextTokens, maxCtx);
  if (ctxPath) chart.append(svg('path', { d: ctxPath, class: 'film-ctx-line' }));
  const costPath = linePath(frames, (f) => f.cumUsd, maxCost);
  if (costPath) chart.append(svg('path', { d: costPath, class: 'film-cost-line' }));
  const marker = svg('circle', { cx: W / 2, cy: H - PADB, r: 3, class: 'film-marker' });
  chart.append(marker);
  card.append(chart);

  const legend = el('div', 'film-key');
  for (const [cls, label] of [['k-ctx', 'context'], ['k-cost', 'API-equiv. cost']]) {
    const sp = el('span'); sp.append(el('i', cls), el('span', '', label)); legend.append(sp);
  }
  card.append(legend);

  const range = el('input', 'film-range');
  range.type = 'range'; range.min = '0'; range.max = String(n - 1); range.value = String(n - 1);
  range.setAttribute('type', 'range'); range.setAttribute('min', '0'); range.setAttribute('max', String(n - 1)); range.setAttribute('value', String(n - 1));
  range.setAttribute('aria-label', 'Session film frame');
  card.append(range);

  const detailBox = el('div', 'film-detail');
  card.append(detailBox);

  function showFrame(index) {
    const i = Math.max(0, Math.min(n - 1, Math.round(Number(index) || 0)));
    const f = frames[i];
    const when = new Date(f.ts).toLocaleTimeString('en-GB');
    const head = el('div', 'film-frame-head');
    head.append(el('b', '', when), el('span', '', f.kind === 'call' ? 'call' : list(f.type)));
    if (f.kind === 'call') {
      const label = [f.provider, f.model ? shortModel(f.model) : ''].filter(Boolean).join(' / ');
      if (label) head.append(el('span', '', label));
    }
    if (f.kind === 'call') {
      const tokens = el('div', 'film-frame-text', `in ${fmtTokens(f.in)} · out ${fmtTokens(f.out)} · cache read ${fmtTokens(f.cacheRead)} · cache write ${fmtTokens(f.cacheWrite)}`);
      const cost = f.unpriced ? 'unpriced' : fmtUsd(f.apiUsd);
      const meta = el('div', 'film-frame-meta', `call ${cost} · context ${f.contextTokens === null ? '—' : fmtTokens(f.contextTokens)} · cumulative ${f.cumUsd === null ? 'unpriced' : fmtUsd(f.cumUsd)}`);
      detailBox.replaceChildren(head, tokens, meta);
    } else {
      detailBox.replaceChildren(head, el('div', 'film-frame-text', f.text || '(no text)'));
    }
    marker.setAttribute('cx', xAt(i, n).toFixed(1));
    marker.setAttribute('cy', (typeof f.contextTokens === 'number' && Number.isFinite(f.contextTokens) ? yAt(f.contextTokens, maxCtx) : H - PADB).toFixed(1));
  }

  range.addEventListener('input', () => showFrame(range.value));
  showFrame(n - 1);
  return card;
}
