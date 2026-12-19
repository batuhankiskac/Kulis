/**
 * core/workflow-runs.js - bounded in-memory view of saved workflow runs driven by plan events.
 *
 * Invariants:
 *  - observe() never throws and tolerates malformed events; a non-finite ev.ts falls back to now().
 *  - Runs are keyed by sessionId + runId, bounded by maxRuns (oldest lastTs dropped first).
 *  - Phases keep their order, are trimmed/clipped, deduped and capped at 50; agents are capped at 80 per run.
 *  - list() returns deep copies (plain objects only, no Maps or internal refs) sorted newest lastTs first.
 *  - Time comes only from event ts (or the injected now() when ts is missing).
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

const fin = (n) => typeof n === 'number' && Number.isFinite(n);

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
        if (phase) run.current = phase;
        const ag = addAgent(run, { agentId, label, phase, ts, active: true });
        if (ag) ag.active = true;
      } else if (type === 'launched') {
        if (phase && run.current === null) run.current = phase;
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
        agents,
      });
    }
    out.sort((x, y) => y.lastTs - x.lastTs || cmpStr(x.key, y.key));
    return out;
  }

  return { observe, list };
}
