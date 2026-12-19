// views/runs.js - workflow / team runs observed by Kulis (saved workflow phase progression).
// Data: GET /api/runs -> {generatedAt, runs:[{key, sessionId, harness, runId, label, project, model, sessionStatus,
//   done, current, phases:[{title,status}], agents:[{id?,label,phase,active,startedAt,resultAt}], startedAt,
//   lastTs, durationMs, endedAt, cost:{apiEquivalentUsd,billedUsd,basis,partial}, agentsTotal,
//   stuck:{reason,since}|null, conflictCount}]}.
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; every piece of text reaches the DOM via
//    textContent / el(). No HTML-string injection, no remote origins.
//  - Polls with a setTimeout chain only while visible (5 s); hide() clears the timer and bumps a generation
//    counter so a response still in flight is dropped. Stale responses are ignored.
//  - Missing/garbage payload keeps the previous data; with no data it degrades to a message, never a throw.
//  - Missing numbers render as an em dash, never 'NaN'/'undefined'. A run with no sessionId gets no button.
import { el, harnessChip, costChip } from '../lib/charts.js';
import { fmtDuration, fmtAgo, shortModel, clip } from '../lib/format.js';

const POLL_MS = 5000;
const PHASE_LIMIT = 50;
const AGENT_LIMIT = 8;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Normalised phase strip: at most 50 segments, done/total counted over all phases, current phase flagged. */
export function runProgress(run) {
  const list = (Array.isArray(run?.phases) ? run.phases : []).filter((p) => p && typeof p === 'object');
  const current = run?.current;
  const segs = list.slice(0, PHASE_LIMIT).map((p, i) => {
    const status = p.status === 'completed' || p.status === 'in_progress' ? p.status : 'pending';
    const title = typeof p.title === 'string' && p.title ? p.title : `Phase ${i + 1}`;
    const isCurrent = (typeof current === 'number' && Number.isFinite(current) && current === i)
      || (typeof current === 'string' && current !== '' && current === title)
      || status === 'in_progress';
    return { title, status, isCurrent };
  });
  const doneFromPhases = list.reduce((n, p) => n + (p.status === 'completed' ? 1 : 0), 0);
  const done = list.length ? doneFromPhases : (num(run?.done) ?? 0);
  return { segs, total: list.length, done, current: segs.find((s) => s.isCurrent) ?? null };
}

function costOf(run) {
  const c = run?.cost;
  if (!c || typeof c !== 'object') return null;
  return c;
}

function runCard(run, now, select) {
  const card = el('div', 'card run-card');
  const head = el('div', 'run-head');
  const rawLabel = [run.label, run.runId, run.key].find((v) => typeof v === 'string' && v)
    ?? (run.sessionId !== undefined && run.sessionId !== null ? String(run.sessionId) : 'run');
  const label = el('b', 'run-title', clip(rawLabel, 90));
  label.title = rawLabel;
  head.append(label);
  if (run.harness !== undefined && run.harness !== null && run.harness !== '') head.append(harnessChip(run.harness));
  if (typeof run.sessionStatus === 'string' && run.sessionStatus) {
    head.append(el('span', `chip chip-status s-${run.sessionStatus}`, run.sessionStatus));
  }
  const cost = costOf(run);
  if (cost) head.append(costChip(cost));
  if (run.stuck && typeof run.stuck === 'object') {
    const reason = typeof run.stuck.reason === 'string' && run.stuck.reason ? run.stuck.reason : 'stalled';
    const b = el('span', 'badge badge-stuck', `Stuck · ${clip(reason, 40)}`);
    const since = num(run.stuck.since);
    if (since !== null) b.title = `Stuck since ${fmtAgo(since, now)}`;
    head.append(b);
  }
  const conflicts = num(run.conflictCount);
  if (conflicts !== null && conflicts > 0) {
    head.append(el('span', 'badge badge-conflict', `${conflicts} conflict${conflicts === 1 ? '' : 's'}`));
  }
  card.append(head);

  const meta = el('div', 'run-meta');
  const bits = [];
  if (typeof run.project === 'string' && run.project) bits.push(run.project);
  if (typeof run.model === 'string' && run.model) bits.push(shortModel(run.model));
  const started = num(run.startedAt);
  const ended = num(run.endedAt) ?? num(run.lastTs);
  const duration = num(run.durationMs) ?? (started !== null && ended !== null ? Math.max(0, ended - started) : null);
  if (duration !== null) bits.push(fmtDuration(duration));
  if (started !== null) bits.push(`started ${fmtAgo(started, now)}`);
  for (const bit of bits) meta.append(el('span', 'run-bit', bit));
  card.append(meta);

  const prog = runProgress(run);
  const strip = el('div', 'run-phases');
  if (prog.segs.length) {
    for (const s of prog.segs) {
      const seg = el('span', `run-phase ph-${s.status}${s.isCurrent ? ' current' : ''}`);
      seg.title = s.title;
      strip.append(seg);
    }
  } else {
    strip.append(el('span', 'run-phase ph-pending'));
  }
  const progRow = el('div', 'run-progress');
  progRow.append(strip, el('span', 'run-count mono', `${prog.done}/${prog.total}`));
  card.append(progRow);
  if (prog.current) card.append(el('div', 'run-current', `Now: ${clip(prog.current.title, 100)}`));

  const agents = (Array.isArray(run.agents) ? run.agents : []).filter((a) => a && typeof a === 'object');
  if (agents.length) {
    const list = el('div', 'run-agents');
    for (const a of agents.slice(0, AGENT_LIMIT)) {
      const item = el('span', 'run-agent');
      const active = a.active === true;
      item.append(el('i', `dot ${active ? 's-running' : 's-idle'}`));
      const name = a.label !== undefined && a.label !== null && a.label !== '' ? a.label
        : a.id !== undefined && a.id !== null && a.id !== '' ? a.id : 'agent';
      item.append(el('span', 'run-agent-label', clip(String(name), 32)));
      if (typeof a.phase === 'string' && a.phase) item.append(el('span', 'run-agent-phase', clip(a.phase, 32)));
      if (active) item.title = 'Active';
      list.append(item);
    }
    if (agents.length > AGENT_LIMIT) list.append(el('span', 'run-more sub', `+${agents.length - AGENT_LIMIT} more`));
    card.append(list);
  }

  if (run.sessionId !== undefined && run.sessionId !== null && run.sessionId !== '') {
    const btn = el('button', 'run-open icon-btn', 'Open session');
    btn.type = 'button';
    btn.addEventListener('click', () => { if (typeof select === 'function') select(run.sessionId); });
    card.append(btn);
  }
  return card;
}

export function createRunsView(root, { fetchJson, select } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Workflows'));
  head.append(el('span', 'sub', 'Workflow and team runs observed by Kulis: a run is a saved workflow phase progression.'));
  const body = el('div', 'runs-body');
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
    try { d = await fetchJson('/api/runs'); } catch { d = null; }
    if (my !== gen || !visible) return;
    const runs = Array.isArray(d?.runs) ? d.runs.filter((r) => r && typeof r === 'object') : null;
    if (runs) { data = { ...d, runs }; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card run-empty-card');
      card.append(el('div', 'empty', failed ? 'Could not load workflow runs.' : loading ? 'Loading…' : 'No workflow runs observed yet.'));
      body.append(card);
      return;
    }
    const now = num(data.generatedAt) ?? Date.now();
    if (!data.runs.length) {
      const card = el('div', 'card run-empty-card');
      card.append(el('div', 'empty', 'No workflow runs observed yet.'));
      body.append(card);
      return;
    }
    for (const run of data.runs) body.append(runCard(run, now, select));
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
