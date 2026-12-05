/**
 * watcher.js - change hints for the registry. Hints only; never the source of truth.
 *
 * MAINTAINER NOTES
 * - fs.watch (recursive where supported) is unreliable (macOS coalescing quirks, missing
 *   roots, Linux limits). It is used ONLY to make updates faster. Correctness comes from the
 *   periodic 'rescan' hint (every `rescanMs`), after which the registry does a stat-only discovery.
 * - Hints are coalesced: events within `coalesceMs` collapse into one onHint(Set<path>).
 *   A watch event without a filename becomes the string 'rescan'.
 * - Missing roots are retried on every rescan tick, so agents installed later get picked up.
 * - stop() closes every fs.watch handle, clears every timer, and drops pending hints. Timers and
 *   handles are unref'd so they never keep the process alive on their own.
 * - Read-only: fs.watch does not modify or lock watched directories.
 * - onHint exceptions are swallowed (a buggy consumer must not kill the watcher).
 */
import { watch, existsSync } from 'node:fs';
import { join } from 'node:path';

export function createWatcher({ roots = [], coalesceMs = 150, rescanMs = 3000, onHint } = {}) {
  let started = false;
  let stopped = false;
  let coalesceTimer = null;
  let rescanTimer = null;
  /** @type {Map<string, import('node:fs').FSWatcher>} */
  const handles = new Map();
  let pending = new Set();
  let pendingRescan = false;

  function emit(arg) {
    if (stopped || !onHint) return;
    try {
      onHint(arg);
    } catch {
      /* consumer errors must not break the watcher */
    }
  }

  function flush() {
    coalesceTimer = null;
    if (stopped) return;
    const paths = pending;
    const wantRescan = pendingRescan;
    pending = new Set();
    pendingRescan = false;
    if (wantRescan) emit('rescan');
    else if (paths.size) emit(paths);
  }

  function schedule() {
    if (coalesceTimer || stopped) return;
    coalesceTimer = setTimeout(flush, coalesceMs);
    coalesceTimer.unref?.();
  }

  function onEvent(root, filename) {
    if (stopped) return;
    if (filename == null) pendingRescan = true;
    else pending.add(join(root, String(filename)));
    schedule();
  }

  function attach(root) {
    if (handles.has(root) || stopped) return;
    if (!existsSync(root)) return;
    let h;
    try {
      h = watch(root, { recursive: true, persistent: false }, (_ev, filename) => onEvent(root, filename));
    } catch {
      try {
        h = watch(root, { persistent: false }, (_ev, filename) => onEvent(root, filename));
      } catch {
        return; // rescan timer covers this root
      }
    }
    h.on('error', () => {
      try {
        h.close();
      } catch {
        /* ignore */
      }
      handles.delete(root);
    });
    handles.set(root, h);
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      for (const r of roots) attach(r);
      rescanTimer = setInterval(() => {
        for (const r of roots) attach(r); // retry roots that did not exist yet
        emit('rescan');
      }, rescanMs);
      rescanTimer.unref?.();
    },
    stop() {
      stopped = true;
      started = false;
      if (coalesceTimer) clearTimeout(coalesceTimer);
      if (rescanTimer) clearInterval(rescanTimer);
      coalesceTimer = null;
      rescanTimer = null;
      for (const h of handles.values()) {
        try {
          h.close();
        } catch {
          /* ignore */
        }
      }
      handles.clear();
      pending = new Set();
      pendingRescan = false;
    },
  };
}
