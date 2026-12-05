/**
 * store.js - in-memory, idempotent reducer: NormalizedEvents -> Sessions.
 *
 * MAINTAINER NOTES
 * - Pure in-memory; no I/O, no timers, no cost computation (pricing lives in pricing.js).
 * - IDEMPOTENT: usage is held in Map<key, usage>; a repeated key REPLACES the old value and session
 *   tokens/reportedCost change by (new - old). Token counters are sanitised here too (safeCount: finite,
 *   >= 0, integer, capped) so a third-party adapter cannot poison totals. reportedCost is accumulated as
 *   integer micro-dollars (meta.costMicro) and exposed as micro/1e6, so replay/replace gives exactly the
 *   same value as a clean build (no float drift from subtract/add). Applying any event or batch twice changes nothing,
 *   and apply() reports only sessions that really changed.
 * - Other fields are monotone/last-write-wins by timestamp: startedAt=min(ts), lastActivityAt=max(ts),
 *   title/model only move forward in time. Activity entries are deduped by event key.
 * - Session objects are kept free of internals (they are serialised as-is). Bookkeeping lives in a
 *   private `meta` map.
 * - Status is only ever changed by tick(). tick() returns ONLY transitions to 'finished', and only
 *   after the session stayed non-running for cfg.graceMs (observed from tick to tick). The transition's
 *   `from` is the last active status ('running'|'waiting') if this process ever saw the session active,
 *   else 'idle' - so sessions that were already old at startup never look like fresh finishes.
 * - Parent/child: children[] is maintained on the parent; links to a parent not yet seen are parked and
 *   attached when the parent appears. A definite (non-inferred) parent overrides an inferred one.
 * - Events for the pseudo-session '@omp-db' are ignored (no phantom session, no double counted db usage).
 * - A live-pid session (never 'finished') still yields one finish transition per lastActivityAt after finishMs quiet.
 * - Returned sessions are the live objects: callers must treat them as read-only.
 */
import { computeStatus, DEFAULT_CFG } from './liveness.js';
import { safeCount, safeCost } from '../adapters/safe.js';

const ACTIVITY_MAX = 8;
/** Internal marker session id used by the omp sqlite reader; never a real session. */
export const PSEUDO_SESSION = '@omp-db';

const zeroTokens = () => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
const MICRO = 1e6;

function normTokens(t) {
  return { in: safeCount(t?.in), out: safeCount(t?.out), cacheRead: safeCount(t?.cacheRead), cacheWrite: safeCount(t?.cacheWrite) };
}

function baseName(p) {
  if (typeof p !== 'string' || !p) return null;
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

export function createStore({ now = Date.now, cfg = {} } = {}) {
  const conf = { ...DEFAULT_CFG, ...cfg };
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Map<string, any>} */
  const meta = new Map();
  /** @type {Map<string, any>} usage key -> record */
  const usages = new Map();
  /** @type {Map<string, Set<string>>} parentId -> child ids waiting for the parent to exist */
  const parked = new Map();
  const listeners = new Set();

  function ensure(ev) {
    let s = sessions.get(ev.sessionId);
    if (s) return s;
    s = {
      id: ev.sessionId,
      harness: ev.harness,
      parentId: null,
      inferredParent: false,
      project: 'unknown',
      cwd: null,
      model: null,
      provider: null,
      title: null,
      startedAt: ev.ts,
      lastActivityAt: ev.ts,
      status: 'idle',
      activity: [],
      tokens: zeroTokens(),
      reportedCost: 0,
      children: [],
    };
    sessions.set(s.id, s);
    meta.set(s.id, {
      actKeys: [],
      titleTs: -Infinity,
      modelTs: -Infinity,
      stopReason: undefined,
      stopTs: -Infinity,
      nonRunningSince: null,
      wasActive: false,
      lastActive: 'running',
      finishedAt: null,
      costMicro: 0,
    });
    const waiting = parked.get(s.id);
    if (waiting) {
      s.children.push(...waiting);
      parked.delete(s.id);
    }
    return s;
  }

  function linkParent(s, ev, changed) {
    const pid = ev.parentSessionId;
    if (!pid || pid === s.id) return;
    const inferred = !!ev.inferredParent;
    if (s.parentId === pid) {
      if (s.inferredParent && !inferred) {
        s.inferredParent = false;
        changed.add(s.id);
      }
      return;
    }
    if (s.parentId !== null && !(s.inferredParent && !inferred)) return; // keep the first definite parent
    if (s.parentId !== null) detachChild(s.parentId, s.id, changed);
    s.parentId = pid;
    s.inferredParent = inferred;
    changed.add(s.id);
    const p = sessions.get(pid);
    if (p) {
      if (!p.children.includes(s.id)) p.children.push(s.id);
      changed.add(pid);
    } else {
      let set = parked.get(pid);
      if (!set) parked.set(pid, (set = new Set()));
      set.add(s.id);
    }
  }

  function detachChild(parentId, childId, changed) {
    const p = sessions.get(parentId);
    if (p) {
      const i = p.children.indexOf(childId);
      if (i >= 0) {
        p.children.splice(i, 1);
        changed.add(parentId);
      }
    }
    parked.get(parentId)?.delete(childId);
  }

  function pushActivity(s, m, ev, type, text) {
    const key = ev.key || `${type}:${ev.ts}:${text}`;
    if (m.actKeys.includes(key)) return false;
    const ring = s.activity;
    if (ring.length >= ACTIVITY_MAX && ev.ts <= ring[0].ts) return false; // full ring: anything not newer than the oldest is a replay (or would be evicted at once)
    let i = ring.length;
    while (i > 0 && ring[i - 1].ts > ev.ts) i--;
    ring.splice(i, 0, { ts: ev.ts, type, text });
    m.actKeys.splice(i, 0, key);
    if (ring.length > ACTIVITY_MAX) {
      ring.shift();
      m.actKeys.shift();
    }
    return true;
  }

  function setModel(s, m, ev) {
    let ch = false;
    if ((ev.model || ev.provider) && ev.ts >= m.modelTs) {
      if (ev.model && s.model !== ev.model) (s.model = ev.model), (ch = true);
      if (ev.provider && s.provider !== ev.provider) (s.provider = ev.provider), (ch = true);
      m.modelTs = ev.ts;
    }
    return ch;
  }

  function applyUsage(s, ev, changed) {
    const key = ev.key || `${ev.sessionId}:usage:${ev.ts}`;
    const rec = {
      key,
      sessionId: s.id,
      harness: ev.harness,
      model: ev.model ?? null,
      provider: ev.provider ?? null,
      ts: ev.ts,
      tokens: normTokens(ev.tokens),
      reportedCost: safeCost(ev.reportedCost) ?? 0,
    };
    const micro = Math.round(rec.reportedCost * MICRO);
    const old = usages.get(key);
    if (old) {
      if (rec.ts < old.ts) return; // stale replay of an older streaming snapshot
      const same =
        old.sessionId === rec.sessionId &&
        old.model === rec.model &&
        old.provider === rec.provider &&
        old.ts === rec.ts &&
        old.reportedCost === rec.reportedCost &&
        old.tokens.in === rec.tokens.in &&
        old.tokens.out === rec.tokens.out &&
        old.tokens.cacheRead === rec.tokens.cacheRead &&
        old.tokens.cacheWrite === rec.tokens.cacheWrite;
      if (same) return;
      const os = sessions.get(old.sessionId);
      if (os) {
        os.tokens.in -= old.tokens.in;
        os.tokens.out -= old.tokens.out;
        os.tokens.cacheRead -= old.tokens.cacheRead;
        os.tokens.cacheWrite -= old.tokens.cacheWrite;
        const om = meta.get(os.id);
        om.costMicro -= Math.round(old.reportedCost * MICRO);
        os.reportedCost = om.costMicro / MICRO;
        changed.add(os.id);
      }
    }
    usages.set(key, rec);
    s.tokens.in += rec.tokens.in;
    s.tokens.out += rec.tokens.out;
    s.tokens.cacheRead += rec.tokens.cacheRead;
    s.tokens.cacheWrite += rec.tokens.cacheWrite;
    const sm = meta.get(s.id);
    sm.costMicro += micro;
    s.reportedCost = sm.costMicro / MICRO;
    changed.add(s.id);
  }

  function applyOne(ev, changed) {
    if (!ev || typeof ev.sessionId !== 'string' || !ev.sessionId) return;
    if (ev.sessionId === PSEUDO_SESSION) return; // omp agent.db marker, not a real session
    const validTs = Number.isFinite(ev.ts);
    const ts = validTs ? ev.ts : 0;
    ev = ev.ts === ts ? ev : { ...ev, ts };
    const existed = sessions.has(ev.sessionId);
    const s = ensure(ev);
    const m = meta.get(s.id);
    if (!existed) {
      changed.add(s.id);
      if (!validTs) m.startUnset = true;
    }

    // A missing ts must never move startedAt; an unset start is filled by the first valid ts.
    if (validTs && (ts < s.startedAt || m.startUnset)) {
      s.startedAt = ts;
      m.startUnset = false;
      changed.add(s.id);
    }
    if (ts > s.lastActivityAt) (s.lastActivityAt = ts), changed.add(s.id);

    if (ev.cwd && s.cwd !== ev.cwd) {
      s.cwd = ev.cwd;
      s.project = baseName(ev.cwd) || s.project;
      changed.add(s.id);
    }
    linkParent(s, ev, changed);
    if (setModel(s, m, ev)) changed.add(s.id);

    // Stop reason bookkeeping: a later event without a stop reason means the agent moved on.
    if (ev.stopReason) {
      if (ts >= m.stopTs) (m.stopReason = ev.stopReason), (m.stopTs = ts);
    } else if ((ev.type === 'tool' || ev.type === 'message') && ts > m.stopTs && m.stopReason) {
      m.stopReason = undefined;
    }

    switch (ev.type) {
      case 'usage':
        applyUsage(s, ev, changed);
        break;
      case 'tool': {
        const name = ev.tool?.name || 'tool';
        const text = (ev.tool?.summary ? `${name} ${ev.tool.summary}` : name).slice(0, 200);
        if (pushActivity(s, m, ev, 'tool', text)) changed.add(s.id);
        break;
      }
      case 'message':
        if (typeof ev.text === 'string' && ev.text) {
          if (pushActivity(s, m, ev, 'message', ev.text.slice(0, 200))) changed.add(s.id);
        }
        break;
      case 'title':
        if (ev.title && ts >= m.titleTs) {
          m.titleTs = ts;
          if (s.title !== ev.title) (s.title = ev.title), changed.add(s.id);
        }
        break;
      case 'session':
        if (ev.title && !s.title && ts >= m.titleTs) (s.title = ev.title), changed.add(s.id);
        break;
      default:
        break; // 'model' and 'end' handled by the generic fields above
    }
  }

  function emit(changed) {
    if (!changed.size) return;
    for (const fn of [...listeners]) {
      try {
        fn(changed);
      } catch {
        /* listener errors must not break the reducer */
      }
    }
  }

  function apply(events) {
    const changed = new Set();
    if (Array.isArray(events)) for (const ev of events) applyOne(ev, changed);
    emit(changed);
    return changed;
  }

  function tick(at = now(), hints) {
    const transitions = [];
    const changed = new Set();
    for (const s of sessions.values()) {
      const m = meta.get(s.id);
      const hint = hints && typeof hints.get === 'function' ? hints.get(s.id) : undefined;
      if (s.status === 'finished' && m.finishedAt === s.lastActivityAt && !(hint && hint.pidAlive)) continue;
      const computed = computeStatus(
        {
          pidAlive: hint ? !!hint.pidAlive : null,
          registryStatus: hint?.registryStatus,
          lastActivityAt: s.lastActivityAt,
          lastStopReason: m.stopReason,
        },
        at,
        conf,
      );
      let next = computed;
      if (computed === 'running' || computed === 'waiting') {
        m.nonRunningSince = null;
        m.wasActive = true;
        m.lastActive = computed;
      } else {
        if (m.nonRunningSince == null) m.nonRunningSince = at;
        if (computed === 'finished' && s.status !== 'finished' && at - m.nonRunningSince < conf.graceMs) next = 'idle';
      }
      // A live CLI never becomes 'finished', but once its turn is complete (idle/waiting) and it has
      // stayed quiet for finishMs, report ONE finish per lastActivityAt so the user is notified.
      if (
        hint && hint.pidAlive && (computed === 'idle' || computed === 'waiting') &&
        at - s.lastActivityAt >= conf.finishMs && m.finishedAt !== s.lastActivityAt
      ) {
        transitions.push({
          id: s.id,
          from: m.wasActive ? m.lastActive : 'idle',
          to: 'finished',
          isRoot: s.parentId === null,
          lastActivityAt: s.lastActivityAt,
        });
        m.wasActive = false;
        m.finishedAt = s.lastActivityAt;
      }
      if (next === 'finished') {
        if (s.status !== 'finished') {
          transitions.push({
            id: s.id,
            from: m.wasActive ? m.lastActive : 'idle',
            to: 'finished',
            isRoot: s.parentId === null,
            lastActivityAt: s.lastActivityAt,
          });
          m.wasActive = false;
        }
        m.finishedAt = s.lastActivityAt;
      }
      if (s.status !== next) {
        s.status = next;
        changed.add(s.id);
      }
    }
    emit(changed);
    return transitions;
  }

  function snapshot() {
    const all = [...sessions.values()];
    const tokens = zeroTokens();
    let costMicro = 0;
    let running = 0;
    for (const s of all) {
      tokens.in += s.tokens.in;
      tokens.out += s.tokens.out;
      tokens.cacheRead += s.tokens.cacheRead;
      tokens.cacheWrite += s.tokens.cacheWrite;
      costMicro += meta.get(s.id).costMicro;
      if (s.status === 'running') running++;
    }
    return { sessions: all, totals: { sessions: all.length, running, tokens, reportedCost: costMicro / MICRO } };
  }

  function usageRecords() {
    const out = [];
    for (const r of usages.values()) {
      out.push({ ...r, project: sessions.get(r.sessionId)?.project ?? 'unknown', tokens: { ...r.tokens } });
    }
    return out;
  }

  return {
    apply,
    tick,
    get: (id) => sessions.get(id),
    list: () => [...sessions.values()],
    snapshot,
    usageRecords,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
