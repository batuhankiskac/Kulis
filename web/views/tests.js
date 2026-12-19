// views/tests.js - Test and build health view.
// Data: GET /api/tests -> {generatedAt, projects:[{project, lastTest:Run|null, lastBuild:Run|null,
//   pass, fail, unknown, redSince:number|null, redMs, timeline:[{ts, kind, ok, command, durationMs}]}],
//   totals:{runs, pass, fail, projects}}; Run = {ts, kind, command, ok, durationMs, harness}.
// Invariants:
//  - Read-only; same-origin fetch via injected fetchJson; all text via textContent/el().
//  - Polls only while visible (10 s) with a generation guard; hide() clears the timer, stale responses drop.
//  - Malformed payloads keep prior data; with none render loading/error/empty. Missing values are em dashes.
import { el } from '../lib/charts.js';
import { fmtDuration, fmtAgo, clip } from '../lib/format.js';

const POLL_MS = 10000;
const DASH = '\u2014';
const TIMELINE_LIMIT = 40;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
const count = (v) => { const n = num(v); return n === null ? DASH : String(Math.max(0, Math.trunc(n))); };

function statCard(label, value) {
  const card = el('div', 'card an-stat tests-stat');
  card.append(el('small', 'an-stat-label', label), el('b', 'an-stat-val mono', value));
  return card;
}

function statusChip(run) {
  if (!run || typeof run !== 'object') return el('span', 'chip test-status unknown', 'unknown');
  if (run.ok === true) return el('span', 'chip test-status ok', 'pass');
  if (run.ok === false) return el('span', 'chip test-status fail', 'fail');
  return el('span', 'chip test-status unknown', 'unknown');
}

function lastRunRow(label, run, now) {
  const row = el('div', 'test-last-row');
  row.append(el('span', 'test-kind', label));
  row.append(statusChip(run));
  if (!run || typeof run !== 'object') {
    row.append(el('span', 'sub', label === 'Last test' ? 'No test run yet.' : 'No build run yet.'));
    return row;
  }
  const cmd = str(run.command);
  const cmdSpan = el('span', 'test-cmd mono', cmd ? clip(cmd, 80) : DASH);
  if (cmd) cmdSpan.title = cmd;
  row.append(cmdSpan);
  const dur = num(run.durationMs);
  if (dur !== null) row.append(el('span', 'sub', fmtDuration(dur)));
  const ts = num(run.ts);
  if (ts !== null) row.append(el('span', 'sub', fmtAgo(ts, now)));
  if (str(run.harness)) row.append(el('span', 'sub', clip(run.harness, 24)));
  return row;
}

function timelineStrip(timeline, now) {
  const strip = el('div', 'test-timeline');
  const rows = timeline.filter((r) => r && typeof r === 'object').slice(-TIMELINE_LIMIT);
  if (!rows.length) {
    strip.append(el('span', 'sub', 'No timeline runs yet.'));
    return strip;
  }
  for (const r of rows) {
    const ok = r.ok === true;
    const unknown = r.ok !== true && r.ok !== false;
    const dot = el('span', `test-dot${unknown ? ' unknown' : ok ? ' ok' : ' fail'}`);
    const kind = str(r.kind) || 'run';
    const cmd = str(r.command);
    const bits = [kind, unknown ? 'unknown' : ok ? 'pass' : 'fail'];
    if (cmd) bits.push(clip(cmd, 60));
    const ts = num(r.ts);
    if (ts !== null) bits.push(fmtAgo(ts, now));
    dot.title = bits.join(' \u00b7 ');
    strip.append(dot);
  }
  return strip;
}

function projectCard(project, now) {
  const card = el('div', 'card test-proj');
  const head = el('div', 'test-proj-head');
  const name = str(project.project);
  const title = el('h3', 'test-proj-title', name ? clip(name, 80) : DASH);
  if (name) title.title = name;
  head.append(title);
  if (project.lastTest && typeof project.lastTest === 'object') head.append(el('span', 'chip test-badge', 'test'));
  if (project.lastBuild && typeof project.lastBuild === 'object') head.append(el('span', 'chip test-badge', 'build'));
  card.append(head);

  const meta = el('div', 'test-meta');
  const bits = [
    `pass ${count(project.pass)}`,
    `fail ${count(project.fail)}`,
    `unknown ${count(project.unknown)}`,
  ];
  for (const bit of bits) meta.append(el('span', 'test-count mono', bit));
  card.append(meta);

  const redSince = num(project.redSince);
  const redMs = num(project.redMs);
  if (redSince !== null) {
    const red = el('div', 'test-red');
    const elapsed = Math.max(0, now - redSince);
    red.append(el('span', 'chip test-red-chip', `red for ${fmtDuration(redMs !== null && redMs > elapsed ? redMs : elapsed)}`));
    red.append(el('span', 'sub', `since ${fmtAgo(redSince, now)}`));
    card.append(red);
  } else if (redMs !== null && redMs > 0) {
    const past = el('div', 'test-red test-red-past');
    past.append(el('span', 'sub', `red total ${fmtDuration(redMs)}`));
    card.append(past);
  }

  const last = el('div', 'test-last');
  last.append(lastRunRow('Last test', project.lastTest, now), lastRunRow('Last build', project.lastBuild, now));
  card.append(last);

  const tl = (Array.isArray(project.timeline) ? project.timeline : []).filter((r) => r && typeof r === 'object');
  if (tl.length) {
    card.append(el('h4', 'test-tl-label', 'Timeline'));
    card.append(timelineStrip(tl, now));
  }
  return card;
}

export function createTestsView(root, { fetchJson } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Tests & builds'));
  head.append(el('span', 'sub', 'Observed test and build runs; red means the latest run failed. Read-only.'));
  const body = el('div', 'an-body tests-body');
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
    try { d = await fetchJson('/api/tests'); } catch { d = null; }
    if (my !== gen || !visible) return;
    const ok = d && typeof d === 'object' && !Array.isArray(d) && Array.isArray(d.projects);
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
      card.append(el('div', 'empty', failed ? 'Could not load test health.' : loading ? 'Loading\u2026' : ''));
      body.append(card);
      return;
    }
    const now = num(data.generatedAt) ?? Date.now();
    const projects = (Array.isArray(data.projects) ? data.projects : []).filter((p) => p && typeof p === 'object');
    const totals = data.totals && typeof data.totals === 'object' ? data.totals : {};
    const stats = el('div', 'grid g4 an-stats tests-stats');
    stats.append(
      statCard('Projects', count(num(totals.projects) ?? projects.length)),
      statCard('Runs', count(totals.runs)),
      statCard('Passed', count(totals.pass)),
      statCard('Failed', count(totals.fail)),
    );
    body.append(stats);
    if (!projects.length) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', 'No test or build runs observed yet.'));
      body.append(card);
      return;
    }
    for (const project of projects) body.append(projectCard(project, now));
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
