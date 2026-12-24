// views/timeline.js - drawer widgets: session timeline (tool/message/user ticks on a time axis, gaps visible,
// pending tool marked) and subagent lanes (start..end bars on the same axis).
// Invariants: read-only; all text via textContent / SVG <title>; inputs may be partial, never throws.
import { svg } from '../lib/charts.js';
import { clip, fmtDuration, hColor, shortModel } from '../lib/format.js';
import { cleanEvents, timeScale, findGaps, axisTicks, laneLayout } from '../lib/timeline.js';
import { sessionEnd } from '../lib/session.js';
import { el } from '../lib/dom.js';

const W = 420, PADL = 62, PADR = 10;
const hhmm = (ts) => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const hhmmss = (ts) => new Date(ts).toLocaleTimeString('en-GB');
// Spans of a day or more need the day too, or every tick of a multi-day axis reads the same.
const dayHhmm = (ts) => `${new Date(ts).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' })} ${hhmm(ts)}`;
const span = (a, b) => (b - a >= 86_400_000 || new Date(a).toDateString() !== new Date(b).toDateString() ? dayHhmm : hhmm);
const ROWS = [['user', 'You'], ['message', 'Agent'], ['tool', 'Tools']];

function axis(root, sc, top, bottom) {
  const short = sc.t1 - sc.t0 < 10 * 60_000; // seconds on the axis for short spans, so ticks never repeat
  const fmt = short ? hhmmss : sc.t1 - sc.t0 >= 86_400_000 ? dayHhmm : hhmm;
  const ticks = axisTicks(sc.t0, sc.t1, 4);
  ticks.forEach((t, i) => {
    const x = PADL + sc.x(t);
    root.append(svg('line', { x1: x, x2: x, y1: top, y2: bottom, class: 'tl-grid' }));
    const tx = svg('text', { x, y: bottom + 12, class: 'axis', 'text-anchor': i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : 'middle' });
    tx.textContent = fmt(t); root.append(tx);
  });
}

/** detail: {timeline, pendingTool, exited} from /api/session. s: the session from client state. */
export function timelineChart(detail, s, now = Date.now()) {
  const events = cleanEvents(detail?.timeline);
  // A session whose process exited is not waiting on anything: its unanswered call is history, not a growing wait.
  const pend = !detail?.exited && detail?.pendingTool && Number.isFinite(detail.pendingTool.since) ? detail.pendingTool : null;
  const start = Math.min(events[0]?.ts ?? Infinity, s?.startedAt ?? Infinity, pend ? pend.since : Infinity);
  const live = s?.status !== 'finished' && !detail?.exited;
  const end = live ? now : Math.max(events[events.length - 1]?.ts ?? 0, s?.lastActivityAt ?? 0, start + 1000);
  const sc = timeScale(Number.isFinite(start) ? start : end - 60000, end, W - PADL - PADR);
  const rowH = 20, top = 6, bottom = top + ROWS.length * rowH + 2;
  const root = svg('svg', { viewBox: `0 0 ${W} ${bottom + 18}`, class: 'tl', role: 'img', 'aria-label': 'Session timeline' });
  axis(root, sc, top, bottom);
  const X = (ts) => PADL + sc.x(ts);
  ROWS.forEach(([, label], i) => {
    const y = top + i * rowH;
    const t = svg('text', { x: 0, y: y + 11, class: 'axis' }); t.textContent = label; root.append(t);
    root.append(svg('line', { x1: PADL, x2: W - PADR, y1: y + rowH / 2, y2: y + rowH / 2, class: 'tl-lane' }));
  });
  for (const g of findGaps(events, end)) {
    const x0 = X(g.from), x1 = X(g.to);
    const r = svg('rect', { x: x0, y: top, width: Math.max(1, x1 - x0), height: ROWS.length * rowH, class: 'tl-gap' });
    const ti = svg('title'); ti.textContent = `Quiet for ${fmtDuration(g.to - g.from)} (${span(g.from, g.to)(g.from)} to ${span(g.from, g.to)(g.to)})`; r.append(ti);
    root.append(r);
  }
  for (const e of events) {
    const row = Math.max(0, ROWS.findIndex(([k]) => k === e.type));
    const cy = top + row * rowH + rowH / 2, x = X(e.ts);
    let m;
    if (e.type === 'tool') m = svg('rect', { x: x - 1, y: cy - 5, width: 2, height: 10, class: 'tl-tool' });
    else if (e.type === 'message') m = svg('circle', { cx: x, cy, r: 3.5, class: 'tl-msg' });
    else m = svg('path', { d: `M${x} ${cy - 5}L${x + 5} ${cy}L${x} ${cy + 5}L${x - 5} ${cy}Z`, class: 'tl-user' });
    const ti = svg('title'); ti.textContent = `${hhmmss(e.ts)}  ${e.type}  ${clip(e.text ?? '', 100)}`; m.append(ti);
    root.append(m);
  }
  if (pend) {
    const since = pend.since; // `started` is a boolean (the tool began running), not a time
    const x0 = X(since), cy = top + 2 * rowH + rowH / 2;
    const bar = svg('rect', { x: x0, y: cy - 4, width: Math.max(4, X(end) - x0), height: 8, class: 'tl-pending' });
    const ti = svg('title'); ti.textContent = `Waiting on ${pend.name ?? 'a tool'} for ${fmtDuration(now - since)}`; bar.append(ti);
    root.append(bar);
  }
  if (live) root.append(svg('line', { x1: X(end), x2: X(end), y1: top - 2, y2: bottom, class: 'tl-now' }));
  return root;
}

/** Text list under the chart, newest first. */
export function timelineList(detail, n = 30) {
  const ul = el('ul', 'actlist');
  const ev = cleanEvents(detail?.timeline).reverse().slice(0, n);
  for (const e of ev) { const li = el('li'); li.append(el('b', '', e.type), document.createTextNode(`${hhmmss(e.ts)}  ${e.text ?? ''}`)); ul.append(li); }
  if (!ev.length) ul.append(el('li', '', 'No activity recorded yet.'));
  return ul;
}

export function pendingNote(detail, now = Date.now()) {
  const p = detail?.pendingTool;
  const since = p?.since;
  if (!p || !Number.isFinite(since) || detail.exited) return null;
  return el('div', 'tl-pend-note', `Waiting on ${p.name ?? 'a tool'} for ${fmtDuration(now - since)}.`);
}

/** Subagent lanes on the parent's time axis. Returns null when no child is known client-side. */
export function laneChart(s, getSession, select, now = Date.now()) {
  const { lanes, hidden } = laneLayout(s, getSession, now);
  if (!lanes.length) return null;
  const start = Math.min(s.startedAt, ...lanes.map((l) => l.start));
  const live = s.status !== 'finished';
  const end = Math.max(sessionEnd(s, now), ...lanes.map((l) => l.end), start + 1000);
  const sc = timeScale(start, end, W - PADL - PADR);
  const rowH = 17, top = 4, bottom = top + lanes.length * rowH;
  const root = svg('svg', { viewBox: `0 0 ${W} ${bottom + 18}`, class: 'tl lanes', role: 'img', 'aria-label': 'Subagent lanes' });
  axis(root, sc, top, bottom);
  lanes.forEach((l, i) => {
    const y = top + i * rowH;
    const g = svg('g', { class: 'lane', tabindex: '0', role: 'button' });
    const label = svg('text', { x: 0, y: y + 12, class: 'axis lane-label' }); label.textContent = clip(l.s.title || shortModel(l.s.model), 11); g.append(label);
    const x0 = PADL + sc.x(l.start), x1 = PADL + sc.x(l.end);
    const bar = svg('rect', { x: x0, y: y + 3, width: Math.max(3, x1 - x0), height: 10, class: `lane-bar${l.live ? ' live' : ''}`, fill: hColor(l.s.harness) });
    const ti = svg('title'); ti.textContent = `${l.s.title || shortModel(l.s.model)}: ${l.live ? 'running for' : 'ran for'} ${fmtDuration(l.end - l.start)} (${span(l.start, l.end)(l.start)}${l.live ? ' onward' : ' to ' + span(l.start, l.end)(l.end)})`; bar.append(ti);
    g.append(bar);
    g.addEventListener('click', () => select(l.id));
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(l.id); } });
    root.append(g);
  });
  if (live) root.append(svg('line', { x1: PADL + sc.x(end), x2: PADL + sc.x(end), y1: top, y2: bottom, class: 'tl-now' }));
  root.dataset.hidden = String(hidden);
  return root;
}
