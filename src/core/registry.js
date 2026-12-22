/**
 * registry.js - sandboxed host for adapters. Turns files on disk into NormalizedEvents.
 *
 * MAINTAINER NOTES
 * - Adapters are pure parsers (detect/discover/parse). This module owns all I/O around them:
 *   stat, tailer reads, optional read-only sqlite, yielding to the event loop.
 * - NEVER throws to callers: every adapter call is wrapped. A throwing adapter becomes
 *   `degraded {reason, since}` and is skipped until its backoff expires (backoffMs, doubling up
 *   to 8x). Other adapters keep running. File-level read errors skip that file only.
 * - If an adapter's parse() throws, the file's tailer state is forgotten and it is re-read after
 *   the backoff; replays are harmless because event keys are deterministic.
 * - Discovery is stat-based. A ref is re-processed only when (mtimeMs,size) changed.
 *   Files with mtime older than `sinceMs` are ignored (the 30-day window).
 * - Scans are serialized (one at a time). The FIRST scan is the "initial scan": it yields to the
 *   event loop every few files and drives progress() from 0 to 1. progress() stays 1 afterwards.
 * - scan({paths}) narrows processing to hinted paths (full discovery still maps path->ref).
 *   scan({onBatch}) streams events per file via onBatch(events) and then returns [] (keeps memory
 *   flat on huge histories); without onBatch all events are returned.
 * - sqlite (omp agent.db, opencode.db, goose sessions.db, agy conversations/*.db): only through
 *   adapter.sqlite.read(db, cursor, {path}), opened readOnly and closed right after; sqlite.paths() may list
 *   many dbs, each with its own signature/cursor/state. A missing/corrupt db disables THAT db (sticky); busy/locked
 *   errors are transient and retried with exponential backoff (backoffMs, x2 up to 8x). Never degrades.
 * - `failures` is the consecutive-failed-scan count driving backoff: it is reset to 0 by any scan in which
 *   the adapter ran and did not degrade.
 * - kind 'json' refs (whole-document JSON files, e.g. Cline ui_messages.json, Amp threads) are read
 *   through `guard`, capped at 32 MiB and handed to parse() as one record {obj, offset:0}.
 * - liveHints() reads small registry json files via a size-capped reader that honours `guard`.
 * - No network, never writes to agent directories.
 */
import { stat, open } from 'node:fs/promises';
import { readFileSync, statSync, constants as fsc } from 'node:fs';
import { isBusyError } from '../adapters/safe.js';

const DAY = 86_400_000;
const YIELD_EVERY = 16;
const HINT_CACHE_MS = 1000;
const MAX_JSON_BYTES = 32 << 20; // whole-document JSON refs (kind 'json') above this are skipped

const tick = () => new Promise((r) => setImmediate(r));

function errMsg(e) {
  return String((e && e.message) || e || 'unknown error').slice(0, 200);
}

async function defaultOpenSqlite() {
  const { DatabaseSync } = await import('node:sqlite');
  return (p) => new DatabaseSync(p, { readOnly: true });
}

/** Whole-file read of a regular file, capped; a FIFO (or anything else) swapped in after discovery never blocks. */
async function readJsonCapped(p) {
  const fh = await open(p, fsc.O_RDONLY | (fsc.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > MAX_JSON_BYTES) throw new Error('too large');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    return buf.toString('utf8', 0, off);
  } finally {
    await fh.close().catch(() => {});
  }
}

export function createRegistry(
  adapters,
  {
    env,
    tailer,
    openSqlite,
    guard,
    sinceMs = 30 * DAY,
    maxDepth = 8,
    maxFiles = 20000,
    backoffMs = 30_000,
    now = Date.now,
    statFn = stat, // injectable for tests (e.g. a host that reports ctime as the birth time)
  } = {},
) {
  const list = Array.isArray(adapters) ? adapters.filter(Boolean) : [];
  // A backoff deadline is never set more than 8 x backoffMs ahead; one further ahead was set before the clock
  // stepped back and is due now (otherwise the adapter or db would stay skipped for the size of the step).
  const waiting = (until, t) => until > t && until - t <= backoffMs * 8;
  const E = () => ({ ...env, now: now() });
  let initialDone = false;
  let progressVal = 0;
  let chain = Promise.resolve();

  /** @type {Map<string, any>} */
  const A = new Map();
  for (const ad of list) {
    A.set(ad.id, {
      ad,
      state: 'absent',
      reason: 'not scanned yet',
      since: undefined,
      degradedUntil: 0,
      failures: 0,
      sessions: new Set(),
      badLines: 0,
      lastScanAt: null,
      files: new Map(), // path -> {mtimeMs, size, fileState}
      sqlite: new Map(), // db path -> {sig, cursor, off, busy, retryAt}
    });
  }

  let failedNow = new Set(); // adapters that degraded during the current scan
  function degrade(a, reason) {
    failedNow.add(a);
    const t = now();
    if (a.state !== 'degraded') a.since = t;
    a.failures++;
    a.state = 'degraded';
    a.reason = reason;
    a.degradedUntil = t + backoffMs * Math.min(8, 2 ** (a.failures - 1));
  }

  function normPaths(paths) {
    if (!paths) return null;
    const s = new Set(paths);
    return s.size ? s : null;
  }

  async function statOrNull(p) {
    try {
      return await statFn(p);
    } catch {
      return null;
    }
  }

  /** Phase 1 for one adapter: detect + discover + stat filter. Returns work items. */
  async function plan(a, hint, cutoff) {
    const ad = a.ad;
    let det;
    try {
      det = ad.detect(E()) || { state: 'unknown-format', reason: 'detect returned nothing' };
    } catch (e) {
      degrade(a, 'detect failed: ' + errMsg(e));
      return [];
    }
    const wasDegraded = a.state === 'degraded';
    if (!wasDegraded) {
      a.state = det.state;
      a.reason = det.reason;
    }
    if (det.state === 'absent') {
      a.state = 'absent';
      a.reason = det.reason;
      a.since = undefined;
      a.failures = 0;
      // Its data went away: drop the per-file state too (tailer offsets), or a file that reappears unchanged
      // at the same path would never be read again.
      for (const p of [...a.files.keys()]) forgetFile(a, p);
      return [];
    }
    let refs;
    try {
      refs = ad.discover(E(), { sinceMs, maxDepth, maxFiles }) || [];
    } catch (e) {
      degrade(a, 'discover failed: ' + errMsg(e));
      return [];
    }
    if (wasDegraded) {
      // Recovered: discover worked again. A later parse failure re-degrades it.
      a.state = det.state;
      a.reason = det.reason;
      a.since = undefined;
    }
    if (refs.length > maxFiles) refs = refs.slice(0, maxFiles);
    const items = [];
    const seen = new Set();
    for (const ref of refs) {
      if (!ref || typeof ref.path !== 'string') continue;
      seen.add(ref.path);
      if (hint && !hint.has(ref.path)) continue;
      const st = await statOrNull(ref.path);
      if (!st) {
        forgetFile(a, ref.path);
        continue;
      }
      const known = a.files.get(ref.path);
      const unchanged = known && known.mtimeMs === st.mtimeMs && known.size === st.size;
      if (unchanged) continue;
      if (!known && st.mtimeMs < cutoff) continue;
      items.push({ a, ref, st });
    }
    if (!hint) {
      // Purge entries for files that disappeared / fell out of discovery.
      for (const p of [...a.files.keys()]) {
        if (!seen.has(p)) forgetFile(a, p);
      }
    } else {
      // A hinted scan (the watcher's usual case) for a deleted / renamed-away file: discovery no longer lists it, so
      // the loop above never reaches it. Forget it here, or its per-file state lingers until a full scan (R89-01).
      for (const p of hint) if (a.files.has(p) && !seen.has(p)) forgetFile(a, p);
    }
    return items;
  }

  function forgetFile(a, p) {
    a.files.delete(p);
    try {
      tailer.forget(p);
    } catch {
      /* ignore */
    }
  }

  /**
   * Phase 2: process one work item, or one bounded batch of a huge jsonl file. Returns { events, more } (never
   * throws); `more` means the tailer stopped at its byte cap and the caller should deliver these and call again.
   */
  async function processItem({ a, ref, st }) {
    const ad = a.ad;
    let entry = a.files.get(ref.path);
    if (!entry) {
      entry = { mtimeMs: 0, size: 0, fileState: { unknown: 0 } };
      a.files.set(ref.path, entry);
    }
    let records = [];
    let more = false;
    let reset = false;
    let tailBad = 0; // counted only once parse() accepts the batch: a failing parse re-reads the file from 0
    if (ref.kind === 'jsonl') {
      try {
        const r = await tailer.read(ref.path);
        records = r.records;
        more = r.more === true;
        reset = r.reset === true;
        tailBad = r.badLines || 0;
      } catch {
        // Denied path or I/O error: skip this file for now (retry on next change). The tailer offset goes with the
        // adapter's fileState: resuming mid-file with a fresh state would parse new lines without their context.
        forgetFile(a, ref.path);
        return { events: [], more: false };
      }
    }
    if (ref.kind === 'json') {
      // Whole-document JSON (one object/array per file): read once per (mtime,size) change, size-capped.
      // Failure to read or parse leaves records empty so the adapter falls back to its mtime-only session.
      try {
        if (guard) guard(ref.path);
        if (st.size > MAX_JSON_BYTES) throw new Error('too large');
        records = [{ obj: JSON.parse(await readJsonCapped(ref.path)), offset: 0 }];
      } catch (e) {
        if (e && e.code === 'KULIS_DENIED') {
          a.files.delete(ref.path);
          return { events: [], more: false };
        }
        a.badLines++;
      }
    }
    // A rewritten/truncated file is re-read from offset 0: the adapter's running state (per-model totals, last ts,
    // model) described the old content and would count it twice, so it starts fresh with the re-read.
    // An empty reset (truncated to 0, or still being rewritten) keeps the old state until the re-read brings lines:
    // a fresh state with nothing to parse would make adapters emit their filename-hint fallback session.
    if (reset) entry.resetPending = true;
    if (entry.resetPending) {
      if (!records.length) { a.badLines += tailBad; return { events: [], more, reset }; }
      entry.fileState = { unknown: 0 };
      entry.resetPending = false;
    }
    const unknownBefore = entry.fileState.unknown || 0;
    let events;
    try {
      events = ad.parse(ref, records, { now: now(), stat: { mtimeMs: st.mtimeMs, size: st.size }, fileState: entry.fileState });
    } catch (e) {
      forgetFile(a, ref.path);
      degrade(a, 'parse failed: ' + errMsg(e));
      return { events: [], more: false };
    }
    a.badLines += Math.max(0, (entry.fileState.unknown || 0) - unknownBefore);
    entry.mtimeMs = st.mtimeMs;
    entry.size = st.size;
    a.badLines += tailBad;
    events = Array.isArray(events) ? events.filter((ev) => ev && typeof ev === 'object') : [];
    for (const ev of events) if (ev.sessionId) a.sessions.add(ev.sessionId);
    return { events, more, reset };
  }

  /**
   * Optional sqlite sources. An adapter exposes `sqlite.path(env)` (one db) or `sqlite.paths(env, {cutoff})`
   * (many, e.g. one db per conversation). Every db has its own signature/cursor/backoff state, so a
   * corrupt or busy db never blocks the others. read(db, cursor, {path}) returns {events, cursor}.
   */
  async function scanSqlite(a) {
    const ad = a.ad;
    if (!ad.sqlite || a.state === 'absent') return [];
    let paths = [];
    try {
      paths = typeof ad.sqlite.paths === 'function' ? ad.sqlite.paths(E(), { cutoff: now() - sinceMs }) : [ad.sqlite.path(E())];
    } catch {
      return [];
    }
    const out = [];
    for (const p of (Array.isArray(paths) ? paths : []).filter((x) => typeof x === 'string' && x)) {
      let ss = a.sqlite.get(p);
      if (!ss) a.sqlite.set(p, (ss = { sig: null, cursor: null, off: false, busy: 0, retryAt: 0 }));
      if (ss.off || waiting(ss.retryAt, now())) continue;
      let db = null;
      try {
        if (guard) guard(p);
        const main = await statOrNull(p);
        if (!main || !main.isFile()) continue; // sqlite opens in blocking mode: a FIFO here would hang the server
        const wal = await statOrNull(p + '-wal');
        const sig = `${main.mtimeMs}:${main.size}:${wal ? wal.mtimeMs + ':' + wal.size : ''}`;
        if (sig === ss.sig) continue;
        // A database deleted and created again (new inode) starts its rowids over: a cursor from the old file would
        // skip every new row until they passed the old high-water mark.
        // The inode alone is not enough: a filesystem may hand the freed inode straight back to the new file, so the
        // birth time (where the platform reports one) is part of the identity too.
        // Some hosts (no statx) report ctime as the birth time, which changes on every write: a birth time equal to
        // ctime is not trusted, and birth times are compared only when both sides have one.
        const id = `${main.dev}:${main.ino}`;
        const birth = main.birthtimeMs > 0 && main.birthtimeMs !== main.ctimeMs ? main.birthtimeMs : 0;
        if (ss.ino !== undefined && (id !== ss.ino || (birth && ss.birth && birth !== ss.birth))) {
          ss.cursor = null;
          // The generation is passed to the adapter for information; adapters key rows by content (omp: rowid and
          // timestamp) so a recreated db adds records and a db copied in place replaces them.
          ss.gen = (ss.gen ?? 0) + 1;
        }
        ss.ino = id;
        if (birth) ss.birth = birth;
        const open = openSqlite || (await defaultOpenSqlite());
        db = open(p);
        const res = ad.sqlite.read(db, ss.cursor, { path: p, gen: ss.gen ?? 0 }) || {};
        const next = res.cursor ?? ss.cursor;
        // Adapters read a bounded batch per call. While the cursor still moves there may be a backlog beyond it:
        // leave the signature unrecorded so the next scan reads on even if the file does not change again.
        const moved = JSON.stringify(next) !== JSON.stringify(ss.cursor);
        ss.cursor = next;
        ss.sig = moved ? null : sig;
        ss.busy = 0;
        const events = Array.isArray(res.events) ? res.events : [];
        for (const ev of events) {
          if (ev && ev.sessionId) a.sessions.add(ev.sessionId);
        }
        out.push(...events);
      } catch (e) {
        if (isBusyError(e)) {
          // Transient contention: keep sqlite enabled and try again later (signature not recorded).
          ss.busy++;
          ss.retryAt = now() + backoffMs * Math.min(8, 2 ** (ss.busy - 1));
        } else {
          ss.off = true; // missing/corrupt/denied db: skip it from now on
        }
      } finally {
        try {
          db && db.close();
        } catch {
          /* ignore */
        }
      }
    }
    return out;
  }

  async function doScan({ paths, onBatch } = {}) {
    const hint = normPaths(paths);
    const cutoff = now() - sinceMs;
    const out = [];
    const deliver = (events) => {
      if (!events.length) return;
      if (onBatch) {
        try {
          onBatch(events);
        } catch {
          /* consumer errors must not break scanning */
        }
      } else {
        for (const ev of events) out.push(ev);
      }
    };
    failedNow = new Set();
    const ran = new Set();
    const isInitial = !initialDone && !hint; // hint-narrowed scans never count as the first full scan
    if (isInitial) progressVal = 0;

    // Phase 1: plan every adapter (so progress has a denominator).
    const plans = [];
    for (const a of A.values()) {
      if (a.state === 'degraded' && waiting(a.degradedUntil, now())) continue;
      ran.add(a);
      try {
        plans.push(...(await plan(a, hint, cutoff)));
      } catch (e) {
        degrade(a, 'scan failed: ' + errMsg(e));
      }
    }

    // Phase 2: process.
    let done = 0;
    for (const item of plans) {
      const a = item.a;
      if (!(a.state === 'degraded' && waiting(a.degradedUntil, now()))) {
        try {
          // A huge file comes in bounded batches, each delivered (and its records dropped) before the next is read.
          // A reset after the first batch means the file is being rewritten under us: stop and let a later scan retry.
          for (let r = await processItem(item), n = 0; ; r = await processItem(item), n++) {
            deliver(r.events);
            if (!r.more || (n > 0 && r.reset)) break;
          }
        } catch (e) {
          degrade(a, 'scan failed: ' + errMsg(e));
        }
      }
      done++;
      if (isInitial) progressVal = done / plans.length;
      if (done % YIELD_EVERY === 0) await tick();
    }

    // Optional sqlite sources (omp agent.db).
    for (const a of A.values()) {
      if (a.state === 'degraded' && waiting(a.degradedUntil, now())) continue;
      try {
        deliver(await scanSqlite(a));
      } catch {
        /* scanSqlite handles its own failures */
      }
    }

    for (const a of ran) if (!failedNow.has(a)) a.failures = 0; // recovered: backoff starts over
    const t = now();
    for (const a of A.values()) {
      if (!(a.state === 'degraded' && waiting(a.degradedUntil, t))) a.lastScanAt = t;
      else a.lastScanAt = a.lastScanAt ?? null;
    }
    if (isInitial) {
      initialDone = true;
      progressVal = 1;
    }
    return out;
  }

  function scan(opts) {
    const run = chain.then(() => doScan(opts || {}));
    chain = run.catch(() => {});
    return run.catch(() => []);
  }

  function safeReadJson(p) {
    try {
      if (guard) guard(p);
      const st = statSync(p);
      if (!st.isFile() || st.size > 65536) return null;
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  let hintCache = { at: -Infinity, value: [] };
  function liveHints() {
    const t = now();
    if (t - hintCache.at < HINT_CACHE_MS) return hintCache.value;
    const value = [];
    for (const a of A.values()) {
      if (typeof a.ad.liveHints !== 'function' || a.state === 'absent') continue;
      try {
        const hs = a.ad.liveHints(E(), safeReadJson) || [];
        for (const h of hs) {
          if (h && h.sessionId && Number.isFinite(h.pid)) {
            value.push({ sessionId: h.sessionId, pid: h.pid, registryStatus: h.registryStatus, updatedAt: h.updatedAt });
          }
        }
      } catch {
        /* hints are best effort */
      }
    }
    hintCache = { at: t, value };
    return value;
  }

  let pendingCache = { at: -Infinity, value: [] };
  /**
   * Agent processes that run but have not written a transcript yet (adapters with pendingStarts(); omp only).
   * Cached like liveHints; the caller checks pid liveness. Never throws.
   * @returns {{harness:string, pid:number, startedAt:number, cwd?:string}[]}
   */
  function pendingStarts() {
    const t = now();
    if (t - pendingCache.at < HINT_CACHE_MS) return pendingCache.value;
    const value = [];
    for (const a of A.values()) {
      if (typeof a.ad.pendingStarts !== 'function' || a.state === 'absent') continue;
      try {
        for (const p of a.ad.pendingStarts(E(), safeReadJson) || []) {
          if (p && Number.isInteger(p.pid) && p.pid > 0 && Number.isFinite(p.startedAt)) {
            value.push({ harness: a.ad.id, pid: p.pid, startedAt: p.startedAt, ...(typeof p.cwd === 'string' && p.cwd ? { cwd: p.cwd } : {}) });
          }
        }
      } catch {
        /* best effort */
      }
    }
    pendingCache = { at: t, value };
    return value;
  }

  function health() {
    return [...A.values()].map((a) => {
      if (a.lastScanAt == null && a.state !== 'degraded') {
        try {
          const d = a.ad.detect(E());
          if (d && d.state) {
            a.state = d.state;
            a.reason = d.reason;
          }
        } catch {
          /* keep placeholder */
        }
      }
      const h = {
        id: a.ad.id,
        label: a.ad.label,
        color: a.ad.color,
        // 'verified' (checked against real files) or 'from docs' (written from public source): see docs/ADAPTERS.md
        ...(a.ad.confidence ? { confidence: a.ad.confidence } : {}),
        state: a.state,
        sessions: a.sessions.size,
        badLines: a.badLines,
        lastScanAt: a.lastScanAt,
      };
      if (a.reason !== undefined) h.reason = a.reason;
      if (a.since !== undefined) h.since = a.since;
      return h;
    });
  }

  function roots() {
    const out = new Set();
    for (const a of A.values()) {
      try {
        for (const r of a.ad.roots(E()) || []) out.add(r);
      } catch {
        /* ignore */
      }
    }
    return [...out];
  }

  return { scan, liveHints, pendingStarts, health, progress: () => progressVal, roots };
}
