/**
 * stats.js - incremental usage statistics, windows, breakdowns, streaks and fun records.
 *
 * Maintainer notes (invariants):
 *  - addUsage is idempotent per `key` (replace semantics): a repeated key subtracts the old record from
 *    its hour bucket before adding the new one. Records without a key get a unique synthetic key.
 *  - Aggregation unit is the hour bucket keyed (day, hour, harness, provider, model, project); compute()
 *    iterates buckets, never raw events, except for per-call records (biggestCall, bestCacheHit).
 *  - Days/hours are LOCAL: local = utc + tzOffsetMin (default: system offset at creation).
 *  - Output shapes (documented for the web layer):
 *      windows.{today,d7,d30}: {tokens:{in,out,cacheRead,cacheWrite,total}, apiEquivalentUsd, billedUsd, calls, sessions, agents}
 *        d7 = last 7 local days incl. today, d30 = last 30. sessions = root sessions, agents = all sessions
 *        (incl. subagents), both counted by startedAt.
 *      by.{model,provider,project,harness}: all-time (days <= today, same upper bound as windows.*) array [{name, tokens:{...}, apiEquivalentUsd, billedUsd, calls}]
 *        (harness entries also carry sessions=roots and agents=all, and exist for harnesses with sessions but no usage)
 *        sorted by apiEquivalentUsd desc, tokens desc, name. byWindow.{today,d7,d30} has the same shape.
 *      heatmap[weekday 0=Sunday][hour 0-23] = total tokens (all time); busiestHour = hour number | null.
 *      streak: consecutive active local days; current stays alive if today has no activity yet but yesterday did.
 *      records: longestSession{id,harness,project,durationMs}, biggestCall{key,tokens,apiEquivalentUsd,...},
 *        mostSubagents{id,count,...}, mostTokensDay{day,tokens}, peakParallel{count,ts},
 *        bestCacheHit{rate,key,...} (per call: cacheRead/(in+cacheRead+cacheWrite)), nightOwlHour = busiest
 *        hour within 00-05 local (number | null). Missing records are null.
 *  - null apiEquivalentUsd / billedUsd count as 0 in sums. USD outputs are rounded to 1e-9.
 *  - history: {firstDay:'YYYY-MM-DD'|null, days:number} = first local day with any data and the number of
 *    distinct local days with data (archive + live).
 *  - ARCHIVE MERGE (persistent history, see core/history.js): loadArchive() supplies per (local day,
 *    harness) cells {calls, tokens, roots, agents, buckets}. For every (day, harness) exactly ONE source is
 *    used: the archive cell only when it is strictly richer than the live data for that cell, compared as
 *    (calls, tokens, agents) lexicographically; ties go to live (fresher). The two are never added, so a
 *    rescan of the same 30 days can never double count, and a harness that deleted old transcripts (live
 *    cell poorer or empty) falls back to the archive. Records are best-ever: max(archive record, live).
 *    exportArchive() returns the merged (effective) cells + records, which is what gets persisted.
 *  - MODEL CELLS (token speed, errors, cache savings; feed compare()/providerHealth()): one cell per
 *    (day, harness, provider, model), maintained by addUsage with the same replace-by-key reversal as buckets.
 *    harness is part of the key ON PURPOSE: the existing per-(day, harness) archive-vs-live decision then also
 *    decides which model cells win, so archived and live model data are never added together.
 *    A cell holds counters plus four sparse log-bucket histograms (measured tok/s, estimated tok/s, TTFT,
 *    prefill tok/s; see core/perf.js). The bin a call landed in is stored on its record (tpsBin, ...), so
 *    replacing a key subtracts exactly what was added. lastErrorTs/Text are not subtractable and are
 *    recomputed from the call records when the removed call was the newest error.
 *    compare(window, at) -> rows per provider+model (harnesses merged); providerHealth(window, at) -> rows per
 *    provider. window: 'today' | 'd7' | 'd30'. Row `tokens` is {in,out,cacheRead,cacheWrite,total} like windows.*.
 *    cacheSavedUsd is null when no call of the row had a priced cache-read rate (never 0 for "unknown").
 *    Estimated speeds (speedBasis 'estimated') are lower bounds; rows label speedBasis measured|estimated|mixed.
 *    Archive: exportArchive() adds optional `models` {'YYYY-MM-DD': {'harness|provider|model': compact cell}},
 *    <= 64 cells per day, lastErrorText re-sanitised, numbers and model names only; loadArchive() tolerates a
 *    missing or corrupt `models` (then those days simply have no model rows). The prefill histogram is not persisted.
 *  - PROJECT CELLS (cost per repo and branch; feed projects()): one cell per (day, harness, projectKey, branch),
 *    maintained by addUsage ONLY when u.projectKey is given, with the same replace-by-key reversal as buckets, and
 *    the same archive-vs-live decision per (day, harness) as model cells (never added together).
 *    A cell counts pricedCalls/unpricedCalls separately: usd is null when no call was priced (unpriced is null,
 *    never $0) and `partial` is true when both kinds exist. `sessions` is a live Set (archived as a count; counts from
 *    archive cells and live sets are summed, so a session spanning archived days is counted per day). activeMs sums gaps
 *    <= 5 min between one session's consecutive usage events, counted once per new key (a re-ingested key or an
 *    out-of-order event adds nothing: activeMs is a best-effort lower bound, not subtractable).
 *    projects(range, at) -> [{key,name,usd|null,partial,tokens,sessions,activeMs,lastTs,branches:[{branch,usd,partial,
 *    tokens,sessions,activeMs,lastTs}]}], range today|7d|30d|all, sorted by usd desc (null last) then tokens.
 *    Archive: exportArchive() adds optional `projects` {'YYYY-MM-DD': {'harness|projectKey|branch': {pk,br,nm,t,u,pc,uc,s,a,lt}}},
 *    <= 64 cells per day (overflow folded into per-harness 'other' cells); loadArchive() tolerates a missing or corrupt
 *    `projects`. Only keys, names and numbers are stored; absolute project roots never reach this module.
 *  - ACTIVITY (heat map feed): activity(days, at) -> {days, from:'YYYY-MM-DD' (oldest local day), tz (minutes), projects[], models[],
 *    rows:[[dayIdx,hour,projectIdx,modelIdx,tokens,usd,calls]]} from the archive-merged hour buckets. days is clamped to 1..90
 *    (default 28), dayIdx 0 = `from`, the last day is today (future-dated usage ignored). projects/models keep the ACTIVITY_TOP
 *    biggest by tokens in the range, the rest fold into 'other', so rows are bounded by days*24*(ACTIVITY_TOP+1)^2 and are sparse.
 *    usd is API-equivalent (null counts 0). Names are the same labels as by.project / by.model; never absolute paths.
 *  - DAILY (trends feed): daily(days=30, at) -> {days, tz, from, rows:[DayRow]} for the last days local days (1..90 clamped,
 *    default 30), oldest first with empty days included. Derived from effective() (archive vs live never added), model cells
 *    supply errors/errorRate/cacheSavedUsd/speedTps/speedBasis, buckets supply tokens/calls/api/billed/pricedCalls. A day
 *    with no priced call has apiEquivalentUsd null (never 0); partial marks a priced+unpriced mix. models = top 8 by tokens.
 *  - Pure in-memory; no I/O.
 */

import { callSpeed, classifyError, sanitizeError, cacheRatio, binOf, histNew, histAddBin, histQuantile, histMerge, histValid } from './perf.js';

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const r9 = (x) => Math.round(x * 1e9) / 1e9;
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const ACTIVITY_TOP = 12;
const emptyTok = () => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

export function createStats({ now = Date.now, tzOffsetMin } = {}) {
  const tz = Number.isFinite(tzOffsetMin) ? tzOffsetMin : -new Date(now()).getTimezoneOffset();
  const dayOf = (ts) => Math.floor((ts + tz * MIN) / DAY);
  const hourOf = (ts) => Math.floor(((((ts + tz * MIN) % DAY) + DAY) % DAY) / HOUR);
  const weekdayOf = (day) => (((day + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
  const dayLabel = (day) => new Date(day * DAY).toISOString().slice(0, 10);

  const labelDay = (label) => Math.floor(Date.parse(`${label}T00:00:00Z`) / DAY);

  const buckets = new Map();
  /** @type {Map<string, object>} live model cells, key day|harness|provider|model */
  const mcells = new Map();
  const calls = new Map();
  const sessions = new Map();
  /** @type {Map<string, object>} live project cells, key day|harness|projectKey|branch */
  const pcells = new Map();
  /** Per session: last usage ts seen (for activeMs gaps). Bounded by trimming oldest when large. */
  const lastUsageTs = new Map();
  /** sid -> Map(project-cell key -> credited activeMs), so forgetSession can undo its active time. */
  const activeBySession = new Map();
  /** @type {Map<string, {day:number, harness:string, calls:number, tokens:number, roots:number, agents:number, buckets:object[]}>} */
  let archive = new Map();
  let archiveRecords = {};
  let anon = 0;
  let version = 0;
  let cache = { version: -1 };
  let effCache = { version: -1 };

  function bucketAdd(rec, sign) {
    const bk = `${rec.day}|${rec.hour}|${rec.harness}|${rec.provider}|${rec.model}|${rec.project}`;
    let b = buckets.get(bk);
    if (!b) {
      b = { day: rec.day, hour: rec.hour, harness: rec.harness, provider: rec.provider, model: rec.model, project: rec.project, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, api: 0, billed: 0, calls: 0, priced: 0 };
      buckets.set(bk, b);
    }
    b.in += sign * rec.in;
    b.out += sign * rec.out;
    b.cacheRead += sign * rec.cacheRead;
    b.cacheWrite += sign * rec.cacheWrite;
    b.api += sign * rec.api;
    b.billed += sign * rec.billed;
    b.calls += sign;
    if (rec.apiEquivalentUsd !== null) b.priced += sign; // api is 0 for unpriced: keep "unknown" apart from "free"
    if (b.calls <= 0) buckets.delete(bk);
  }

  const cellKey = (r) => `${r.day}|${r.harness}|${r.provider}|${r.model}`;
  const newCell = (r) => ({
    day: r.day, harness: r.harness, provider: r.provider, model: r.model,
    calls: 0, errors: 0, byKind: {}, byStatus: {}, lastErrorTs: 0, lastErrorText: null,
    in: 0, out: 0, cacheRead: 0, cacheWrite: 0, api: 0, billed: 0,
    cacheSaved: 0, pricedCalls: 0, apiPricedCalls: 0, measuredCalls: 0, estimatedCalls: 0,
    hM: histNew(), hE: histNew(), hT: histNew(), hP: histNew(),
  });
  const bump = (o, k, d) => {
    const n = (o[k] || 0) + d;
    if (n > 0) o[k] = n;
    else delete o[k];
  };

  function cellAdd(rec, sign) {
    const ck = cellKey(rec);
    let c = mcells.get(ck);
    if (!c) mcells.set(ck, (c = newCell(rec)));
    c.calls += sign;
    c.in += sign * rec.in;
    c.out += sign * rec.out;
    c.cacheRead += sign * rec.cacheRead;
    c.cacheWrite += sign * rec.cacheWrite;
    c.api += sign * rec.api;
    c.billed += sign * rec.billed;
    // `api` is 0 for an unpriced call, so it cannot tell "free" from "unknown": count priced calls separately.
    if (rec.apiEquivalentUsd !== null) c.apiPricedCalls += sign;
    if (rec.cacheSaved !== null) {
      c.cacheSaved += sign * rec.cacheSaved;
      c.pricedCalls += sign;
    }
    if (rec.err) {
      c.errors += sign;
      bump(c.byKind, rec.err.kind, sign);
      if (rec.err.status !== null) bump(c.byStatus, rec.err.status, sign);
      if (sign > 0 && rec.ts >= c.lastErrorTs) {
        c.lastErrorTs = rec.ts;
        c.lastErrorText = rec.err.text;
      }
    }
    if (rec.tpsBin !== null) {
      if (rec.basis === 'measured') { c.measuredCalls += sign; histAddBin(c.hM, rec.tpsBin, sign); }
      else { c.estimatedCalls += sign; histAddBin(c.hE, rec.tpsBin, sign); }
    }
    if (rec.ttftBin !== null) histAddBin(c.hT, rec.ttftBin, sign);
    if (rec.prefillBin !== null) histAddBin(c.hP, rec.prefillBin, sign);
    if (c.calls <= 0) mcells.delete(ck);
  }

  /** The newest-error fields cannot be subtracted: mark the cell, one rescan of the call records settles all marked cells. */
  const staleErr = new Set();
  function recomputeLastError(ck) {
    if (mcells.has(ck)) staleErr.add(ck);
  }
  function settleLastErrors() {
    if (!staleErr.size) return;
    const todo = new Map();
    for (const ck of staleErr) {
      const c = mcells.get(ck);
      if (!c) continue;
      c.lastErrorTs = 0;
      c.lastErrorText = null;
      if (c.errors > 0) todo.set(ck, c);
    }
    staleErr.clear();
    if (!todo.size) return;
    for (const r of calls.values()) {
      if (!r.err) continue;
      const c = todo.get(cellKey(r));
      if (c && r.ts >= c.lastErrorTs) { c.lastErrorTs = r.ts; c.lastErrorText = r.err.text; }
    }
  }

  const PROJECT_IDLE_GAP = 5 * MIN;
  const MAX_LAST_USAGE = 20000;
  const pcKey = (r) => `${r.day}|${r.harness}|${r.projectKey}|${r.branch}`;

  /** Cells whose newest call was replaced by an older one: lastTs is recomputed (one pass) before it is read. */
  const lastDirty = new Set();
  function settleProjects() {
    if (!lastDirty.size) return;
    const fresh = new Map();
    for (const r of calls.values()) {
      if (!r.projectKey) continue;
      const k = pcKey(r);
      if (lastDirty.has(k) && r.ts > (fresh.get(k) ?? 0)) fresh.set(k, r.ts);
    }
    for (const k of lastDirty) {
      const c = pcells.get(k);
      if (c) c.lastTs = fresh.get(k) ?? 0;
    }
    lastDirty.clear();
  }

  /** `by`: the record replacing `rec` (same key), when removing. */
  function projectAdd(rec, sign, by = null) {
    if (!rec.projectKey) return;
    const ck = pcKey(rec);
    let c = pcells.get(ck);
    if (!c) {
      c = { day: rec.day, harness: rec.harness, pk: rec.projectKey, name: rec.projectName, branch: rec.branch, tokens: 0, api: 0, priced: 0, unpriced: 0, calls: 0, activeMs: 0, lastTs: 0, sess: new Set(), sc: new Map() };
      pcells.set(ck, c);
    }
    c.calls += sign;
    c.tokens += sign * (rec.in + rec.out + rec.cacheRead + rec.cacheWrite);
    c.api += sign * rec.api;
    if (rec.apiEquivalentUsd !== null) c.priced += sign;
    else c.unpriced += sign;
    if (sign > 0) {
      if (rec.ts > c.lastTs) c.lastTs = rec.ts;
      if (rec.sessionId) {
        c.sess.add(rec.sessionId);
        c.sc.set(rec.sessionId, (c.sc.get(rec.sessionId) ?? 0) + 1);
      }
    } else {
      // Undo what this call contributed: a call re-keyed under another session (resume, fork) must not count both.
      if (rec.sessionId && c.sc.has(rec.sessionId)) {
        const n = c.sc.get(rec.sessionId) - 1;
        if (n > 0) c.sc.set(rec.sessionId, n);
        else (c.sc.delete(rec.sessionId), c.sess.delete(rec.sessionId));
      }
      const kept = by && pcKey(by) === ck && by.ts >= rec.ts;
      if (!kept && rec.ts >= c.lastTs && c.calls > 0) lastDirty.add(ck);
    }
    if (c.calls <= 0) (pcells.delete(ck), lastDirty.delete(ck));
  }

  /** activeMs: credit the gap since the session's previous usage event (once per new key). */
  function projectActive(rec) {
    if (!rec.projectKey || !rec.sessionId) return;
    const prev = lastUsageTs.get(rec.sessionId);
    if (prev === undefined || rec.ts > prev) {
      lastUsageTs.delete(rec.sessionId);
      lastUsageTs.set(rec.sessionId, rec.ts);
      if (lastUsageTs.size > MAX_LAST_USAGE) lastUsageTs.delete(lastUsageTs.keys().next().value);
    }
    if (prev === undefined || rec.ts <= prev) return;
    const gap = rec.ts - prev;
    if (gap > PROJECT_IDLE_GAP) return;
    const ck = pcKey(rec);
    const c = pcells.get(ck);
    if (c) {
      c.activeMs += gap;
      let parts = activeBySession.get(rec.sessionId);
      if (!parts) {
        if (activeBySession.size >= MAX_LAST_USAGE) activeBySession.delete(activeBySession.keys().next().value);
        activeBySession.set(rec.sessionId, (parts = new Map()));
      }
      parts.set(ck, (parts.get(ck) ?? 0) + gap);
    }
  }

  function addUsage(u) {
    if (!u || !Number.isFinite(u.ts)) return;
    const key = u.key ?? `anon:${anon++}`;
    const t = u.tokens || {};
    const rec = {
      key,
      ts: u.ts,
      day: dayOf(u.ts),
      hour: hourOf(u.ts),
      harness: u.harness ?? 'unknown',
      provider: u.provider ?? 'unknown',
      model: u.model ?? 'unknown',
      project: u.project ?? 'unknown',
      in: num(t.in ?? t.input),
      out: num(t.out ?? t.output),
      cacheRead: num(t.cacheRead),
      cacheWrite: num(t.cacheWrite),
      api: Number.isFinite(u.apiEquivalentUsd) ? u.apiEquivalentUsd : 0,
      billed: Number.isFinite(u.billedUsd) ? u.billedUsd : 0,
      apiEquivalentUsd: Number.isFinite(u.apiEquivalentUsd) ? u.apiEquivalentUsd : null,
      cacheSaved: Number.isFinite(u.cacheSavedUsd) ? u.cacheSavedUsd : null,
      projectKey: typeof u.projectKey === 'string' && u.projectKey ? u.projectKey.slice(0, 200) : null,
      projectName: typeof u.projectName === 'string' && u.projectName ? u.projectName.slice(0, 200) : null,
      branch: typeof u.branch === 'string' && u.branch ? u.branch.slice(0, 200) : '(unknown)',
      sessionId: typeof u.sessionId === 'string' && u.sessionId ? u.sessionId : null,
    };
    if (rec.projectKey && !rec.projectName) rec.projectName = rec.projectKey;
    const sp = callSpeed({ tokens: t, durationMs: u.durationMs, ttftMs: u.ttftMs, speedBasis: u.speedBasis, stopReason: u.stopReason, errorStatus: u.errorStatus });
    rec.basis = sp ? sp.basis : null;
    rec.tpsBin = sp ? binOf('tps', sp.tps) : null;
    rec.ttftBin = sp && sp.ttftMs !== null ? binOf('ttft', sp.ttftMs) : null;
    rec.prefillBin = sp && sp.prefillTps !== null ? binOf('tps', sp.prefillTps) : null;
    const ce = classifyError({ stopReason: u.stopReason, errorStatus: u.errorStatus, errorText: u.errorText });
    rec.err = ce ? { kind: ce.kind, status: ce.status, text: sanitizeError(u.errorText, u.errorStatus) } : null;
    const old = calls.get(key);
    if (old) { bucketAdd(old, -1); cellAdd(old, -1); }
    calls.set(key, rec);
    bucketAdd(rec, 1);
    cellAdd(rec, 1);
    // Add before removing the old record so a same-cell re-add keeps its activeMs and session set.
    projectAdd(rec, 1);
    if (old) projectAdd(old, -1, rec);
    if (!old) projectActive(rec);
    if (old && old.err) recomputeLastError(cellKey(old));
    version++;
  }

  function upsertSession(s) {
    if (!s || s.id == null) return;
    const prev = sessions.get(s.id) || {};
    const next = { ...prev };
    for (const k of ['harness', 'parentId', 'startedAt', 'lastActivityAt', 'project']) if (s[k] !== undefined) next[k] = s[k];
    next.id = s.id;
    sessions.set(s.id, next);
    version++;
  }

  /** Remove all live usage and session accounting for one session (late hidden-project discovery). */
  function forgetSession(id) {
    if (typeof id !== 'string' || !id) return false;
    let changed = false;
    for (const [key, rec] of [...calls]) {
      if (rec.sessionId !== id) continue;
      bucketAdd(rec, -1);
      cellAdd(rec, -1);
      if (rec.err) recomputeLastError(cellKey(rec));
      projectAdd(rec, -1);
      calls.delete(key);
      changed = true;
    }
    const parts = activeBySession.get(id);
    if (parts) {
      for (const [ck, ms] of parts) {
        const c = pcells.get(ck);
        if (c) c.activeMs = Math.max(0, c.activeMs - ms);
      }
      activeBySession.delete(id);
      changed = true;
    }
    if (sessions.delete(id)) changed = true;
    if (lastUsageTs.delete(id)) changed = true;
    if (!changed) return false;
    settleLastErrors();
    settleProjects();
    version++;
    return true;
  }

  function newAgg() {
    return { tokens: emptyTok(), apiEquivalentUsd: 0, billedUsd: 0, calls: 0, priced: 0 };
  }
  function addTo(a, b) {
    a.tokens.in += b.in;
    a.tokens.out += b.out;
    a.tokens.cacheRead += b.cacheRead;
    a.tokens.cacheWrite += b.cacheWrite;
    a.tokens.total += b.in + b.out + b.cacheRead + b.cacheWrite;
    a.apiEquivalentUsd += b.api;
    a.billedUsd += b.billed;
    a.calls += b.calls;
    a.priced += b.priced ?? b.calls; // archives written before the count existed: as before, treated as priced
  }
  // apiEquivalentUsd is null when calls exist but none was priced: unpriced is unknown, never $0 (a mix sums the
  // priced part only and says so with partial).
  const finish = ({ priced, ...a }) => ({
    ...a,
    apiEquivalentUsd: a.calls > 0 && priced === 0 ? null : r9(a.apiEquivalentUsd),
    billedUsd: r9(a.billedUsd),
    ...(priced > 0 && priced < a.calls ? { partial: true } : {}),
  });

  const startOf = (x) => (Number.isFinite(x.startedAt) ? x.startedAt : x.lastActivityAt);

  /**
   * Effective data after the archive merge (see header): buckets[] and per (day, harness) session counts.
   * Cached per version; loadArchive() and every live change bump the version.
   */
  function effective() {
    if (effCache.version === version) return effCache;
    const live = new Map(); // day|harness -> {calls, tokens, roots, agents}
    const cell = (day, harness) => {
      const k = `${day}|${harness}`;
      let c = live.get(k);
      if (!c) live.set(k, (c = { day, harness, calls: 0, tokens: 0, roots: 0, agents: 0 }));
      return c;
    };
    for (const b of buckets.values()) {
      const c = cell(b.day, b.harness);
      c.calls += b.calls;
      c.tokens += b.in + b.out + b.cacheRead + b.cacheWrite;
    }
    let undated = { roots: 0, agents: 0 };
    for (const x of sessions.values()) {
      const st = startOf(x);
      if (!Number.isFinite(st)) {
        undated.agents++;
        if (x.parentId == null) undated.roots++;
        continue;
      }
      const c = cell(dayOf(st), x.harness ?? 'unknown');
      c.agents++;
      if (x.parentId == null) c.roots++;
    }
    const richer = (a, l) => a.calls !== l.calls ? a.calls > l.calls : a.tokens !== l.tokens ? a.tokens > l.tokens : a.agents > l.agents;
    const fromArchive = new Set();
    for (const [k, a] of archive) if (!live.has(k) || richer(a, live.get(k))) fromArchive.add(k);
    const effBuckets = [];
    for (const b of buckets.values()) if (!fromArchive.has(`${b.day}|${b.harness}`)) effBuckets.push(b);
    const counts = new Map(); // day|harness -> {day, harness, roots, agents}
    for (const [k, c] of live) if (!fromArchive.has(k)) counts.set(k, { day: c.day, harness: c.harness, roots: c.roots, agents: c.agents, calls: c.calls, tokens: c.tokens });
    for (const k of fromArchive) {
      const a = archive.get(k);
      for (const b of a.buckets) effBuckets.push(b);
      counts.set(k, { day: a.day, harness: a.harness, roots: a.roots, agents: a.agents, calls: a.calls, tokens: a.tokens });
    }
    settleLastErrors();
    // A richer archive day replaces the live model/project cells only when it has such cells: an archive written
    // without those sections (older release) would otherwise blank the day in Projects and Compare.
    const archModels = new Set([...fromArchive].filter((k) => archive.get(k).models.length));
    const archProjects = new Set([...fromArchive].filter((k) => archive.get(k).projects.length));
    const effModels = [];
    for (const c of mcells.values()) if (!archModels.has(`${c.day}|${c.harness}`)) effModels.push(c);
    for (const k of archModels) for (const c of archive.get(k).models) effModels.push(c);
    const effProjects = [];
    for (const c of pcells.values()) if (!archProjects.has(`${c.day}|${c.harness}`)) effProjects.push(c);
    for (const k of archProjects) for (const c of archive.get(k).projects) effProjects.push(c);
    effCache = { version, buckets: effBuckets, counts, undated, fromArchive, models: effModels, projects: effProjects };
    return effCache;
  }

  function sessionCounts(eff, harness, minDay, maxDay) {
    let roots = 0;
    let agents = 0;
    for (const c of eff.counts.values()) {
      if (c.harness !== harness || c.day < minDay || c.day > maxDay) continue;
      roots += c.roots;
      agents += c.agents;
    }
    return { sessions: roots, agents };
  }

  /** Same [minDay, maxDay] day window as windows.*: future-dated usage must not make `by` disagree with them. */
  function breakdown(eff, minDay, maxDay) {
    const out = {};
    for (const dim of ['model', 'provider', 'project', 'harness']) {
      const m = new Map();
      for (const b of eff.buckets) {
        if (b.day < minDay || b.day > maxDay) continue;
        let a = m.get(b[dim]);
        if (!a) m.set(b[dim], (a = newAgg()));
        addTo(a, b);
      }
      if (dim === 'harness') {
        for (const c of eff.counts.values()) {
          if (c.day < minDay || c.day > maxDay || c.agents === 0) continue;
          if (!m.has(c.harness)) m.set(c.harness, newAgg());
        }
      }
      out[dim] = [...m.entries()]
        .map(([name, a]) => ({ name, ...finish(a), ...(dim === 'harness' ? sessionCounts(eff, name, minDay, maxDay) : {}) }))
        .sort((x, y) => (y.apiEquivalentUsd ?? -1) - (x.apiEquivalentUsd ?? -1) || y.tokens.total - x.tokens.total || (x.name < y.name ? -1 : 1));
    }
    return out;
  }

  function derived(today) {
    if (cache.version === version && cache.today === today) return cache;
    // Like the windows, records ignore anything stamped after today (a skewed clock): a future call or session end
    // would otherwise set a permanent record (R93-03).
    const future = (ts) => Number.isFinite(ts) && dayOf(ts) > today;
    const futureSession = (s) => future(s.startedAt) || future(s.lastActivityAt);
    // Parallelism sweep over session intervals (starts sort before ends at equal ts).
    const ev = [];
    for (const s of sessions.values()) {
      if (!Number.isFinite(s.startedAt) || futureSession(s)) continue;
      const end = Number.isFinite(s.lastActivityAt) ? Math.max(s.lastActivityAt, s.startedAt) : s.startedAt;
      ev.push([s.startedAt, 1], [end, -1]);
    }
    ev.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let cur = 0;
    let peak = null;
    for (const [t, d] of ev) {
      cur += d;
      if (!peak || cur > peak.count) peak = { count: cur, ts: t };
    }
    // Longest session and biggest subagent tree.
    let longest = null;
    const treeCount = new Map();
    for (const s of sessions.values()) {
      if (Number.isFinite(s.startedAt) && Number.isFinite(s.lastActivityAt) && !futureSession(s)) {
        const d = s.lastActivityAt - s.startedAt;
        if (!longest || d > longest.durationMs) longest = { id: s.id, harness: s.harness ?? null, project: s.project ?? null, durationMs: d };
      }
      if (s.parentId != null && sessions.has(s.parentId) && !futureSession(s)) {
        let root = s;
        for (let i = 0; i < 64 && root.parentId != null && sessions.has(root.parentId); i++) root = sessions.get(root.parentId);
        if (root !== s) treeCount.set(root.id, (treeCount.get(root.id) || 0) + 1);
      }
    }
    let most = null;
    for (const [id, count] of treeCount) {
      if (!most || count > most.count) {
        const r = sessions.get(id);
        most = { id, count, harness: r.harness ?? null, project: r.project ?? null };
      }
    }
    // Per-call records.
    let biggest = null;
    let bestCache = null;
    for (const c of calls.values()) {
      if (future(c.ts)) continue;
      const total = c.in + c.out + c.cacheRead + c.cacheWrite;
      if (total > 0 && (!biggest || total > biggest.tokens)) {
        biggest = { key: c.key, tokens: total, apiEquivalentUsd: c.apiEquivalentUsd === null ? null : r9(c.apiEquivalentUsd), model: c.model, provider: c.provider, harness: c.harness, project: c.project, ts: c.ts };
      }
      const prompt = c.in + c.cacheRead + c.cacheWrite;
      if (prompt > 0 && c.cacheRead > 0) {
        const rate = c.cacheRead / prompt;
        if (!bestCache || rate > bestCache.rate || (rate === bestCache.rate && prompt > bestCache.promptTokens)) {
          bestCache = { rate, key: c.key, model: c.model, harness: c.harness, project: c.project, ts: c.ts, promptTokens: prompt };
        }
      }
    }
    cache = { version, today, peak, longest, most, biggest, bestCache };
    return cache;
  }

  /** Best-ever merge of one record: `metric` picks the comparable number; live wins ties (fresher ids). */
  function best(live, old, metric) {
    if (!old || typeof old !== 'object' || !Number.isFinite(metric(old))) return live;
    if (!live) return old;
    return metric(old) > metric(live) ? old : live;
  }

  /**
   * The result depends on `at` only through its day, so it is memoized per (version, day): the server's 5 s tick
   * and the summary poll no longer rescan every bucket of all history while nothing changed. Callers must treat
   * the returned object as read-only.
   */
  let computeMemo = { version: -1, today: NaN, value: null };
  function compute(at = now()) {
    const today = dayOf(at);
    if (computeMemo.version === version && computeMemo.today === today) return computeMemo.value;
    const value = computeFresh(at, today);
    computeMemo = { version, today, value };
    return value;
  }
  function computeFresh(at, today) {
    const eff = effective();
    const spans = { today: 1, d7: 7, d30: 30 };
    const windows = {};
    const byWindow = {};
    for (const [name, len] of Object.entries(spans)) {
      const minDay = today - len + 1;
      const a = newAgg();
      for (const b of eff.buckets) if (b.day >= minDay && b.day <= today) addTo(a, b);
      let roots = 0;
      let agents = 0;
      for (const c of eff.counts.values()) {
        if (c.day < minDay || c.day > today) continue;
        roots += c.roots;
        agents += c.agents;
      }
      windows[name] = { ...finish(a), sessions: roots, agents };
      byWindow[name] = breakdown(eff, minDay, today);
    }
    let allRoots = eff.undated.roots;
    let allAgents = eff.undated.agents;
    for (const c of eff.counts.values()) if (c.day <= today) { allRoots += c.roots; allAgents += c.agents; }

    const heatmap = Array.from({ length: 7 }, () => new Array(24).fill(0));
    const hourTotals = new Array(24).fill(0);
    const dayTokens = new Map();
    const activeDays = new Set();
    for (const b of eff.buckets) {
      if (b.day > today) continue; // a future stamp (skewed clock) is outside every window: no record either (R92-01)
      const tok = b.in + b.out + b.cacheRead + b.cacheWrite;
      heatmap[weekdayOf(b.day)][b.hour] += tok;
      hourTotals[b.hour] += tok;
      dayTokens.set(b.day, (dayTokens.get(b.day) || 0) + tok);
      activeDays.add(b.day);
    }
    const dataDays = new Set(activeDays);
    for (const c of eff.counts.values()) if (c.day <= today && (c.agents > 0 || c.calls > 0)) dataDays.add(c.day);
    let busiestHour = null;
    let bestH = 0;
    hourTotals.forEach((v, h) => {
      if (v > bestH) {
        bestH = v;
        busiestHour = h;
      }
    });
    let nightOwlHour = null;
    let bestN = 0;
    for (let h = 0; h < 6; h++) {
      if (hourTotals[h] > bestN) {
        bestN = hourTotals[h];
        nightOwlHour = h;
      }
    }
    let mostTokensDay = null;
    for (const [d, t] of dayTokens) if (t > 0 && (!mostTokensDay || t > mostTokensDay.tokens)) mostTokensDay = { day: dayLabel(d), tokens: t };

    const sorted = [...activeDays].sort((a, b) => a - b);
    let bestRun = 0;
    let run = 0;
    for (let i = 0; i < sorted.length; i++) {
      run = i > 0 && sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
      if (run > bestRun) bestRun = run;
    }
    let current = 0;
    let d = activeDays.has(today) ? today : today - 1;
    while (activeDays.has(d)) {
      current++;
      d--;
    }

    const dv = derived(today);
    const ar = archiveRecords;
    const firstDay = dataDays.size ? Math.min(...dataDays) : null;
    return {
      windows,
      by: breakdown(eff, -Infinity, today),
      byWindow,
      counts: { sessions: allRoots, agents: allAgents },
      heatmap,
      busiestHour,
      streak: { current, best: Math.max(bestRun, Number.isFinite(ar.streakBest) ? ar.streakBest : 0) },
      records: {
        longestSession: best(dv.longest, ar.longestSession, (r) => r.durationMs),
        biggestCall: best(dv.biggest, ar.biggestCall, (r) => r.tokens),
        mostSubagents: best(dv.most, ar.mostSubagents, (r) => r.count),
        mostTokensDay: best(mostTokensDay, ar.mostTokensDay, (r) => r.tokens),
        peakParallel: best(dv.peak, ar.peakParallel, (r) => r.count),
        bestCacheHit: best(dv.bestCache, ar.bestCacheHit, (r) => r.rate),
        nightOwlHour,
      },
      history: { firstDay: firstDay === null ? null : dayLabel(firstDay), days: dataDays.size },
    };
  }

  const WINDOW_DAYS = { today: 1, d7: 7, d30: 30 };
  const windowCells = (window, at) => {
    const len = WINDOW_DAYS[window] ?? WINDOW_DAYS.d7;
    const today = dayOf(at);
    const minDay = today - len + 1;
    return effective().models.filter((c) => c.day >= minDay && c.day <= today);
  };
  const sumInto = (a, c) => {
    a.calls += c.calls; a.errors += c.errors;
    a.in += c.in; a.out += c.out; a.cacheRead += c.cacheRead; a.cacheWrite += c.cacheWrite;
    a.api += c.api; a.billed += c.billed; a.cacheSaved += c.cacheSaved; a.pricedCalls += c.pricedCalls; a.apiPricedCalls += c.apiPricedCalls;
    a.measured += c.measuredCalls; a.estimated += c.estimatedCalls;
    for (const [k, v] of Object.entries(c.byKind)) a.byKind[k] = (a.byKind[k] || 0) + v;
    for (const [k, v] of Object.entries(c.byStatus)) a.byStatus[k] = (a.byStatus[k] || 0) + v;
    if (c.lastErrorTs > a.lastErrorTs) { a.lastErrorTs = c.lastErrorTs; a.lastErrorText = c.lastErrorText; }
  };
  const newSum = () => ({ calls: 0, errors: 0, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, api: 0, billed: 0, cacheSaved: 0, pricedCalls: 0, apiPricedCalls: 0, measured: 0, estimated: 0, byKind: {}, byStatus: {}, lastErrorTs: 0, lastErrorText: null });
  const rate = (e, c) => (c > 0 ? e / c : null);

  /**
   * Model comparison rows for a window ('today'|'d7'|'d30'; anything else = d7), one per provider+model with
   * all harnesses merged. Sorted by calls desc, then name. See header for field semantics.
   */
  function compare(window = 'd7', at = now()) {
    const groups = new Map();
    for (const c of windowCells(window, at)) {
      const k = `${c.provider}\u0000${c.model}`;
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { provider: c.provider, model: c.model, harnesses: new Set(), sum: newSum(), hM: {}, hE: {}, hT: {} }));
      g.harnesses.add(c.harness);
      sumInto(g.sum, c);
      g.hM = histMerge(g.hM, c.hM);
      g.hE = histMerge(g.hE, c.hE);
      g.hT = histMerge(g.hT, c.hT);
    }
    const rows = [];
    for (const g of groups.values()) {
      const a = g.sum;
      const hasM = a.measured > 0;
      const hasE = a.estimated > 0;
      const h = hasM && hasE ? histMerge(g.hM, g.hE) : hasM ? g.hM : g.hE;
      const q = (hist, kind, p) => {
        const v = histQuantile(hist, kind, p);
        return v === null ? null : Math.round(v * 100) / 100;
      };
      const tokens = { in: a.in, out: a.out, cacheRead: a.cacheRead, cacheWrite: a.cacheWrite, total: a.in + a.out + a.cacheRead + a.cacheWrite };
      rows.push({
        provider: g.provider,
        model: g.model,
        harnesses: [...g.harnesses].sort(),
        calls: a.calls,
        errors: a.errors,
        errorRate: rate(a.errors, a.calls),
        tpsP50: q(h, 'tps', 0.5),
        tpsP90: q(h, 'tps', 0.9),
        speedBasis: hasM && hasE ? 'mixed' : hasM ? 'measured' : hasE ? 'estimated' : null,
        ttftP50: q(g.hT, 'ttft', 0.5),
        cacheRatio: cacheRatio(tokens),
        cacheSavedUsd: a.pricedCalls > 0 ? r9(a.cacheSaved) : null,
        tokens,
        // null = no call of the row was priced (UI shows the 'unpriced' chip); a mix sums the priced part only.
        apiEquivalentUsd: a.apiPricedCalls > 0 ? r9(a.api) : null,
        // Some calls priced, some not: the sum is a lower bound.
        partial: a.apiPricedCalls > 0 && a.apiPricedCalls < a.calls,
        billedUsd: r9(a.billed),
        lastErrorAt: a.lastErrorTs || null,
      });
    }
    return rows.sort((x, y) => y.calls - x.calls || (x.provider + x.model < y.provider + y.model ? -1 : 1));
  }

  /** Per-provider health over a window: {provider, calls, errors, errorRate, lastErrorAt, byStatus, byKind, lastErrorText}. */
  function providerHealth(window = 'd7', at = now()) {
    const groups = new Map();
    for (const c of windowCells(window, at)) {
      let a = groups.get(c.provider);
      if (!a) groups.set(c.provider, (a = newSum()));
      sumInto(a, c);
    }
    return [...groups.entries()]
      .map(([provider, a]) => ({
        provider,
        calls: a.calls,
        errors: a.errors,
        errorRate: rate(a.errors, a.calls),
        lastErrorAt: a.lastErrorTs || null,
        byStatus: a.byStatus,
        byKind: a.byKind,
        lastErrorText: a.lastErrorText,
      }))
      .sort((x, y) => y.errors - x.errors || y.calls - x.calls || (x.provider < y.provider ? -1 : 1));
  }

  const RECORD_KEYS = ['longestSession', 'biggestCall', 'mostSubagents', 'mostTokensDay', 'peakParallel', 'bestCacheHit'];
  // Bucket rows stay 11 fields so an older release still reads the archive; the priced-call count travels in a
  // separate per-cell array `bp` (index-aligned with buckets, omitted when every call was priced), which older
  // releases ignore.
  const BUCKET_FIELDS = ['hour', 'provider', 'model', 'project', 'in', 'out', 'cacheRead', 'cacheWrite', 'api', 'billed', 'calls'];

  const MODEL_CELLS_PER_DAY = 64;
  const hist = (h) => (histValid(h) ? { ...h } : histNew());
  const sparse = (h) => (Object.keys(h).length ? h : undefined);

  /** Compact persisted form of one model cell (no day/harness/provider/model: those are the keys). */
  function packCell(c) {
    const o = { n: c.calls, i: c.in, o: c.out, cr: c.cacheRead, cw: c.cacheWrite, a: r9(c.api), b: r9(c.billed) };
    if (c.errors > 0) {
      o.e = c.errors; o.k = c.byKind; o.s = c.byStatus; o.lt = c.lastErrorTs;
      const t = sanitizeError(c.lastErrorText, null);
      if (t) o.le = t;
    }
    if (c.apiPricedCalls > 0) o.ap = c.apiPricedCalls;
    if (c.pricedCalls > 0) { o.cs = r9(c.cacheSaved); o.pc = c.pricedCalls; }
    if (c.measuredCalls > 0) { o.mc = c.measuredCalls; o.hm = sparse(c.hM); }
    if (c.estimatedCalls > 0) { o.ec = c.estimatedCalls; o.he = sparse(c.hE); }
    const ht = sparse(c.hT);
    if (ht) o.ht = ht;
    return o;
  }

  /** Untrusted input: malformed cells are skipped; a corrupt `models` means "no model archive". */
  function loadModelCells(models, target) {
    try {
      if (!models || typeof models !== 'object' || Array.isArray(models)) return;
      const fin = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
      const counts = (o) => {
        const r = {};
        if (o && typeof o === 'object' && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) if (k.length <= 40 && Number.isFinite(v) && v > 0) r[k] = v;
        return r;
      };
      for (const [label, cells] of Object.entries(models)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(label) || !cells || typeof cells !== 'object') continue;
        const day = labelDay(label);
        if (!Number.isFinite(day)) continue;
        let n = 0;
        for (const [key, c] of Object.entries(cells)) {
          if (!c || typeof c !== 'object' || ++n > MODEL_CELLS_PER_DAY) continue;
          const parts = key.split('|');
          if (parts.length < 3) continue;
          const harness = parts[0];
          const provider = parts[1];
          const model = parts.slice(2).join('|');
          const holder = target.get(`${day}|${harness}`);
          if (!holder || harness.length > 64 || provider.length > 200 || model.length > 200) continue;
          const lt = fin(c.lt);
          holder.models.push({
            day, harness, provider, model,
            calls: fin(c.n), errors: fin(c.e), byKind: counts(c.k), byStatus: counts(c.s),
            lastErrorTs: lt, lastErrorText: typeof c.le === 'string' ? sanitizeError(c.le, null) : null,
            in: fin(c.i), out: fin(c.o), cacheRead: fin(c.cr), cacheWrite: fin(c.cw), api: fin(c.a), billed: fin(c.b),
            cacheSaved: fin(c.cs), pricedCalls: fin(c.pc),
            // Older archives have no `ap`: infer priced from any positive api amount or priced cache rate.
            apiPricedCalls: c.ap !== undefined ? fin(c.ap) : fin(c.a) > 0 || fin(c.pc) > 0 ? fin(c.n) : 0, measuredCalls: fin(c.mc), estimatedCalls: fin(c.ec),
            hM: hist(c.hm), hE: hist(c.he), hT: hist(c.ht), hP: histNew(),
          });
        }
      }
    } catch {
      /* corrupt models: no model archive */
    }
  }

  const PROJECT_CELLS_PER_DAY = 64;
  const rangeDays = { today: 1, '7d': 7, '30d': 30 };

  /** Untrusted input: malformed cells are skipped; a corrupt `projects` means "no project archive". */
  function loadProjectCells(projects, target) {
    try {
      if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return;
      const fin = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
      const txt = (v, d) => (typeof v === 'string' && v && v.length <= 200 ? v : d);
      for (const [label, cells] of Object.entries(projects)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(label) || !cells || typeof cells !== 'object') continue;
        const day = labelDay(label);
        if (!Number.isFinite(day)) continue;
        let n = 0;
        for (const [key, c] of Object.entries(cells)) {
          if (!c || typeof c !== 'object' || ++n > PROJECT_CELLS_PER_DAY) continue;
          const harness = key.split('|')[0];
          const holder = target.get(`${day}|${harness}`);
          const pk = txt(c.pk, null);
          if (!holder || !pk || harness.length > 64) continue;
          holder.projects.push({
            day, harness, pk, name: txt(c.nm, pk), branch: txt(c.br, '(unknown)'),
            tokens: fin(c.t), api: fin(c.u), priced: fin(c.pc), unpriced: fin(c.uc), calls: fin(c.pc) + fin(c.uc),
            activeMs: fin(c.a), lastTs: fin(c.lt), sess: null, sessN: Math.floor(fin(c.s)),
          });
        }
      }
    } catch {
      /* corrupt projects: no project archive */
    }
  }

  function packProject(c) {
    const o = { pk: c.pk, br: c.branch, nm: c.name, t: c.tokens, u: r9(c.api), pc: c.priced, uc: c.unpriced, s: c.sess ? c.sess.size : c.sessN, a: Math.round(c.activeMs), lt: c.lastTs };
    return o;
  }

  /** Per-day project cells for the archive: top cells kept, the rest folded into per-harness 'other' cells. */
  function packProjectDay(list) {
    list.sort((x, y) => y.tokens - x.tokens || (pcKey(x) < pcKey(y) ? -1 : 1));
    let keep = Math.min(list.length, PROJECT_CELLS_PER_DAY);
    const others = (k) => new Set(list.slice(k).map((c) => c.harness)).size;
    while (keep > 0 && keep + others(keep) > PROJECT_CELLS_PER_DAY) keep--;
    const out = {};
    for (const c of list.slice(0, keep)) out[`${c.harness}|${c.pk}|${c.branch}`] = packProject(c);
    const fold = new Map();
    for (const c of list.slice(keep)) {
      let o = fold.get(c.harness);
      if (!o) fold.set(c.harness, (o = { pk: 'other', br: 'other', nm: 'other', t: 0, u: 0, pc: 0, uc: 0, s: 0, a: 0, lt: 0 }));
      const p = packProject(c);
      o.t += p.t; o.u = r9(o.u + p.u); o.pc += p.pc; o.uc += p.uc; o.s += p.s; o.a += p.a; o.lt = Math.max(o.lt, p.lt);
    }
    for (const [h, o] of fold) {
      // A kept real project named 'other' on branch 'other' has the overflow's key: fold it in rather than lose it
      // (the same rule as the activity view, where a real 'other' joins the overflow bucket).
      const k = `${h}|other|other`;
      const cur = out[k];
      if (cur) { o.t += cur.t; o.u = r9(o.u + cur.u); o.pc += cur.pc; o.uc += cur.uc; o.s += cur.s; o.a += cur.a; o.lt = Math.max(o.lt, cur.lt); }
      out[k] = o;
    }
    return out;
  }

  /**
   * Per repo and branch usage for a range ('today' | '7d' | '30d' | 'all'), using the archive-merged cells.
   * Same upper day bound as windows.* (future-dated usage is ignored).
   */
  function projects(range = '30d', at = now()) {
    settleProjects();
    const eff = effective();
    const today = dayOf(at);
    const span = rangeDays[range];
    const minDay = span ? today - span + 1 : -Infinity;
    const repos = new Map();
    const fin = (a) => ({ usd: a.priced > 0 ? r9(a.api) : null, partial: a.priced > 0 && a.unpriced > 0 });
    for (const c of eff.projects) {
      if (c.day < minDay || c.day > today) continue;
      let r = repos.get(c.pk);
      if (!r) repos.set(c.pk, (r = { key: c.pk, name: c.name, tokens: 0, api: 0, priced: 0, unpriced: 0, sessN: 0, sess: new Set(), activeMs: 0, lastTs: 0, nameTs: -1, br: new Map() }));
      let b = r.br.get(c.branch);
      if (!b) r.br.set(c.branch, (b = { branch: c.branch, tokens: 0, api: 0, priced: 0, unpriced: 0, sessN: 0, sess: new Set(), activeMs: 0, lastTs: 0 }));
      for (const a of [r, b]) {
        a.tokens += c.tokens; a.api += c.api; a.priced += c.priced; a.unpriced += c.unpriced; a.activeMs += c.activeMs;
        if (c.lastTs > a.lastTs) a.lastTs = c.lastTs;
        if (c.sess) for (const id of c.sess) a.sess.add(id);
        else a.sessN += c.sessN;
      }
      if (c.lastTs > r.nameTs && c.name) { r.name = c.name; r.nameTs = c.lastTs; }
    }
    const cmp = (x, y) => (y.usd ?? -1) - (x.usd ?? -1) || y.tokens - x.tokens || (x.name ?? x.branch) .localeCompare(y.name ?? y.branch);
    const row = (a) => ({ ...fin(a), tokens: a.tokens, sessions: a.sess.size + a.sessN, activeMs: Math.round(a.activeMs), lastTs: a.lastTs || null });
    return [...repos.values()]
      .map((r) => ({
        key: r.key, name: r.name, ...row(r),
        branches: [...r.br.values()].map((b) => ({ branch: b.branch, ...row(b) })).sort(cmp),
      }))
      .sort(cmp);
  }

  /**
   * Replace the archive (persisted history). `data` = {days:{'YYYY-MM-DD':{<harness>:{calls,tokens,roots,agents,
   * buckets:[[hour,provider,model,project,in,out,cacheRead,cacheWrite,api,billed,calls],...], bp?:[pricedCalls per bucket]}}}, records:{...}}.
   * Untrusted input: every number is sanitised, malformed cells are skipped, never throws.
   */
  function loadArchive(data) {
    const next = new Map();
    const fin = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
    const str = (v) => (typeof v === 'string' && v.length <= 200 ? v : 'unknown');
    try {
      const days = data && typeof data.days === 'object' && data.days ? data.days : {};
      for (const [label, hs] of Object.entries(days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(label) || !hs || typeof hs !== 'object') continue;
        const day = labelDay(label);
        if (!Number.isFinite(day)) continue;
        for (const [harness, c] of Object.entries(hs)) {
          if (!c || typeof c !== 'object' || harness.length > 64) continue;
          const bs = [];
          const bp = Array.isArray(c.bp) ? c.bp : null;
          for (const [ri, row] of (Array.isArray(c.buckets) ? c.buckets : []).entries()) {
            // Priced count: from bp, or a 12th field (one short-lived format); absent = unknown, addTo treats as priced.
            if (!Array.isArray(row) || (row.length !== BUCKET_FIELDS.length && row.length !== BUCKET_FIELDS.length + 1)) continue;
            const pr = row.length > BUCKET_FIELDS.length ? row[11] : bp ? bp[ri] : undefined;
            const hour = Number.isInteger(row[0]) && row[0] >= 0 && row[0] < 24 ? row[0] : null;
            if (hour === null) continue;
            bs.push({ day, hour, harness, provider: str(row[1]), model: str(row[2]), project: str(row[3]), in: fin(row[4]), out: fin(row[5]), cacheRead: fin(row[6]), cacheWrite: fin(row[7]), api: fin(row[8]), billed: fin(row[9]), calls: fin(row[10]), ...(pr !== undefined ? { priced: Math.min(fin(pr), fin(row[10])) } : {}) });
          }
          next.set(`${day}|${harness}`, { day, harness, calls: fin(c.calls), tokens: fin(c.tokens), roots: fin(c.roots), agents: fin(c.agents), buckets: bs, models: [], projects: [] });
        }
      }
      loadModelCells(data && data.models, next);
      loadProjectCells(data && data.projects, next);
      // Day labels written under another UTC offset (travel, a DST change between runs, TZ changed) name other
      // instants than live days: each hour bucket is moved to the local day/hour of its instant now, so the
      // per-(day, harness) choice compares the same hours (dropping or double counting nothing).
      const archiveTz = data && Number.isFinite(data.tz) ? data.tz : null;
      if (archiveTz !== null && archiveTz !== tz) shiftArchive(next, archiveTz);
      const recs = data && data.records && typeof data.records === 'object' ? data.records : {};
      archiveRecords = {};
      for (const k of RECORD_KEYS) if (recs[k] && typeof recs[k] === 'object' && !Array.isArray(recs[k])) archiveRecords[k] = recs[k];
      if (Number.isFinite(recs.streakBest)) archiveRecords.streakBest = recs.streakBest;
    } catch {
      /* a corrupt archive degrades to "no archive" */
    }
    archive = next;
    version++;
  }

  /** Re-label archive cells written at offset `from` into this process' offset, in place (see loadArchive). */
  function shiftArchive(map, from) {
    const out = new Map();
    const get = (day, harness) => {
      const k = `${day}|${harness}`;
      let c = out.get(k);
      if (!c) out.set(k, (c = { day, harness, calls: 0, tokens: 0, roots: 0, agents: 0, buckets: [], models: [], projects: [] }));
      return c;
    };
    // Buckets move by whole local hours: the offset change rounded to the nearest hour, a tie (a half-hour zone on one
    // side) toward no move. The rounding is symmetric, so going back and forth between two offsets never drifts, and a
    // bucket is at most 30 minutes from its true instant.
    const d = (tz - from) / 60;
    const shift = Math.sign(d) * Math.ceil(Math.abs(d) - 0.5) * HOUR - tz * MIN;
    for (const e of map.values()) {
      const mid = get(dayOf(e.day * DAY + 12 * HOUR + shift), e.harness); // day-level facts follow the day's midday
      mid.roots += e.roots;
      mid.agents += e.agents;
      for (const m of e.models) mid.models.push({ ...m, day: mid.day });
      for (const p of e.projects) mid.projects.push({ ...p, day: mid.day });
      if (!e.buckets.length) { mid.calls += e.calls; mid.tokens += e.tokens; continue; }
      for (const b of e.buckets) {
        const at = e.day * DAY + b.hour * HOUR + shift;
        const c = get(dayOf(at), e.harness);
        c.buckets.push({ ...b, day: c.day, hour: hourOf(at) });
        c.calls += b.calls;
        c.tokens += b.in + b.out + b.cacheRead + b.cacheWrite;
      }
    }
    map.clear();
    for (const [k, v] of out) map.set(k, v);
  }

  /** The merged (effective) cells and best-ever records, in loadArchive()'s format. Newest maxDays days only. */
  function exportArchive(at = now(), maxDays = 1100) {
    settleProjects();
    const eff = effective();
    const today = dayOf(at);
    const days = {};
    const cellOf = (day, harness) => {
      const label = dayLabel(day);
      const hs = (days[label] ??= {});
      return (hs[harness] ??= { calls: 0, tokens: 0, roots: 0, agents: 0, buckets: [] });
    };
    for (const c of eff.counts.values()) {
      if (c.day > today || c.day <= today - maxDays) continue;
      const o = cellOf(c.day, c.harness);
      o.calls = c.calls; o.tokens = c.tokens; o.roots = c.roots; o.agents = c.agents;
    }
    for (const b of eff.buckets) {
      if (b.day > today || b.day <= today - maxDays) continue;
      const cell = cellOf(b.day, b.harness);
      cell.buckets.push([b.hour, b.provider, b.model, b.project, b.in, b.out, b.cacheRead, b.cacheWrite, r9(b.api), r9(b.billed), b.calls]);
      (cell.bpAll ??= []).push(b.priced ?? b.calls);
      if ((b.priced ?? b.calls) !== b.calls) cell.bpNeeded = true;
    }
    for (const hs of Object.values(days)) for (const cell of Object.values(hs)) {
      if (cell.bpNeeded) cell.bp = cell.bpAll;
      delete cell.bpAll; delete cell.bpNeeded;
    }
    const models = {};
    const perDay = new Map();
    for (const c of eff.models) {
      if (c.day > today || c.day <= today - maxDays) continue;
      (perDay.get(c.day) ?? perDay.set(c.day, []).get(c.day)).push(c);
    }
    for (const [day, list] of perDay) {
      list.sort((x, y) => y.calls - x.calls || (cellKey(x) < cellKey(y) ? -1 : 1));
      const o = (models[dayLabel(day)] = {});
      for (const c of list.slice(0, MODEL_CELLS_PER_DAY)) o[`${c.harness}|${c.provider}|${c.model}`] = packCell(c);
    }
    const projectsOut = {};
    const pDay = new Map();
    for (const c of eff.projects) {
      if (c.day > today || c.day <= today - maxDays) continue;
      (pDay.get(c.day) ?? pDay.set(c.day, []).get(c.day)).push(c);
    }
    for (const [day, list] of pDay) projectsOut[dayLabel(day)] = packProjectDay(list);
    const r = compute(at);
    const records = {};
    for (const k of RECORD_KEYS) if (r.records[k]) records[k] = r.records[k];
    records.streakBest = r.streak.best;
    return { days, records, models, projects: projectsOut, tz };
  }

  /**
   * Per-day usage for the last `days` local days (1..90 clamped, default 30), oldest first, empty days
   * included. Uses the archive-merged cells (effective()) so archive vs live is chosen per (day, harness)
   * exactly once. Errors/cache savings/speed come from effective model cells; absent cells stay null/unknown
   * (errors 0 with errorRate null, speed null, never fabricated). Tokens/share prices come from buckets.
   */
  function daily(days = 30, at = now()) {
    const dn = days === null || days === undefined || (typeof days === 'string' && days.trim() === '') ? NaN : Number(days);
    const n = Number.isNaN(dn) ? 30 : Math.min(90, Math.max(1, Math.floor(dn)));
    const ref = Number.isFinite(at) ? at : now();
    const today = dayOf(Number.isFinite(ref) ? ref : Date.now());
    const minDay = today - n + 1;
    const rowMap = new Map();
    for (let d = minDay; d <= today; d++) {
      rowMap.set(d, {
        day: dayLabel(d),
        calls: 0, errors: 0, modelCalls: 0,
        in: 0, out: 0, cacheRead: 0, cacheWrite: 0,
        api: 0, billed: 0, pricedCalls: 0, unpricedCalls: 0,
        cacheSaved: 0, cacheSavedPriced: 0,
        hM: histNew(), hE: histNew(), measuredCalls: 0, estimatedCalls: 0,
        models: new Map(),
      });
    }
    const nn = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
    const label = (v) => {
      try {
        if (typeof v === 'string') return v.slice(0, 120) || 'unknown';
        if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, 120);
        return 'unknown';
      } catch {
        return 'unknown';
      }
    };
    const eff = effective();
    for (const b of eff.buckets) {
      if (b.day < minDay || b.day > today) continue;
      const r = rowMap.get(b.day);
      if (!r) continue;
      const calls = nn(b.calls);
      // Older archives lack `priced`: treat every call as priced (same rule as addTo/exportArchive).
      const priced = b.priced === undefined || b.priced === null ? calls : Math.min(calls, nn(b.priced));
      const bIn = nn(b.in), bOut = nn(b.out), bCR = nn(b.cacheRead), bCW = nn(b.cacheWrite);
      const bApi = nn(b.api);
      const total = bIn + bOut + bCR + bCW;
      r.calls += calls;
      r.pricedCalls += priced;
      r.unpricedCalls += calls - priced;
      r.in += bIn; r.out += bOut; r.cacheRead += bCR; r.cacheWrite += bCW;
      r.api += bApi;
      r.billed += nn(b.billed);
      const name = label(b.model);
      let m = r.models.get(name);
      if (!m) r.models.set(name, (m = { model: name, tokens: 0, api: 0, priced: 0, calls: 0 }));
      m.tokens += total;
      m.calls += calls;
      m.api += bApi;
      m.priced += priced;
    }
    for (const c of eff.models) {
      if (c.day < minDay || c.day > today) continue;
      const r = rowMap.get(c.day);
      if (!r) continue;
      r.errors += nn(c.errors);
      r.modelCalls += nn(c.calls);
      if (nn(c.pricedCalls) > 0) {
        r.cacheSavedPriced += nn(c.pricedCalls);
        r.cacheSaved += Number.isFinite(c.cacheSaved) ? c.cacheSaved : 0;
      }
      r.measuredCalls += nn(c.measuredCalls);
      r.estimatedCalls += nn(c.estimatedCalls);
      if (c.hM && histValid(c.hM)) r.hM = histMerge(r.hM, c.hM);
      if (c.hE && histValid(c.hE)) r.hE = histMerge(r.hE, c.hE);
    }
    const rows = [];
    for (let d = minDay; d <= today; d++) {
      const r = rowMap.get(d);
      const tokens = { in: r.in, out: r.out, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, total: r.in + r.out + r.cacheRead + r.cacheWrite };
      const hasM = r.measuredCalls > 0;
      const hasE = r.estimatedCalls > 0;
      const h = hasM && hasE ? histMerge(r.hM, r.hE) : hasM ? r.hM : hasE ? r.hE : null;
      const q = h ? histQuantile(h, 'tps', 0.5) : null;
      const models = [...r.models.values()]
        .sort((a, b) => b.tokens - a.tokens || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
        .slice(0, 8)
        .map((m) => ({ model: m.model, tokens: m.tokens, apiEquivalentUsd: m.priced > 0 ? r9(m.api) : null, calls: m.calls }));
      rows.push({
        day: r.day,
        calls: r.calls,
        errors: r.errors,
        errorRate: r.modelCalls > 0 ? r.errors / r.modelCalls : null,
        tokens,
        apiEquivalentUsd: r.pricedCalls > 0 ? r9(r.api) : null,
        billedUsd: r9(r.billed),
        pricedCalls: r.pricedCalls,
        unpricedCalls: r.unpricedCalls,
        partial: r.pricedCalls > 0 && r.unpricedCalls > 0,
        cacheHit: cacheRatio(tokens),
        cacheSavedUsd: r.cacheSavedPriced > 0 ? r9(r.cacheSaved) : null,
        speedTps: q === null ? null : Math.round(q * 100) / 100,
        speedBasis: hasM && hasE ? 'mixed' : hasM ? 'measured' : hasE ? 'estimated' : null,
        models,
      });
    }
    return { days: n, tz, from: dayLabel(minDay), rows };
  }

  /** Hour-of-day activity for the last `days` local days (see ACTIVITY in the header). */
  function activity(days = 28, at = now()) {
    const dn = days === null || days === undefined || (typeof days === 'string' && days.trim() === '') ? NaN : Number(days);
    const n = Number.isNaN(dn) ? 28 : Math.min(90, Math.max(1, Math.floor(dn)));
    const eff = effective();
    const today = dayOf(at);
    const minDay = today - n + 1;
    const inRange = eff.buckets.filter((b) => b.day >= minDay && b.day <= today);
    const top = (key) => {
      const t = new Map();
      for (const b of inRange) t.set(b[key], (t.get(b[key]) || 0) + b.in + b.out + b.cacheRead + b.cacheWrite);
      // A real name 'other' would collide with the overflow label: it folds into the overflow bucket.
      const sorted = [...t.entries()].filter((e) => e[0] !== 'other').sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
      const names = sorted.slice(0, ACTIVITY_TOP).map((e) => e[0]);
      const idx = new Map(names.map((nm, i) => [nm, i]));
      const list = names.slice();
      if (t.size > names.length) { idx.set(null, list.length); list.push('other'); }
      return { list, of: (nm) => idx.get(nm) ?? idx.get(null) };
    };
    const P = top('project');
    const M = top('model');
    const agg = new Map();
    for (const b of inRange) {
      const pi = P.of(b.project);
      const mi = M.of(b.model);
      const k = `${b.day}|${b.hour}|${pi}|${mi}`;
      let a = agg.get(k);
      if (!a) agg.set(k, (a = [b.day - minDay, b.hour, pi, mi, 0, 0, 0]));
      a[4] += b.in + b.out + b.cacheRead + b.cacheWrite;
      a[5] += b.api || 0;
      a[6] += b.calls;
    }
    const rows = [...agg.values()].map((a) => { a[5] = r9(a[5]); return a; }).sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3]);
    return { days: n, from: dayLabel(minDay), tz, projects: P.list, models: M.list, rows };
  }

  return { addUsage, upsertSession, forgetSession, compute, compare, providerHealth, loadArchive, exportArchive, projects, activity, daily };
}
