/**
 * core/insights.js - cross-session signals derived from the normalized event stream: same-file edit conflicts,
 * stuck-loop detection and a 24 h replay ring for the Stage scrubber.
 *
 * Invariants:
 *  - Fed by app.js ingest() with every event AFTER store.apply; observe() never throws and is O(1) amortized
 *    (bounded maps, lazy pruning keyed on event ts, never on wall clock). No I/O, no timers.
 *  - All time comes from event ts (so the initial transcript scan rebuilds the ring) except conflicts()/replay()
 *    defaults, which use the injected now().
 *  - Memory bounds: 8 edit entries per path (5000 paths), 500 conflict pairs, 2000 session states, replay ring of
 *    at most 24 h behind the newest ts and 20000 frames.
 *  - Conflicts need two DIFFERENT session ids (subagents have their own ids, a session never conflicts with itself).
 *  - Stuck detection uses tool.sig / 'tool_error' sig fingerprints (adapters/kit.js). A long run of DISTINCT calls is
 *    never stuck: every new distinct sig counts as progress, as does every edit and every user message.
 *  - replay() builds fresh objects on every call (callers may mutate them); the ring is never exposed.
 *  - Per-session drawer facts (files(), lastStuck()): edited files with edit counts (at most 100 paths per session,
 *    least recently edited dropped first and counted in `dropped`; an edit is counted once per (path, ts), checked
 *    against the 8 newest timestamps of that path, so streaming duplicates are not double counted) and the newest stuck
 *    episode, kept after it clears so a finished session still says where it got stuck. files() returns RAW absolute
 *    paths: callers must shorten them before anything reaches a payload.
 *  - editsOf(path) returns copies of the per-path edit entries (raw paths; the caller maps them, e.g. app.js joins
 *    vault notes to the sessions that wrote them, and must not put the raw path in a payload).
 *  - alert(key, title, body) is the notifier hook; this module relies on the notifier for the "not before ready"
 *    gate and keeps its own once-per-key bookkeeping so the same pair/episode is not offered twice.
 * Side effects: none besides calling the injected alert().
 */

export const STUCK = Object.freeze({ sameSig: 4, sameErr: 3, burnMs: 20 * 60000, minCalls: 15 });
export const CONFLICT_WINDOW_MS = 10 * 60000;

const DAY_MS = 24 * 3600000;
const BUCKET_MS = 5000;
const MAX_FRAMES = 20000;
const MAX_PATHS = 5000;
const PER_PATH = 8;
const MAX_PAIRS = 500;
const MAX_SESSIONS = 2000;
const MAX_SIGS = 128;
const BURN_GAP_MS = 5 * 60000; // usage events further apart than this start a new burn period
const MAX_SNAPSHOTS = 2000;
const MAX_ALERT_KEYS = 2000;
// Far-future timestamps are capped at now + 6 h: enough that the 24 h replay ring still admits current frames and a
// stuck state goes stale within hours, loose enough for a host clock running somewhat behind its agents.
const MAX_SKEW_MS = 6 * 3600e3;
// Activity older than this (a late-found transcript, a resumed file replayed after ready) is analysed and kept in
// the replay ring but never raises a desktop alert: it describes something that is already over.
const ALERT_MAX_AGE_MS = 15 * 60000;
const STALE_MS = 30 * 60000; // a session silent this long (by the injected clock) is no longer reported as stuck
const FILES_PER_SESSION = 100;
const DROPPED_TRACK_MAX = 2000;
const SEEN_PER_FILE = 8;

/** Coarse tool category used by the Stage (read/edit/shell/web/agent/other). */
export function toolCategory(name) {
  const n = String(name || '').toLowerCase();
  if (/(^|_)(edit|write|multiedit|notebookedit|apply_patch|str_replace\w*|create)/.test(n)) return 'edit';
  if (/(bash|shell|exec|command|terminal|run)/.test(n)) return 'shell';
  if (/(read|grep|glob|find|search|ls|list|cat|view|open)/.test(n) && !/web/.test(n)) return 'read';
  if (/(web|fetch|http|browse|url)/.test(n)) return 'web';
  if (/(task|agent|spawn|subagent|delegate)/.test(n)) return 'agent';
  return 'other';
}

const fin = (n) => typeof n === 'number' && Number.isFinite(n);

/**
 * @param {{now?:()=>number, alert?:(key:string,title:string,body:string)=>any, shorten?:(p:string)=>string, label?:(sid:string)=>string}} [o]
 */
/** Short non-reversible tag for alert keys: keys reach SSE clients, so they must not carry raw absolute paths. */
function pathTag(p) {
  let h = 0x811c9dc5;
  for (let i = 0; i < p.length; i++) { h ^= p.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16);
}

export function createInsights({ now = Date.now, alert = () => null, shorten = (p) => p, label = (sid) => sid } = {}) {
  /** path -> [{sid, ts}] (at most PER_PATH) */
  const paths = new Map();
  /** "a|b|path" (a<b) -> {a, b, path, lastTs} */
  const pairs = new Map();
  const alerted = new Set();
  /** sid -> stuck/replay bookkeeping */
  const sess = new Map();
  /** bucket -> Map<key, frame> */
  const ring = new Map();
  let frameCount = 0;
  let maxTs = 0;
  let lastEvictTs = 0;

  /** True when the alert went out. A notifier that withholds it (null: not ready yet during the initial scan)
   * does not use the key up, so the same episode can alert once the dashboard is ready. */
  const safeAlert = (key, title, body) => {
    if (alerted.has(key)) return false;
    let r;
    try {
      r = alert(key, title, body);
    } catch {
      return false; // a failing notifier must never break ingestion
    }
    if (r === null) return false;
    alerted.add(key);
    if (alerted.size > MAX_ALERT_KEYS) alerted.delete(alerted.values().next().value);
    return true;
  };

  // ---------------------------------------------------------------- replay ring
  function evictOld() {
    const floor = Math.floor((Math.min(maxTs, now()) - DAY_MS) / BUCKET_MS);
    for (const [b, m] of ring) {
      if (b < floor) {
        frameCount -= m.size;
        ring.delete(b);
      }
    }
    if (frameCount > MAX_FRAMES) {
      const keys = [...ring.keys()].sort((x, y) => x - y);
      for (const b of keys) {
        if (frameCount <= MAX_FRAMES * 0.9) break;
        frameCount -= ring.get(b).size;
        ring.delete(b);
      }
    }
  }

  /** Inserts/merges one frame; returns the stored frame (or null when too old). Order-independent merge. */
  function addFrame(f) {
    if (f.ts < Math.min(maxTs, now()) - DAY_MS) return null; // a skewed-ahead maxTs must not shorten the ring
    const b = Math.floor(f.ts / BUCKET_MS);
    let m = ring.get(b);
    if (!m) ring.set(b, (m = new Map()));
    const key = `${f.sid}|${f.kind}|${f.kind === 'conflict' ? f.peer : ''}`;
    const cur = m.get(key);
    if (!cur) {
      m.set(key, f);
      frameCount++;
      // Enforce the cap on insert: events at or below maxTs never reach the eviction in observe().
      if (frameCount > MAX_FRAMES) evictOld();
      return f;
    }
    // Deterministic regardless of arrival order: the later ts wins, ties broken by the cat/peer text.
    const newer = f.ts > cur.ts || (f.ts === cur.ts && `${f.cat}|${f.peer}` > `${cur.cat}|${cur.peer}`);
    if (newer) {
      cur.ts = f.ts;
      cur.cat = f.cat;
      if (f.peer !== undefined) cur.peer = f.peer;
      if (f.path !== undefined) cur.path = f.path;
    }
    return cur;
  }

  function removeFrame(f) {
    const m = ring.get(Math.floor(f.ts / BUCKET_MS));
    if (!m) return;
    for (const [k, v] of m) {
      if (v === f) {
        m.delete(k);
        frameCount--;
        break;
      }
    }
    if (m.size === 0) ring.delete(Math.floor(f.ts / BUCKET_MS));
  }

  // ---------------------------------------------------------------- per-session state
  function stateOf(sid) {
    let st = sess.get(sid);
    if (st) { sess.delete(sid); sess.set(sid, st); } // recency order: the cap evicts the least recently active (R47-04)
    if (!st) {
      st = {
        harness: '', parent: null, minTs: Infinity, spawnFrame: null, spawnKind: 'spawn',
        lastSig: null, run: 0, runSince: 0, lastErr: null, errRun: 0, errSince: 0,
        sigs: new Set(), calls: 0, burnSince: null, lastUsageTs: 0, progressTs: 0,
        rep: null, err: null, burn: null, alertedKey: null, lastTs: 0,
        files: null, filesDropped: 0, lastTool: null, ep: null, eps: 0,
      };
      sess.set(sid, st);
      if (sess.size > MAX_SESSIONS) sess.delete(sess.keys().next().value);
    }
    return st;
  }

  function clearStuck(st) {
    st.lastSig = null;
    st.run = 0;
    st.lastErr = null;
    st.errRun = 0;
    st.rep = st.err = st.burn = null;
  }

  function progress(st, ts) {
    if (ts > st.progressTs) st.progressTs = ts;
    st.calls = 0;
    st.burn = null;
  }

  function evalBurn(st, ts) {
    if (st.burnSince === null || ts - st.lastUsageTs > BURN_GAP_MS) return;
    const base = Math.max(st.burnSince, st.progressTs);
    if (ts - base >= STUCK.burnMs && st.calls >= STUCK.minCalls) st.burn = st.burn || { reason: 'burn', since: base };
  }

  /** Returns false when the alert was withheld (old activity): the caller may raise it again later. */
  function raise(sid, st, info, ts) {
    if (now() - ts > ALERT_MAX_AGE_MS) return false;
    // The reason is part of the key: a repeat and an error episode can start at the same ts.
    const key = `stuck:${sid}:${info.reason}:${info.since}`;
    const why = info.reason === 'repeat' ? 'repeating the same tool call' : info.reason === 'error' ? 'hitting the same error' : 'burning tokens without edits or new tool calls';
    return safeAlert(key, 'Agent may be stuck', `${label(sid)} is ${why}.`);
  }

  function current(st) {
    return st.rep || st.err || st.burn || null;
  }

  // ---------------------------------------------------------------- conflicts
  function noteEdit(sid, harness, file, ts) {
    let list = paths.get(file);
    if (list) {
      paths.delete(file); // LRU: re-insert so actively edited paths are evicted last
    } else {
      list = [];
    }
    paths.set(file, list);
    if (paths.size > MAX_PATHS) paths.delete(paths.keys().next().value);
    for (const e of list) {
      if (e.sid === sid || Math.abs(ts - e.ts) > CONFLICT_WINDOW_MS) continue;
      const [a, b] = sid < e.sid ? [sid, e.sid] : [e.sid, sid];
      const pk = `${a}|${b}|${file}`;
      const cur = pairs.get(pk);
      // One alert per pair, file and window, measured from the last alert (a fixed clock bucket would alert twice
      // for a conflict that straddles a bucket boundary).
      let alertAt;
      // An old (replayed) conflict raises no alert and does not start the alert window either.
      const fresh = now() - ts <= ALERT_MAX_AGE_MS;
      if (cur) {
        if (ts > cur.lastTs) cur.lastTs = ts;
        if (fresh && ts - cur.alertAt >= CONFLICT_WINDOW_MS) alertAt = cur.alertAt = ts;
        pairs.delete(pk); // refresh recency for the MAX_PAIRS cap
        pairs.set(pk, cur);
      } else {
        if (fresh) alertAt = ts;
        pairs.set(pk, { a, b, path: file, lastTs: Math.max(ts, e.ts), alertAt: fresh ? ts : -Infinity });
        if (pairs.size > MAX_PAIRS) pairs.delete(pairs.keys().next().value);
      }
      if (alertAt !== undefined && !safeAlert(`conflict:${a}|${b}|${pathTag(file)}:${alertAt}`, 'Edit conflict', `${label(a)} and ${label(b)} both edited ${shorten(file)}`)) {
        const p = pairs.get(pk);
        if (p && p.alertAt === alertAt) p.alertAt = -Infinity; // withheld: the window has not started
      }
      addFrame({ ts, sid, harness, kind: 'conflict', cat: 'conflict', peer: e.sid, path: file });
    }
    // Keep every edit (not just the latest per session): an out-of-order older edit of the other session must still
    // be comparable with an earlier edit of this one. Bounded to PER_PATH entries.
    if (!list.some((e) => e.sid === sid && e.ts === ts)) list.push({ sid, ts });
    if (list.length > PER_PATH) {
      // Evict the oldest entry of the session holding the most entries so one noisy session cannot push out a peer.
      const counts = new Map();
      for (const e of list) counts.set(e.sid, (counts.get(e.sid) || 0) + 1);
      let top = null;
      for (const [k, n] of counts) if (top === null || n > counts.get(top)) top = k;
      let oi = -1;
      for (let i = 0; i < list.length; i++) if (list[i].sid === top && (oi < 0 || list[i].ts < list[oi].ts)) oi = i;
      list.splice(oi, 1);
    }
  }

  /** Per-session edit tally for the drawer summary (bounded, see the invariants). */
  function tallyFile(st, file, ts) {
    if (!st.files) st.files = new Map();
    let e = st.files.get(file);
    if (e) {
      if (e.seen.includes(ts)) return;
      st.files.delete(file); // LRU: most recently edited last
    } else {
      e = { n: 0, firstTs: ts, lastTs: ts, seen: [] };
      // A previously dropped path that comes back is no longer dropped (counted once per distinct path).
      if (st.droppedSet && st.droppedSet.delete(file)) st.filesDropped--;
    }
    st.files.set(file, e);
    e.n++;
    e.seen.push(ts);
    if (e.seen.length > SEEN_PER_FILE) e.seen.shift();
    if (ts > e.lastTs) e.lastTs = ts;
    if (ts < e.firstTs) e.firstTs = ts;
    if (st.files.size > FILES_PER_SESSION) {
      const gone = st.files.keys().next().value;
      st.files.delete(gone);
      st.filesDropped++;
      // Remember dropped paths (bounded) so a re-edit does not count them twice; past the cap the count is approximate.
      if (!st.droppedSet) st.droppedSet = new Set();
      if (st.droppedSet.size < DROPPED_TRACK_MAX) st.droppedSet.add(gone);
    }
  }

  /** Drops every trace of one session: edits, conflict pairs, replay frames and state (a session found to belong to a
   * hidden project after its first events were already observed). */
  function forget(sid) {
    sess.delete(sid);
    for (const [file, list] of paths) {
      const kept = list.filter((e) => e.sid !== sid);
      if (!kept.length) paths.delete(file);
      else if (kept.length !== list.length) paths.set(file, kept);
    }
    for (const [k, c] of pairs) if (c.a === sid || c.b === sid) pairs.delete(k);
    for (const [b, m] of ring) {
      for (const [k, f] of m) if (f.sid === sid || f.peer === sid) { m.delete(k); frameCount--; }
      if (m.size === 0) ring.delete(b);
    }
  }

  // ---------------------------------------------------------------- observe
  function observe(ev, session) {
    try {
      if (!ev || typeof ev.sessionId !== 'string' || !ev.sessionId || ev.sessionId === '@omp-db') return;
      if (!fin(ev.ts)) return;
      const sid = ev.sessionId;
      // Same skew cap as the store: one far-future ts (adapters accept up to 31 days ahead) would otherwise pin
      // maxTs, evict the replay ring and reject every later real frame, and keep its session "fresh" forever.
      const ts = Math.min(ev.ts, now() + MAX_SKEW_MS);
      const type = ev.type;
      if (type === 'limits') return;
      const st = stateOf(sid);
      const harness = ev.harness || (session && session.harness) || st.harness || '';
      st.harness = harness;
      if (ts > st.lastTs) st.lastTs = ts;
      if (ts > maxTs) {
        maxTs = ts;
        if (maxTs - lastEvictTs >= 60000 || frameCount > MAX_FRAMES) {
          lastEvictTs = maxTs;
          evictOld();
        }
      }

      // Parent link -> one spawn/handoff frame per session, kept at the session's earliest timestamp.
      const parent = ev.parentSessionId || (session && session.parentId) || null;
      if (parent && !st.parent) {
        st.parent = parent;
        st.spawnKind = ev.parentSessionId && !ev.inferredParent ? 'spawn' : 'handoff';
      }
      if (ts < st.minTs) st.minTs = ts;
      if (st.parent) {
        if (!st.spawnFrame || st.minTs < st.spawnFrame.ts) {
          if (st.spawnFrame) removeFrame(st.spawnFrame);
          st.spawnFrame = addFrame({ ts: st.minTs, sid, harness, kind: st.spawnKind, cat: st.spawnKind, peer: st.parent });
        }
      }

      if (type === 'tool' && ev.tool) {
        const sig = typeof ev.tool.sig === 'string' ? ev.tool.sig : null;
        const files = Array.isArray(ev.tool.files) ? ev.tool.files : [];
        addFrame({ ts, sid, harness, kind: 'tool', cat: toolCategory(ev.tool.name) });
        if (typeof ev.tool.name === 'string' && ev.tool.name) st.lastTool = ev.tool.name.slice(0, 60);
        if (files.length) {
          for (const f of files) if (typeof f === 'string' && f) { noteEdit(sid, harness, f, ts); tallyFile(st, f, ts); }
          st.lastSig = null;
          st.run = 0;
          st.lastErr = null;
          st.errRun = 0;
          st.rep = st.err = null;
          progress(st, ts);
        } else if (sig) {
          st.calls++;
          if (sig === st.lastSig) {
            st.run++;
          } else {
            st.lastSig = sig;
            st.run = 1;
            st.runSince = ts;
            st.rep = null;
          }
          if (!st.sigs.has(sig)) {
            st.sigs.add(sig);
            if (st.sigs.size > MAX_SIGS) st.sigs.delete(st.sigs.values().next().value);
            st.lastErr = null; // a new approach: the old error streak is over
            st.errRun = 0;
            st.err = null;
            progress(st, ts);
            st.calls = 1; // this call is the first of the new progress epoch
          }
          if (st.run >= STUCK.sameSig && !st.rep) st.rep = { reason: 'repeat', since: st.runSince };
        } else {
          st.calls++;
        }
        evalBurn(st, ts);
      } else if (type === 'tool_error' && typeof ev.sig === 'string') {
        if (ev.sig === st.lastErr) {
          st.errRun++;
        } else {
          st.lastErr = ev.sig;
          st.errRun = 1;
          st.errSince = ts;
          st.err = null;
        }
        if (st.errRun >= STUCK.sameErr && !st.err) st.err = { reason: 'error', since: st.errSince };
      } else if (type === 'usage') {
        if (st.burnSince === null || ts - st.lastUsageTs > BURN_GAP_MS) {
          st.burnSince = ts;
          st.calls = 0;
          st.burn = null;
        }
        if (ts > st.lastUsageTs) st.lastUsageTs = ts;
        addFrame({ ts, sid, harness, kind: 'state', cat: 'think' });
        evalBurn(st, ts);
      } else if (type === 'message') {
        if (ev.role === 'user') {
          clearStuck(st);
          progress(st, ts);
        }
        addFrame({ ts, sid, harness, kind: 'state', cat: ev.role === 'user' ? 'user' : 'think' });
      } else if (type === 'end' || type === 'exit') {
        clearStuck(st);
        st.burnSince = null;
        st.calls = 0;
        addFrame({ ts, sid, harness, kind: 'state', cat: 'idle' });
      }

      const cur = current(st);
      if (cur) {
        if (!st.ep || st.ep.reason !== cur.reason || st.ep.since !== cur.since) {
          st.ep = { reason: cur.reason, since: cur.since, until: ts, tool: cur.reason === 'burn' ? null : st.lastTool };
          st.eps++;
        } else if (ts > st.ep.until) st.ep.until = ts;
        const key = `${cur.reason}:${cur.since}`;
        if (st.alertedKey !== key && raise(sid, st, cur, ts)) st.alertedKey = key;
      }
    } catch {
      /* observe must never throw into ingest */
    }
  }

  // ---------------------------------------------------------------- queries
  function conflicts(at = now()) {
    const out = [];
    for (const c of pairs.values()) {
      if (c.lastTs >= at - CONFLICT_WINDOW_MS) out.push({ a: c.a, b: c.b, path: shorten(c.path), lastTs: c.lastTs });
    }
    return out.sort((x, y) => y.lastTs - x.lastTs);
  }

  /** Active conflicts with RAW paths (never shortened), newest first; callers must shorten before sending. */
  function rawConflicts(at = now()) {
    const out = [];
    for (const c of pairs.values()) {
      if (c.lastTs >= at - CONFLICT_WINDOW_MS) out.push({ a: c.a, b: c.b, path: c.path, lastTs: c.lastTs });
    }
    return out.sort((x, y) => y.lastTs - x.lastTs);
  }

  function bySession(sid, at = now()) {
    const out = [];
    for (const c of pairs.values()) {
      if (c.lastTs < at - CONFLICT_WINDOW_MS) continue;
      if (c.a === sid) out.push({ peer: c.b, path: shorten(c.path), lastTs: c.lastTs });
      else if (c.b === sid) out.push({ peer: c.a, path: shorten(c.path), lastTs: c.lastTs });
    }
    return out.sort((x, y) => y.lastTs - x.lastTs);
  }

  function stuck(sid, at = now()) {
    const st = sess.get(sid);
    if (st && at - st.lastTs > STALE_MS) return null; // dead/killed session without an 'end' event
    const c = st && current(st);
    return c ? { reason: c.reason, since: c.since } : null;
  }

  function replay(from, to, stepMs) {
    const hi = fin(to) ? to : now();
    let lo = fin(from) ? from : hi - DAY_MS;
    lo = Math.max(lo, hi - DAY_MS);
    if (lo > hi) lo = hi;
    let step = Math.max(BUCKET_MS, fin(stepMs) ? stepMs : BUCKET_MS);
    if ((hi - lo) / step > MAX_SNAPSHOTS) step = Math.ceil((hi - lo) / MAX_SNAPSHOTS);

    // Flatten (copies) the frames that can matter, oldest first.
    const flat = [];
    const bLo = Math.floor((lo - step) / BUCKET_MS);
    const bHi = Math.floor(hi / BUCKET_MS);
    for (const [b, m] of ring) {
      if (b < bLo || b > bHi) continue;
      for (const f of m.values()) flat.push({ ...f });
    }
    flat.sort((x, y) => x.ts - y.ts || (x.sid < y.sid ? -1 : x.sid > y.sid ? 1 : 0) || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0));

    const out = [];
    let i = 0; // first frame with ts > t - step
    let j = 0; // first frame with ts > t
    // Counted frames: at a huge |t| (e.g. ?to=-1e30) `t += step` is lost to float spacing and a t-driven loop never ends.
    const frames = Math.min(MAX_SNAPSHOTS, Math.floor((hi - lo) / step));
    for (let n = 0; n <= frames; n++) {
      const t = lo + n * step;
      while (j < flat.length && flat[j].ts <= t) j++;
      while (i < flat.length && flat[i].ts <= t - step) i++;
      const agents = new Map();
      const edges = [];
      const confs = [];
      for (let k = i; k < j; k++) {
        const f = flat[k];
        let a = agents.get(f.sid);
        if (!a) agents.set(f.sid, (a = { sid: f.sid, harness: f.harness, active: false, cat: null, _ts: -1 }));
        if (f.kind === 'tool' || f.kind === 'state') {
          a.active = a.active || f.cat !== 'idle';
          if (f.ts >= a._ts) {
            a._ts = f.ts;
            a.cat = f.cat;
          }
        } else if (f.kind === 'spawn' || f.kind === 'handoff') {
          edges.push({ from: f.peer, to: f.sid, kind: f.kind });
        } else if (f.kind === 'conflict') {
          const [x, y] = f.sid < f.peer ? [f.sid, f.peer] : [f.peer, f.sid];
          if (!confs.some((c) => c.a === x && c.b === y && c._p === f.path)) confs.push({ a: x, b: y, path: shorten(f.path || ''), _p: f.path });
        }
      }
      out.push({
        t,
        agents: [...agents.values()].sort((x, y) => (x.sid < y.sid ? -1 : x.sid > y.sid ? 1 : 0)).map(({ sid, harness, active, cat }) => ({ sid, harness, active, cat })),
        edges,
        conflicts: confs.map(({ a, b, path }) => ({ a, b, path })),
      });
    }
    return out;
  }

  /** Edited files of one session: {files: [{path (RAW, absolute), edits, firstTs, lastTs}], dropped}, most edits first. */
  function files(sid) {
    const st = sess.get(sid);
    if (!st || !st.files) return { files: [], dropped: st ? st.filesDropped : 0 };
    const out = [];
    for (const [p, e] of st.files) out.push({ path: p, edits: e.n, firstTs: e.firstTs, lastTs: e.lastTs });
    out.sort((x, y) => y.edits - x.edits || y.lastTs - x.lastTs);
    return { files: out, dropped: st.filesDropped };
  }

  /** Newest stuck episode of one session (also after it cleared), or null: {reason, since, until, tool, active, episodes}. */
  function lastStuck(sid, at = now()) {
    const st = sess.get(sid);
    if (!st || !st.ep) return null;
    const cur = stuck(sid, at);
    const active = !!cur && cur.reason === st.ep.reason && cur.since === st.ep.since;
    return { reason: st.ep.reason, since: st.ep.since, until: st.ep.until, tool: st.ep.tool, active, episodes: st.eps };
  }

  function stats() {
    return { frames: frameCount, paths: paths.size, sessions: sess.size };
  }

  /** Recorded edits of one exact path as fresh {sid, ts} copies, newest first (raw path in, never shortened out). */
  function editsOf(file) {
    const list = typeof file === 'string' ? paths.get(file) : null;
    return list ? list.map((e) => ({ sid: e.sid, ts: e.ts })).sort((a, b) => b.ts - a.ts) : [];
  }

  return { observe, forget, conflicts, rawConflicts, bySession, stuck, replay, stats, files, lastStuck, editsOf };
}
