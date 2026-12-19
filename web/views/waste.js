// views/waste.js - waste report: failed, retried and stuck calls by window and entity.
// Data: GET /api/waste -> {generatedAt, windows:{today,d7,d30}, rows:{byHarness,byModel,byProject},
//   stuck:{active, reasons:{repeat,error,burn}, sessions:[{id,reason,since,cost}]}}.
// Window = {failedCalls, failedTokens, failedApiUsd, failedBilledUsd, failedPartial, retryCalls,
//   retryTokens, retryApiUsd, stuckCalls, stuckTokens, stuckApiUsd,
//   categories:[{kind,calls,tokens,apiUsd}]}.
// Row = {name, failedCalls, failedTokens, failedApiUsd, failedPartial, retryCalls, retryApiUsd,
//   stuckCalls, stuckApiUsd, totalCalls}.
// Invariants:
//  - Read-only; same-origin fetch via injected fetchJson; all text via textContent/el().
//  - Polls only while visible (10 s) with a generation guard; hide() clears the timer, stale responses drop.
//  - The window segmented control is local state: switching rerenders from the last payload, no fetch.
//  - Unknown costs are em dashes, never $0; categories may overlap (the copy says so).
import { el } from '../lib/charts.js';
import { fmtUsd, fmtTokens, fmtAgo, clip } from '../lib/format.js';

const POLL_MS = 10000;
const DASH = '\u2014';
const WINDOWS = [['today', 'Today'], ['d7', '7d'], ['d30', '30d']];
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
const count = (v) => { const n = num(v); return n === null ? DASH : String(Math.max(0, Math.trunc(n))); };
const usd = (v, partial) => {
  const n = num(v);
  return n === null ? DASH : `${fmtUsd(n)}${partial === true ? '+' : ''}`;
};

function kpiCard(label, value, sub) {
  const card = el('div', 'card an-stat waste-kpi');
  card.append(el('small', 'an-stat-label', label), el('b', 'an-stat-val mono', value));
  if (sub) card.append(el('span', 'sub', sub));
  return card;
}

function categoriesCard(categories) {
  const card = el('div', 'card waste-categories');
  card.append(el('h3', '', 'Categories'));
  card.append(el('span', 'sub waste-note', 'Categories may overlap: one call can count in several rows.'));
  const rows = categories.filter((c) => c && typeof c === 'object');
  if (!rows.length) {
    card.append(el('div', 'empty', 'No categories recorded.'));
    return card;
  }
  const t = el('table', 'tbl waste-cat-tbl');
  const hr = el('tr');
  for (const h of ['Category', 'Calls', 'Tokens', 'API-equiv. USD']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const row of rows.slice(0, 50)) {
    const tr = el('tr');
    const kind = str(row.kind);
    const kSpan = el('span', 'mono waste-kind', kind ? clip(kind, 40) : DASH);
    if (kind) kSpan.title = kind;
    const td = el('td'); td.append(kSpan);
    tr.append(
      td,
      el('td', 'num', count(row.calls)),
      el('td', 'num', fmtTokens(row.tokens)),
      el('td', 'num', usd(row.apiUsd, false)),
    );
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

function entityTable(title, rows) {
  const card = el('div', 'card an-table-card waste-table-card');
  card.append(el('h3', '', title));
  const items = rows.filter((r) => r && typeof r === 'object');
  if (!items.length) {
    card.append(el('div', 'empty', 'No data for this window yet.'));
    return card;
  }
  const t = el('table', 'tbl waste-tbl');
  const hr = el('tr');
  for (const h of ['Name', 'Failed', 'Failed tokens', 'Failed USD', 'Retries', 'Retry USD', 'Stuck', 'Stuck USD', 'Total']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const row of items.slice(0, 50)) {
    const tr = el('tr');
    const name = str(row.name);
    const nSpan = el('span', 'mono waste-name', name ? clip(name, 60) : DASH);
    if (name) nSpan.title = name;
    const td = el('td'); td.append(nSpan);
    tr.append(
      td,
      el('td', 'num', count(row.failedCalls)),
      el('td', 'num', fmtTokens(row.failedTokens)),
      el('td', 'num', usd(row.failedApiUsd, row.failedPartial)),
      el('td', 'num', count(row.retryCalls)),
      el('td', 'num', usd(row.retryApiUsd, false)),
      el('td', 'num', count(row.stuckCalls)),
      el('td', 'num', usd(row.stuckApiUsd, false)),
      el('td', 'num', count(row.totalCalls)),
    );
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

function stuckCard(stuck, now) {
  const card = el('div', 'card waste-stuck');
  card.append(el('h3', '', 'Stuck sessions'));
  const obj = stuck && typeof stuck === 'object' ? stuck : {};
  const sessions = (Array.isArray(obj.sessions) ? obj.sessions : []).filter((s) => s && typeof s === 'object');
  const active = num(obj.active) ?? sessions.length;
  const reasons = obj.reasons && typeof obj.reasons === 'object' ? obj.reasons : {};
  const summary = el('div', 'waste-stuck-summary');
  summary.append(
    el('span', 'chip waste-stuck-count', `${count(active)} active`),
    el('span', 'sub', `repeat ${count(reasons.repeat)} \u00b7 error ${count(reasons.error)} \u00b7 burn ${count(reasons.burn)}`),
  );
  card.append(summary);
  if (!sessions.length) {
    card.append(el('div', 'empty', 'No active stuck sessions.'));
    return card;
  }
  const ul = el('ul', 'waste-stuck-list');
  for (const s of sessions.slice(0, 30)) {
    const li = el('li');
    const id = s.id !== undefined && s.id !== null ? String(s.id) : '';
    const idSpan = el('span', 'mono waste-session', id ? clip(id, 16) : DASH);
    if (id) idSpan.title = id;
    const reason = str(s.reason);
    li.append(
      idSpan,
      el('span', 'chip waste-reason', reason ? clip(reason, 32) : 'stuck'),
    );
    const since = num(s.since);
    if (since !== null) li.append(el('span', 'sub', `since ${fmtAgo(since, now)}`));
    li.append(el('span', 'sub', `cost ${usd(s.cost, false)}`));
    ul.append(li);
  }
  card.append(ul);
  return card;
}

export function createWasteView(root, { fetchJson } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;
  let win = 'today';
  const segButtons = [];

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Waste'));
  head.append(el('span', 'sub', 'Failed, retried and stuck calls. Categories may overlap. Read-only.'));
  const seg = el('div', 'seg waste-seg');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'Waste window');
  for (const [id, label] of WINDOWS) {
    const btn = el('button', null, label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      if (win === id) return;
      win = id;
      syncSeg();
      draw();
    });
    segButtons.push([id, btn]);
    seg.append(btn);
  }
  head.append(seg);
  const body = el('div', 'an-body waste-body');
  root.append(head, body);

  function syncSeg() {
    for (const [id, btn] of segButtons) {
      btn.className = id === win ? 'on' : '';
      btn.setAttribute('aria-pressed', String(id === win));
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
    try { d = await fetchJson('/api/waste'); } catch { d = null; }
    if (my !== gen || !visible) return;
    const ok = d && typeof d === 'object' && !Array.isArray(d)
      && ((d.windows && typeof d.windows === 'object') || (d.rows && typeof d.rows === 'object'));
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
      card.append(el('div', 'empty', failed ? 'Could not load waste report.' : loading ? 'Loading\u2026' : ''));
      body.append(card);
      return;
    }
    const now = num(data.generatedAt) ?? Date.now();
    const windows = data.windows && typeof data.windows === 'object' ? data.windows : {};
    const w = windows[win] && typeof windows[win] === 'object' ? windows[win] : null;

    if (!w) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', 'No waste recorded for this window yet.'));
      body.append(card);
    } else {
      const kpis = el('div', 'grid g4 an-stats waste-kpis');
      kpis.append(
        kpiCard('Failed calls', count(w.failedCalls), `${fmtTokens(w.failedTokens)} tokens`),
        kpiCard('Failed API-equiv. USD', usd(w.failedApiUsd, w.failedPartial), w.failedPartial === true ? 'partial pricing' : ''),
        kpiCard('Retry calls', count(w.retryCalls), `${fmtTokens(w.retryTokens)} tokens \u00b7 ${usd(w.retryApiUsd, false)}`),
        kpiCard('Stuck calls', count(w.stuckCalls), `${fmtTokens(w.stuckTokens)} tokens \u00b7 ${usd(w.stuckApiUsd, false)}`),
      );
      body.append(kpis);
      const cats = (Array.isArray(w.categories) ? w.categories : []);
      body.append(categoriesCard(cats));
    }

    const rows = data.rows && typeof data.rows === 'object' ? data.rows : {};
    const byModel = Array.isArray(rows.byModel) ? rows.byModel : [];
    const byHarness = Array.isArray(rows.byHarness) ? rows.byHarness : [];
    const byProject = Array.isArray(rows.byProject) ? rows.byProject : [];
    body.append(entityTable('By model (last 30 days)', byModel));
    body.append(entityTable('By harness (last 30 days)', byHarness));
    body.append(entityTable('By project (last 30 days)', byProject));
    body.append(stuckCard(data.stuck, now));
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
