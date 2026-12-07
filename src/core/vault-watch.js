/**
 * vault-watch.js - debounced live-update hint for the vault.
 *
 * A recursive fs.watch on the vault root marks the changed entries stale and, once per burst of changes,
 * calls onRev({rev}). The payload is exactly {rev}: no file names and no text ever leave this module.
 * Dot paths (.obsidian, .git, ...) are ignored. Watch errors are swallowed; close() is idempotent.
 *
 * Invariants: read-only (fs.watch only); timers are unref'd so they never keep the process alive.
 * Side effects: one fs watch handle and one debounce timer.
 */
import { watch as fsWatch } from 'node:fs';
import path from 'node:path';

const ignoredPath = (p) => String(p).split(/[\\/]/).some((seg) => seg.startsWith('.') || seg === 'node_modules');

export function createVaultWatcher({ root, vault, onRev, watch = fsWatch, debounceMs = 500 } = {}) {
  let closed = false;
  let timer = null;
  let handle = null;
  let pending = new Set();
  let rescan = false;
  let burstAt = 0;
  // A burst (npm install, git checkout, a sync client) can name tens of thousands of paths: past this many the
  // per-path invalidation costs more than a rescan (which re-parses only entries whose mtime+size changed).
  const MAX_PENDING = 256;
  // The debounce restarts on every event; a steady stream still fires at least this often.
  const MAX_WAIT_MS = Math.max(debounceMs * 10, 5000);

  function fire() {
    timer = null;
    if (closed) return;
    const paths = pending;
    const all = rescan;
    pending = new Set();
    rescan = false;
    burstAt = 0;
    let rev;
    try {
      rev = vault.invalidate(all ? 'rescan' : paths);
    } catch {
      return;
    }
    try {
      onRev?.({ rev });
    } catch {
      /* consumer errors must not break the watcher */
    }
  }

  function onEvent(_ev, filename) {
    if (closed) return;
    if (filename == null || filename === '') rescan = true;
    else {
      const name = String(filename);
      if (ignoredPath(name)) return;
      if (!rescan) pending.add(path.join(root, name));
      if (pending.size > MAX_PENDING) { rescan = true; pending = new Set(); }
    }
    const t = Date.now();
    if (!burstAt) burstAt = t;
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, t - burstAt >= MAX_WAIT_MS ? 0 : debounceMs);
    timer.unref?.();
  }

  try {
    // `ignore` keeps dot folders (.git, .obsidian) and node_modules out of the recursive watcher's work.
    handle = watch(root, { recursive: true, persistent: false, ignore: ignoredPath }, onEvent);
  } catch {
    try {
      handle = watch(root, { persistent: false }, onEvent);
    } catch {
      handle = null;
    }
  }
  try {
    handle?.on?.('error', () => {});
  } catch {
    /* ignore */
  }

  return {
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      pending = new Set();
      try {
        handle?.close();
      } catch {
        /* already closed */
      }
      handle = null;
    },
  };
}
