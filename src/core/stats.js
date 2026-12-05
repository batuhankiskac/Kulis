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

  const buckets = new Map();
  const calls = new Map();
  const sessions = new Map();
  let anon = 0;
  let version = 0;
  let cache = { version: -1 };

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

  function sessionCounts(harness, minDay, maxDay) {
    let roots = 0;
    let agents = 0;
    for (const x of sessions.values()) {
      if ((x.harness ?? 'unknown') !== harness) continue;
      const st = Number.isFinite(x.startedAt) ? x.startedAt : x.lastActivityAt;
      if (Number.isFinite(st) && (dayOf(st) < minDay || dayOf(st) > maxDay)) continue;
      agents++;
      if (x.parentId == null) roots++;
    }
    return { sessions: roots, agents };
  }

  /** Same [minDay, maxDay] day window as windows.*: future-dated usage must not make `by` disagree with them. */
  function breakdown(minDay, maxDay) {
    const out = {};
    for (const dim of ['model', 'provider', 'project', 'harness']) {
      const m = new Map();
      for (const b of buckets.values()) {
        if (b.day < minDay || b.day > maxDay) continue;
        let a = m.get(b[dim]);
        if (!a) m.set(b[dim], (a = newAgg()));
        addTo(a, b);
      }
      if (dim === 'harness') {
        for (const x of sessions.values()) {
          const st = Number.isFinite(x.startedAt) ? x.startedAt : x.lastActivityAt;
          if (Number.isFinite(st) && (dayOf(st) < minDay || dayOf(st) > maxDay)) continue;
          const h = x.harness ?? 'unknown';
          if (!m.has(h)) m.set(h, newAgg());
        }
      }
      out[dim] = [...m.entries()]
        .map(([name, a]) => ({ name, ...finish(a), ...(dim === 'harness' ? sessionCounts(name, minDay, maxDay) : {}) }))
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

  function compute(at = now()) {
    const today = dayOf(at);
    const spans = { today: 1, d7: 7, d30: 30 };
    const windows = {};
    const byWindow = {};
    for (const [name, len] of Object.entries(spans)) {
      const minDay = today - len + 1;
      const a = newAgg();
      for (const b of buckets.values()) if (b.day >= minDay && b.day <= today) addTo(a, b);
      let roots = 0;
      let agents = 0;
      for (const s of sessions.values()) {
        const d = dayOf(Number.isFinite(s.startedAt) ? s.startedAt : s.lastActivityAt);
        if (!(d >= minDay && d <= today)) continue;
        agents++;
        if (s.parentId == null) roots++;
      }
      windows[name] = { ...finish(a), sessions: roots, agents };
      byWindow[name] = breakdown(minDay, today);
    }
    let allRoots = 0;
    for (const s of sessions.values()) if (s.parentId == null) allRoots++;

    const heatmap = Array.from({ length: 7 }, () => new Array(24).fill(0));
    const hourTotals = new Array(24).fill(0);
    const dayTokens = new Map();
    const activeDays = new Set();
    for (const b of buckets.values()) {
      const tok = b.in + b.out + b.cacheRead + b.cacheWrite;
      heatmap[weekdayOf(b.day)][b.hour] += tok;
      hourTotals[b.hour] += tok;
      dayTokens.set(b.day, (dayTokens.get(b.day) || 0) + tok);
      activeDays.add(b.day);
    }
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
    let best = 0;
    let run = 0;
    for (let i = 0; i < sorted.length; i++) {
      run = i > 0 && sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
      if (run > best) best = run;
    }
    let current = 0;
    let d = activeDays.has(today) ? today : today - 1;
    while (activeDays.has(d)) {
      current++;
      d--;
    }

    const dv = derived();
    return {
      windows,
      by: breakdown(-Infinity, today),
      byWindow,
      counts: { sessions: allRoots, agents: sessions.size },
      heatmap,
      busiestHour,
      streak: { current, best },
      records: {
        longestSession: dv.longest,
        biggestCall: dv.biggest,
        mostSubagents: dv.most,
        mostTokensDay,
        peakParallel: dv.peak,
        bestCacheHit: dv.bestCache,
        nightOwlHour,
      },
    };
  }

  return { addUsage, upsertSession, compute };
}
