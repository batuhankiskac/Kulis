/**
 * adapters/agy.js - Antigravity CLI ("agy") adapter, v1: presence + mtime liveness ONLY.
 *
 * Source (stat-only): ~/.gemini/antigravity/conversations/<uuid>.db (sqlite, NOT opened) and
 * ~/.gemini/antigravity/brain/<uuid>/ (directories, only their mtimes / direct children mtimes).
 *
 * Invariants:
 *  - Never opens or reads any file here; never throws. Every ref is kind 'mtime'; the core calls
 *    parse(ref, [], {stat}) and we emit one session event keyed `agy:<uuid>:mtime`.
 *  - detect() reports 'unknown-format' when the directory exists: sessions/liveness are shown but
 *    tokens/cost are unavailable.
 *  - One ref per conversation uuid: the path with the newest mtime among the .db, its -wal and the
 *    brain dir (and brain dir's direct children), so liveness follows whichever is written last.
 * TODO (post v1): parse conversations/*.db read-only through a guarded table allowlist to extract
 *   model, tokens and tool calls. The schema has not been inspected.
 * Side effects: readdir/stat only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cutoffMs, dirExists } from './safe.js';

const ID = 'agy';
const homeOf = (env) => (env && typeof env.home === 'string' ? env.home : null);
const base = (env) => (homeOf(env) ? path.join(homeOf(env), '.gemini', 'antigravity') : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const mtimeOf = (p) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
};

const adapter = {
  id: ID,
  label: 'Antigravity',
  color: '#4285f4',
  apiVersion: 1,

  roots(env) {
    const b = base(env);
    return b ? [path.join(b, 'conversations'), path.join(b, 'brain')] : [];
  },

  detect(env) {
    try {
      const b = base(env);
      if (!b || !dirExists(b)) return { state: 'absent', reason: 'no ~/.gemini/antigravity directory' };
      if (!dirExists(path.join(b, 'conversations')) && !dirExists(path.join(b, 'brain'))) {
        return { state: 'absent', reason: 'no conversations/ or brain/ directory' };
      }
      return { state: 'unknown-format', reason: 'v1 is presence/mtime only: tokens and cost unavailable' };
    } catch (e) {
      return { state: 'absent', reason: String(e && e.message) };
    }
  },

  discover(env, opts = {}) {
    try {
      const b = base(env);
      if (!b) return [];
      const now = typeof env.now === 'number' ? env.now : Date.now();
      const minM = cutoffMs(opts.sinceMs ?? 30 * 86400000, now);
      const maxFiles = opts.maxFiles ?? 20000;
      /** uuid -> {path, m} newest candidate */
      const best = new Map();
      const offer = (uuid, p, m) => {
        if (m === null) return;
        const cur = best.get(uuid);
        if (!cur || m > cur.m) best.set(uuid, { path: p, m });
      };
      const conv = path.join(b, 'conversations');
      if (dirExists(conv)) {
        for (const name of fs.readdirSync(conv)) {
          const m = /^([0-9a-f-]{36})\.db(-wal)?$/i.exec(name);
          if (m) offer(m[1], path.join(conv, name), mtimeOf(path.join(conv, name)));
        }
      }
      const brain = path.join(b, 'brain');
      if (dirExists(brain)) {
        for (const e of fs.readdirSync(brain, { withFileTypes: true })) {
          if (!e.isDirectory() || e.isSymbolicLink() || !UUID.test(e.name)) continue;
          const dir = path.join(brain, e.name);
          offer(e.name, dir, mtimeOf(dir));
          try {
            for (const c of fs.readdirSync(dir).slice(0, 200)) offer(e.name, path.join(dir, c), mtimeOf(path.join(dir, c)));
          } catch {
            /* unreadable brain dir: dir mtime already offered */
          }
        }
      }
      return [...best.entries()]
        .filter(([, v]) => v.m >= minM)
        .sort((a, c) => c[1].m - a[1].m)
        .slice(0, maxFiles)
        .map(([uuid, v]) => ({ adapterId: ID, path: v.path, kind: 'mtime', sessionHint: uuid }));
    } catch {
      return [];
    }
  },

  parse(ref, records, ctx = {}) {
    try {
      const hint = ref.sessionHint || path.basename(ref.path || 'unknown').replace(/\.db(-wal)?$/, '');
      const ts = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
      if (ctx.fileState && typeof ctx.fileState === 'object' && Array.isArray(records) && records.length) {
        ctx.fileState.unknown = (ctx.fileState.unknown || 0) + records.length; // agy never has parsed records
      }
      return [{ key: `${ID}:${hint}:mtime`, harness: ID, sessionId: hint, ts, type: 'session' }];
    } catch {
      return [];
    }
  },
};

export default adapter;
