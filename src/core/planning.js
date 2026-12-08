/**
 * planning.js - pure limit-aware planning math and the limit alert tracker.
 *
 * Maintainer notes (invariants):
 *  - planWindow() and medianSessionUsd() are pure: no clock reads, no I/O. Unknown stays null, never 0:
 *    a missing usdPerPct (uncalibrated) gives remainingUsd null, a missing/zero median gives typicalSessions
 *    null. Costs that are null or non-finite never enter a median (unpriced usage is not $0).
 *  - Pace is linear over samples of ONE window instance (the caller filters samples by resetsAt); fewer than
 *    2 samples or a pace below PACE_FLOOR_PCT_PER_H gives projectedFullAt null.
 *  - createLimitAlerts() is the only stateful part. An "instance" is provider + window + resetsAt (reset
 *    time rounded to the second). 80 and 95 fire once per instance; when a window's instance changes and the
 *    previous instance peaked at >= 80, ONE reset notice fires. A level that was already crossed when the
 *    tracker first sees the window fires only the highest level (lower ones are marked fired).
 *  - A fired level is recorded even if the injected alert() returned null (e.g. the notifier is not ready
 *    during the initial scan): startup never replays old alerts. exportState() is JSON-safe, numbers and ids
 *    only, pruned to the last MAX_INSTANCES instances, and restoring it never re-fires anything.
 *  - Estimated windows alert only when calibrated (they carry a projection, a usd budget or calibrated:true),
 *    and their text says "estimated". Windows without a reset time are skipped (no instance to key on).
 * Side effects: none besides calling the injected alert().
 */

export const ALERT_LEVELS = [80, 95];
const MAX_INSTANCES = 50;
const HOUR = 3_600_000;
/** resets_at of one window instance never differs by more than this between readings. */
const INSTANCE_TOL_MS = 120_000;
/** A reset notice older than this (after a restart) is dropped, as insights drop alerts past 15 min (R12-01). */
const STALE_RESET_MS = 15 * 60_000;
/** Below this pace (percentage points per hour) a "time to 100%" is meaningless noise. */
const PACE_FLOOR_PCT_PER_H = 0.05;
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Median of the finite, non-negative costs; null for none. Null/NaN entries are ignored, never counted as 0. */
export function medianSessionUsd(costs) {
  if (!Array.isArray(costs)) return null;
  const xs = costs.filter((c) => typeof c === 'number' && Number.isFinite(c) && c >= 0).sort((a, b) => a - b);
  if (!xs.length) return null;
  const m = xs.length >> 1;
  return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2;
}

/**
 * @param {{usedPct:number|null, resetsAt:number|null}} window
 * @param {{samples?:{ts:number, usedPct:number}[], usdPerPct?:number|null, medianSessionUsd?:number|null, now:number}} o
 *   samples: readings/estimates of this window instance only.
 */
export function planWindow(window, { samples = [], usdPerPct = null, medianSessionUsd: median = null, now } = {}) {
  const used = fin(window?.usedPct);
  const resetsAt = fin(window?.resetsAt);
  const remainingPct = used === null ? null : r1(Math.max(0, 100 - used));
  const pts = (Array.isArray(samples) ? samples : [])
    .filter((s) => s && fin(s.ts) !== null && fin(s.usedPct) !== null)
    // only samples of the CURRENT window instance; a sample without resetsAt is trusted (caller pre-filtered)
    .filter((s) => resetsAt === null || fin(s.resetsAt) === null || Math.abs(s.resetsAt - resetsAt) < INSTANCE_TOL_MS)
    .sort((a, b) => a.ts - b.ts);
  let projectedFullAt = null;
  // fullAt: where any positive pace lands; shown as projectedFullAt only above the noise floor, but a slow pace
  // that still fills before the reset must not read "Will not fill before it resets".
  let fullAt = null;
  const enough = pts.length >= 2 && pts[pts.length - 1].ts > pts[0].ts;
  if (used !== null && fin(now) !== null) {
    if (used >= 100) projectedFullAt = fullAt = now;
    else if (enough) {
      const a = pts[0];
      const b = pts[pts.length - 1];
      const pacePerH = ((b.usedPct - a.usedPct) / (b.ts - a.ts)) * HOUR;
      if (pacePerH > 0) fullAt = Math.round(now + ((100 - used) / pacePerH) * HOUR);
      if (pacePerH >= PACE_FLOOR_PCT_PER_H) projectedFullAt = fullAt;
    }
  }
  let exhaustsBeforeReset = null;
  // A reset already in the past: this reading is stale, so no claim about the reset either way.
  if (resetsAt !== null && used !== null && !(fin(now) !== null && resetsAt <= now)) {
    if (fullAt !== null) exhaustsBeforeReset = fullAt < resetsAt;
    else exhaustsBeforeReset = enough ? false : null;
  }
  const rate = fin(usdPerPct);
  const remainingUsd = remainingPct !== null && rate !== null && rate > 0 ? r2(remainingPct * rate) : null;
  const med = fin(median);
  // + 1e-9: decimal dollars divide to just under a whole number (0.3 / 0.1 = 2.9999999999999996).
  const typicalSessions = remainingUsd !== null && med !== null && med > 0 ? Math.floor(remainingUsd / med + 1e-9) : null;
  return { remainingPct, projectedFullAt, resetsAt, exhaustsBeforeReset, remainingUsd, typicalSessions };
}

const secs = (ms) => Math.round(ms / 1000) * 1000;

/**
 * @param {{alert?:(key:string,title:string,body:string)=>any, now?:()=>number, state?:object|null}} o
 */
export function createLimitAlerts({ alert = () => null, now = Date.now, state = null } = {}) {
  /** @type {Map<string, {k:string, pw:string, label:string, resetsAt:number, max:number, fired:number[], resetNotified:boolean, seen:number}>} insertion order = recency */
  const instances = new Map();
  /** provider|window -> instance key currently running */
  const current = new Map();

  try {
    for (const x of Array.isArray(state?.instances) ? state.instances : []) {
      if (!x || typeof x.k !== 'string' || typeof x.pw !== 'string' || fin(x.resetsAt) === null) continue;
      instances.set(x.k, {
        k: x.k,
        pw: x.pw,
        label: typeof x.label === 'string' ? x.label.slice(0, 80) : x.pw,
        resetsAt: x.resetsAt,
        max: fin(x.max) ?? 0,
        fired: Array.isArray(x.fired) ? x.fired.filter((l) => ALERT_LEVELS.includes(l)) : [],
        resetNotified: !!x.resetNotified,
        seen: fin(x.seen) ?? 0,
      });
    }
    if (state?.current && typeof state.current === 'object') {
      for (const [pw, k] of Object.entries(state.current)) if (typeof k === 'string' && instances.has(k)) current.set(pw, k);
    }
  } catch { /* a bad state is ignored */ }

  const fire = (key, title, body) => {
    try { alert(key, title, body); } catch { /* alerting is best-effort */ }
  };
  // limits.compute() emits usedPct null while uncalibrated, so a finite usedPct is already calibrated.
  const calibrated = (w) => fin(w.usedPct) !== null || w.calibrated === true || !!w.projection || fin(w.planning?.remainingUsd) !== null;

  function prune() {
    while (instances.size > MAX_INSTANCES) {
      const k = instances.keys().next().value;
      const inst = instances.get(k);
      instances.delete(k);
      if (current.get(inst.pw) === k) current.delete(inst.pw);
    }
  }

  function observe(payload) {
    const t = now();
    for (const p of Array.isArray(payload?.providers) ? payload.providers : []) {
      for (const w of Array.isArray(p?.windows) ? p.windows : []) {
        try {
          const used = fin(w?.usedPct);
          const reset = fin(w?.resetsAt);
          if (used === null || reset === null || typeof p.id !== 'string' || typeof w.id !== 'string') continue;
          const estimated = w.estimated === true || w.source === 'estimated';
          if (estimated && !calibrated(w)) continue;
          const pw = `${p.id}|${w.id}`;
          // Same instance when the current one's reset is within INSTANCE_TOL_MS (live resets_at jitters between polls).
          const cur = instances.get(current.get(pw));
          const k = cur && Math.abs(cur.resetsAt - reset) < INSTANCE_TOL_MS ? cur.k : `${pw}|${secs(reset)}`;
          const label = `${p.label ?? p.id} ${w.label ?? w.id}`;
          const prevKey = current.get(pw);
          if (prevKey && prevKey !== k) {
            const prev = instances.get(prevKey);
            if (prev && prev.max >= ALERT_LEVELS[0] && !prev.resetNotified) {
              prev.resetNotified = true;
              // A reset long past (the app was off: a restored instance) is not news: mark it, do not alert (R93-02).
              if (t - prev.resetsAt <= STALE_RESET_MS) fire(`limit-reset:${prevKey}`, `${prev.label} limit reset`, `The ${prev.label} window reset after reaching ${Math.round(prev.max)}%. Full capacity is available again.`);
            }
          }
          let inst = instances.get(k);
          if (!inst) {
            inst = { k, pw, label, resetsAt: secs(reset), max: 0, fired: [], resetNotified: false, seen: t };
            instances.set(k, inst);
          } else {
            instances.delete(k); // refresh recency
            instances.set(k, inst);
          }
          current.set(pw, k);
          inst.label = label;
          if (used > inst.max) inst.max = used;
          const crossed = ALERT_LEVELS.filter((l) => used >= l && !inst.fired.includes(l));
          if (crossed.length) {
            const top = crossed[crossed.length - 1];
            // Build the text before recording the levels: an odd resetsAt (out of Date range) must not mark them
            // fired without an alert.
            const resetText = fin(w.resetsAt) !== null && Number.isFinite(new Date(reset).getTime()) ? `; resets ${new Date(reset).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
            const body = `${label} is ${estimated ? 'about ' : ''}${Math.round(used)}% used${estimated ? ' (estimated)' : ''}${resetText}.`;
            inst.fired.push(...crossed);
            fire(`limit:${k}:${top}`, `${label} at ${top}%${estimated ? ' (estimated)' : ''}`, body);
          }
        } catch { /* one odd window must not stop the others */ }
      }
    }
    prune();
  }

  function exportState() {
    prune();
    return {
      instances: [...instances.values()].map((i) => ({ k: i.k, pw: i.pw, label: i.label, resetsAt: i.resetsAt, max: i.max, fired: [...i.fired], resetNotified: i.resetNotified, seen: i.seen })),
      current: Object.fromEntries(current),
    };
  }

  return { observe, exportState };
}
