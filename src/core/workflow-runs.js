/**
 * core/workflow-runs.js - bounded in-memory view of saved workflow runs driven by plan events.
 *
 * Invariants:
 *  - observe() never throws and tolerates malformed events; a non-finite ev.ts falls back to now().
 *  - Runs are keyed by sessionId + runId, bounded by maxRuns (oldest lastTs dropped first).
 *  - Phases keep their order, are trimmed/clipped, deduped and capped at 50; agents are capped at 80 per run.
 *  - list() returns deep copies (plain objects only, no Maps or internal refs) sorted newest lastTs first.
 *  - Time comes only from event ts (or the injected now() when ts is missing).
 *  - Phase intervals/rework and agent active durations are derived from phase starts and bounded;
 *    phaseEconomics() is pure, never throws, ignores malformed usage, and leaves unknown cost null.
 */
const MAX_PHASES = 50;
const MAX_PHASE_LEN = 120;
const MAX_LABEL_LEN = 60;
const MAX_AGENT_ID_LEN = 60;
const MAX_CALL_ID_LEN = 120;
const MAX_HARNESS_LEN = 40;
const MAX_SESSION_ID_LEN = 200;
const MAX_AGENTS = 80;
const MAX_PHASE_TIMES = 60;
const MAX_PHASE_STARTS = 200;
const MAX_USAGE_RECORDS = 5000;
const MAX_TOKEN_VALUE = 1e15;
const MAX_RETRIES = 9999;

const fin = (n) => typeof n === 'number' && Number.isFinite(n);
const nonNegNum = (n) => (fin(n) && n >= 0 ? n : null);
const clampTokens = (n) => {
  const v = nonNegNum(n);
  return v === null ? 0 : Math.min(MAX_TOKEN_VALUE, v);
};
const r9 = (n) => Math.round(n * 1e9) / 1e9;

function cleanText(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function cleanPhases(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (out.length >= MAX_PHASES) break;
    if (typeof raw !== 'string') continue;
    const s = raw.trim().slice(0, MAX_PHASE_LEN);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Start or continue a phase occurrence. Same active phase refreshes its earliest ts; a new title opens a new occurrence. */
function beginPhase(run, title, ts) {
  if (!title || !fin(ts)) return;
  if (run.activePhase === title && run.phaseStarts.length) {
    const last = run.phaseStarts[run.phaseStarts.length - 1];
    if (last.title === title && ts < last.ts) last.ts = ts;
    return;
  }
  run.activePhase = title;
  const seq = run.phaseStarts.length ? run.phaseStarts[run.phaseStarts.length - 1].seq + 1 : 0;
  run.phaseStarts.push({ title, ts, seq });
  if (run.phaseStarts.length > MAX_PHASE_STARTS) run.phaseStarts.splice(0, run.phaseStarts.length - MAX_PHASE_STARTS);
}

function agentObjects(agents) {
  if (!agents) return [];
  if (agents instanceof Map) return [...agents.values()];
  if (Array.isArray(agents)) return agents;
  return [];
}

/** Sum agent active time overlapping a phase interval and count agents touching it. */
function agentStats(agents, startTs, endTs, title, runEndTs) {
  let agentCount = 0;
  let agentMs = 0;
  const phaseEnd = fin(endTs) ? endTs : startTs;
  const globalEnd = fin(runEndTs) ? runEndTs : phaseEnd;
  for (const ag of agents) {
    if (!ag || typeof ag !== 'object' || !fin(ag.startedAt)) continue;
    const agStart = ag.startedAt;
    const agEnd = fin(ag.resultAt) ? Math.max(agStart, ag.resultAt) : Math.max(agStart, globalEnd);
    const overlap = Math.max(0, Math.min(agEnd, phaseEnd) - Math.max(agStart, startTs));
    const assigned = typeof ag.phase === 'string' && ag.phase === title && agStart >= startTs && agStart <= phaseEnd;
    if (overlap > 0 || assigned) {
      agentCount++;
      agentMs += overlap;
    }
  }
  return { agentCount, agentMs };
}

/**
 * Assemble display/economics phase rows from ordered phase starts + declared phase titles.
 * Row shape: { title, status, startedAt, endedAt, durationMs, previousPhase, rework?, agentCount, agentMs }.
 * Pending (never started) declared phases trail the started occurrences with null times.
 */
function assembleTimeline({ starts, declared, done, endedAt, lastTs, agents }) {
  const sorted = (Array.isArray(starts) ? starts : [])
    .filter((s) => s && typeof s === 'object' && typeof s.title === 'string' && s.title && fin(s.ts))
    .map((s, i) => ({ title: cleanText(s.title, MAX_PHASE_LEN), ts: s.ts, seq: fin(s.seq) ? s.seq : i, i }))
    .filter((s) => s.title)
    .sort((a, b) => a.ts - b.ts || a.seq - b.seq || a.i - b.i);
  const agentList = agentObjects(agents).filter((a) => a && typeof a === 'object');
  const doneFlag = done === true || fin(endedAt);
  const hardEnd = doneFlag ? (fin(endedAt) ? endedAt : fin(lastTs) ? lastTs : null) : null;
  const endTs = hardEnd !== null ? hardEnd : fin(lastTs) ? lastTs : null;

  const rows = [];
  const seen = new Set();
  let prevTitle = null;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const isLast = i === sorted.length - 1;
    const nextTs = isLast ? null : sorted[i + 1].ts;
    const durEnd = isLast ? endTs : nextTs;
    const ended = isLast ? hardEnd : nextTs;
    const durationMs = fin(durEnd) ? Math.max(0, durEnd - s.ts) : null;
    const status = isLast && !doneFlag ? 'in_progress' : 'completed';
    const rework = seen.has(s.title);
    const { agentCount, agentMs } = agentStats(agentList, s.ts, durEnd, s.title, endTs);
    const row = {
      title: s.title,
      status,
      startedAt: s.ts,
      endedAt: ended,
      durationMs,
      previousPhase: prevTitle,
      agentCount,
      agentMs,
    };
    if (rework) row.rework = true;
    rows.push(row);
    seen.add(s.title);
    prevTitle = s.title;
  }
  const declaredList = Array.isArray(declared) ? declared : [];
  const pendingSeen = new Set();
  for (const raw of declaredList) {
    if (rows.length >= MAX_PHASES + MAX_PHASE_STARTS) break; // bounded even for hostile declared lists
    const title = typeof raw === 'string' ? cleanText(raw, MAX_PHASE_LEN) : '';
    if (!title || seen.has(title) || pendingSeen.has(title)) continue;
    pendingSeen.add(title);
    rows.push({
      title,
      status: 'pending',
      startedAt: null,
      endedAt: null,
      durationMs: null,
      previousPhase: prevTitle,
      agentCount: 0,
      agentMs: 0,
    });
    prevTitle = title;
  }
  return rows;
}

/** Reconstruct phase timeline rows from a listed/internal/API run (fallback when phaseTimeline is absent). */
function phaseTimelineFor(run) {
  if (!run || typeof run !== 'object') return [];
  if (Array.isArray(run.phaseTimeline)) {
    return run.phaseTimeline.filter((e) => e && typeof e === 'object').map((e) => ({ ...e }));
  }
  const rawPhases = Array.isArray(run.phases) ? run.phases : [];
  const declared = [];
  const starts = [];
  let order = 0;
  for (const p of rawPhases) {
    if (typeof p === 'string') {
      const t = cleanText(p, MAX_PHASE_LEN);
      if (t) declared.push(t);
    } else if (p && typeof p === 'object') {
      const t = cleanText(p.title, MAX_PHASE_LEN);
      if (t) declared.push(t);
      if (t && fin(p.startedAt)) starts.push({ title: t, ts: p.startedAt, seq: order++ });
    }
    if (declared.length > MAX_PHASES) break;
  }
  if (!starts.length && run.phaseTimes && typeof run.phaseTimes === 'object') {
    const timeOf = (title) => {
      if (run.phaseTimes instanceof Map) return run.phaseTimes.get(title);
      if (Object.prototype.hasOwnProperty.call(run.phaseTimes, title)) return run.phaseTimes[title];
      return undefined;
    };
    for (const title of declared) {
      const t = timeOf(title);
      if (fin(t)) starts.push({ title, ts: t, seq: order++ });
    }
  }
  return assembleTimeline({
    starts,
    declared,
    done: run.done === true,
    endedAt: run.endedAt,
    lastTs: run.lastTs,
    agents: run.agents,
  });
}

function normalizeTokens(tokens) {
  if (fin(tokens)) return clampTokens(tokens);
  if (!tokens || typeof tokens !== 'object') return 0;
  if (fin(tokens.total)) return clampTokens(tokens.total);
  let any = false;
  let sum = 0;
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) {
    if (fin(tokens[k])) {
      any = true;
      sum += clampTokens(tokens[k]);
    }
  }
  if (!any) return 0;
  return Math.min(MAX_TOKEN_VALUE, sum);
}

function recordPhaseTime(run, phase, ts) {
  if (!phase) return;
  const prev = run.phaseTimes.get(phase);
  if (prev !== undefined) {
    if (ts < prev) run.phaseTimes.set(phase, ts);
    return;
  }
  if (run.phaseTimes.size >= MAX_PHASE_TIMES) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of run.phaseTimes) {
      if (v < oldestTs) {
        oldestTs = v;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) run.phaseTimes.delete(oldestKey);
  }
  run.phaseTimes.set(phase, ts);
}

/** Derive display phase rows for a run (internal run or a listed copy): [{title, status, startedAt}]. */
export function derivePhases(run) {
  try {
    if (!run || typeof run !== 'object' || !Array.isArray(run.phases)) return [];
    const phases = [];
    const seen = new Set();
    for (const raw of run.phases) {
      if (typeof raw !== 'string') continue;
      const s = raw.trim().slice(0, MAX_PHASE_LEN);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      phases.push(s);
    }
    if (!phases.length) return [];
    const timeOf = (title) => {
      const pt = run.phaseTimes;
      if (!pt) return null;
      let v;
      if (pt instanceof Map) v = pt.get(title);
      else if (typeof pt === 'object' && Object.prototype.hasOwnProperty.call(pt, title)) v = pt[title];
      return fin(v) ? v : null;
    };
    if (run.done === true) return phases.map((title) => ({ title, status: 'completed', startedAt: timeOf(title) }));
    const cur = typeof run.current === 'string' ? run.current : null;
    const idx = cur ? phases.indexOf(cur) : -1;
    return phases.map((title, i) => {
      const status = idx < 0 ? 'pending' : i < idx ? 'completed' : i === idx ? 'in_progress' : 'pending';
      return { title, status, startedAt: status === 'pending' ? null : timeOf(title) };
    });
  } catch {
    return [];
  }
}

export function createWorkflowRuns({ now = Date.now, maxRuns = 200 } = {}) {
  const capRuns = fin(maxRuns) && maxRuns >= 1 ? Math.floor(maxRuns) : 200;
  /** key -> run (agents and phaseTimes are Maps internally) */
  const runs = new Map();

  const safeNow = () => {
    try {
      const t = now();
      return fin(t) ? t : 0;
    } catch {
      return 0;
    }
  };

  function prune() {
    while (runs.size > capRuns) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, r] of runs) {
        if (r.lastTs < oldestTs || (r.lastTs === oldestTs && (oldestKey === null || k < oldestKey))) {
          oldestTs = r.lastTs;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      runs.delete(oldestKey);
    }
  }

  function getRun(sessionId, harness, runId, ts) {
    const key = `${sessionId}\u0000${runId}`;
    let run = runs.get(key);
    if (!run) {
      run = {
        key,
        sessionId,
        harness,
        runId,
        phases: [],
        current: null,
        done: false,
        callId: null,
        startedAt: ts,
        lastTs: ts,
        endedAt: null,
        agents: new Map(),
        phaseTimes: new Map(),
        phaseStarts: [],
        activePhase: null,
        retries: 0,
      };
      runs.set(key, run);
    } else {
      if (harness) run.harness = harness;
      if (ts < run.startedAt) run.startedAt = ts;
      if (ts > run.lastTs) run.lastTs = ts;
    }
    return run;
  }

  function addAgent(run, { agentId, label, phase, ts, active }) {
    const aKey = agentId || label;
    if (!aKey) return null;
    let ag = run.agents.get(aKey);
    if (!ag) {
      if (run.agents.size >= MAX_AGENTS) return null;
      ag = {
        id: agentId || null,
        label: label || '',
        phase: phase || null,
        startedAt: ts,
        resultAt: null,
        active: active !== false,
      };
      run.agents.set(aKey, ag);
      return ag;
    }
    if (agentId) ag.id = agentId;
    if (label) ag.label = label;
    if (phase) ag.phase = phase;
    if (ts < ag.startedAt) ag.startedAt = ts;
    return ag;
  }

  function applyWorkflow(sessionId, harness, ts, p) {
    const runId = typeof p.runId === 'string' ? p.runId.trim().slice(0, 80) : '';
    if (!runId) return;
    const run = getRun(sessionId, harness, runId, ts);

    const callId = cleanText(p.callId, MAX_CALL_ID_LEN);
    if (callId) run.callId = callId;

    if (Array.isArray(p.phases)) run.phases = cleanPhases(p.phases);

    const j = p.journal;
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      const type = typeof j.type === 'string' ? j.type : '';
      const phase = cleanText(j.phase, MAX_PHASE_LEN);
      const label = cleanText(j.label, MAX_LABEL_LEN);
      const agentId = cleanText(j.agentId, MAX_AGENT_ID_LEN);
      if (phase) recordPhaseTime(run, phase, ts);

      if (type === 'started') {
        if (phase) {
          beginPhase(run, phase, ts);
          run.current = phase;
        }
        // A previously completed agent starting again is a retry: count it and start a fresh active segment.
        const aKey = agentId || label;
        const prev = aKey ? run.agents.get(aKey) : null;
        if (prev && prev.resultAt !== null) {
          run.retries = Math.min(MAX_RETRIES, run.retries + 1);
          prev.resultAt = null;
          prev.startedAt = ts;
        }
        const ag = addAgent(run, { agentId, label, phase, ts, active: true });
        if (ag) ag.active = true;
      } else if (type === 'launched') {
        if (phase && run.current === null) {
          run.current = phase;
          beginPhase(run, phase, ts);
        }
        if (agentId || label) {
          const aKey = agentId || label;
          if (!run.agents.has(aKey)) addAgent(run, { agentId, label, phase, ts, active: true });
        }
      } else if (type === 'result') {
        if (agentId || label) {
          const ag = addAgent(run, { agentId, label, phase, ts, active: false });
          if (ag) {
            ag.resultAt = ts;
            ag.active = false;
          }
        }
      }
    }

    if (p.op === 'finish') {
      run.done = true;
      run.endedAt = ts;
      for (const ag of run.agents.values()) ag.active = false;
    }
  }

  function applyAgentsFinish(sessionId, ts, p) {
    const cid = cleanText(p.callId, MAX_CALL_ID_LEN);
    if (!cid) return;
    for (const run of runs.values()) {
      if (run.sessionId !== sessionId || run.callId !== cid) continue;
      run.done = true;
      run.endedAt = ts;
      if (ts > run.lastTs) run.lastTs = ts;
      for (const ag of run.agents.values()) ag.active = false;
    }
  }

  function observe(ev) {
    try {
      if (!ev || typeof ev !== 'object') return;
      const sessionId = cleanText(ev.sessionId, MAX_SESSION_ID_LEN);
      if (!sessionId) return;
      const ts = fin(ev.ts) ? ev.ts : safeNow();
      const harness = cleanText(ev.harness, MAX_HARNESS_LEN);
      const p = ev.plan;
      if (!p || typeof p !== 'object' || Array.isArray(p)) return;
      if (p.source === 'workflow') {
        applyWorkflow(sessionId, harness, ts, p);
        prune();
      } else if (p.source === 'agents' && p.op === 'finish') {
        applyAgentsFinish(sessionId, ts, p);
      }
    } catch {
      /* observe must never throw into ingest */
    }
  }

  function list() {
    const out = [];
    for (const r of runs.values()) {
      const agents = [];
      for (const a of r.agents.values()) {
        agents.push({
          id: a.id,
          label: a.label,
          phase: a.phase,
          startedAt: a.startedAt,
          resultAt: a.resultAt,
          active: a.active,
        });
      }
      agents.sort((x, y) => x.startedAt - y.startedAt || cmpStr(x.label, y.label) || cmpStr(x.id || '', y.id || ''));
      const phaseTimes = {};
      for (const [k, v] of r.phaseTimes) phaseTimes[k] = v;
      const phaseTimeline = assembleTimeline({
        starts: r.phaseStarts,
        declared: r.phases,
        done: r.done,
        endedAt: r.endedAt,
        lastTs: r.lastTs,
        agents: r.agents,
      });
      const reworkCount = phaseTimeline.reduce((n, p) => n + (p.rework === true ? 1 : 0), 0);
      out.push({
        key: r.key,
        sessionId: r.sessionId,
        harness: r.harness,
        runId: r.runId,
        phases: r.phases.slice(),
        current: r.current,
        done: r.done,
        callId: r.callId,
        startedAt: r.startedAt,
        lastTs: r.lastTs,
        endedAt: r.endedAt,
        phaseTimes,
        phaseTimeline,
        reworkCount,
        retries: r.retries,
        agents,
      });
    }
    out.sort((x, y) => y.lastTs - x.lastTs || cmpStr(x.key, y.key));
    return out;
  }

  return { observe, list };
}

/**
 * Pure phase economics for one run (listed copy or API-shaped run) plus optional session usage records.
 *
 * Invariants:
 *  - Never throws, never mutates run/usage, bounds work to a fixed number of usage records.
 *  - Phases are the started phase occurrences in chronological order; pending/unstarted phases are omitted.
 *  - Usage ts before the run start or before the first phase start is ignored; usage inside [next phase start)
 *    belongs to the phase active at ts; usage after the last phase start belongs to the last phase up to the run's
 *    hard end (explicit endedAt/done) and is ignored beyond it. Live runs accept usage after lastTs into the last phase.
 *  - apiEquivalentUsd/billedUsd are null when no priced call contributed (never fake $0). pricedCalls counts calls
 *    with a known api-equivalent or billed cost; unpricedCalls counts the rest.
 */
export function phaseEconomics(run, usageRecords = []) {
  try {
    const empty = { phases: [], totalDurationMs: 0 };
    if (!run || typeof run !== 'object') return empty;
    const timeline = phaseTimelineFor(run);
    const entries = timeline
      .filter((e) => e && typeof e === 'object' && fin(e.startedAt))
      .map((e, i) => ({
        title: cleanText(e.title, MAX_PHASE_LEN),
        startedAt: e.startedAt,
        endedAt: nonNegNum(e.endedAt),
        durationMs: nonNegNum(e.durationMs),
        agentCount: nonNegNum(e.agentCount),
        agentMs: nonNegNum(e.agentMs),
        i,
      }))
      .sort((a, b) => a.startedAt - b.startedAt || a.i - b.i);
    if (!entries.length) return empty;

    const last = entries.length - 1;
    const doneFlag = run.done === true || fin(run.endedAt);
    const lastExplicitEnd = fin(entries[last].endedAt) ? entries[last].endedAt : null;
    const hardEnd = doneFlag
      ? (fin(run.endedAt) ? run.endedAt : lastExplicitEnd !== null ? lastExplicitEnd : fin(run.lastTs) ? run.lastTs : null)
      : lastExplicitEnd;
    const softEnd = fin(run.lastTs) ? run.lastTs : null;
    const endTs = hardEnd !== null ? hardEnd : softEnd;
    const runStart = fin(run.startedAt) ? run.startedAt : null;
    const firstStart = entries[0].startedAt;

    // Interval boundaries: each phase runs to the next phase start; the last runs to its explicit end or run end.
    const bounds = entries.map((e, i) => {
      if (i < last) return Math.max(e.startedAt, entries[i + 1].startedAt);
      if (e.endedAt !== null) return Math.max(e.startedAt, e.endedAt);
      return endTs !== null ? Math.max(e.startedAt, endTs) : null;
    });

    const acc = entries.map(() => ({
      apiSum: 0,
      apiKnown: 0,
      billedSum: 0,
      billedKnown: 0,
      calls: 0,
      tokensTotal: 0,
      pricedCalls: 0,
      unpricedCalls: 0,
    }));

    const usage = Array.isArray(usageRecords) ? usageRecords : [];
    const limit = Math.min(usage.length, MAX_USAGE_RECORDS);
    for (let u = 0; u < limit; u++) {
      const rec = usage[u];
      if (!rec || typeof rec !== 'object' || !fin(rec.ts)) continue;
      const ts = rec.ts;
      if (runStart !== null && ts < runStart) continue;
      if (ts < firstStart) continue;
      if (hardEnd !== null && ts > hardEnd) continue;
      // Last phase index with startedAt <= ts (ties pick the later-starting phase).
      let lo = 0;
      let hi = last;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (entries[mid].startedAt <= ts) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (idx < 0) continue;
      const a = acc[idx];
      a.calls++;
      a.tokensTotal = Math.min(MAX_TOKEN_VALUE, a.tokensTotal + normalizeTokens(rec.tokens));
      const basis = typeof rec.basis === 'string' ? rec.basis : '';
      const unpricedBasis = basis === 'unpriced';
      const api = !unpricedBasis && nonNegNum(rec.apiEquivalentUsd) !== null ? rec.apiEquivalentUsd : null;
      const billed = !unpricedBasis && nonNegNum(rec.billedUsd) !== null ? rec.billedUsd : null;
      if (api !== null) {
        a.apiKnown++;
        a.apiSum = Math.min(1e15, a.apiSum + api);
      }
      if (billed !== null) {
        a.billedKnown++;
        a.billedSum = Math.min(1e15, a.billedSum + billed);
      }
      if (api !== null || billed !== null) a.pricedCalls++;
      else a.unpricedCalls++;
    }

    const agentList = agentObjects(run.agents).filter((a) => a && typeof a === 'object');
    const phasesOut = [];
    let totalDurationMs = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const isLast = i === last;
      const boundary = bounds[i];
      const durationMs = boundary !== null ? Math.max(0, boundary - e.startedAt) : e.durationMs;
      if (fin(durationMs)) totalDurationMs += durationMs;
      const endedAt = isLast
        ? (e.endedAt !== null ? e.endedAt : hardEnd !== null ? hardEnd : null)
        : boundary !== null ? boundary : null;
      let agents = e.agentCount;
      if (agents === null) {
        agents = agentList.length
          ? agentStats(agentList, e.startedAt, boundary ?? e.startedAt, e.title, endTs).agentCount
          : 0;
      }
      const a = acc[i];
      phasesOut.push({
        title: e.title,
        startedAt: e.startedAt,
        endedAt,
        durationMs: fin(durationMs) ? durationMs : null,
        apiEquivalentUsd: a.apiKnown > 0 ? r9(a.apiSum) : null,
        billedUsd: a.billedKnown > 0 ? r9(a.billedSum) : null,
        calls: a.calls,
        tokensTotal: a.tokensTotal,
        pricedCalls: a.pricedCalls,
        unpricedCalls: a.unpricedCalls,
        agents: Math.max(0, Math.floor(agents)),
      });
    }
    return { phases: phasesOut, totalDurationMs };
  } catch {
    return { phases: [], totalDurationMs: 0 };
  }
}
