// score.js - pure layout for the Score view: one line per agent, one dot per tool call, time left to right.
//
// Invariants (for the AI maintainer):
//  - Pure: no DOM, no clock reads (pass `now`), no network. Tested from Node (test/score.test.js).
//  - Input is the redacted snapshot the browser already has plus the per-session event log below; the log only
//    ever holds {ts, type, text} items the server already sent (snapshot activity[] or the drawer timeline).
//  - Output is bounded: rows are capped by the height that is available (the rest is reached by scrolling, see
//    `offset`), events per session by EVENT_CAP.
//  - A session is on the score when it played inside the visible window, is running, or needs the human; a child
//    always brings its parent along so a hand-off has somewhere to start from.
//  - Two sources of dots: the exact event log (recent, short) and the coarse map built from /api/replay frames
//    (a category per time step, up to 24 h back). Coarse dots are only drawn before a row's first exact event.
import { parseActivity, NOTE_CATS } from './story.js';
import { needsUser } from './attention.js';
import { isNum } from './format.js';

export const WINDOWS = [
  { ms: 60_000, label: '1 min' },
  { ms: 5 * 60_000, label: '5 min' },
  { ms: 15 * 60_000, label: '15 min' },
  { ms: 60 * 60_000, label: '1 hour' },
  { ms: 6 * 60 * 60_000, label: '6 hours' },
  { ms: 24 * 60 * 60_000, label: '24 hours' },
];
export const EVENT_CAP = 600;
/** How far back the view can be dragged; the server keeps 24 h of replay frames. */
export const MAX_PAN_MS = 24 * 60 * 60_000;
/** Dots of one category closer than this many pixels on one row are drawn once. */
const MIN_DX = 2;
/** Category of a replay frame's agent, by the web's name or the server's; anything else (think, idle) is 'other'. */
const COARSE_CAT = new Map(Object.entries(NOTE_CATS).filter(([cat]) => cat !== 'message')
  .flatMap(([cat, style]) => [[cat, cat], [style.server ?? cat, cat]]));
const TYPES = new Set(['tool', 'message', 'user']);

/** Per-session event log: merges snapshot activity and fetched timelines without duplicates, oldest first. */
export function createEventLog({ cap = EVENT_CAP } = {}) {
  const by = new Map(); // id -> { list, seen }
  const keyOf = (e) => `${e.ts}|${e.type}|${String(e.text ?? '')}`; // the full text: the server caps it at 200 chars in both the snapshot and the timeline
  return {
    add(id, items) {
      if (typeof id !== 'string' || !Array.isArray(items)) return 0;
      let slot = by.get(id);
      let added = 0, sorted = true;
      for (const e of items) {
        if (!e || !isNum(e.ts) || !TYPES.has(e.type)) continue;
        if (!slot) { slot = { list: [], seen: new Map() }; by.set(id, slot); }
        const k = keyOf(e);
        // Timeline items carry the server's unique key, snapshot activity does not. A keyed item is a new event unless
        // its key is known or it is the twin of one unkeyed snapshot item; an unkeyed item matches by content.
        const sk = typeof e.key === 'string' && e.key ? e.key : null;
        const ent = slot.seen.get(k);
        if (sk) {
          if (ent?.keys.has(sk)) continue;
          if (ent?.unkeyed) { ent.unkeyed = false; ent.keys.add(sk); continue; }
          if (ent) ent.keys.add(sk); else slot.seen.set(k, { unkeyed: false, keys: new Set([sk]) });
        } else {
          if (ent) continue;
          slot.seen.set(k, { unkeyed: true, keys: new Set() });
        }
        const cat = e.type === 'user' ? 'user' : parseActivity(e)?.cat ?? 'other';
        const last = slot.list[slot.list.length - 1];
        if (last && last.ts > e.ts) sorted = false;
        slot.list.push({ ts: e.ts, type: e.type, text: typeof e.text === 'string' ? e.text : '', cat });
        added++;
      }
      if (!slot || !added) return added;
      if (!sorted) slot.list.sort((a, b) => a.ts - b.ts);
      if (slot.list.length > cap) {
        for (const e of slot.list.splice(0, slot.list.length - cap)) slot.seen.delete(keyOf(e));
      }
      return added;
    },
    get(id) { return by.get(id)?.list ?? []; },
    has(id) { return by.has(id); },
    /** Forget sessions that are not in `keep` (a Set of ids). */
    prune(keep) { for (const id of [...by.keys()]) if (!keep.has(id)) by.delete(id); },
    get size() { return by.size; },
  };
}

/**
 * Coarse history from /api/replay frames: Map sid -> [{ts, type:'tool', text:'', cat, coarse:true}], oldest first.
 * Only active agents leave a dot; a thinking agent counts as 'other'. Frames carry no text, so neither do the dots.
 */
export function coarseEvents(frames, { cap = 2000 } = {}) {
  const out = new Map();
  const list = (Array.isArray(frames) ? frames : []).filter((f) => f && isNum(f.t) && Array.isArray(f.agents)).sort((a, b) => a.t - b.t);
  for (const f of list) {
    for (const a of f.agents) {
      if (!a || typeof a.sid !== 'string' || !a.active) continue;
      let l = out.get(a.sid);
      if (!l) out.set(a.sid, (l = []));
      if (l.length < cap) l.push({ ts: f.t, type: 'tool', text: '', cat: COARSE_CAT.get(a.cat) ?? 'other', coarse: true });
    }
  }
  return out;
}

const endOf = (s, now) => (s.status === 'finished' ? (isNum(s.lastActivityAt) ? s.lastActivityAt : s.startedAt) : now);

/**
 * Which sessions get a line, in a stable order: roots by start time, each followed by its children.
 * When they do not fit: rows with nothing to show in this stretch are left out first (`played(id)` says so; whoever
 * waits on the human, is running, or is the parent of a shown row stays), then `offset` scrolls through the rest.
 * `hidden` rows are reachable by scrolling; `quiet` rows were left out because nothing happened on them.
 * @returns {{rows: {s: object, depth: number, parent: string|null}[], hidden: number, quiet: number, total: number, offset: number}}
 */
export function scoreRows(sessions, { now, tStart, tEnd, maxRows = 12, played = null, offset = 0 } = {}) {
  const all = sessions instanceof Map ? sessions : new Map();
  const want = new Set();
  for (const s of all.values()) {
    if (!s || typeof s.id !== 'string' || !isNum(s.startedAt)) continue;
    const played = isNum(s.lastActivityAt) && s.lastActivityAt >= tStart && s.startedAt <= tEnd;
    const live = tEnd >= now - 1000 && (s.status === 'running' || needsUser(s));
    if (played || live) want.add(s.id);
  }
  // A child brings its parent (and grandparent) along.
  for (const id of [...want]) {
    let p = all.get(id)?.parentId, hops = 0;
    while (p && all.has(p) && !want.has(p) && hops++ < 4) { want.add(p); p = all.get(p).parentId; }
  }
  const kids = new Map();
  const roots = [];
  for (const id of want) {
    const s = all.get(id);
    const p = s.parentId && want.has(s.parentId) && s.parentId !== id ? s.parentId : null;
    if (p) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(s); } else roots.push(s);
  }
  const byStart = (a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1);
  roots.sort(byStart);
  const rows = [];
  const placed = new Set();
  const walk = (s, depth, parent) => {
    if (placed.has(s.id)) return; // a parent cycle in bad data must not loop
    placed.add(s.id);
    rows.push({ s, depth: Math.min(depth, 2), parent });
    for (const c of (kids.get(s.id) ?? []).sort(byStart)) walk(c, depth + 1, s.id);
  };
  for (const r of roots) walk(r, 0, null);
  for (const id of want) if (!placed.has(id)) walk(all.get(id), 0, null);
  const cap = Math.max(1, maxRows | 0);
  if (rows.length <= cap) return { rows, hidden: 0, quiet: 0, total: rows.length, offset: 0 };
  let list = rows;
  if (typeof played === 'function') {
    const keep = new Set();
    for (const r of rows) {
      if (!(played(r.s.id) || needsUser(r.s) || r.s.status === 'running')) continue;
      for (let id = r.s.id, hops = 0; id && !keep.has(id) && hops++ < 6; id = all.get(id)?.parentId) keep.add(id);
    }
    // Free slots go to the most recently active quiet rows, so the height is never left half empty.
    if (keep.size < cap) for (const r of rows.filter((x) => !keep.has(x.s.id)).sort((a, b) => (b.s.lastActivityAt ?? 0) - (a.s.lastActivityAt ?? 0)).slice(0, cap - keep.size)) keep.add(r.s.id);
    list = rows.filter((r) => keep.has(r.s.id));
  }
  const off = Math.min(Math.max(0, list.length - cap), Math.max(0, isNum(offset) ? Math.floor(offset) : 0));
  const kept = list.slice(off, off + cap);
  return { rows: kept, hidden: list.length - kept.length, quiet: rows.length - list.length, total: list.length, offset: off };
}

/**
 * Round tick times for the axis: about five ticks on a step that reads well (5 s ... 6 h).
 * `offsetMs` is the local time zone offset, so that hour steps land on round local hours.
 */
export function scoreTicks(tStart, tEnd, offsetMs = 0) {
  const span = tEnd - tStart;
  if (!(span > 0)) return [];
  // offsetMs may be a function of time (the view passes the local offset per instant) so a window that crosses a DST
  // change still lands every tick on a round local hour.
  const offAt = typeof offsetMs === 'function' ? (t) => { const o = offsetMs(t); return isNum(o) ? o : 0; } : () => (isNum(offsetMs) ? offsetMs : 0);
  const steps = [5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 21_600_000];
  const step = steps.find((s) => span / s <= 6) ?? steps[steps.length - 1];
  // Every local round time L in the window, converted with each offset in force inside it (at most two: one
  // change per window). A conversion counts only if that offset is really in force at the result, so a repeated
  // hour (fall-back) gets both of its ticks and a skipped hour (spring-forward) none.
  const o1 = offAt(tStart);
  const o2 = offAt(tEnd);
  const set = new Set();
  for (let L = Math.ceil((tStart + Math.min(o1, o2)) / step) * step; L <= tEnd + Math.max(o1, o2) && set.size < 24; L += step) {
    for (const o of o1 === o2 ? [o1] : [o1, o2]) {
      const t = L - o;
      if (t >= tStart && t <= tEnd && offAt(t) === o) set.add(t);
    }
  }
  const out = [...set].sort((a, b) => a - b).slice(0, 12);
  return out;
}

/**
 * Everything the renderer draws, in pixels.
 * @returns {{rows: object[], notes: object[], arcs: object[], bands: object[], ticks: {x:number,t:number}[],
 *   nowX: number|null, hidden: number, x0: number, x1: number, tStart: number, tEnd: number, rowH: number}}
 */
export function layoutScore({ sessions, log, coarse = null, now, tEnd = now, windowMs = WINDOWS[1].ms, W = 800, H = 400, labelW = 220, top = 46, bottom = 34, tzOffsetMs = 0, offset = 0 } = {}) {
  const win = isNum(windowMs) && windowMs > 0 ? windowMs : WINDOWS[1].ms;
  const end = isNum(tEnd) ? Math.min(tEnd, now) : now;
  const tStart = end - win;
  const x0 = Math.min(labelW, Math.max(120, W * 0.3)), x1 = Math.max(x0 + 40, W - 22);
  const xOf = (ts) => x0 + ((ts - tStart) / win) * (x1 - x0);
  const clampX = (x) => Math.min(x1, Math.max(x0, x));
  const avail = Math.max(40, H - top - bottom);
  // First index with ts >= t in a sorted list.
  const firstAt = (list, t) => { let lo = 0, hi = list.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].ts < t) lo = mid + 1; else hi = mid; } return lo; };
  const inWin = (list) => { const i = firstAt(list, tStart); return i < list.length && list[i].ts <= end; };
  const played = (id) => inWin(log?.get?.(id) ?? []) || (coarse instanceof Map && inWin(coarse.get(id) ?? []));
  const { rows: picked, hidden, quiet, total, offset: rowOffset } = scoreRows(sessions, { now, tStart, tEnd: end, maxRows: Math.max(1, Math.floor(avail / 34)), played, offset });
  const rowH = picked.length ? Math.min(72, Math.max(34, avail / picked.length)) : 48;
  const yOf = new Map();
  const rows = picked.map((r, i) => {
    const y = top + rowH * (i + 0.5);
    yOf.set(r.s.id, y);
    const life0 = Math.max(r.s.startedAt, tStart), life1 = Math.min(endOf(r.s, now), end);
    return { id: r.s.id, s: r.s, depth: r.depth, parent: r.parent, y, xa: clampX(xOf(life0)), xb: clampX(xOf(life1)), alive: life1 >= life0, head: r.s.status === 'running' && end >= now - 1000 };
  });
  const notes = [];
  for (const r of rows) {
    const list = log?.get?.(r.id) ?? [];
    const old = coarse instanceof Map ? coarse.get(r.id) ?? [] : [];
    // The coarse history only fills the stretch before the exact events begin.
    const exactFrom = list.length ? list[0].ts : Infinity;
    let lastX = -Infinity, lastCat = null;
    const put = (e) => {
      const x = xOf(e.ts);
      if (e.cat === lastCat && x - lastX < MIN_DX) return;
      lastX = x; lastCat = e.cat;
      notes.push({ x, y: r.y, cat: e.cat, ev: e, id: r.id });
    };
    for (let i = firstAt(old, tStart); i < old.length && old[i].ts <= end && old[i].ts < exactFrom; i++) put(old[i]);
    for (let i = firstAt(list, tStart); i < list.length && list[i].ts <= end; i++) put(list[i]);
  }
  const arcs = [];
  for (const r of rows) {
    const py = r.parent ? yOf.get(r.parent) : undefined;
    if (py === undefined) continue;
    if (r.s.startedAt >= tStart && r.s.startedAt <= end) arcs.push({ x: xOf(r.s.startedAt), y0: py, y1: r.y, back: false, id: r.id });
    const fin = r.s.status === 'finished' ? endOf(r.s, now) : null;
    if (fin !== null && fin >= tStart && fin <= end) arcs.push({ x: xOf(fin), y0: r.y, y1: py, back: true, id: r.id });
  }
  const bands = [];
  for (const r of rows) {
    if (!needsUser(r.s) || end < now - 1000) continue;
    const since = isNum(r.s.attention?.since) ? r.s.attention.since : (isNum(r.s.lastActivityAt) ? r.s.lastActivityAt : now);
    bands.push({ x0: clampX(xOf(since)), x1: clampX(xOf(end)), y: r.y, id: r.id, since, s: r.s });
  }
  const ticks = scoreTicks(tStart, end, tzOffsetMs).map((t) => ({ x: xOf(t), t }));
  return { rows, notes, arcs, bands, ticks, nowX: end >= now - 1000 ? xOf(end) : null, hidden, quiet, total, offset: rowOffset, x0, x1, tStart, tEnd: end, rowH };
}

/** The note nearest to (mx, my) within `r` pixels, or null. */
export function hitNote(layout, mx, my, r = 9) {
  let best = null, bd = r * r;
  for (const n of layout?.notes ?? []) {
    const dx = n.x - mx, dy = n.y - my, d = dx * dx + dy * dy;
    if (d <= bd) { bd = d; best = n; }
  }
  return best;
}

/** The row under y, or null. */
export function hitRow(layout, my) {
  const half = (layout?.rowH ?? 0) / 2;
  for (const r of layout?.rows ?? []) if (Math.abs(r.y - my) <= half) return r;
  return null;
}
