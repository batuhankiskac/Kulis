/**
 * liveness.js - pure session status inference.
 *
 * MAINTAINER NOTES
 * - computeStatus() is PURE: no clock reads, no I/O. Pass `now` explicitly.
 * - Statuses: running | waiting | idle | finished.
 *   "running"  = recent activity (or the pid registry says busy).
 *   "waiting"  = the agent finished a turn and is waiting for the human
 *                (registry says waiting, or fresh activity ended with a terminal stop reason).
 *   "idle"     = quiet for >= idleMs but not yet considered done.
 *   "finished" = quiet for >= finishMs, or the owning process is dead and the file is quiet.
 * - A live pid (pidAlive === true) can never yield "finished": an open CLI is idle, not done.
 * - `exited` (the harness wrote an exit marker after its last activity) yields "finished" at once.
 * - The 20 s GRACE window before a finish is *reported* lives in store.tick(), not here.
 * - pidAlive(pid) only sends signal 0 (existence probe); EPERM means the process exists.
 * - No side effects, no network, never touches agent directories.
 */
import { readFileSync, readdirSync } from 'node:fs';

// permissionMs: quiet time on an unstarted tool call before it is shown as "needs approval".
// pendingHoldMs: a session with an unresolved tool call and no sign of a dead process is not finished before this much quiet.
// stallMs: quiet time of a session that should be working before it is shown (and notified) as stalled.
export const DEFAULT_CFG = Object.freeze({ idleMs: 90_000, finishMs: 300_000, graceMs: 20_000, permissionMs: 45_000, stallMs: 600_000, spawnWindowMs: 120_000, pendingHoldMs: 1_800_000 });

/** Stop reasons that mean "the model ended its turn and now waits for the human". */
const TERMINAL_STOP = new Set(['end_turn', 'stop', 'stop_sequence']);
export const isTerminalStop = (r) => TERMINAL_STOP.has(r);

function normReg(s) {
  return typeof s === 'string' ? s.toLowerCase() : '';
}

/**
 * @param {{pidAlive?:boolean|null, registryStatus?:string, lastActivityAt:number, lastStopReason?:string, exited?:boolean}} input
 * @param {number} now epoch ms
 * @param {{idleMs?:number, finishMs?:number}} [cfg]
 * @returns {'running'|'waiting'|'idle'|'finished'}
 */
export function computeStatus(input, now, cfg = {}) {
  const idleMs = Number.isFinite(cfg.idleMs) ? cfg.idleMs : DEFAULT_CFG.idleMs;
  const finishMs = Number.isFinite(cfg.finishMs) ? cfg.finishMs : DEFAULT_CFG.finishMs;
  const { pidAlive = null, lastActivityAt, lastStopReason } = input || {};
  const reg = normReg(input && input.registryStatus);
  const last = Number.isFinite(lastActivityAt) ? lastActivityAt : 0;
  const age = Math.max(0, now - last);

  // The harness recorded its own process exit after the last activity: done, whatever the clock says.
  if (input && input.exited === true && pidAlive !== true) return 'finished';

  if (pidAlive === true) {
    if (reg === 'waiting') return 'waiting';
    if (reg === 'busy' || reg === 'running') return 'running';
  }

  let status;
  if (age < idleMs) {
    status = TERMINAL_STOP.has(lastStopReason) ? 'waiting' : 'running';
  } else if (age < finishMs) {
    status = 'idle';
  } else {
    status = 'finished';
  }

  // Dead process + quiet transcript: do not wait for the full finishMs.
  if (pidAlive === false && age >= idleMs) return 'finished';
  // Live process is never "finished".
  if (pidAlive === true && status === 'finished') return 'idle';
  return status;
}

/**
 * Per-session liveness hints from registry entries. One session can have several entries (a resumed session, or a
 * stale file left by a crashed CLI next to the live one): a live pid wins over a dead one, and among equals the newest
 * updatedAt wins, so readdir order never decides whether a session is shown finished.
 */
export function mergeHints(list, alive = pidAlive) {
  const out = new Map();
  const rank = (h) => (h.pidAlive === true ? 2 : h.pidAlive === null ? 1 : 0);
  for (const h of list ?? []) {
    if (!h || !h.sessionId) continue;
    const cand = { pidAlive: alive(h.pid), registryStatus: h.registryStatus, updatedAt: h.updatedAt };
    const prev = out.get(h.sessionId);
    if (!prev || rank(cand) > rank(prev) || (rank(cand) === rank(prev) && (Number(cand.updatedAt) || 0) > (Number(prev.updatedAt) || 0))) {
      out.set(h.sessionId, cand);
    }
  }
  for (const v of out.values()) delete v.updatedAt;
  return out;
}

/** Existence probe for a pid. EPERM => exists but owned by someone else => alive. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let alive;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (e) {
    alive = !!e && e.code === 'EPERM';
  }
  return alive && !isZombie(pid);
}

/** Linux: a zombie (exited, not yet reaped by its parent) still answers kill(0) but is not running. */
function isZombie(pid) {
  if (process.platform !== 'linux') return false;
  try {
    const st = readFileSync(`/proc/${pid}/stat`, 'latin1');
    // Field 3 (state) follows the last ')' of the command name, which may itself hold spaces or ')'.
    if (st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3) !== 'Z') return false;
    // A main thread that exited while others run also shows 'Z': the process is alive while it has other threads.
    return readdirSync(`/proc/${pid}/task`).length <= 1;
  } catch {
    return false;
  }
}
