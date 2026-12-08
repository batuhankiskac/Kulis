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
import { watch, statSync } from 'node:fs';
import { join } from 'node:path';

export function createWatcher({ roots = [], coalesceMs = 150, rescanMs = 3000, onHint } = {}) {
  let started = false;
  let stopped = false;
  let coalesceTimer = null;
  let rescanTimer = null;
  /** @type {Map<string, import('node:fs').FSWatcher>} */
  const handles = new Map();
  const inodes = new Map();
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

  function onEvent(root, filename, ev) {
    if (stopped) return;
    // The root itself went away: its handle is dead (a recreated directory often gets the same inode back, so the
    // rescan tick's identity check alone cannot tell). Drop it; the next tick watches the new directory.
    if (ev === 'rename' && inoOf(root) === null) {
      drop(root);
      pendingRescan = true;
      schedule();
      return;
    }
    if (filename == null) pendingRescan = true;
    else pending.add(join(root, String(filename)));
    schedule();
  }

  const inoOf = (root) => {
    try {
      const st = statSync(root);
      return `${st.dev}:${st.ino}:${st.birthtimeMs}`; // an inode number alone is reused at once on ext4/tmpfs
    } catch {
      return null;
    }
  };
  function drop(root) {
    const h = handles.get(root);
    handles.delete(root);
    inodes.delete(root);
    try {
      h?.close();
    } catch {
      /* ignore */
    }
  }
  function attach(root) {
    // A watched root that was deleted (or deleted and recreated) leaves a dead handle: drop it and watch afresh.
    if (handles.has(root) && inoOf(root) !== inodes.get(root)) drop(root);
    if (handles.has(root) || stopped) return;
    const ino = inoOf(root);
    if (ino === null) return;
    let h;
    try {
      h = watch(root, { recursive: true, persistent: false }, (ev, filename) => onEvent(root, filename, ev));
    } catch {
      try {
        h = watch(root, { persistent: false }, (ev, filename) => onEvent(root, filename, ev));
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
      if (handles.get(root) === h) { handles.delete(root); inodes.delete(root); }
    });
    handles.set(root, h);
    inodes.set(root, ino);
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
      inodes.clear();
      pending = new Set();
      pendingRescan = false;
    },
  };
}
