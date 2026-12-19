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
 * - Spawn adoption: a `spawn` event (an agent started another agent CLI from its shell tool) is matched to a
 *   parentless session of that harness that started within [-2 s, spawnWindowMs] of it; the link is marked
 *   inferredParent. One spawn adopts at most one session, and never an ancestor of the spawner.
 * - `exit` events mark a harness-recorded process end: the session finishes after the grace window instead of
 *   after finishMs. Any later activity revives it.
 * - A parent whose child is running is shown as running (it is orchestrating), never idle/finished.
 * - `attention` ({kind, since, tool?} | null) says the session needs the human: 'input' (root turn ended),
 *   'permission' (tool call not started, only for harnesses that record tool starts), 'stalled' (quiet for
 *   stallMs while it should be working), 'tool-quiet' (soft: quiet on a tool call, shown but never notified).
 *   Long tools (task/agent/wait/...) are never 'stalled' or 'tool-quiet'. `since` comes from the transcript
 *   (pending tool ts or lastActivityAt), never from the tick clock. tick() returns {to:'attention', kind}
 *   once per (kind, lastActivityAt), only for sessions this process saw running; 'input' is held for graceMs
 *   after the turn end so a quick reply cancels it.
 * - A finish transition carries midTurn=true only when the harness reports stop reasons and the last one
 *   was not terminal (and no exit marker): "stopped mid-turn" is evidence-based, never a default. It is also
 *   withheld while a tool call is pending and nothing says the process died (hint.pidAlive === false): a long
 *   silent command looks exactly like a dead agent in the transcript. For the same reason such a session is
 *   held at 'idle' instead of 'finished' for up to cfg.pendingHoldMs.
 * - Pending tool calls are tracked per call id (event.callId on tool/progress events; parallel calls resolve one
 *   by one). Events without an id use one shared slot (newest call), the old behaviour. 'permission' needs a
 *   harness whose start markers are trusted (START_MARKER_HARNESSES) and a call that is not a LONG_TOOL.
 * - Timelines (the /api/session ring) are bounded: dropped for sessions quiet for TIMELINE_KEEP_MS (unless a
 *   live process is attached), and capped to TIMELINE_TOTAL_MAX entries overall (least recently active first).
 *   A dropped timeline ignores replays of older events (tlFloor).
 * - Per-call perf (speed/errors/last prompt): the usage records also carry durationMs/ttftMs/speedBasis/stopReason/
 *   errorStatus/errorText. meta.recs (key -> record) is a per-session index over `usages`; perfOf(sid) derives
 *   {ring (<=24 valid speed samples, oldest first), liveTps, errors{count, recent<=5 oldest first}, lastPrompt}
 *   from it and is memoised per session (meta.pv bumps on every change), so replaying a key is a no-op and
 *   replacing a key rebuilds the derived state from the records, never by incremental +/-.
 * - Pipeline progress (session.progress, optional): derived from 'plan' events (NormalizedEvent.plan) and from Agent/Task
 *   tool calls paired with their results by call id. Sources: 'workflow' (a running saved workflow: current phase,
 *   phases done / phase count from the script's meta), 'tasks' (the agent's task list: completed / total steps) and
 *   'agents' (subagent counts only, no bar). A running workflow wins over a task list for the bar; the task list's steps
 *   stay in `steps` for the drawer. Only COUNTED values are exposed ({done,total} are null when nothing was counted);
 *   there is no percentage field. Step/phase text goes through the injected redact(str) at ingest. Per-session plan
 *   state is capped (PLAN_CAP entries per collection). Plan events are applied once per key per stream (replays are
 *   no-ops), and a finished session never shows running subagents or a running workflow.
 * - Returned sessions are the live objects: callers must treat them as read-only.
 */
import { cutText } from './redact.js';
import { computeStatus, DEFAULT_CFG, isTerminalStop } from './liveness.js';
import { safeCount, safeCost } from '../adapters/safe.js';
import { createHash } from 'node:crypto';
import { callSpeed, classifyError, sanitizeError } from './perf.js';

const ACTIVITY_MAX = 8;
/** Per-session detail ring served by /api/session (not part of snapshots). */
const TIMELINE_MAX = 600;
/** Sessions quiet for longer than this lose their timeline (the detail view then falls back to activity[]). */
const TIMELINE_KEEP_MS = 86_400_000;
/** Upper bound for timeline entries over ALL sessions. */
const TIMELINE_TOTAL_MAX = 60_000;
/** Pending calls tracked per session, and finished call ids remembered (so a replayed tool event stays resolved). */
const PENDING_MAX = 64;
const DONE_CALLS_MAX = 256;
/** Slot for tool / progress events that carry no call id. */
const ANON = '';
/** Harnesses whose "tool started" markers prove a call began, so an unstarted call means "awaiting approval". */
const START_MARKER_HARNESSES = new Set(['omp']);
/** Perf ring (valid speed samples) and recent-failure list exposed per session; derived views, both bounded. */
const PERF_RING_MAX = 24;
const ERRORS_RECENT_MAX = 5;
/** A live tok/s reading older than this is no longer "live". */
const LIVE_TPS_MS = 60_000;
/** Spawn hints kept per harness (the oldest by ts are dropped after the pass; links they made stay). */
const SPAWN_MAX = 300;
/** Event timestamps this far ahead of the store clock are clamped to it. */
const MAX_SKEW_MS = 10 * 60_000;

/** Remembered spawn event keys (claimed or evicted): a replayed spawn must never adopt a second session. */
const SPAWN_KEYS_MAX = 5000;
/** Tools that legitimately stay silent for a long time: never flagged as "quiet on a tool call". */
const LONG_TOOLS = new Set(['task', 'agent', 'wait', 'workflow', 'subagent', 'sleep']);
/** Internal marker session id used by the omp sqlite reader; never a real session. */
export const PSEUDO_SESSION = '@omp-db';

/** Entries kept per plan collection (task steps, workflow runs, subagent calls, agents per run, remembered event keys). */
const PLAN_CAP = 200;
const PLAN_KEYS_MAX = 2000;
const PROGRESS_STEPS_MAX = 50;
const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed']);

const finPos = (v) => (Number.isFinite(v) && v > 0 ? v : null);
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

export function createStore({ now = Date.now, cfg = {}, redact = (x) => x } = {}) {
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
  /** @type {Map<string, {key:string, ts:number, parentId:string}[]>} harness -> unclaimed spawn hints */
  const spawns = new Map();
  const spawnKeys = new Set();
  let tlTotal = 0; // timeline entries over all sessions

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
      attention: null,
    };
    sessions.set(s.id, s);
    meta.set(s.id, {
      actKeys: [],
      titleTs: -Infinity,
      modelTs: -Infinity,
      stopReason: undefined,
      stopTs: -Infinity,
      recs: new Map(), // usage key -> record of THIS session (derived perf state source)
      pv: 0, // bumped when recs change; invalidates perfMemo
      perfMemo: null,
      stopSeen: false, // the harness reports stop reasons at all (else a finish can never be "mid-turn")
      nonRunningSince: null,
      wasActive: false,
      lastActive: 'running',
      finishedAt: null,
      costMicro: 0,
      exitTs: -Infinity,
      pend: new Map(), // callId (or ANON) -> {ts, name, started}: tool calls without a result yet
      doneCalls: new Set(), // call ids already resolved
      startMarkers: false, // this harness records tool starts, so "not started" means "awaiting approval"
      sawRunning: false,
      attNotified: null,
      timeline: [],
      tlKeys: new Set(),
      tlFloor: -Infinity, // events at or before this ts were dropped with the timeline and stay dropped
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
    // Never close a cycle (A child of B, B child of A): each would keep the other "running" forever. A definite link
    // outranks a guessed one: an inferred link on the way up from the new parent is dropped (the hint re-matches).
    if (isAncestor(s.id, pid)) {
      if (inferred) return;
      let cur = sessions.get(pid);
      let guess = null;
      while (cur && cur.id !== s.id) {
        if (cur.inferredParent) { guess = cur; break; }
        cur = cur.parentId ? sessions.get(cur.parentId) : null;
      }
      if (!guess) return;
      detachChild(guess.parentId, guess.id, changed);
      guess.parentId = null;
      guess.inferredParent = false;
      changed.add(guess.id);
      changed.adopt?.add(guess.harness);
      if (isAncestor(s.id, pid)) return;
    }
    if (s.parentId !== null) {
      detachChild(s.parentId, s.id, changed);
      if (s.inferredParent && !inferred) changed.adopt?.add(s.harness); // the hint that held it may fit another session
    }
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

  /** Opaque public id of an event key (never the raw key, which may hold a file path): lets the page tell two same-text events apart. */
  const publicKey = (key) => createHash('sha1').update(key).digest('base64url').slice(0, 12);

  function pushActivity(s, m, ev, type, text) {
    const key = ev.key || `${type}:${ev.ts}:${text}`;
    if (m.actKeys.includes(key)) return false;
    const ring = s.activity;
    if (ring.length >= ACTIVITY_MAX && ev.ts <= ring[0].ts) return false; // full ring: anything not newer than the oldest is a replay (or would be evicted at once)
    let i = ring.length;
    while (i > 0 && ring[i - 1].ts > ev.ts) i--;
    ring.splice(i, 0, { ts: ev.ts, type, text, key: publicKey(key) });
    m.actKeys.splice(i, 0, key);
    if (ring.length > ACTIVITY_MAX) {
      ring.shift();
      m.actKeys.shift();
    }
    return true;
  }

  function pushTimeline(m, ev, type, text) {
    const key = ev.key || `${type}:${ev.ts}:${text}`;
    if (ev.ts <= m.tlFloor || m.tlKeys.has(key)) return;
    const tl = m.timeline;
    if (tl.length >= TIMELINE_MAX && ev.ts <= tl[0].ts) return;
    let i = tl.length;
    while (i > 0 && tl[i - 1].ts > ev.ts) i--;
    tl.splice(i, 0, { ts: ev.ts, type, text, key, pub: publicKey(key) });
    m.tlKeys.add(key);
    tlTotal++;
    if (tl.length > TIMELINE_MAX) {
      m.tlKeys.delete(tl.shift().key);
      tlTotal--;
    }
  }

  function dropTimeline(s, m) {
    if (!m.timeline.length) return;
    tlTotal -= m.timeline.length;
    m.timeline = [];
    m.tlKeys = new Set();
    m.tlFloor = Math.max(m.tlFloor, s.lastActivityAt);
  }

  /** Keep the total bounded: least recently active sessions lose their timeline first. */
  function enforceTimelineCap() {
    if (tlTotal <= TIMELINE_TOTAL_MAX) return;
    const order = [];
    for (const s of sessions.values()) if (meta.get(s.id).timeline.length) order.push(s);
    order.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    for (const s of order) {
      if (tlTotal <= TIMELINE_TOTAL_MAX * 0.8) break;
      dropTimeline(s, meta.get(s.id));
    }
  }

  function isAncestor(maybeAncestor, id) {
    let cur = sessions.get(id);
    for (let i = 0; i < 64 && cur; i++) {
      if (cur.id === maybeAncestor) return true;
      cur = cur.parentId ? sessions.get(cur.parentId) : null;
    }
    return false;
  }

  /**
   * Match spawn hints with parentless sessions of the spawned harness (see header: spawn adoption).
   * Greedy in time order: each hint (oldest first) takes the earliest unclaimed candidate in its window, so
   * two `omp -p` calls a few seconds apart pair with the two omp sessions in the same order. Candidates are
   * collected once per harness and sorted, so a pass costs O(candidates log candidates + hints * window).
   * The result must not depend on the order sessions were read in (a cold scan reads the newest file first):
   * a claimed hint keeps its claim (sp.child) and every pass re-matches the hints over the parentless sessions
   * plus the children they claimed with an inferred link, moving a link when a better fit has appeared.
   * A hint whose child got a definite parent, or whose child is gone, is spent and leaves the list.
   */
  const startCwd = (id) => meta.get(id)?.startCwd ?? sessions.get(id)?.cwd ?? null;
  /**
   * One plan over every harness with hints (omp spawning claude and claude spawning omp share one tree): the
   * inferred links are derived state, re-planned from the current sessions and hints on every pass, so the tree
   * depends neither on the order sessions were read in nor on which harness was triggered first.
   */
  let linkMoves = 0;
  function adoptAll(_triggered, changed) {
    for (let round = 0; round < 3; round++) {
      const before = linkMoves;
      adopt(changed);
      if (linkMoves === before) return; // a refused link (live cycle check) can leave one more move to make
    }
  }

  function adopt(changed) {
    const held = (sp) => {
      const c = sp.child ? sessions.get(sp.child) : null;
      return c && c.parentId === sp.parentId && c.inferredParent ? c : null;
    };
    const all = [];
    for (const [h, list] of spawns) {
      for (let k = list.length - 1; k >= 0; k--) {
        const sp = list[k];
        if (!sp.child || held(sp)) continue;
        const c = sessions.get(sp.child);
        // Spent only when its child turned out to be the spawner's definite child; a child that went to another
        // parent (or is gone) frees the hint for the next fitting session.
        if (c && c.parentId === sp.parentId && !c.inferredParent) list.splice(k, 1);
        else sp.child = undefined;
      }
      for (const sp of list) all.push({ sp, h });
    }
    if (!all.length) return;
    const claimed = new Set(all.filter((x) => x.sp.child).map((x) => x.sp.child));
    const byH = new Map();
    for (const { h } of all) if (!byH.has(h)) byH.set(h, []);
    for (const s of sessions.values()) {
      const cl = byH.get(s.harness);
      if (cl && s.startedAt > 0 && (s.parentId === null || claimed.has(s.id))) cl.push(s);
    }
    for (const cl of byH.values()) cl.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    all.sort((a, b) => a.sp.ts - b.sp.ts || (a.sp.key < b.sp.key ? -1 : a.sp.key > b.sp.key ? 1 : 0));
    const taken = new Set();
    const plan = new Array(all.length).fill(null);
    // Parent of x as this pass will leave it: planned links win; claimed children not (yet) planned are free.
    const planned = new Map();
    const parentAfter = (id) => (planned.has(id) ? planned.get(id) : claimed.has(id) ? null : sessions.get(id)?.parentId ?? null);
    const plannedAncestor = (anc, id) => {
      for (let cur = id, n = 0; cur && n < 10000; cur = parentAfter(cur), n++) if (cur === anc) return true;
      return false;
    };
    for (let k = 0; k < all.length; k++) {
      const { sp, h } = all[k];
      const cands = byH.get(h);
      // first candidate with startedAt >= sp.ts - 2 s (binary search)
      let lo = 0;
      let hi = cands.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cands[mid].startedAt < sp.ts - 2000) lo = mid + 1;
        else hi = mid;
      }
      // The earliest eligible candidate wins, except that one running in the spawner's cwd is preferred when
      // several fit. The cwd is only a tie-break: agents routinely `cd` elsewhere before launching a child.
      const spCwd = sp.cwd ?? startCwd(sp.parentId);
      let pick = null;
      for (let i = lo; i < cands.length && cands[i].startedAt <= sp.ts + conf.spawnWindowMs; i++) {
        const c = cands[i];
        if (taken.has(c.id) || c.id === sp.parentId) continue;
        if (plannedAncestor(c.id, sp.parentId)) continue; // never plan a cycle, counting this pass's own plan
        if (!pick) pick = c;
        const cCwd = startCwd(c.id);
        if (!spCwd || cCwd === spCwd) {
          if (cCwd === spCwd) pick = c;
          break;
        }
      }
      if (pick) {
        taken.add(pick.id);
        plan[k] = pick;
        planned.set(pick.id, sp.parentId);
      }
    }
    // Apply the plan as a whole: first release every inferred claim that ends up elsewhere (or nowhere), then link,
    // so linkParent's live cycle check sees the tree the plan was checked against.
    const release = (c) => {
      linkMoves++;
      detachChild(c.parentId, c.id, changed);
      c.parentId = null;
      c.inferredParent = false;
      changed.add(c.id);
    };
    for (const { sp } of all) {
      const old = held(sp);
      if (old && planned.get(old.id) !== old.parentId) release(old);
    }
    for (let k = 0; k < all.length; k++) {
      const pick = plan[k];
      if (pick && pick.parentId !== null && pick.parentId !== all[k].sp.parentId) release(pick);
    }
    for (let k = 0; k < all.length; k++) {
      const { sp } = all[k];
      const pick = plan[k];
      if (!pick) {
        sp.child = undefined;
        continue;
      }
      if (pick.parentId !== sp.parentId) {
        linkParent(pick, { parentSessionId: sp.parentId, inferredParent: true }, changed);
        if (pick.parentId === sp.parentId) linkMoves++;
      }
      sp.child = pick.parentId === sp.parentId ? pick.id : undefined;
    }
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

  function ownsCopy(s, rec, old) {
    if (rec.copied !== old.copied) return !rec.copied;
    const os = sessions.get(old.sessionId);
    if (!os) return true;
    // A session that holds records copied from the other is derived from it (a fork of a resumed session holds
    // copies of both): the source keeps the shared message, whichever file was read first.
    if (meta.get(s.id)?.derivedFrom?.has(os.id)) return false;
    if (meta.get(os.id)?.derivedFrom?.has(s.id)) return true;
    const a = s.startedAt > 0 ? s.startedAt : Infinity;
    const b = os.startedAt > 0 ? os.startedAt : Infinity;
    return a < b;
  }

  /** The session that owns a usage key (copies of one message in several sessions are counted once). */
  const usageOwner = (key) => usages.get(key)?.sessionId ?? null;
  /** Time of the record the store kept for a usage key (a replay older than it was dropped). */
  const usageTs = (key) => usages.get(key)?.ts ?? null;
  /** A session the page shows at top level: no parent, or a parent that was never ingested (deleted, too old). */
  const rootLike = (s) => s.parentId === null || !sessions.has(s.parentId);
  /** An event time as applyOne stores it (far-future stamps clamped to now). */
  // A far-future stamp the session saw before (a replay: restart, re-read) gets the clamp value it got then, so
  // re-reading changes nothing; an unseen one is new activity (a live run on a clock that is ahead): now().
  // Usage copies and replays compare raw stamps (rec.raw), so a fork's copy matches its source whatever its clamp.
  // Trade-off: older unseen far stamps read after newer ones also get now() (order among them = arrival order).
  const FUTURE_SEEN_MAX = 8192;
  const clampTs = (t, sid) => (t > now() + MAX_SKEW_MS ? meta.get(sid)?.futureSeen?.get(t) ?? now() : t);

  function applyUsage(s, ev, changed) {
    const key = ev.key || `${ev.sessionId}:usage:${ev.ts}`;
    const rec = {
      key,
      sessionId: s.id,
      harness: ev.harness,
      model: ev.model ?? null,
      provider: ev.provider ?? null,
      ts: ev.ts,
      raw: Number.isFinite(ev.rawTs) ? ev.rawTs : ev.ts, // the stamp as written: replay/copy checks compare it
      tokens: normTokens(ev.tokens),
      reportedCost: safeCost(ev.reportedCost) ?? 0,
      durationMs: finPos(ev.durationMs),
      ttftMs: finPos(ev.ttftMs),
      speedBasis: ev.speedBasis === 'measured' || ev.speedBasis === 'estimated' ? ev.speedBasis : null,
      copied: typeof ev.copiedFrom === 'string' && ev.copiedFrom !== '',
      stopReason: typeof ev.stopReason === 'string' ? ev.stopReason.slice(0, 40) : null,
      errorStatus: Number.isInteger(ev.errorStatus) && ev.errorStatus >= 0 && ev.errorStatus < 1000 ? ev.errorStatus : null,
      // Defence in depth: adapters sanitise already; re-clip so nothing raw (HTML, paths) can reach a payload.
      errorText: sanitizeError(ev.errorText, ev.errorStatus),
    };
    const micro = Math.round(rec.reportedCost * MICRO);
    if (rec.copied && ev.copiedFrom !== s.id) {
      const sm0 = meta.get(s.id);
      if (!sm0.derivedFrom) sm0.derivedFrom = new Set();
      if (sm0.derivedFrom.size < 64) sm0.derivedFrom.add(ev.copiedFrom);
    }
    const old = usages.get(key);
    if (old) {
      if (rec.ts < old.ts) return; // stale replay of an older streaming snapshot (as clamped: a far-future one loses)
      // The same message at the same time in another session is a copy (a forked/resumed transcript repeats
      // earlier records with their message ids). The owner must not depend on which file was read first (a cold
      // scan reads newest first, so the fork comes first): a record marked as copied loses to an unmarked one,
      // then the session that started earlier keeps it, and only a full tie keeps the first owner.
      if (rec.raw === old.raw && old.sessionId !== rec.sessionId && !ownsCopy(s, rec, old)) return;
      const same =
        old.sessionId === rec.sessionId &&
        old.model === rec.model &&
        old.provider === rec.provider &&
        old.raw === rec.raw &&
        old.reportedCost === rec.reportedCost &&
        old.durationMs === rec.durationMs &&
        old.ttftMs === rec.ttftMs &&
        old.speedBasis === rec.speedBasis &&
        old.stopReason === rec.stopReason &&
        old.errorStatus === rec.errorStatus &&
        old.errorText === rec.errorText &&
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
        om.recs.delete(key);
        om.pv++;
        changed.add(os.id);
      }
    }
    usages.set(key, rec);
    s.tokens.in += rec.tokens.in;
    s.tokens.out += rec.tokens.out;
    s.tokens.cacheRead += rec.tokens.cacheRead;
    s.tokens.cacheWrite += rec.tokens.cacheWrite;
    const sm = meta.get(s.id);
    sm.recs.set(key, rec);
    sm.pv++;
    sm.costMicro += micro;
    s.reportedCost = sm.costMicro / MICRO;
    changed.add(s.id);
  }


  // ---------------------------------------------------------------- pipeline progress

  const red = (v, max = 120) => {
    try {
      const r = redact(String(v ?? ''));
      return typeof r === 'string' ? r.slice(0, max) : '';
    } catch {
      return '';
    }
  };

  function planOf(m) {
    if (!m.plan) m.plan = { steps: [], nextNo: 1, runs: new Map(), agents: new Map(), callRun: new Map(), keys: new Map(), sig: '' };
    return m.plan;
  }

  /** True when the key was already applied on this stream (and records it); bounded FIFO. */
  function seenKey(pl, stream, key) {
    if (typeof key !== 'string' || !key) return false;
    let set = pl.keys.get(stream);
    if (!set) pl.keys.set(stream, (set = new Set()));
    if (set.has(key)) return true;
    set.add(key);
    if (set.size > PLAN_KEYS_MAX) set.delete(set.values().next().value);
    if (pl.keys.size > PLAN_CAP) pl.keys.delete(pl.keys.keys().next().value);
    return false;
  }

  const capMap = (map) => {
    while (map.size > PLAN_CAP) map.delete(map.keys().next().value);
  };

  function applyTasks(pl, p) {
    const steps = pl.steps;
    const find = (id) => steps.find((x) => x.id !== undefined && x.id === id);
    if (p.op === 'replace') {
      pl.steps = (Array.isArray(p.steps) ? p.steps : []).slice(0, PLAN_CAP).map((x) => ({ ...(x.id ? { id: String(x.id).slice(0, 40) } : {}), text: red(x.text), status: PLAN_STATUS.has(x.status) ? x.status : 'pending' })).filter((x) => x.text);
    } else if (p.op === 'upsert') {
      for (const x of Array.isArray(p.steps) ? p.steps : []) {
        const id = x.id ? String(x.id).slice(0, 40) : undefined;
        const cur = id !== undefined ? find(id) : undefined;
        if (x.status === 'deleted') {
          if (cur) steps.splice(steps.indexOf(cur), 1);
        } else if (cur) {
          if (x.text) cur.text = red(x.text);
          if (PLAN_STATUS.has(x.status)) cur.status = x.status;
        } else if (x.text && !x.update && steps.length < PLAN_CAP) {
          steps.push({ id: id ?? String(pl.nextNo), text: red(x.text), status: PLAN_STATUS.has(x.status) ? x.status : 'pending' });
        }
        if (!x.update) pl.nextNo++;
      }
    } else if (p.op === 'advance') {
      const done = Array.isArray(p.done) ? p.done : [];
      if (!done.length && !Number.isInteger(p.start)) {
        const cur = steps.find((x) => x.status === 'in_progress');
        if (cur) cur.status = 'completed';
        const next = steps.find((x) => x.status === 'pending');
        if (next) next.status = 'in_progress';
      } else {
        for (const n of done) if (steps[n - 1]) steps[n - 1].status = 'completed';
        if (Number.isInteger(p.start) && steps[p.start - 1]) steps[p.start - 1].status = 'in_progress';
      }
    } else if (p.op === 'finish') {
      for (const x of steps) x.status = 'completed';
    }
  }

  function applyWorkflow(pl, p) {
    const runId = typeof p.runId === 'string' ? p.runId.slice(0, 80) : '';
    if (!runId) return;
    let run = pl.runs.get(runId);
    if (!run) {
      run = { phases: null, current: null, started: new Set(), results: new Set(), done: false, callId: null };
      pl.runs.set(runId, run);
      capMap(pl.runs);
    }
    if (typeof p.callId === 'string' && p.callId) {
      run.callId = p.callId;
      pl.callRun.set(p.callId, runId);
      capMap(pl.callRun);
    }
    if (Array.isArray(p.phases)) run.phases = p.phases.slice(0, PROGRESS_STEPS_MAX).map((t) => red(t)).filter(Boolean);
    if (p.op === 'finish') run.done = true;
    const j = p.journal;
    if (j && typeof j === 'object') {
      const aid = typeof j.agentId === 'string' ? j.agentId : '';
      if (j.type === 'started') {
        if (aid && run.started.size < PLAN_CAP) run.started.add(aid);
        if (typeof j.phase === 'string' && j.phase) run.current = red(j.phase);
      } else if (j.type === 'result') {
        if (aid && run.results.size < PLAN_CAP) run.results.add(aid);
      }
    }
  }

  function applyAgents(pl, p) {
    const cid = typeof p.callId === 'string' ? p.callId : '';
    if (!cid) return;
    if (p.op === 'upsert') {
      if (!pl.agents.has(cid)) {
        pl.agents.set(cid, { bg: !!p.bg, done: false });
        capMap(pl.agents);
      }
    } else if (p.op === 'finish') {
      const a = pl.agents.get(cid);
      if (a) a.done = true;
      const runId = pl.callRun.get(cid);
      if (runId && pl.runs.get(runId)) pl.runs.get(runId).done = true;
    }
  }

  /** Apply one plan event; returns true when it was new (the caller then recomputes the progress summary). */
  function applyPlan(m, ev) {
    const p = ev.plan;
    if (!p || typeof p !== 'object') return false;
    const pl = planOf(m);
    const stream = p.source === 'workflow' ? `run:${String(p.runId || '')}` : p.source === 'tasks' ? 'tasks' : p.source === 'agents' ? 'agents' : null;
    if (!stream || seenKey(pl, stream, ev.key || `${ev.ts}:${stream}:${p.op}`)) return false;
    if (p.source === 'tasks') applyTasks(pl, p);
    else if (p.source === 'workflow') applyWorkflow(pl, p);
    else applyAgents(pl, p);
    return true;
  }

  /** Re-derive s.progress from the plan state; true when it changed. */
  function recompute(s, m) {
    const pl = m.plan;
    if (!pl) return false;
    const ended = s.status === 'finished';
    let running = 0;
    let finished = 0;
    for (const a of pl.agents.values()) {
      if (a.done) finished++;
      else if (!ended) running++;
    }
    let active = null;
    for (const run of pl.runs.values()) {
      for (const id of run.started) if (!run.results.has(id) && !run.done && !ended) running++;
      finished += run.results.size;
      if (!run.done && !ended && (run.phases || run.current || run.started.size)) active = run;
    }
    const total = pl.steps.length;
    const doneSteps = pl.steps.reduce((n, x) => n + (x.status === 'completed' ? 1 : 0), 0);
    let prog = null;
    if (active) {
      const idx = active.phases && active.current ? active.phases.indexOf(active.current) : -1;
      const counted = active.phases && (idx >= 0 || !active.current);
      prog = { done: counted ? Math.max(0, idx) : null, total: counted ? active.phases.length : null, current: active.current, source: 'workflow' };
    } else if (total > 0) {
      const cur = pl.steps.find((x) => x.status === 'in_progress');
      prog = { done: doneSteps, total, current: cur ? cur.text : null, source: 'tasks' };
    } else if (running + finished > 0) {
      prog = { done: null, total: null, current: null, source: 'agents' };
    }
    if (prog) {
      prog.subagents = { running, finished };
      if (total > 0) prog.steps = pl.steps.slice(0, PROGRESS_STEPS_MAX).map((x) => ({ text: x.text, status: x.status }));
    }
    const sig = prog ? JSON.stringify(prog) : '';
    if (sig === pl.sig) return false;
    pl.sig = sig;
    if (prog) s.progress = prog;
    else delete s.progress;
    return true;
  }

  function applyOne(ev, changed) {
    if (!ev || typeof ev.sessionId !== 'string' || !ev.sessionId) return;
    if (ev.sessionId === PSEUDO_SESSION) return; // omp agent.db marker, not a real session
    if (ev.type === 'tool_error') return; // insights-only signal (core/insights.js): no session, activity or status change
    const validTs = Number.isFinite(ev.ts);
    // A ts far ahead of the store clock (corrupt file, wrong machine clock) would keep the session running and first forever.
    const far = validTs && ev.ts > now() + MAX_SKEW_MS;
    const rawTs = ev.ts;
    const ts = validTs ? (far ? clampTs(rawTs, ev.sessionId) : rawTs) : 0;
    ev = ev.ts === ts ? ev : { ...ev, ts, rawTs: validTs ? rawTs : ts };
    const existed = sessions.has(ev.sessionId);
    const s = ensure(ev);
    const m = meta.get(s.id);
    if (far) {
      const fs = (m.futureSeen ??= new Map());
      if (!fs.has(rawTs)) { fs.set(rawTs, ts); if (fs.size > FUTURE_SEEN_MAX) fs.delete(fs.keys().next().value); }
    }
    if (!existed) {
      changed.add(s.id);
      changed.adopt.add(s.harness); // a new session may be the child an earlier spawn hint is waiting for
      if (!validTs) m.startUnset = true;
    }

    // A missing ts must never move startedAt; an unset start is filled by the first valid ts.
    if (validTs && (ts < s.startedAt || m.startUnset)) {
      s.startedAt = ts;
      m.startUnset = false;
      changed.add(s.id);
      // A parentless session, or one adopted by a spawn hint, may now fit another hint's window (or none).
      if (s.parentId === null || s.inferredParent) changed.adopt.add(s.harness);
    }
    // A title (rename, generated summary) is metadata, not agent activity: it must not revive a finished turn.
    if (ts > s.lastActivityAt && ev.type !== 'title') (s.lastActivityAt = ts), changed.add(s.id);

    if (ev.cwd) {
      // Shown cwd = the newest event's; the start cwd (earliest event's) is what spawn adoption compares, so
      // neither depends on the order a session's events arrive in.
      if (validTs && ts < (m.startCwdTs ?? Infinity)) {
        const was = m.startCwd;
        m.startCwd = ev.cwd;
        m.startCwdTs = ts;
        // The adoption tie-break compares start cwds (as a candidate and as a spawner): re-match on a change.
        if (was !== ev.cwd) for (const h of spawns.keys()) changed.adopt.add(h);
      }
      if (!validTs || ts >= (m.cwdTs ?? -Infinity)) {
        if (validTs) m.cwdTs = ts;
        if (s.cwd !== ev.cwd) {
          // With no timestamped cwd yet, the shown cwd stands in for the start cwd in the tie-break: re-match.
          if (m.startCwd == null) for (const h of spawns.keys()) changed.adopt.add(h);
          s.cwd = ev.cwd;
          s.project = baseName(ev.cwd) || s.project;
          changed.add(s.id);
        }
      }
    }
    linkParent(s, ev, changed);
    if (setModel(s, m, ev)) changed.add(s.id);

    // Stop reason bookkeeping: a later event without a stop reason means the agent moved on.
    // moveTs: the newest turn output without a stop reason. An older stop (replayed or out of order) must not bring
    // back a "your turn" the agent already moved past.
    if (ev.stopReason) {
      m.stopSeen = true;
      if (ts >= m.stopTs && ts >= (m.moveTs ?? -Infinity)) (m.stopReason = ev.stopReason), (m.stopTs = ts);
    } else if (ev.type === 'tool' || ev.type === 'message') {
      if (ts > (m.moveTs ?? -Infinity)) m.moveTs = ts;
      if (ts > m.stopTs && m.stopReason) m.stopReason = undefined;
    }

    // Pending tool bookkeeping. A call stays pending until its result (by call id when the harness gives one),
    // or until later turn output proves it is over. Heartbeats only prove life.
    const callKey = typeof ev.callId === 'string' && ev.callId ? ev.callId : ANON;
    const newest = (max) => {
      let best = null;
      for (const [k, v] of m.pend) if (v.ts <= max && (!best || v.ts >= best[1].ts)) best = [k, v];
      return best;
    };
    const resolve = (k) => {
      m.pend.delete(k);
      if (k !== ANON) {
        m.doneCalls.add(k);
        if (m.doneCalls.size > DONE_CALLS_MAX) m.doneCalls.delete(m.doneCalls.values().next().value);
      }
    };
    if (ev.type === 'tool') {
      const cur = m.pend.get(callKey);
      if (callKey !== ANON && m.doneCalls.has(callKey)) {
        /* replay of a call that already has its result */
      } else if (!cur || (callKey === ANON ? ts >= cur.ts : ts > cur.ts)) {
        m.pend.set(callKey, { ts, name: String(ev.tool?.name || 'tool'), started: false });
        if (m.pend.size > PENDING_MAX) m.pend.delete(m.pend.keys().next().value);
      }
    } else if (ev.type === 'progress') {
      if (ev.heartbeat) {
        /* life only */
      } else if (ev.toolStarted) {
        if (START_MARKER_HARNESSES.has(s.harness)) m.startMarkers = true;
        const tgt = callKey !== ANON ? (m.pend.has(callKey) ? [callKey, m.pend.get(callKey)] : null) : newest(ts);
        if (tgt && ts >= tgt[1].ts) tgt[1].started = true;
      } else if (callKey !== ANON) {
        if (m.pend.has(callKey) && ts >= m.pend.get(callKey).ts) resolve(callKey);
        else if (!m.pend.has(callKey)) {
          m.doneCalls.add(callKey); // a result whose call was never seen pending: same cap as resolve()
          if (m.doneCalls.size > DONE_CALLS_MAX) m.doneCalls.delete(m.doneCalls.values().next().value);
        }
      } else {
        const tgt = newest(ts);
        if (tgt) resolve(tgt[0]);
      }
    } else if (ev.type === 'message' || ev.type === 'end') {
      for (const [k, v] of [...m.pend]) if (ts > v.ts) resolve(k);
    } else if (ev.type === 'usage') {
      // Usage rides on assistant records that may be written BETWEEN parallel tool_use blocks, so it can only
      // end calls that have no id of their own.
      const a = m.pend.get(ANON);
      if (a && ts > a.ts) resolve(ANON);
    }

    // Pipeline progress: any event may carry a `plan`; Agent/Task tool calls and their results are paired by call id
    // (claude only: the other harnesses expose no counted data).
    let planned = false;
    if (ev.plan) planned = applyPlan(m, ev);
    if (s.harness === 'claude' && callKey !== ANON) {
      if (ev.type === 'tool' && /^(agent|task)$/i.test(String(ev.tool?.name || ''))) {
        const pl = planOf(m);
        if (!pl.agents.has(callKey) && !m.doneCalls.has(callKey)) {
          pl.agents.set(callKey, { bg: false, done: false });
          capMap(pl.agents);
          planned = true;
        }
      } else if (ev.type === 'progress' && !ev.heartbeat && !ev.toolStarted && m.plan) {
        const a = m.plan.agents.get(callKey);
        if (a && !a.bg && !a.done) {
          a.done = true;
          planned = true;
        }
      }
    }
    if (planned && recompute(s, m)) changed.add(s.id);

    switch (ev.type) {
      case 'usage':
        applyUsage(s, ev, changed);
        break;
      case 'tool': {
        const name = typeof ev.tool?.name === 'string' && ev.tool.name ? ev.tool.name : 'tool';
        const summary = typeof ev.tool?.summary === 'string' ? ev.tool.summary : '';
        const text = cutText(summary ? `${name} ${summary}` : name, 200);
        pushTimeline(m, ev, 'tool', text);
        if (pushActivity(s, m, ev, 'tool', text)) changed.add(s.id);
        break;
      }
      case 'message':
        if (typeof ev.text === 'string' && ev.text) {
          const text = cutText(ev.text, 200); // never half a token: a cut secret escapes the output redactor
          pushTimeline(m, ev, ev.role === 'user' ? 'user' : 'message', text);
          if (pushActivity(s, m, ev, 'message', text)) changed.add(s.id);
        }
        break;
      case 'exit':
        if (ts > m.exitTs) m.exitTs = ts;
        break;
      case 'spawn': {
        const h = ev.spawn && typeof ev.spawn.harness === 'string' ? ev.spawn.harness : null;
        const key = ev.key || `${s.id}:spawn:${ts}:${h}`;
        if (!h || !validTs || spawnKeys.has(key)) break;
        spawnKeys.add(key);
        if (spawnKeys.size > SPAWN_KEYS_MAX) spawnKeys.delete(spawnKeys.values().next().value);
        let list = spawns.get(h);
        if (!list) spawns.set(h, (list = []));
        list.push({ key, ts, parentId: s.id, ...(ev.cwd ? { cwd: ev.cwd } : {}) });
        changed.adopt.add(h);
        break;
      }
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
    changed.adopt = new Set(); // harnesses whose spawn hints / new roots need a matching pass
    if (Array.isArray(events)) for (const ev of events) applyOne(ev, changed);
    if (changed.adopt.size) {
      adoptAll(changed.adopt, changed);
      // Cap after the pass and by ts, not arrival: a cold scan reads the newest file first, so evicting on push
      // would drop the newest hints before they were ever matched (and make the tree depend on read order).
      for (const list of spawns.values()) {
        if (list.length <= SPAWN_MAX) continue;
        list.sort((a, b) => a.ts - b.ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        list.splice(0, list.length - SPAWN_MAX);
      }
    }
    delete changed.adopt;
    enforceTimelineCap();
    emit(changed);
    return changed;
  }

  function tick(at = now(), hints) {
    const transitions = [];
    const changed = new Set();
    // Statuses from the previous tick: a one-tick lag is fine and avoids ordering the tree.
    const busyParents = new Set();
    for (const s of sessions.values()) if (s.parentId && s.status === 'running') busyParents.add(s.parentId);
    for (const s of sessions.values()) {
      const m = meta.get(s.id);
      const hint = hints && typeof hints.get === 'function' ? hints.get(s.id) : undefined;
      const orchestratingNow = busyParents.has(s.id);
      if (m.timeline.length && s.status !== 'running' && s.status !== 'waiting' && at - s.lastActivityAt > TIMELINE_KEEP_MS && !(hint && hint.pidAlive)) dropTimeline(s, m);
      if (s.status === 'finished' && m.finishedAt === s.lastActivityAt && !(hint && hint.pidAlive) && !orchestratingNow) continue;
      const exited = m.exitTs >= s.lastActivityAt;
      let computed = computeStatus(
        {
          pidAlive: hint ? !!hint.pidAlive : null,
          registryStatus: hint?.registryStatus,
          lastActivityAt: s.lastActivityAt,
          lastStopReason: m.stopReason,
          exited,
        },
        at,
        conf,
      );
      // An unresolved tool call with no sign of a dead process (a long silent command): not finished yet.
      const pendingLive = m.pend.size > 0 && !exited && !(hint && hint.pidAlive === false);
      if (computed === 'finished' && pendingLive && at - s.lastActivityAt < conf.pendingHoldMs) computed = 'idle';
      // A quiet parent with a running child is orchestrating, not idle and certainly not finished.
      const orchestrating = orchestratingNow && !exited && (computed === 'idle' || computed === 'finished');
      if (orchestrating) computed = 'running';
      let next = computed;
      if (computed === 'running' || computed === 'waiting') {
        m.nonRunningSince = null;
        m.wasActive = true;
        m.lastActive = computed;
        if (computed === 'running') m.sawRunning = true;
      } else {
        if (m.nonRunningSince == null) m.nonRunningSince = at;
        if (computed === 'finished' && s.status !== 'finished' && at - m.nonRunningSince < conf.graceMs) next = 'idle';
      }
      // "Stopped mid-turn" needs evidence: only harnesses that report stop reasons, never after an exit marker.
      const midTurn = m.stopSeen && !isTerminalStop(m.stopReason) && !exited && !pendingLive;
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
          isRoot: rootLike(s),
          lastActivityAt: s.lastActivityAt,
          midTurn,
        });
        m.wasActive = false;
        m.finishedAt = s.lastActivityAt;
      }
      // INVARIANT: an open CLI (live pid) that has been quiet for finishMs is done with its turn. It can never
      // become 'finished', so without this the registry's 'waiting' / a terminal stop would pin "your turn"
      // attention (and the Waiting counter) forever. Same moment as the finish transition above; any new
      // activity moves lastActivityAt and revives the normal states.
      const liveQuiet = !!(hint && hint.pidAlive) && (computed === 'idle' || computed === 'waiting') && at - s.lastActivityAt >= conf.finishMs;
      if (liveQuiet && next === 'waiting') next = 'idle';
      if (next === 'finished') {
        if (s.status !== 'finished' && m.finishedAt !== s.lastActivityAt) {
          transitions.push({
            id: s.id,
            from: m.wasActive ? m.lastActive : 'idle',
            to: 'finished',
            isRoot: rootLike(s),
            lastActivityAt: s.lastActivityAt,
            midTurn,
          });
          m.wasActive = false;
        }
        m.finishedAt = s.lastActivityAt;
      }
      if (s.status !== next) {
        s.status = next;
        changed.add(s.id);
        if (m.plan) recompute(s, m); // a finished session shows no running subagents / workflow
      }

      // ---- attention: does this session need the human? ----
      let kind = null;
      let pend = null; // the pending call the attention is about
      if (next !== 'finished' && !orchestrating) {
        const quiet = at - s.lastActivityAt;
        const alive = hint ? !!hint.pidAlive : null;
        // Oldest unresolved call; a LONG tool anywhere keeps the session from being "stalled"/"tool-quiet".
        let p = null;
        let unstarted = null;
        let longTool = false;
        for (const v of m.pend.values()) {
          if (!p || v.ts < p.ts) p = v;
          const lng = LONG_TOOLS.has(v.name.toLowerCase());
          if (lng) longTool = true;
          else if (!v.started && (!unstarted || v.ts < unstarted.ts)) unstarted = v;
        }
        pend = p;
        if (rootLike(s) && !liveQuiet && (computed === 'waiting' || (isTerminalStop(m.stopReason) && !exited))) kind = 'input'; // a subagent's turn end is its parent's business
        else if (unstarted && m.startMarkers && quiet >= conf.permissionMs) (kind = 'permission'), (pend = unstarted);
        // A live CLI whose turn is over (liveQuiet) is simply left open: not stalled. With an unresolved call it may
        // still be stuck, but only until pendingHoldMs; after that an open-but-abandoned window would pin a
        // "may be stuck" row on the Score and the Waiting counter for days. (Permission prompts above still win.)
        else if (liveQuiet && quiet >= conf.pendingHoldMs) kind = null;
        else if (quiet >= conf.stallMs && !longTool && (p || (alive === true && !liveQuiet))) kind = 'stalled';
        else if (p && quiet >= conf.permissionMs && !longTool) kind = 'tool-quiet';
      }
      // `since` is when the condition began (from the transcript), not when this tick noticed it, so a
      // restart or a slow tick never resets "waiting for 12 min" to "just now".
      const since = kind === null ? null : (kind === 'permission' || kind === 'tool-quiet') && pend ? pend.ts : s.lastActivityAt;
      const withTool = kind !== null && kind !== 'input' && pend;
      if ((s.attention?.kind ?? null) !== kind || (kind && (s.attention.since !== since || s.attention.tool !== (withTool ? pend.name : undefined)))) {
        s.attention = kind ? { kind, since, ...(withTool ? { tool: pend.name } : {}) } : null;
        changed.add(s.id);
      }
      if (kind && kind !== 'tool-quiet' && m.sawRunning) {
        const hold = kind === 'input' ? conf.graceMs : 0; // a quick reply cancels the "your turn" ping
        const stamp = `${kind}:${s.lastActivityAt}`;
        if (at - s.attention.since >= hold && m.attNotified !== stamp) {
          m.attNotified = stamp;
          m.sawRunning = false;
          transitions.push({ id: s.id, from: 'running', to: 'attention', kind, isRoot: rootLike(s), lastActivityAt: s.lastActivityAt, ...(withTool ? { tool: pend.name } : {}) });
        }
      }
    }
    enforceTimelineCap();
    emit(changed);
    return transitions;
  }

  /** The call worth showing: the oldest one not started yet, else the newest. */
  function pendingOf(m) {
    let un = null;
    let last = null;
    for (const v of m.pend.values()) {
      if (!v.started && (!un || v.ts < un.ts)) un = v;
      if (!last || v.ts >= last.ts) last = v;
    }
    const v = un ?? last;
    return v ? { name: v.name, since: v.ts, started: v.started } : null;
  }

  /** Detail for one session: the longer timeline ring plus its pending tool. Read-only copies. */
  function detail(id) {
    const s = sessions.get(id);
    if (!s) return null;
    const m = meta.get(id);
    return {
      id,
      timeline: m.timeline.map(({ ts, type, text, pub }) => ({ ts, type, text, key: pub })),
      pendingTool: pendingOf(m),
      exited: m.exitTs >= s.lastActivityAt,
    };
  }

  /**
   * Derived perf state of one session (read-only copy), or null for an unknown session.
   * ring: valid speed samples, oldest first, last PERF_RING_MAX, entries {ts,tps,basis,ttftMs,prefillTps}.
   * liveTps: the newest ring entry when younger than LIVE_TPS_MS on the injected clock, else null.
   * errors: {count, recent} (recent: last ERRORS_RECENT_MAX failures, oldest first, {ts,kind,status,text}).
   * lastPrompt: prompt tokens (in+cacheRead+cacheWrite) of the newest call that had any, with its model/provider.
   */
  function perfOf(id) {
    const m = meta.get(id);
    if (!m) return null;
    if (!m.perfMemo || m.perfMemo.pv !== m.pv) {
      const recs = [...m.recs.values()].sort((a, b) => a.ts - b.ts);
      const ring = [];
      const errs = [];
      let lastPrompt = null;
      for (const r of recs) {
        const sp = callSpeed(r);
        if (sp) ring.push({ ts: r.ts, tps: sp.tps, basis: sp.basis, ttftMs: sp.ttftMs, prefillTps: sp.prefillTps });
        const er = classifyError(r);
        if (er) errs.push({ ts: r.ts, kind: er.kind, status: er.status, text: r.errorText });
        const prompt = r.tokens.in + r.tokens.cacheRead + r.tokens.cacheWrite;
        if (prompt > 0) lastPrompt = { tokens: prompt, model: r.model, provider: r.provider, ts: r.ts };
      }
      m.perfMemo = { pv: m.pv, ring: ring.slice(-PERF_RING_MAX), errCount: errs.length, recent: errs.slice(-ERRORS_RECENT_MAX), lastPrompt };
    }
    const p = m.perfMemo;
    const last = p.ring[p.ring.length - 1];
    const live = last && now() - last.ts < LIVE_TPS_MS ? { tps: last.tps, basis: last.basis, ttftMs: last.ttftMs, prefillTps: last.prefillTps } : null;
    return {
      ring: p.ring.map((e) => ({ ...e })),
      liveTps: live,
      errors: { count: p.errCount, recent: p.recent.map((e) => ({ ...e })) },
      lastPrompt: p.lastPrompt ? { ...p.lastPrompt } : null,
    };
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

  /** Drop one session (and its usage records) completely, e.g. when a hidden project is learned late. */
  function forget(id) {
    try {
      if (typeof id !== 'string' || !id) return false;
      const s = sessions.get(id);
      if (!s) return false;
      if (s.parentId) {
        const p = sessions.get(s.parentId);
        if (p && Array.isArray(p.children)) p.children = p.children.filter((c) => c !== id);
      }
      for (const cid of Array.isArray(s.children) ? s.children : []) {
        const c = sessions.get(cid);
        if (c && c.parentId === id) c.parentId = null;
      }
      for (const set of parked.values()) set.delete(id);
      parked.delete(id);
      const m = meta.get(id);
      if (m && m.recs) for (const k of m.recs.keys()) usages.delete(k);
      meta.delete(id);
      sessions.delete(id);
      for (const [h, list] of [...spawns]) {
        const next = list.filter((sp) => sp.parentId !== id && sp.child !== id);
        if (next.length) spawns.set(h, next); else spawns.delete(h);
      }
      return true;
    } catch {
      return false;
    }
  }

  return {
    apply,
    tick,
    detail,
    get: (id) => sessions.get(id),
    list: () => [...sessions.values()],
    forget,
    parkedChildren: (parentId) => (parked.get(parentId) ? [...parked.get(parentId)] : []),
    snapshot,
    usageRecords,
    usageOwner,
    usageTs,
    clampTs,
    perfOf,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
