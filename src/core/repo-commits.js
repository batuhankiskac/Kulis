/**
 * repo-commits.js - pure reflog parser + bounded repo/commit timeline builder.
 *
 * Maintainer notes (invariants):
 *  - Never runs git or any child process: the caller reads the reflog text (project resolver readReflog) and passes
 *    it to parseReflog; this module is pure/in-memory.
 *  - Author identity (name and email) is ignored during parsing and never enters an entry, so no identity string
 *    can reach an API payload. Messages are clipped/scrubbed through safe.js clip(); shas and timestamps are
 *    validated (malformed, absurd or future lines are skipped).
 *  - parseReflog returns newest first, deduped by (sha, ts, message), capped by `limit` (max 1000).
 *  - createRepoCommits reads per root via the injected readReflog(root), caches parsed entries by root+branch for
 *    cacheMs (bounded), and never returns or logs `root` - projects carry only key/name/branch/commits.
 *  - Matching: commit/merge entries (only) match the nearest same-project session whose active interval
 *    [startedAt, lastActivityAt] lies within +/-30 min of the commit ts: smallest distance to the interval wins,
 *    ties go to the latest session start. Other kinds have `matched: null`.
 *  - Never throws on malformed input; all counts/caches are bounded.
 */
import { clip } from '../adapters/safe.js';

const MAX_REFLOG_LIMIT = 1000;
const MAX_LINE_CHARS = 4096; // shas + identity + timestamp + the visible start of the message all fit
const MAX_SCAN_LINES = 5000;
const MAX_MESSAGE = 120;
const MAX_SESSIONS = 10000;
const MATCH_WINDOW_MS = 30 * 60 * 1000;
const MIN_TS_SEC = 315532800; // 1980-01-01: anything earlier cannot be a real git reflog timestamp

// `<old sha> <new sha> <name> <email> <epoch seconds> <+-HHMM>` before the tab. The identity is matched only to
// validate the line shape; it is never captured into a named value.
const HEAD_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) \S.* <[^<>]*> (\d{9,12}) ([+-]\d{4})$/i;
const TZ_RE = /^[+-](?:[01]\d|2[0-3])[0-5]\d$/;

const nowMsOf = (now) => {
  if (typeof now === 'function') {
    try {
      const v = now();
      if (Number.isFinite(v)) return v;
    } catch {
      // fall through to the real clock
    }
  } else if (typeof now === 'number' && Number.isFinite(now)) {
    return now;
  }
  return Date.now();
};

function kindOf(message) {
  if (/^merge\b/i.test(message) || /^commit \(merge\)/i.test(message)) return 'merge';
  if (/^commit\b/i.test(message)) return 'commit';
  if (/^checkout\b/i.test(message)) return 'checkout';
  if (/^reset\b/i.test(message)) return 'reset';
  return 'other';
}

/** Parse one reflog line (no trailing newline); returns null for malformed/absurd/future lines. */
function parseLine(line, nowMs) {
  if (!line) return null;
  const tab = line.indexOf('\t');
  if (tab <= 0) return null; // reflog format always has `<identity> <ts> <tz>\t<message>`
  const head = line.slice(0, tab).trimEnd();
  const m = HEAD_RE.exec(head);
  if (!m) return null;
  if (!TZ_RE.test(m[3])) return null;
  const sec = Number(m[2]);
  if (!Number.isSafeInteger(sec) || sec < MIN_TS_SEC) return null;
  const ts = sec * 1000;
  if (!Number.isFinite(ts) || ts > nowMs) return null; // future timestamps are corrupt, not activity
  const sha = m[1].toLowerCase();
  const rawMessage = line.slice(tab + 1);
  const message = clip(rawMessage, MAX_MESSAGE);
  return { sha, short: sha.slice(0, 7), ts, message, kind: kindOf(message) };
}

function resolveLimit(limit) {
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : 200;
  return Math.min(MAX_REFLOG_LIMIT, Math.max(0, n));
}

/**
 * Parse `git reflog` text (`<old> <new> <name> <email> <ts> <tz>\t<message>` per line) into entries:
 * `{ sha, short, ts, message, kind }`, newest first. Identity is dropped; message clipped to 120 chars;
 * malformed/future/absurd lines are skipped; duplicate (sha, ts, message) entries collapse.
 *
 * @param {string} text
 * @param {{limit?: number, now?: number|(() => number)}} [o]
 */
export function parseReflog(text, { limit = 200, now } = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const cap = resolveLimit(limit);
  if (cap === 0) return [];
  const nowMs = nowMsOf(now);
  const entries = [];
  const seen = new Set();
  let pos = text.length;
  if (text.charCodeAt(pos - 1) === 10) pos--; // trailing newline
  let scanned = 0;
  while (pos > 0 && scanned < MAX_SCAN_LINES) {
    const nl = text.lastIndexOf('\n', pos - 1);
    const start = nl + 1;
    let end = pos;
    if (end > start && text.charCodeAt(end - 1) === 13) end--; // CRLF
    const line = end - start > MAX_LINE_CHARS ? text.slice(start, start + MAX_LINE_CHARS) : text.slice(start, end);
    scanned++;
    const e = parseLine(line, nowMs);
    if (e) {
      const key = `${e.sha}\u0000${e.ts}\u0000${e.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({ e, order: scanned });
      }
    }
    if (nl < 0) break;
    pos = nl;
  }
  // Newest by timestamp; for equal timestamps the later reflog line (smaller scan order) is newer.
  entries.sort((a, b) => b.e.ts - a.e.ts || a.order - b.order);
  return entries.slice(0, cap).map(({ e }) => e);
}

function clampInt(v, def, min, max) {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : def;
  return Math.min(max, Math.max(min, n));
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Optional ref hint derived from a reflog message (never from free-form commit subjects). */
function refFromMessage(kind, message) {
  let m = null;
  if (kind === 'checkout') m = /^checkout: moving from .+? to (.+)$/i.exec(message);
  else if (kind === 'reset') m = /^reset: moving to (.+)$/i.exec(message);
  else if (kind === 'merge') m = /^merge ([^:]+):/i.exec(message);
  if (!m) return null;
  const ref = clip(m[1], 120);
  return ref || null;
}

function distanceTo(s, ts) {
  if (ts < s.lo) return s.lo - ts;
  if (ts > s.hi) return ts - s.hi;
  return 0;
}

/** Nearest same-project session to a commit timestamp: distance asc, latest start, latest activity, then id. */
function matchSession(list, ts) {
  let best = null;
  let bestD = Infinity;
  for (const s of list) {
    const d = distanceTo(s, ts);
    if (d > MATCH_WINDOW_MS) continue;
    if (
      !best ||
      d < bestD ||
      (d === bestD &&
        (s.start > best.start ||
          (s.start === best.start && (s.last > best.last || (s.last === best.last && s.id < best.id)))))
    ) {
      best = s;
      bestD = d;
    }
  }
  return best ? { id: best.id, harness: best.harness, distanceMs: bestD } : null;
}

/**
 * @param {object} [o]
 * @param {() => number} [o.now] injectable clock (ms)
 * @param {number} [o.maxProjects] output/cache project bound (default 20)
 * @param {number} [o.maxPerProject] newest commits kept per project (default 50)
 * @param {number} [o.cacheMs] reflog parse cache TTL (default 15000)
 */
export function createRepoCommits(options = {}) {
  const { now = Date.now, maxProjects = 20, maxPerProject = 50, cacheMs = 15000 } =
    options && typeof options === 'object' ? options : {};
  const maxP = clampInt(maxProjects, 20, 0, 100);
  const maxPer = clampInt(maxPerProject, 50, 0, 200);
  const ttl = clampInt(cacheMs, 15000, 0, 10 * 60000);
  const maxCache = Math.max(8, Math.min(200, maxP * 4));
  const cache = new Map(); // root + '\0' + branch -> { at, entries }

  const resolveAt = (at) => {
    if (typeof at === 'number' && Number.isFinite(at)) return at;
    try {
      const v = now();
      if (Number.isFinite(v)) return v;
    } catch {
      // fall through
    }
    return Date.now();
  };

  function readEntries(root, branch, readReflog, at) {
    if (maxPer <= 0) return [];
    const cacheKey = `${root}\u0000${branch ?? ''}`;
    const hit = cache.get(cacheKey);
    if (hit && ttl > 0) {
      const age = at - hit.at;
      if (age >= 0 && age <= ttl) {
        cache.delete(cacheKey);
        cache.set(cacheKey, hit); // refresh LRU recency
        return hit.entries;
      }
      if (age < 0 || age > ttl) cache.delete(cacheKey);
    }
    let text = null;
    try {
      if (typeof readReflog === 'function') {
        const t = readReflog(root);
        if (typeof t === 'string') text = t;
      }
    } catch {
      text = null;
    }
    const entries = text === null ? [] : parseReflog(text, { limit: maxPer, now: at });
    if (ttl > 0) {
      cache.delete(cacheKey);
      cache.set(cacheKey, { at, entries });
      if (cache.size > maxCache) cache.delete(cache.keys().next().value);
    }
    return entries;
  }

  /**
   * Build the timeline snapshot. `projects[].root` is used only for readReflog/cache and never appears in output.
   *
   * @param {object} [o]
   * @param {number} [o.at]
   * @param {Array<{key:string,name:string,root:string,branch?:string|null}>} [o.projects]
   * @param {Array<{id:string,harness?:string,projectKey:string,startedAt:number,lastActivityAt:number,status?:string}>} [o.sessions]
   * @param {(root:string)=>string|null} [o.readReflog]
   */
  function snapshot(options) {
    const o = options && typeof options === 'object' ? options : {};
    const { at, projects, sessions, readReflog } = o;
    const tsNow = resolveAt(at);
    const empty = { generatedAt: tsNow, total: 0, projects: [] };
    try {
      if (maxP === 0 || maxPer === 0) return empty;

      const projectList = Array.isArray(projects) ? projects : [];
      // Newest session activity first, so a bounded candidate set never drops a recently active project by input order.
      const lastTsOf = (p) => (p && typeof p.lastTs === 'number' && Number.isFinite(p.lastTs) ? p.lastTs : -Infinity);
      const orderedProjects = projectList.slice().sort((a, b) => lastTsOf(b) - lastTsOf(a));
      const processCap = Math.max(maxP, Math.min(100, maxP * 4));
      const selected = [];
      const seenProjects = new Set();
      for (const p of orderedProjects) {
        if (selected.length >= processCap) break;
        if (!p || typeof p !== 'object') continue;
        const key = typeof p.key === 'string' && p.key ? p.key : '';
        const root = typeof p.root === 'string' && p.root && !p.root.includes('\0') ? p.root : '';
        if (!key || !root || seenProjects.has(key)) continue;
        seenProjects.add(key);
        selected.push({ key, root, name: typeof p.name === 'string' ? p.name : '', branch: typeof p.branch === 'string' ? p.branch : '' });
      }
      if (selected.length === 0) return empty;

      // Index same-project session intervals once (bounded scan).
      const byProject = new Map();
      const sessionList = Array.isArray(sessions) ? sessions : [];
      const scanCap = Math.min(sessionList.length, MAX_SESSIONS);
      for (let i = 0; i < scanCap; i++) {
        const s = sessionList[i];
        if (!s || typeof s !== 'object') continue;
        const projectKey = typeof s.projectKey === 'string' ? s.projectKey : '';
        if (!projectKey) continue;
        const id = typeof s.id === 'string' && s.id ? clip(s.id, 200) : typeof s.id === 'number' ? String(s.id) : '';
        if (!id) continue;
        const s0 = numOrNull(s.startedAt);
        const l0 = numOrNull(s.lastActivityAt);
        if (s0 === null && l0 === null) continue;
        const start = s0 ?? l0;
        const last = l0 ?? s0;
        const harness = typeof s.harness === 'string' && s.harness ? clip(s.harness, 60) : null;
        const entry = { id, harness, start, last, lo: Math.min(start, last), hi: Math.max(start, last) };
        let arr = byProject.get(projectKey);
        if (!arr) {
          arr = [];
          byProject.set(projectKey, arr);
        }
        arr.push(entry);
      }

      const outProjects = [];
      for (const p of selected) {
        let entries;
        try {
          entries = readEntries(p.root, p.branch, readReflog, tsNow);
        } catch {
          entries = [];
        }
        if (!Array.isArray(entries) || entries.length === 0) continue;
        const sess = byProject.get(p.key) || [];
        const branch = p.branch.trim() ? clip(p.branch.trim(), 120) : null;
        const commits = [];
        for (const e of entries) {
          if (commits.length >= maxPer) break;
          const matched = e.kind === 'commit' || e.kind === 'merge' ? matchSession(sess, e.ts) : null;
          const commit = { sha: e.sha, short: e.short, ts: e.ts, message: e.message, kind: e.kind };
          const ref = refFromMessage(e.kind, e.message);
          if (ref) commit.ref = ref;
          commit.matched = matched;
          commits.push(commit);
        }
        if (commits.length === 0) continue;
        outProjects.push({
          key: clip(p.key, 200),
          name: clip(p.name || p.key.split('#')[0] || '', 120),
          branch,
          commits,
        });
      }
      outProjects.sort(
        (a, b) => (b.commits[0]?.ts ?? 0) - (a.commits[0]?.ts ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
      const finalProjects = outProjects.slice(0, maxP);
      const total = finalProjects.reduce((n, p) => n + p.commits.length, 0);
      return { generatedAt: tsNow, total, projects: finalProjects };
    } catch {
      return empty;
    }
  }

  return { snapshot };
}
