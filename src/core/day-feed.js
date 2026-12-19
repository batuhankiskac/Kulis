/**
 * day-feed.js - in-memory daily event feed for the dashboard's Today view.
 *
 * Invariants:
 *  - Pure/in-memory: no persistence, filesystem, or network; every entry point never throws on malformed input.
 *  - Tracks only the current local calendar day. Events outside the snapshot day are pruned; at most maxEvents
 *    retained internally and at most 200 newest-first in snapshot(). Timestamps are clamped to their local day.
 *  - observe(sessions) seeds started/finished events for today on the first call (never floods older sessions),
 *    then diffs by session id: new -> session_started, status change -> session_finished, and attention changes
 *    between input/permission/stalled -> waiting_started/waiting_resolved (with waitMs). All strings are clipped;
 *    raw prompts, tool args and paths are never stored.
 *  - observeRecords baselines known record values on the first call and later emits record events on improvements.
 *  - Session tracking is bounded (maxSessions) and stale ids are pruned; snapshot returns deep copies.
 */
const DAY = 86_400_000;
const SNAPSHOT_EVENT_CAP = 200;
const MAX_RECORD_KEYS = 50;
const STALE_SESSION_MS = 2 * DAY;
const WAIT_KINDS = new Set(['input', 'permission', 'stalled']);
const KNOWN_RECORD_NAMES = [
  'longestSession',
  'biggestCall',
  'mostSubagents',
  'mostTokensDay',
  'peakParallel',
  'bestCacheHit',
  'nightOwlHour',
];
const KNOWN_RECORD_SET = new Set(KNOWN_RECORD_NAMES);
const RECORD_FIELDS = {
  longestSession: ['durationMs'],
  biggestCall: ['tokens'],
  mostSubagents: ['count'],
  mostTokensDay: ['tokens'],
  peakParallel: ['count'],
  bestCacheHit: ['rate'],
  nightOwlHour: ['value'],
};
const GENERIC_RECORD_FIELDS = ['value', 'durationMs', 'tokens', 'count', 'rate', 'minutes'];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clip = (v, max) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};
const clampInt = (v, dflt, lo, hi) => {
  const n = num(v);
  if (n === null) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
};
const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

/** Local day bounds for `ts`: start inclusive, end exclusive, plus YYYY-MM-DD label. */
function localDay(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  return {
    start: new Date(y, m, day).getTime(),
    end: new Date(y, m, day + 1).getTime(),
    label: `${y}-${pad2(m + 1)}-${pad2(day)}`,
  };
}

function clampToDay(ts, bounds) {
  const t = num(ts);
  if (t === null) return bounds.start;
  return Math.min(Math.max(t, bounds.start), Math.max(bounds.start, bounds.end - 1));
}

function copyEvent(ev) {
  return { ...ev };
}

export function createDayFeed({ now = Date.now, maxEvents = 500, maxSessions = 4000 } = {}) {
  const capEvents = clampInt(maxEvents, 500, 1, 5000);
  const capSessions = clampInt(maxSessions, 4000, 1, 100000);
  const clock = () => {
    try {
      const t = now();
      return Number.isFinite(t) ? t : Date.now();
    } catch {
      return Date.now();
    }
  };
  const resolveAt = (v) => num(v) ?? clock();

  /** @type {{seq:number, ev:object}[]} */
  let events = [];
  let seq = 0;
  /** sid -> { status:'finished'|'active', attKind:string|null, attSince:number|null, lastSeen:number } */
  const known = new Map();
  let seeded = false;
  /** clipped recordName -> numeric baseline */
  const recordBase = new Map();
  let recordsSeeded = false;

  function pushEvent(type, ts, ctx, extra) {
    seq++;
    const fields = {};
    if (ctx) {
      if (ctx.sid) fields.sessionId = ctx.sid;
      if (ctx.harness) fields.harness = ctx.harness;
      if (ctx.project) fields.project = ctx.project;
      if (ctx.model) fields.model = ctx.model;
      if (ctx.title) fields.title = ctx.title;
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) if (v !== null && v !== undefined) fields[k] = v;
    }
    const ev = { id: `e${seq}`, type, ts: Math.round(ts), ...fields };
    events.push({ seq, ev });
  }

  function pruneDay(bounds) {
    if (!events.length) return;
    const next = [];
    for (const w of events) {
      const ts = w.ev.ts;
      if (ts >= bounds.start && ts < bounds.end) next.push(w);
    }
    events = next;
  }

  function trimEvents() {
    if (events.length <= capEvents) return;
    events.sort((a, b) => a.ev.ts - b.ev.ts || a.seq - b.seq);
    events = events.slice(events.length - capEvents);
  }

  function pruneKnown(t) {
    const cutoff = t - STALE_SESSION_MS;
    for (const [id, k] of known) if (k.lastSeen < cutoff) known.delete(id);
    while (known.size > capSessions) {
      const oldest = known.keys().next().value;
      known.delete(oldest);
    }
  }

  function sessionContext(s) {
    const rawId = typeof s.id === 'string' ? s.id : (num(s.id) !== null ? String(s.id) : null);
    const sid = clip(rawId, 200);
    if (!sid) return null;
    return {
      sid,
      harness: clip(s.harness, 40),
      project: clip(s.project, 120),
      model: clip(s.model, 120),
      title: clip(s.title, 120),
    };
  }

  function processSession(s, t, bounds, firstRun) {
    if (!isObj(s)) return;
    const ctx = sessionContext(s);
    if (!ctx) return;
    const sid = ctx.sid;
    const finished = s.status === 'finished';
    const status = finished ? 'finished' : 'active';
    const startedAt = num(s.startedAt);
    const lastActivityAt = num(s.lastActivityAt);
    const startedTs = clampToDay(startedAt ?? t, bounds);
    const activityTs = clampToDay(lastActivityAt ?? t, bounds);

    let attKind = null;
    let attSince = null;
    if (!finished && isObj(s.attention) && typeof s.attention.kind === 'string' && WAIT_KINDS.has(s.attention.kind)) {
      attKind = s.attention.kind;
      attSince = num(s.attention.since) ?? t;
    }

    const prev = known.get(sid);
    if (firstRun) {
      if (startedAt !== null && startedAt >= bounds.start) pushEvent('session_started', startedTs, ctx, null);
      if (finished && lastActivityAt !== null && lastActivityAt >= bounds.start) {
        pushEvent('session_finished', activityTs, ctx, null);
      }
      known.delete(sid);
      known.set(sid, { status, attKind, attSince, lastSeen: t });
      return;
    }

    if (!prev) {
      pushEvent('session_started', startedTs, ctx, null);
      if (finished) pushEvent('session_finished', activityTs, ctx, null);
      if (attKind) pushEvent('waiting_started', clampToDay(attSince ?? t, bounds), ctx, { waitKind: attKind });
      known.delete(sid);
      known.set(sid, { status, attKind, attSince, lastSeen: t });
      return;
    }

    if (prev.attKind !== attKind) {
      if (prev.attKind) {
        const since = num(prev.attSince) ?? t;
        const waitMs = Math.max(0, Math.round(t - since));
        pushEvent('waiting_resolved', clampToDay(t, bounds), ctx, { waitKind: prev.attKind, waitMs });
      }
      if (attKind) {
        pushEvent('waiting_started', clampToDay(attSince ?? t, bounds), ctx, { waitKind: attKind });
      }
    }
    if (prev.status !== 'finished' && finished) {
      pushEvent('session_finished', activityTs, ctx, null);
    }
    known.delete(sid);
    known.set(sid, { status, attKind, attSince, lastSeen: t });
  }

  /** Feed current live store sessions; first call seeds today's started/finished without an older flood. */
  function observe(sessions, at) {
    try {
      const t = resolveAt(at);
      const bounds = localDay(t);
      pruneDay(bounds);
      let iter = null;
      try {
        if (sessions && typeof sessions[Symbol.iterator] === 'function') iter = sessions[Symbol.iterator]();
      } catch {
        iter = null;
      }
      if (iter) {
        const firstRun = !seeded;
        seeded = true;
        const scanCap = Math.max(1000, capSessions * 2);
        let count = 0;
        while (count < scanCap) {
          let step;
          try {
            step = iter.next();
          } catch {
            break;
          }
          if (!step || step.done) break;
          count++;
          try {
            processSession(step.value, t, bounds, firstRun);
          } catch {
            /* skip malformed session */
          }
        }
      }
      pruneDay(bounds);
      pruneKnown(t);
      trimEvents();
    } catch {
      /* never throw */
    }
  }

  /** Add an alert event; kind/level are clipped and never carry paths or prompt content. */
  function addAlert(info) {
    try {
      const obj = isObj(info) ? info : {};
      const at = num(obj.at);
      const ts = at ?? clock();
      const bounds = localDay(ts);
      const kind = clip(obj.kind, 40) ?? 'alert';
      const level = clip(obj.level, 20);
      const ev = { id: `e${seq + 1}`, type: 'alert', ts: Math.round(clampToDay(ts, bounds)), alertKind: kind };
      if (level) ev.level = level;
      seq++;
      events.push({ seq, ev });
      trimEvents();
      return copyEvent(ev);
    } catch {
      return null;
    }
  }

  function recordValue(name, raw) {
    if (typeof raw === 'number') {
      return Number.isFinite(raw) && raw >= 0 ? raw : null;
    }
    if (!isObj(raw)) return null;
    const canonical = RECORD_FIELDS[name] ?? [];
    for (const fields of [canonical, GENERIC_RECORD_FIELDS]) {
      for (const f of fields) {
        const n = num(raw[f]);
        if (n !== null && n >= 0) return n;
      }
    }
    return null;
  }

  function pushRecord(name, value, ts) {
    const ev = { id: `e${seq + 1}`, type: 'record', ts: Math.round(ts), recordName: name, value };
    seq++;
    events.push({ seq, ev });
  }

  /** Baseline known stats record values on the first call; later improvements emit record events. */
  function observeRecords(records, at) {
    try {
      if (!isObj(records)) return;
      const t = resolveAt(at);
      const bounds = localDay(t);
      const ts = clampToDay(t, bounds);
      const firstRun = !recordsSeeded;
      let handled = 0;

      const handle = (rawName) => {
        if (handled >= MAX_RECORD_KEYS) return;
        let raw;
        try {
          raw = records[rawName];
        } catch {
          return;
        }
        const value = recordValue(rawName, raw);
        if (value === null) return;
        const name = clip(rawName, 60);
        if (!name) return;
        handled++;
        const prev = recordBase.get(name);
        if (firstRun) {
          recordBase.set(name, value);
          return;
        }
        if (prev === undefined) {
          recordBase.set(name, value);
          pushRecord(name, value, ts);
          return;
        }
        const improved = name === 'nightOwlHour' ? value !== prev : value > prev;
        if (improved) {
          recordBase.set(name, value);
          pushRecord(name, value, ts);
        }
      };

      for (const name of KNOWN_RECORD_NAMES) {
        if (handled >= MAX_RECORD_KEYS) break;
        if (Object.prototype.hasOwnProperty.call(records, name)) {
          try {
            handle(name);
          } catch {
            /* skip malformed record */
          }
        }
      }
      if (handled < MAX_RECORD_KEYS) {
        for (const name of Object.keys(records)) {
          if (handled >= MAX_RECORD_KEYS) break;
          if (KNOWN_RECORD_SET.has(name)) continue;
          try {
            handle(name);
          } catch {
            /* skip malformed record */
          }
        }
      }
      recordsSeeded = true;
      trimEvents();
    } catch {
      /* never throw */
    }
  }

  /** Remove one session's feed state and events (late hidden-project discovery). */
  function forgetSession(sid) {
    try {
      if (typeof sid !== 'string' || !sid) return;
      known.delete(sid);
      events = events.filter((w) => w.ev.sessionId !== sid);
    } catch { /* feed cleanup is best effort */ }
  }

  /** Newest-first snapshot of today's events (capped at 200) plus summary counts. */
  function snapshot(at) {
    try {
      const t = resolveAt(at);
      const bounds = localDay(t);
      pruneDay(bounds);
      const summary = { started: 0, finished: 0, waitingStarted: 0, waitingResolved: 0, alerts: 0, records: 0 };
      for (const w of events) {
        const type = w.ev.type;
        if (type === 'session_started') summary.started++;
        else if (type === 'session_finished') summary.finished++;
        else if (type === 'waiting_started') summary.waitingStarted++;
        else if (type === 'waiting_resolved') summary.waitingResolved++;
        else if (type === 'alert') summary.alerts++;
        else if (type === 'record') summary.records++;
      }
      const sorted = events.slice().sort((a, b) => b.ev.ts - a.ev.ts || b.seq - a.seq);
      const out = [];
      for (let i = 0; i < sorted.length && i < SNAPSHOT_EVENT_CAP; i++) out.push(copyEvent(sorted[i].ev));
      return { generatedAt: Math.round(t), day: bounds.label, events: out, summary };
    } catch {
      let label = '';
      try {
        label = localDay(clock()).label;
      } catch {
        label = '';
      }
      return {
        generatedAt: Date.now(),
        day: label,
        events: [],
        summary: { started: 0, finished: 0, waitingStarted: 0, waitingResolved: 0, alerts: 0, records: 0 },
      };
    }
  }

  return { observe, addAlert, observeRecords, snapshot, forgetSession };
}
