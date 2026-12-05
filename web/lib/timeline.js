// timeline.js - pure geometry for the drawer's session timeline and subagent lanes (no DOM, tested from Node).
// Invariant: bad or missing timestamps are skipped, never throw; output is bounded (event cap, lane cap).

export const EVENT_CAP = 400;
export const LANE_CAP = 12;
const ok = (n) => typeof n === 'number' && Number.isFinite(n);

/** Keep valid events, oldest first, newest EVENT_CAP only. */
export function cleanEvents(timeline) {
  const list = (Array.isArray(timeline) ? timeline : []).filter((e) => e && ok(e.ts) && ['tool', 'message', 'user'].includes(e.type));
  list.sort((a, b) => a.ts - b.ts);
  return list.length > EVENT_CAP ? list.slice(-EVENT_CAP) : list;
}

/** Time axis: {t0, t1, x(ts)} mapping [t0,t1] onto [0,width]. t1 > t0 always. */
export function timeScale(t0, t1, width) {
  const a = ok(t0) ? t0 : 0;
  const b = ok(t1) && t1 > a ? t1 : a + 1000;
  return { t0: a, t1: b, x: (ts) => ((Math.min(Math.max(ts, a), b) - a) / (b - a)) * width };
}

/** Quiet stretches between consecutive events (and up to `end`) longer than max(minMs, 8% of the span). */
export function findGaps(events, end, { minMs = 90_000 } = {}) {
  if (!events.length) return [];
  const span = Math.max(1, (ok(end) ? end : events[events.length - 1].ts) - events[0].ts);
  const min = Math.max(minMs, span * 0.08);
  const gaps = [];
  for (let i = 1; i < events.length; i++) if (events[i].ts - events[i - 1].ts >= min) gaps.push({ from: events[i - 1].ts, to: events[i].ts });
  if (ok(end) && end - events[events.length - 1].ts >= min) gaps.push({ from: events[events.length - 1].ts, to: end, open: true });
  return gaps;
}

/** Round tick times across the axis (about `n` ticks). */
export function axisTicks(t0, t1, n = 4) {
  const out = [];
  for (let i = 0; i <= n; i++) out.push(t0 + ((t1 - t0) * i) / n);
  return out;
}

/**
 * Subagent lanes: one per child that is known client-side, ordered by start time.
 * end of a lane = lastActivityAt for finished children, `now` while still alive.
 */
export function laneLayout(session, getSession, now = Date.now()) {
  const lanes = [];
  for (const id of session?.children ?? []) {
    const c = getSession(id);
    if (!c || !ok(c.startedAt)) continue;
    const live = c.status !== 'finished';
    const end = live ? now : (ok(c.lastActivityAt) ? c.lastActivityAt : c.startedAt);
    lanes.push({ id, s: c, start: c.startedAt, end: Math.max(end, c.startedAt), live });
  }
  lanes.sort((a, b) => a.start - b.start);
  return { lanes: lanes.slice(0, LANE_CAP), hidden: Math.max(0, lanes.length - LANE_CAP) };
}
