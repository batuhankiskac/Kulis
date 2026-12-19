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
import { el, harnessChip } from '../lib/charts.js';
import { fmtDuration, fmtAgo, clip } from '../lib/format.js';

const POLL_MS = 2000;
const DASH = '—';
const RECENT_LIMIT = 10;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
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

function statCard(label, value, cls = '') {
  const card = el('div', `card wt-stat${cls ? ` ${cls}` : ''}`);
  card.append(el('small', 'wt-stat-label', label), el('b', 'wt-stat-val mono', value));
  return card;
}

function queueCard(queue, now, select) {
  const card = el('div', 'card wt-queue-card');
  if (!queue.length) {
    card.append(el('div', 'empty', 'Nothing is waiting on you.'));
    return card;
  }
  const t = el('table', 'tbl wt-queue');
  const hr = el('tr');
  for (const h of ['Waiting on', 'Session', 'Harness', 'Project', 'Waited', 'Tool', '']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const item of queue) {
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
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

function byHarnessCard(byHarness) {
  const rows = byHarness.filter((h) => h && typeof h === 'object');
  if (!rows.length) return null;
  const card = el('div', 'card wt-harness-card');
  card.append(el('h3', '', 'By harness'));
  const t = el('table', 'tbl wt-harness');
  const hr = el('tr');
  for (const h of ['Harness', 'Waiting', 'Longest now', 'Resolved today', 'Waited today']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const row of rows) {
    const tr = el('tr');
    const hc = el('td'); hc.append(harnessChip(row.harness));
    tr.append(
      hc,
      el('td', 'num', String(num(row.waiting) ?? 0)),
      el('td', 'num', fmtDuration(row.longestMs)),
      el('td', 'num', String(num(row.resolvedToday) ?? 0)),
      el('td', 'num', fmtDuration(row.totalWaitedTodayMs)),
    );
    tb.append(tr);
  }
  t.append(tb);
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

export function createWaitingView(root, { fetchJson, select } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Waiting room'));
  head.append(el('span', 'sub', 'Sessions waiting on you (a reply or an approval), measured since Kulis started observing them. Read-only: this is not a control plane.'));
  const body = el('div', 'waiting-body');
  root.append(head, body);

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
    try { d = await fetchJson('/api/waiting'); } catch { d = null; }
    if (my !== gen || !visible) return;
    if (d && typeof d === 'object' && !Array.isArray(d)) { data = d; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', failed ? 'Could not load waiting sessions.' : loading ? 'Loading…' : ''));
      body.append(card);
      return;
    }
    const now = num(data.now) ?? Date.now();
    const queue = (Array.isArray(data.queue) ? data.queue : []).filter((q) => q && typeof q === 'object');
    const totals = data.totals && typeof data.totals === 'object' ? data.totals : {};
    const byHarness = (Array.isArray(data.byHarness) ? data.byHarness : []).filter((h) => h && typeof h === 'object');
    const recent = (Array.isArray(data.recent) ? data.recent : []).filter((r) => r && typeof r === 'object');
    const waiting = num(totals.waiting) ?? queue.length;

    const stats = el('div', 'grid g4 wt-stats');
    stats.append(
      statCard('Waiting now', String(waiting), waiting > 0 ? 'wt-live' : ''),
      statCard('Longest wait now', fmtDuration(totals.longestMs)),
      statCard('Median wait resolved today', fmtDuration(totals.medianWaitTodayMs)),
      statCard('Total waited today', fmtDuration(totals.totalWaitedTodayMs)),
    );
    body.append(stats);

    body.append(queueCard(queue, now, select));

    const hc = byHarnessCard(byHarness);
    if (hc) body.append(hc);

    const rc = recentCard(recent, now);
    if (rc) body.append(rc);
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
