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
 *  - Pure in-memory; no I/O.
 */

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const r9 = (x) => Math.round(x * 1e9) / 1e9;
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const emptyTok = () => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

export function createStats({ now = Date.now, tzOffsetMin } = {}) {
  const tz = Number.isFinite(tzOffsetMin) ? tzOffsetMin : -new Date(now()).getTimezoneOffset();
  const dayOf = (ts) => Math.floor((ts + tz * MIN) / DAY);
  const hourOf = (ts) => Math.floor(((((ts + tz * MIN) % DAY) + DAY) % DAY) / HOUR);
  const weekdayOf = (day) => (((day + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
  const dayLabel = (day) => new Date(day * DAY).toISOString().slice(0, 10);

  const labelDay = (label) => Math.floor(Date.parse(`${label}T00:00:00Z`) / DAY);

  const buckets = new Map();
  const calls = new Map();
  const sessions = new Map();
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
      b = { day: rec.day, hour: rec.hour, harness: rec.harness, provider: rec.provider, model: rec.model, project: rec.project, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, api: 0, billed: 0, calls: 0 };
      buckets.set(bk, b);
    }
    b.in += sign * rec.in;
    b.out += sign * rec.out;
    b.cacheRead += sign * rec.cacheRead;
    b.cacheWrite += sign * rec.cacheWrite;
    b.api += sign * rec.api;
    b.billed += sign * rec.billed;
    b.calls += sign;
    if (b.calls <= 0) buckets.delete(bk);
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
    };
    const old = calls.get(key);
    if (old) bucketAdd(old, -1);
    calls.set(key, rec);
    bucketAdd(rec, 1);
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

  function newAgg() {
    return { tokens: emptyTok(), apiEquivalentUsd: 0, billedUsd: 0, calls: 0 };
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
  }
  const finish = (a) => ({ ...a, apiEquivalentUsd: r9(a.apiEquivalentUsd), billedUsd: r9(a.billedUsd) });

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
    effCache = { version, buckets: effBuckets, counts, undated, fromArchive };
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
        .sort((x, y) => y.apiEquivalentUsd - x.apiEquivalentUsd || y.tokens.total - x.tokens.total || (x.name < y.name ? -1 : 1));
    }
    return out;
  }

  function derived() {
    if (cache.version === version) return cache;
    // Parallelism sweep over session intervals (starts sort before ends at equal ts).
    const ev = [];
    for (const s of sessions.values()) {
      if (!Number.isFinite(s.startedAt)) continue;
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
      if (Number.isFinite(s.startedAt) && Number.isFinite(s.lastActivityAt)) {
        const d = s.lastActivityAt - s.startedAt;
        if (!longest || d > longest.durationMs) longest = { id: s.id, harness: s.harness ?? null, project: s.project ?? null, durationMs: d };
      }
      if (s.parentId != null && sessions.has(s.parentId)) {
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
    cache = { version, peak, longest, most, biggest, bestCache };
    return cache;
  }

  /** Best-ever merge of one record: `metric` picks the comparable number; live wins ties (fresher ids). */
  function best(live, old, metric) {
    if (!old || typeof old !== 'object' || !Number.isFinite(metric(old))) return live;
    if (!live) return old;
    return metric(old) > metric(live) ? old : live;
  }

  function compute(at = now()) {
    const today = dayOf(at);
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
    for (const c of eff.counts.values()) { allRoots += c.roots; allAgents += c.agents; }

    const heatmap = Array.from({ length: 7 }, () => new Array(24).fill(0));
    const hourTotals = new Array(24).fill(0);
    const dayTokens = new Map();
    const activeDays = new Set();
    for (const b of eff.buckets) {
      const tok = b.in + b.out + b.cacheRead + b.cacheWrite;
      heatmap[weekdayOf(b.day)][b.hour] += tok;
      hourTotals[b.hour] += tok;
      dayTokens.set(b.day, (dayTokens.get(b.day) || 0) + tok);
      activeDays.add(b.day);
    }
    const dataDays = new Set(activeDays);
    for (const c of eff.counts.values()) if (c.agents > 0 || c.calls > 0) dataDays.add(c.day);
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

    const dv = derived();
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

  const RECORD_KEYS = ['longestSession', 'biggestCall', 'mostSubagents', 'mostTokensDay', 'peakParallel', 'bestCacheHit'];
  const BUCKET_FIELDS = ['hour', 'provider', 'model', 'project', 'in', 'out', 'cacheRead', 'cacheWrite', 'api', 'billed', 'calls'];

  /**
   * Replace the archive (persisted history). `data` = {days:{'YYYY-MM-DD':{<harness>:{calls,tokens,roots,agents,
   * buckets:[[hour,provider,model,project,in,out,cacheRead,cacheWrite,api,billed,calls],...]}}}, records:{...}}.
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
          for (const row of Array.isArray(c.buckets) ? c.buckets : []) {
            if (!Array.isArray(row) || row.length !== BUCKET_FIELDS.length) continue;
            const hour = Number.isInteger(row[0]) && row[0] >= 0 && row[0] < 24 ? row[0] : null;
            if (hour === null) continue;
            bs.push({ day, hour, harness, provider: str(row[1]), model: str(row[2]), project: str(row[3]), in: fin(row[4]), out: fin(row[5]), cacheRead: fin(row[6]), cacheWrite: fin(row[7]), api: fin(row[8]), billed: fin(row[9]), calls: fin(row[10]) });
          }
          next.set(`${day}|${harness}`, { day, harness, calls: fin(c.calls), tokens: fin(c.tokens), roots: fin(c.roots), agents: fin(c.agents), buckets: bs });
        }
      }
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

  /** The merged (effective) cells and best-ever records, in loadArchive()'s format. Newest maxDays days only. */
  function exportArchive(at = now(), maxDays = 1100) {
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
      cellOf(b.day, b.harness).buckets.push([b.hour, b.provider, b.model, b.project, b.in, b.out, b.cacheRead, b.cacheWrite, r9(b.api), r9(b.billed), b.calls]);
    }
    const r = compute(at);
    const records = {};
    for (const k of RECORD_KEYS) if (r.records[k]) records[k] = r.records[k];
    records.streakBest = r.streak.best;
    return { days, records };
  }

  return { addUsage, upsertSession, compute, loadArchive, exportArchive };
}
