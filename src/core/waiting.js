/**
 * waiting.js - tracks sessions waiting for user attention (input / permission / stalled).
 *
 * Invariants:
 *  - Never throws on malformed session entries; missing strings become null, lengths are capped.
 *    Only attention kinds input, permission and stalled count (tool-quiet and null do not).
 *  - waitedMs = max(0, at - since); since falls back to lastActivityAt and entries without a finite
 *    since are skipped (an episode needs a stable start to be tracked).
 *  - Episodes are keyed `${id}|${kind}|${since}`; an episode that disappears (attention cleared,
 *    session gone, kind/since changed) resolves once with resolvedAt = at. Resolved list keeps the
 *    last maxResolved entries (oldest dropped first, newest at the end).
 *  - snapshot() observes first, then aggregates the queue and today's (local day of at) resolutions.
 * Side effects: none besides mutating internal tracker state.
 */

const ATTENTION_KINDS = new Set(['input', 'permission', 'stalled']);
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

function capStr(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function normalizeId(v) {
  if (typeof v === 'string') return capStr(v, 200);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function normalizeSession(s, at) {
  if (!s || typeof s !== 'object') return null;
  const id = normalizeId(s.id);
  if (!id) return null;
  const att = s.attention;
  if (!att || typeof att !== 'object') return null;
  const kind = typeof att.kind === 'string' ? att.kind : null;
  if (!kind || !ATTENTION_KINDS.has(kind)) return null;
  let since = fin(att.since);
  if (since === null) since = fin(s.lastActivityAt);
  if (since === null) return null;
  const waitedMs = Math.max(0, at - since);
  return {
    id,
    harness: capStr(s.harness, 80),
    kind,
    since,
    waitedMs,
    status: capStr(s.status, 40),
    tool: capStr(att.tool, 160),
    title: capStr(s.title, 160),
    project: capStr(s.project, 160),
    model: capStr(s.model, 160),
  };
}

const queueRow = (r) => ({
  id: r.id,
  harness: r.harness,
  kind: r.kind,
  since: r.since,
  waitedMs: r.waitedMs,
  status: r.status,
  tool: r.tool,
  title: r.title,
  project: r.project,
  model: r.model,
});

const median = (xs) => {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
};

/**
 * @param {{now?:()=>number, maxResolved?:number, maxRecent?:number}} [o]
 */
export function createWaitTracker({ now = Date.now, maxResolved = 300, maxRecent = 25 } = {}) {
  const capResolved = Number.isFinite(maxResolved) ? Math.max(0, Math.floor(maxResolved)) : 300;
  const capRecent = Number.isFinite(maxRecent) ? Math.max(0, Math.floor(maxRecent)) : 25;
  /** @type {Map<string, {id:string, harness:string|null, kind:string, since:number}>} */
  const active = new Map();
  /** @type {Array<{id:string,harness:string|null,kind:string,since:number,resolvedAt:number,waitedMs:number}>} */
  const resolved = [];

  const resolveEntry = (ep, t) => {
    if (capResolved === 0) return;
    resolved.push({
      id: ep.id,
      harness: ep.harness,
      kind: ep.kind,
      since: ep.since,
      resolvedAt: t,
      waitedMs: Math.max(0, t - ep.since),
    });
    while (resolved.length > capResolved) resolved.shift();
  };

  function observe(sessions, at = now()) {
    try {
      let t = fin(at);
      if (t === null) t = fin(now());
      if (t === null) return [];
      const list = Array.isArray(sessions) ? sessions : [];
      const rows = [];
      for (const s of list) {
        const row = normalizeSession(s, t);
        if (row) rows.push(row);
      }
      rows.sort((a, b) => b.waitedMs - a.waitedMs || cmpStr(a.id, b.id));

      const current = new Map();
      for (const row of rows) current.set(`${row.id}|${row.kind}|${row.since}`, row);

      for (const [key, ep] of active) {
        if (!current.has(key)) resolveEntry(ep, t);
      }
      active.clear();
      for (const [key, row] of current) {
        active.set(key, { id: row.id, harness: row.harness, kind: row.kind, since: row.since });
      }
      return rows.map(queueRow);
    } catch {
      return [];
    }
  }

  function snapshot(sessions, at = now()) {
    const queue = observe(sessions, at);
    const t = fin(at) ?? fin(now()) ?? 0;
    const today = dayKey(t);

    const todayResolved = resolved.filter((r) => dayKey(r.resolvedAt) === today);
    const waits = todayResolved.map((r) => r.waitedMs);
    const totalResolvedWaited = waits.reduce((a, b) => a + b, 0);
    const longestMs = queue.reduce((m, r) => (r.waitedMs > m ? r.waitedMs : m), 0);

    const harnessMap = new Map();
    const bucket = (h) => {
      let b = harnessMap.get(h);
      if (!b) {
        b = { harness: h, waiting: 0, longestMs: 0, resolvedToday: 0, totalWaitedTodayMs: 0 };
        harnessMap.set(h, b);
      }
      return b;
    };
    for (const r of queue) {
      const b = bucket(r.harness);
      b.waiting += 1;
      if (r.waitedMs > b.longestMs) b.longestMs = r.waitedMs;
    }
    for (const r of todayResolved) {
      const b = bucket(r.harness);
      b.resolvedToday += 1;
      b.totalWaitedTodayMs += r.waitedMs;
    }
    const byHarness = [...harnessMap.values()].sort(
      (a, b) => b.waiting - a.waiting || b.totalWaitedTodayMs - a.totalWaitedTodayMs || cmpStr(a.harness ?? '', b.harness ?? ''),
    );

    return {
      now: t,
      queue,
      totals: {
        waiting: queue.length,
        longestMs,
        resolvedToday: todayResolved.length,
        totalWaitedTodayMs: totalResolvedWaited,
        medianWaitTodayMs: median(waits),
        longestWaitTodayMs: waits.length ? Math.max(...waits) : 0,
      },
      byHarness,
      recent: capRecent === 0 ? [] : resolved.slice(-capRecent),
    };
  }

  return { observe, snapshot };
}
