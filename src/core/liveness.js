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

/** Existence probe for a pid. EPERM => exists but owned by someone else => alive. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === 'EPERM';
  }
}
