/**
 * core/hotspots.js - aggregates per-file edit activity of one project's sessions into ranked hot files.
 *
 * Invariants:
 *  - Aggregation is keyed by RAW path; shorten() is applied only to the output row.
 *  - filesOf() may return [{path, edits, firstTs, lastTs}] or {files: [...]}; null/throws count as empty.
 *  - Conflicts count rows where either endpoint is one of the given session ids, once per row per path.
 *  - Inputs are never mutated; output is sorted edits desc, lastTs desc, path asc and capped at maxFiles.
 */
const MAX_PATH_LEN = 2000;

const fin = (n) => typeof n === 'number' && Number.isFinite(n);

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildHotspots({ sessions = [], filesOf, conflicts = [], shorten = (p) => p, maxFiles = 120 } = {}) {
  const sessionList = Array.isArray(sessions) ? sessions : [];
  const conflictList = Array.isArray(conflicts) ? conflicts : [];
  const cap = fin(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : 120;

  const ids = new Map(); // unique session id -> harness ('' when absent)
  for (const s of sessionList) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !s.id) continue;
    if (ids.has(s.id)) continue;
    const h = typeof s.harness === 'string' ? s.harness.trim() : '';
    ids.set(s.id, h);
  }

  /** rawPath -> {path, edits, firstTs, lastTs, sids:Set, harnesses:Set} */
  const byPath = new Map();

  function rowFor(rawPath) {
    let row = byPath.get(rawPath);
    if (!row) {
      row = { path: rawPath, edits: 0, firstTs: null, lastTs: null, sids: new Set(), harnesses: new Set() };
      byPath.set(rawPath, row);
    }
    return row;
  }

  const fetchFiles = typeof filesOf === 'function' ? filesOf : null;
  for (const [sid, harness] of ids) {
    let res;
    try {
      res = fetchFiles ? fetchFiles(sid) : null;
    } catch {
      res = null;
    }
    const list = Array.isArray(res) ? res : res && typeof res === 'object' && Array.isArray(res.files) ? res.files : [];
    for (const f of list) {
      if (!f || typeof f !== 'object') continue;
      if (typeof f.path !== 'string' || !f.path) continue;
      const rawPath = f.path.length > MAX_PATH_LEN ? f.path.slice(0, MAX_PATH_LEN) : f.path;
      const row = rowFor(rawPath);
      row.sids.add(sid);
      if (harness) row.harnesses.add(harness);
      if (fin(f.edits) && f.edits > 0) row.edits += f.edits;
      if (fin(f.firstTs) && (row.firstTs === null || f.firstTs < row.firstTs)) row.firstTs = f.firstTs;
      if (fin(f.lastTs) && (row.lastTs === null || f.lastTs > row.lastTs)) row.lastTs = f.lastTs;
    }
  }

  /** rawPath -> conflict row count */
  const conflictCounts = new Map();
  for (const c of conflictList) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.path !== 'string' || !c.path) continue;
    if (!ids.has(c.a) && !ids.has(c.b)) continue;
    const rawPath = c.path.length > MAX_PATH_LEN ? c.path.slice(0, MAX_PATH_LEN) : c.path;
    conflictCounts.set(rawPath, (conflictCounts.get(rawPath) || 0) + 1);
  }

  const totalFiles = byPath.size;
  const rows = [];
  for (const r of byPath.values()) {
    let shown;
    try {
      shown = typeof shorten === 'function' ? shorten(r.path) : r.path;
    } catch {
      shown = r.path;
    }
    if (typeof shown !== 'string' || !shown) shown = r.path;
    const harnesses = [...r.harnesses].sort(cmpStr);
    rows.push({
      rawPath: r.path,
      path: shown,
      edits: r.edits,
      sessions: r.sids.size,
      conflicts: conflictCounts.get(r.path) || 0,
      firstTs: r.firstTs,
      lastTs: r.lastTs,
      harnesses,
    });
  }

  rows.sort((a, b) => {
    if (b.edits !== a.edits) return b.edits - a.edits;
    if (a.lastTs !== b.lastTs) {
      if (a.lastTs === null) return 1;
      if (b.lastTs === null) return -1;
      return b.lastTs - a.lastTs;
    }
    return cmpStr(a.path, b.path) || cmpStr(a.rawPath, b.rawPath);
  });

  const files = rows.slice(0, cap).map(({ rawPath, ...rest }) => rest);
  return { files, totalFiles, truncated: totalFiles > cap };
}
