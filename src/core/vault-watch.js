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
import { stat as fsStat } from 'node:fs/promises';
import path from 'node:path';

const ignoredPath = (p) => String(p).split(/[\\/]/).some((seg) => seg.startsWith('.') || seg === 'node_modules');

export function createVaultWatcher({ root, vault, onRev, watch = fsWatch, debounceMs = 500, checkMs = 30000, stat = fsStat } = {}) {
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

  let broken = false;
  let ident = null; // dev:ino of the root the handle watches
  function attach() {
    broken = false;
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
      handle?.on?.('error', () => { broken = true; });
    } catch {
      /* ignore */
    }
  }
  attach();

  // A root that is removed and re-created (rm -rf + mkdir, a sync client or checkout swapping the folder, a remount)
  // or a handle that errored leaves the watch dead: every checkMs the root's identity is compared (async stat, at most
  // one in flight) and the watch re-attached with a rescan, so live updates resume without a restart.
  let checking = false;
  // dev:ino alone is not enough: ext4/tmpfs hand the same inode back after rm -rf + mkdir (same class as R16-03), so
  // the birth time joins it, but only a real one: without statx libuv reports ctime as birthtime, and a directory's
  // ctime changes with every entry created in it (that would re-attach and rescan every check).
  // A new directory also has birthtime == ctime until its first entry: the birth part is compared only when both
  // sides have one, so a root that merely gained its first file is not seen as swapped.
  const idOf = (st) => ({ key: `${st.dev}:${st.ino}`, birth: st.birthtimeMs && st.birthtimeMs !== st.ctimeMs ? st.birthtimeMs : null });
  const same = (a, b) => a.key === b.key && (a.birth === null || b.birth === null || a.birth === b.birth);
  stat(root).then((st) => { ident = idOf(st); }, () => {});
  const check = setInterval(async () => {
    if (closed || checking) return;
    checking = true;
    try {
      let now = null;
      try {
        now = idOf(await stat(root));
      } catch {
        now = null;
      }
      if (closed || now === null) return;
      if (handle && !broken && ident && same(now, ident)) { if (now.birth !== null) ident = now; return; }
      const swapped = ident !== null && !same(now, ident);
      ident = now;
      try {
        handle?.close();
      } catch {
        /* already closed */
      }
      handle = null;
      attach();
      // Rescan once a watch is attached again, or once when the root itself was swapped; a watch that cannot attach
      // (inotify limit, EMFILE) must not turn into a full vault refresh for every client every checkMs.
      if (handle || swapped) onEvent('rename', null);
    } finally {
      checking = false;
    }
  }, checkMs);
  check.unref?.();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearInterval(check);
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
