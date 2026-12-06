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

export function createVaultWatcher({ root, vault, onRev, watch = fsWatch, debounceMs = 500 } = {}) {
  let closed = false;
  let timer = null;
  let handle = null;
  let pending = new Set();
  let rescan = false;

  function fire() {
    timer = null;
    if (closed) return;
    const paths = pending;
    const all = rescan;
    pending = new Set();
    rescan = false;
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
      if (name.split(/[\\/]/).some((seg) => seg.startsWith('.'))) return;
      pending.add(path.join(root, name));
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, debounceMs);
    timer.unref?.();
  }

  try {
    handle = watch(root, { recursive: true, persistent: false }, onEvent);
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
