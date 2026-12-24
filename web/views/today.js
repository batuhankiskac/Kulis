// views/today.js - today's event feed, summary counts, totals and local share/export actions.
// Data: GET /api/today -> day-feed snapshot {generatedAt, day, events, summary} plus
//   totals {sessions, tokens, apiEquivalentUsd, billedUsd, partial} and top {model, harness, project}.
// Invariants (for the AI maintainer):
//  - Read-only: same-origin GET polling only; share/export actions are local downloads (no server writes).
//  - All text via el()/textContent; event payload values are clipped and treated as untrusted data.
//  - Polls every 5 s only while visible (setTimeout chain + generation guard); hide() clears the timer.
//  - Missing/garbage payload keeps previous data; with no data it shows a loading/error card, never throws.
//  - The day PNG card is anonymous (lib/export.js dayCardModel); Curtain masking happens at the fetch boundary.
import { harnessChip } from '../lib/charts.js';
import { fmtUsd, fmtTokens, fmtDuration, clip, shortModel, num, str, count, pad2, DASH } from '../lib/format.js';
import { dayCardModel, drawDayCard, dayMarkdown, dayJson, eventLabel, downloadText } from '../lib/export.js';
import { savePng, shareName } from '../lib/share.js';
import { el, statCard } from '../lib/dom.js';
import { pollView } from '../lib/view.js';

const POLL_MS = 5000;
const timeText = (ts) => {
  const n = num(ts);
  if (n === null) return DASH;
  try {
    const d = new Date(n);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  } catch { return DASH; }
};

const stat = (label, value, sub) => statCard('card today-stat', 'today-stat', label, value, sub, 'today-stat-sub');

function summaryCards(data) {
  const sum = data.summary && typeof data.summary === 'object' ? data.summary : {};
  const grid = el('div', 'today-summary');
  grid.append(
    stat('Sessions started', count(sum.started)),
    stat('Sessions finished', count(sum.finished)),
    stat('Waiting', `${count(sum.waitingStarted)} / ${count(sum.waitingResolved)}`, 'started / resolved'),
    stat('Alerts', count(sum.alerts)),
    stat('Records', count(sum.records)),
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
    if (num(totals.sessions) !== null) grid.append(stat('Sessions today', count(totals.sessions)));
    if (total !== null) grid.append(stat('Tokens today', fmtTokens(total)));
    const api = num(totals.apiEquivalentUsd);
    const billed = num(totals.billedUsd);
    let costValue = DASH, costSub = 'unknown';
    if (api !== null) { costValue = fmtUsd(api) + (totals.partial === true ? '+' : ''); costSub = 'API-equiv.'; }
    else if (billed !== null) { costValue = fmtUsd(billed) + (totals.partial === true ? '+' : ''); costSub = 'billed'; }
    else if (tokens !== undefined || totals.apiEquivalentUsd === null) { costValue = 'unpriced'; costSub = 'unknown, not zero'; }
    grid.append(stat('Cost today', costValue, costSub));
  }
  return grid;
}

function metaBits(e) {
  const out = [];
  const project = str(e.project);
  if (project) out.push(el('span', 'today-project', clip(project, 80)));
  const harness = str(e.harness);
  if (harness) out.push(harnessChip(harness));
  const model = str(e.model);
  if (model) out.push(el('span', 'today-model sub', clip(shortModel(model), 40)));
  return out;
}

function eventDetail(e, type) {
  const detail = el('div', 'today-detail');
  if (type === 'session_started' || type === 'session_finished') {
    const title = str(e.title);
    if (title) detail.append(el('span', 'today-title', clip(title, 120)));
    for (const b of metaBits(e)) detail.append(b);
  } else if (type === 'waiting_started' || type === 'waiting_resolved') {
    const kind = str(e.waitKind);
    if (kind) detail.append(el('span', 'today-wait', clip(kind, 40)));
    if (num(e.waitMs) !== null) detail.append(el('span', 'sub', `waited ${fmtDuration(Math.max(0, e.waitMs))}`));
    for (const b of metaBits(e)) detail.append(b);
  } else if (type === 'alert') {
    const level = str(e.level);
    if (level) detail.append(el('span', `today-level lv-${clip(level, 20)}`, clip(level, 20)));
    const alertKind = str(e.alertKind);
    if (alertKind) detail.append(el('span', 'today-title', clip(alertKind, 60)));
    for (const b of metaBits(e)) detail.append(b);
  } else if (type === 'record') {
    const name = str(e.recordName);
    if (name) detail.append(el('span', 'today-title', clip(name, 80)));
    if (e.value !== undefined && e.value !== null) detail.append(el('span', 'today-value mono', clip(String(e.value), 60)));
    for (const b of metaBits(e)) detail.append(b);
  } else {
    for (const b of metaBits(e)) detail.append(b);
  }
  return detail;
}

function eventRow(e, select) {
  const type = str(e.type) || 'event';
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

function render(body, data, select) {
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

export function createTodayView(root, { fetchJson, select, download } = {}) {
  const view = pollView(root, {
    path: '/api/today', ms: POLL_MS, fetchJson,
    title: 'Today', sub: "Today's events",
    headClass: 'toolbar today-toolbar', subClass: 'sub today-sub',
    bodyClass: 'today-body', cardClass: 'card today-empty', errorText: "Could not load today's events.",
    onDraw(data) {
      setActions(!!data);
      view.sub.textContent = data && str(data.day) ? `${clip(data.day, 20)} · times shown in local time` : "Today's events";
    },
    render: (body, data) => render(body, data, select),
  });
  const actions = el('div', 'today-actions');
  const shareBtn = el('button', 'icon-btn today-share', 'Share day card');
  const mdBtn = el('button', 'icon-btn today-md', 'Export MD');
  const jsonBtn = el('button', 'icon-btn today-json', 'Export JSON');
  for (const b of [shareBtn, mdBtn, jsonBtn]) { b.type = 'button'; b.disabled = true; b.setAttribute('aria-disabled', 'true'); actions.append(b); }
  view.head.append(actions);

  function setActions(on) {
    for (const b of [shareBtn, mdBtn, jsonBtn]) {
      b.disabled = !on;
      b.setAttribute('aria-disabled', String(!on));
    }
  }

  shareBtn.addEventListener('click', () => {
    const { data } = view;
    if (!data) return;
    try {
      const canvas = document.createElement('canvas');
      if (!drawDayCard(canvas, dayCardModel(data))) return;
      savePng(canvas, shareName('today', 'png'));
    } catch { /* canvas unsupported or blocked: nothing to save */ }
  });
  mdBtn.addEventListener('click', () => {
    const { data } = view;
    if (!data) return;
    try {
      const name = shareName('today', 'md');
      const text = dayMarkdown(data);
      if (typeof download === 'function') download(name, text, 'text/markdown;charset=utf-8');
      else downloadText(name, text, 'text/markdown;charset=utf-8');
    } catch { /* export failure must not break the view */ }
  });
  jsonBtn.addEventListener('click', () => {
    const { data } = view;
    if (!data) return;
    try {
      const name = shareName('today', 'json');
      const text = dayJson(data);
      if (typeof download === 'function') download(name, text, 'application/json;charset=utf-8');
      else downloadText(name, text, 'application/json;charset=utf-8');
    } catch { /* export failure must not break the view */ }
  });

  return view;
}
