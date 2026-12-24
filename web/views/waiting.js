// views/waiting.js - sessions waiting on the human (reply, approval, stalled), read-only.
// Data: GET /api/waiting -> {now, queue:[{id,harness,kind,since,waitedMs,status,tool,title,project,model}],
//   totals:{waiting,longestMs,resolvedToday,totalWaitedTodayMs,medianWaitTodayMs,longestWaitTodayMs},
//   byHarness:[{harness,waiting,longestMs,resolvedToday,totalWaitedTodayMs}],
//   recent:[{id,harness,kind,since,resolvedAt,waitedMs}]}.
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; all text via textContent / el().
//  - Waits are measured since Kulis observed them, not since the agent actually started waiting; the note says so.
//  - Polls with a setTimeout chain only while visible (2 s); stale responses are dropped by a generation counter.
//  - Missing/garbage payload keeps the previous data; with no data it degrades to a message, never a throw.
//  - 'Open' calls select(id); this view never controls an agent (no control plane).
import { harnessChip } from '../lib/charts.js';
import { fmtDuration, fmtAgo, clip, DASH, num } from '../lib/format.js';
import { el, statCard, table } from '../lib/dom.js';
import { pollView } from '../lib/view.js';

const POLL_MS = 2000;
const RECENT_LIMIT = 10;
export const KIND_LABEL = { input: 'Your turn', permission: 'Approval', stalled: 'Quiet' };

/** Human label for a waiting kind; tolerant of unknown/missing kinds. */
export function kindLabel(kind) {
  if (typeof kind !== 'string' || !kind) return 'Waiting';
  return KIND_LABEL[kind] ?? clip(kind, 24);
}

function labelOf(item) {
  if (typeof item?.title === 'string' && item.title) return clip(item.title, 80);
  const id = item?.id !== undefined && item?.id !== null ? String(item.id) : '';
  return id ? id.slice(0, 8) : DASH;
}

function waitedOf(item, now) {
  const ms = num(item?.waitedMs);
  if (ms !== null) return Math.max(0, ms);
  const since = num(item?.since);
  return since !== null ? Math.max(0, now - since) : null;
}

const stat = (label, value, cls = '') => statCard(`card wt-stat${cls ? ` ${cls}` : ''}`, 'wt-stat', label, value);

function queueCard(queue, now, select) {
  const card = el('div', 'card wt-queue-card');
  if (!queue.length) {
    card.append(el('div', 'empty', 'Nothing is waiting on you.'));
    return card;
  }
  const trs = queue.map((item) => {
    const tr = el('tr');
    const kind = typeof item.kind === 'string' ? item.kind : '';
    const kindTd = el('td');
    kindTd.append(el('span', `wt-kind kind-${kind || 'unknown'}`, kindLabel(item.kind)));
    const sessionCell = el('td');
    const sessionText = el('span', 'wt-session', labelOf(item));
    if (typeof item.title === 'string' && item.title) sessionText.title = item.title;
    sessionCell.append(sessionText);
    const waited = waitedOf(item, now);
    tr.append(
      kindTd,
      sessionCell,
      (() => { const td = el('td'); td.append(harnessChip(item.harness)); return td; })(),
      el('td', '', typeof item.project === 'string' && item.project ? item.project : DASH),
      el('td', 'num', fmtDuration(waited)),
      el('td', 'mono wt-tool', typeof item.tool === 'string' && item.tool ? clip(item.tool, 32) : DASH),
    );
    const act = el('td', 'wt-act');
    const btn = el('button', 'icon-btn wt-open', 'Open');
    btn.type = 'button';
    btn.addEventListener('click', () => { if (typeof select === 'function' && item.id !== undefined && item.id !== null) select(item.id); });
    act.append(btn);
    tr.append(act);
    return tr;
  });
  const t = table('tbl wt-queue', ['Waiting on', 'Session', 'Harness', 'Project', 'Waited', 'Tool', ''], trs);
  card.append(t);
  return card;
}

function byHarnessCard(byHarness) {
  const rows = byHarness.filter((h) => h && typeof h === 'object');
  if (!rows.length) return null;
  const card = el('div', 'card wt-harness-card');
  card.append(el('h3', '', 'By harness'));
  const trs = rows.map((row) => {
    const tr = el('tr');
    const hc = el('td'); hc.append(harnessChip(row.harness));
    tr.append(
      hc,
      el('td', 'num', String(num(row.waiting) ?? 0)),
      el('td', 'num', fmtDuration(row.longestMs)),
      el('td', 'num', String(num(row.resolvedToday) ?? 0)),
      el('td', 'num', fmtDuration(row.totalWaitedTodayMs)),
    );
    return tr;
  });
  const t = table('tbl wt-harness', ['Harness', 'Waiting', 'Longest now', 'Resolved today', 'Waited today'], trs);
  card.append(t);
  return card;
}

function recentCard(recent, now) {
  const rows = recent.filter((r) => r && typeof r === 'object').slice(0, RECENT_LIMIT);
  if (!rows.length) return null;
  const card = el('div', 'card wt-recent-card');
  card.append(el('h3', '', 'Recently resolved'));
  const ul = el('ul', 'wt-recent');
  for (const r of rows) {
    const li = el('li');
    const kind = typeof r.kind === 'string' ? r.kind : '';
    li.append(harnessChip(r.harness), el('span', `wt-kind kind-${kind || 'unknown'}`, kindLabel(r.kind)), el('span', 'wt-session', labelOf(r)));
    const waited = num(r.waitedMs);
    if (waited !== null) li.append(el('span', 'sub', `waited ${fmtDuration(waited)}`));
    const at = num(r.resolvedAt);
    if (at !== null) li.append(el('span', 'sub', `resolved ${fmtAgo(at, now)}`));
    ul.append(li);
  }
  card.append(ul);
  return card;
}

function render(body, data, select) {
  const now = num(data.now) ?? Date.now();
  const queue = (Array.isArray(data.queue) ? data.queue : []).filter((q) => q && typeof q === 'object');
  const totals = data.totals && typeof data.totals === 'object' ? data.totals : {};
  const byHarness = (Array.isArray(data.byHarness) ? data.byHarness : []).filter((h) => h && typeof h === 'object');
  const recent = (Array.isArray(data.recent) ? data.recent : []).filter((r) => r && typeof r === 'object');
  const waiting = num(totals.waiting) ?? queue.length;

  const stats = el('div', 'grid g4 wt-stats');
  stats.append(
    stat('Waiting now', String(waiting), waiting > 0 ? 'wt-live' : ''),
    stat('Longest wait now', fmtDuration(totals.longestMs)),
    stat('Median wait resolved today', fmtDuration(totals.medianWaitTodayMs)),
    stat('Total waited today', fmtDuration(totals.totalWaitedTodayMs)),
  );
  body.append(stats);

  body.append(queueCard(queue, now, select));

  const hc = byHarnessCard(byHarness);
  if (hc) body.append(hc);

  const rc = recentCard(recent, now);
  if (rc) body.append(rc);
}

export function createWaitingView(root, { fetchJson, select } = {}) {
  return pollView(root, {
    path: '/api/waiting', ms: POLL_MS, fetchJson,
    title: 'Waiting room',
    sub: 'Sessions waiting on you (a reply or an approval), measured since Kulis started observing them. Read-only: this is not a control plane.',
    bodyClass: 'waiting-body', errorText: 'Could not load waiting sessions.',
    render: (body, data) => render(body, data, select),
  });
}
