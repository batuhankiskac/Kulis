// views/today.js - today's event feed, summary counts, totals and local share/export actions.
// Data: GET /api/today -> day-feed snapshot {generatedAt, day, events, summary} plus
//   totals {sessions, tokens, apiEquivalentUsd, billedUsd, partial} and top {model, harness, project}.
// Invariants (for the AI maintainer):
//  - Read-only: same-origin GET polling only; share/export actions are local downloads (no server writes).
//  - All text via el()/textContent; event payload values are clipped and treated as untrusted data.
//  - Polls every 5 s only while visible (setTimeout chain + generation guard); hide() clears the timer.
//  - Missing/garbage payload keeps previous data; with no data it shows a loading/error card, never throws.
//  - The day PNG card is anonymous (lib/export.js dayCardModel); Curtain masking happens at the fetch boundary.
import { el, harnessChip } from '../lib/charts.js';
import { fmtUsd, fmtTokens, fmtDuration, clip, shortModel } from '../lib/format.js';
import { dayCardModel, drawDayCard, dayMarkdown, dayJson, eventLabel, downloadText } from '../lib/export.js';
import { savePng, shareName } from '../lib/share.js';

const POLL_MS = 5000;
const DASH = '—';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const safeStr = (v) => (typeof v === 'string' && v ? v : '');
const timeText = (ts) => {
  const n = num(ts);
  if (n === null) return DASH;
  try {
    const d = new Date(n);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  } catch { return DASH; }
};
const countText = (v) => {
  const n = num(v);
  return n === null ? DASH : String(Math.max(0, Math.floor(n)));
};

function statCard(label, value, sub) {
  const card = el('div', 'card today-stat');
  card.append(el('small', 'today-stat-label', label), el('b', 'today-stat-val mono', value));
  if (sub) card.append(el('span', 'today-stat-sub', sub));
  return card;
}

function summaryCards(data) {
  const sum = data.summary && typeof data.summary === 'object' ? data.summary : {};
  const grid = el('div', 'today-summary');
  grid.append(
    statCard('Sessions started', countText(sum.started)),
    statCard('Sessions finished', countText(sum.finished)),
    statCard('Waiting', `${countText(sum.waitingStarted)} / ${countText(sum.waitingResolved)}`, 'started / resolved'),
    statCard('Alerts', countText(sum.alerts)),
    statCard('Records', countText(sum.records)),
  );
  const totals = data.totals && typeof data.totals === 'object' ? data.totals : null;
  if (totals) {
    const tokens = totals.tokens;
    const total = typeof tokens === 'number' ? tokens : num(tokens?.total) ?? (() => {
      if (!tokens || typeof tokens !== 'object') return null;
      let s = 0, any = false;
      for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) { const v = num(tokens[k]); if (v !== null && v > 0) { s += v; any = true; } }
      return any ? s : null;
    })();
    if (num(totals.sessions) !== null) grid.append(statCard('Sessions today', countText(totals.sessions)));
    if (total !== null) grid.append(statCard('Tokens today', fmtTokens(total)));
    const api = num(totals.apiEquivalentUsd);
    const billed = num(totals.billedUsd);
    let costValue = DASH, costSub = 'unknown';
    if (api !== null) { costValue = fmtUsd(api) + (totals.partial === true ? '+' : ''); costSub = 'API-equiv.'; }
    else if (billed !== null) { costValue = fmtUsd(billed) + (totals.partial === true ? '+' : ''); costSub = 'billed'; }
    else if (tokens !== undefined || totals.apiEquivalentUsd === null) { costValue = 'unpriced'; costSub = 'unknown, not zero'; }
    grid.append(statCard('Cost today', costValue, costSub));
  }
  return grid;
}

function metaBits(e) {
  const out = [];
  const project = safeStr(e.project);
  if (project) out.push(el('span', 'today-project', clip(project, 80)));
  const harness = safeStr(e.harness);
  if (harness) out.push(harnessChip(harness));
  const model = safeStr(e.model);
  if (model) out.push(el('span', 'today-model sub', clip(shortModel(model), 40)));
  return out;
}

function eventDetail(e, type) {
  const detail = el('div', 'today-detail');
  if (type === 'session_started' || type === 'session_finished') {
    const title = safeStr(e.title);
    if (title) detail.append(el('span', 'today-title', clip(title, 120)));
    for (const b of metaBits(e)) detail.append(b);
  } else if (type === 'waiting_started' || type === 'waiting_resolved') {
    const kind = safeStr(e.waitKind);
    if (kind) detail.append(el('span', 'today-wait', clip(kind, 40)));
    if (num(e.waitMs) !== null) detail.append(el('span', 'sub', `waited ${fmtDuration(Math.max(0, e.waitMs))}`));
    for (const b of metaBits(e)) detail.append(b);
  } else if (type === 'alert') {
    const level = safeStr(e.level);
    if (level) detail.append(el('span', `today-level lv-${clip(level, 20)}`, clip(level, 20)));
    const alertKind = safeStr(e.alertKind);
    if (alertKind) detail.append(el('span', 'today-title', clip(alertKind, 60)));
    for (const b of metaBits(e)) detail.append(b);
  } else if (type === 'record') {
    const name = safeStr(e.recordName);
    if (name) detail.append(el('span', 'today-title', clip(name, 80)));
    if (e.value !== undefined && e.value !== null) detail.append(el('span', 'today-value mono', clip(String(e.value), 60)));
    for (const b of metaBits(e)) detail.append(b);
  } else {
    for (const b of metaBits(e)) detail.append(b);
  }
  return detail;
}

function eventRow(e, select) {
  const type = safeStr(e.type) || 'event';
  const li = el('li', `today-ev ev-${type}`);
  const clickable = (type === 'session_started' || type === 'session_finished')
    && typeof e.sessionId === 'string' && e.sessionId !== '' && typeof select === 'function';
  li.append(el('span', 'today-time mono', timeText(e.ts)));
  li.append(el('span', 'today-type', eventLabel(type)));
  li.append(eventDetail(e, type));
  if (clickable) {
    const id = e.sessionId;
    li.classList.add('clickable');
    li.setAttribute('tabindex', '0');
    li.setAttribute('role', 'button');
    li.setAttribute('aria-label', `${eventLabel(type)}: open session`);
    li.addEventListener('click', () => select(id));
    li.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault?.(); select(id); }
    });
    const btn = el('button', 'icon-btn today-open', 'Open');
    btn.type = 'button';
    btn.addEventListener('click', (ev) => { ev?.stopPropagation?.(); select(id); });
    li.append(btn);
  }
  return li;
}

export function createTodayView(root, { fetchJson, select, download } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar today-toolbar');
  head.append(el('h2', 'view-title', 'Today'));
  const sub = el('span', 'sub today-sub', "Today's events");
  head.append(sub);
  const actions = el('div', 'today-actions');
  const shareBtn = el('button', 'icon-btn today-share', 'Share day card');
  const mdBtn = el('button', 'icon-btn today-md', 'Export MD');
  const jsonBtn = el('button', 'icon-btn today-json', 'Export JSON');
  for (const b of [shareBtn, mdBtn, jsonBtn]) { b.type = 'button'; b.disabled = true; b.setAttribute('aria-disabled', 'true'); actions.append(b); }
  head.append(actions);
  const body = el('div', 'today-body');
  root.append(head, body);

  function setActions(on) {
    for (const b of [shareBtn, mdBtn, jsonBtn]) {
      b.disabled = !on;
      b.setAttribute('aria-disabled', String(!on));
    }
  }

  shareBtn.addEventListener('click', () => {
    if (!data) return;
    try {
      const canvas = document.createElement('canvas');
      if (!drawDayCard(canvas, dayCardModel(data))) return;
      savePng(canvas, shareName('today', 'png'));
    } catch { /* canvas unsupported or blocked: nothing to save */ }
  });
  mdBtn.addEventListener('click', () => {
    if (!data) return;
    try {
      const name = shareName('today', 'md');
      const text = dayMarkdown(data);
      if (typeof download === 'function') download(name, text, 'text/markdown;charset=utf-8');
      else downloadText(name, text, 'text/markdown;charset=utf-8');
    } catch { /* export failure must not break the view */ }
  });
  jsonBtn.addEventListener('click', () => {
    if (!data) return;
    try {
      const name = shareName('today', 'json');
      const text = dayJson(data);
      if (typeof download === 'function') download(name, text, 'application/json;charset=utf-8');
      else downloadText(name, text, 'application/json;charset=utf-8');
    } catch { /* export failure must not break the view */ }
  });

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
    try { d = typeof fetchJson === 'function' ? await fetchJson('/api/today') : null; } catch { d = null; }
    if (my !== gen || !visible) return;
    if (d && typeof d === 'object' && !Array.isArray(d)) { data = d; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    setActions(!!data);
    sub.textContent = data && safeStr(data.day) ? `${clip(data.day, 20)} · times shown in local time` : "Today's events";
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card today-empty');
      card.append(el('div', 'empty', failed ? 'Could not load today\'s events.' : loading ? 'Loading…' : ''));
      body.append(card);
      return;
    }
    body.append(summaryCards(data));
    const events = Array.isArray(data.events)
      ? data.events.filter((e) => e && typeof e === 'object').slice().sort((a, b) => ((num(a.ts) ?? 0) - (num(b.ts) ?? 0)))
      : [];
    const card = el('div', 'card today-feed-card');
    const title = el('h3', '', 'Timeline');
    card.append(title);
    if (!events.length) {
      card.append(el('div', 'empty', 'No events recorded yet today.'));
    } else {
      const ul = el('ul', 'today-feed');
      for (const e of events) ul.append(eventRow(e, select));
      card.append(ul);
    }
    body.append(card);
    body.append(el('div', 'note today-note', 'The feed resets at local midnight. Session events open the session drawer; nothing here writes to the server.'));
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
