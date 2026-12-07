/**
 * session-facts.js - pure helpers behind the drawer summary fields of /api/session (files, filesMore, vaultNotes,
 * stuckLast): which files a session and its subagents edited, and which of them are notes in the notes vault.
 *
 * Invariants (for the AI maintainer):
 *  - Pure: no I/O, no clock, never throws on odd input. Callers (app.js) pass raw absolute paths IN and must shorten
 *    every path that leaves through a payload; vaultRel() is the only output that keeps path structure, and it is
 *    vault-relative (never absolute).
 *  - vaultRel() is a string check, not a filesystem guard: the result is only a link target. The vault routes still run
 *    their own safeResolve() on it, and app.js only keeps results that are notes in the current vault index (so
 *    hidden/private and deleted notes never appear).
 *  - descendants() walks children[] breadth-first with a visited set and a hard cap, so cycles or huge trees stay bounded.
 */

const NOTE_EXT = /\.(md|markdown)$/i;

/**
 * Vault-relative '/'-separated path of `abs` when it is a Markdown note inside `root`, else null.
 * Dot segments (.obsidian, .git, .trash), '..' and empty segments are refused like the vault itself refuses them.
 */
export function vaultRel(abs, root) {
  if (typeof abs !== 'string' || typeof root !== 'string' || !abs || !root) return null;
  const a = abs.normalize('NFC').replace(/\\/g, '/');
  const r = root.normalize('NFC').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!r || !a.startsWith(r + '/')) return null;
  const rel = a.slice(r.length + 1);
  if (!NOTE_EXT.test(rel)) return null;
  const segs = rel.split('/');
  if (segs.some((s) => !s || s.startsWith('.'))) return null;
  return rel;
}

/** Ids of all descendants of `id` (not `id` itself), breadth-first, at most `max`. `get(id)` returns {children}. */
export function descendants(id, get, max = 200) {
  const out = [];
  const seen = new Set([id]);
  const queue = [id];
  while (queue.length && out.length < max) {
    const s = get(queue.shift());
    for (const c of Array.isArray(s?.children) ? s.children : []) {
      if (typeof c !== 'string' || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      queue.push(c);
      if (out.length >= max) break;
    }
  }
  return out;
}

/**
 * Merges per-session edit lists ({files:[{path, edits, lastTs}], dropped}) of a session (first) and its subagents.
 * Returns [{path, edits, sub, lastTs}] (sub = edits made by subagents), most edits first, plus the dropped total.
 */
export function mergeFiles(own, subs = []) {
  const m = new Map();
  let dropped = 0;
  const add = (list, isSub) => {
    if (!list) return;
    dropped += Number.isFinite(list.dropped) ? list.dropped : 0;
    for (const f of Array.isArray(list.files) ? list.files : []) {
      if (!f || typeof f.path !== 'string' || !Number.isFinite(f.edits)) continue;
      const e = m.get(f.path) ?? { path: f.path, edits: 0, sub: 0, lastTs: 0 };
      e.edits += f.edits;
      if (isSub) e.sub += f.edits;
      if (Number.isFinite(f.lastTs) && f.lastTs > e.lastTs) e.lastTs = f.lastTs;
      m.set(f.path, e);
    }
  };
  add(own, false);
  for (const s of subs) add(s, true);
  const files = [...m.values()].sort((x, y) => y.edits - x.edits || y.lastTs - x.lastTs || (x.path < y.path ? -1 : 1));
  return { files, dropped };
}
