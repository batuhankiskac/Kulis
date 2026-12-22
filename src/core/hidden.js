/**
 * hidden.js - permanent hidden projects: read-only config, matching filter, and pure archive scrubbers.
 *
 * Invariants:
 *  - Config lives in ~/.config/kulis/hidden.json (manual, read-only like budget.json) or a passed overridePath.
 *    loadHiddenConfig requires a regular non-symlink file <= 64 KB, tolerates a BOM, is silent when missing,
 *    and never throws. Error/warning strings never contain paths or file contents.
 *  - Projects match by trimmed, case-insensitive basename (a project key `<name>#<hex6>` matches its name too).
 *    Paths must be absolute, contain no NUL, are normalized platform-independently (forward slashes, resolved
 *    dots, no trailing slash) and match case-insensitively at a directory boundary only.
 *  - createHiddenFilter never throws; malformed input never unlocks anything (unknown -> not hidden).
 *  - filterArchivedStats/filterSessionArchive are pure: they never mutate input, always return copies, and
 *    fail closed on malformed sections (drop what cannot be trusted). Archives aggregate model cells across
 *    projects: when a hidden project had activity on a day, that day's model cells are dropped as a whole
 *    because they cannot be un-aggregated. Records naming a hidden project are dropped.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import path from 'node:path';

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_PROJECTS = 100;
const MAX_PATHS = 50;
const MAX_PROJECT_CHARS = 120;
const MAX_PATH_CHARS = 300;
const MATCH_CWD_CHARS = 4096;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** JSON-safe bounded deep copy (cycles/depth/functions become null); never throws on plain data. */
function safeClone(v, depth = 0, stack = new WeakSet()) {
  if (v === null) return null;
  const t = typeof v;
  if (t === 'number') return Number.isFinite(v) ? v : null;
  if (t === 'string' || t === 'boolean') return v;
  if (t !== 'object') return null;
  if (depth > 20 || stack.has(v)) return null;
  stack.add(v);
  let out;
  if (Array.isArray(v)) {
    out = [];
    for (let i = 0; i < v.length; i++) out.push(safeClone(v[i], depth + 1, stack));
  } else {
    out = {};
    for (const k of Object.keys(v)) {
      if (k === '__proto__') continue;
      out[k] = safeClone(v[k], depth + 1, stack);
    }
  }
  stack.delete(v);
  return out;
}

/** Match key of a name or path: NFC first (macOS file names can be decomposed while the config is typed composed, so a
 * hidden project was shown), then case-insensitive; dotted capital I and final sigma fold to their plain letters. */
const foldKey = (s) => s.normalize('NFC').replace(/\u0130/g, 'i').toLowerCase().replace(/\u03c2/g, '\u03c3');

const emptyConfig = () => ({ projects: [], paths: [] });

/** Lowercased project basename; strips the archive project-key suffix `<name>#<hex6>`. */
function projectBase(v) {
  if (typeof v !== 'string') return '';
  let s = v.trim();
  if (!s) return '';
  s = s.replace(/\\/g, '/');
  const parts = s.split('/').filter(Boolean);
  if (parts.length) s = parts[parts.length - 1];
  s = s.replace(/#[0-9a-f]{6}$/i, '').trim();
  return foldKey(s);
}

/**
 * Normalize a filesystem path platform-independently. Returns null for relative/empty/NUL input.
 * `maxChars` clips the normalized result (0 = no clip); default is the config path cap.
 */
function normalizeHiddenPath(p, maxChars = MAX_PATH_CHARS) {
  if (typeof p !== 'string') return null;
  let s = p.trim();
  if (!s || s.includes('\0')) return null;
  s = s.replace(/\\/g, '/');
  let drive = null;
  if (/^[A-Za-z]:\//.test(s)) {
    drive = `${s[0].toUpperCase()}:`;
    s = s.slice(2);
    if (!s.startsWith('/')) s = `/${s}`;
  } else if (!s.startsWith('/')) {
    return null;
  }
  let norm;
  try {
    norm = path.posix.normalize(s);
  } catch {
    return null;
  }
  let out = drive ? `${drive}${norm === '/' ? '/' : norm}` : norm;
  if (out !== '/' && !/^[A-Za-z]:\/$/.test(out)) out = out.replace(/\/+$/, '');
  if (!/^(\/|[A-Za-z]:\/)/.test(out)) return null;
  if (maxChars > 0 && out.length > maxChars) out = out.slice(0, maxChars);
  if (out.length > 1 && out.endsWith('/') && !/^[A-Za-z]:\/$/.test(out)) out = out.replace(/\/+$/, '');
  return out || null;
}

const pathCovers = (prefixLower, targetLower) => {
  if (prefixLower === '/') return targetLower.startsWith('/');
  if (/^[a-z]:\/$/.test(prefixLower)) {
    return targetLower === prefixLower.slice(0, 2) || targetLower.startsWith(prefixLower);
  }
  return targetLower === prefixLower || targetLower.startsWith(`${prefixLower}/`);
};

/**
 * Accepts an object `{projects, paths}`, a bare projects array, or a JSON string of either.
 * @returns {{config:{projects:string[], paths:string[]}, warnings:string[]}}
 */
export function normalizeHiddenConfig(raw) {
  const warnings = [];
  const config = emptyConfig();
  let input = raw;
  if (typeof raw === 'string') {
    try {
      input = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch {
      warnings.push('hidden config is not valid JSON; using empty config');
      return { config, warnings };
    }
  }
  let projectsRaw;
  let pathsRaw;
  if (Array.isArray(input)) {
    projectsRaw = input;
  } else if (input === undefined || input === null) {
    return { config, warnings };
  } else if (isObj(input)) {
    projectsRaw = input.projects;
    pathsRaw = input.paths;
  } else {
    warnings.push('hidden config must be an object or array; using empty config');
    return { config, warnings };
  }

  if (projectsRaw !== undefined && projectsRaw !== null) {
    if (!Array.isArray(projectsRaw)) {
      warnings.push('projects must be an array; ignored');
    } else {
      const seen = new Set();
      let capped = false;
      for (let i = 0; i < projectsRaw.length; i++) {
        const item = projectsRaw[i];
        if (typeof item !== 'string') {
          warnings.push(`projects[${i}] is not a string; ignored`);
          continue;
        }
        const display = item.trim().slice(0, MAX_PROJECT_CHARS);
        const base = projectBase(display);
        if (!base) {
          warnings.push(`projects[${i}] is empty; ignored`);
          continue;
        }
        if (config.projects.length >= MAX_PROJECTS) {
          if (!capped) {
            warnings.push(`projects is capped at ${MAX_PROJECTS} entries; extra entries ignored`);
            capped = true;
          }
          continue;
        }
        if (seen.has(base)) continue;
        seen.add(base);
        config.projects.push(display);
      }
    }
  }

  if (pathsRaw !== undefined && pathsRaw !== null) {
    if (!Array.isArray(pathsRaw)) {
      warnings.push('paths must be an array; ignored');
    } else {
      const seen = new Set();
      let capped = false;
      for (let i = 0; i < pathsRaw.length; i++) {
        const item = pathsRaw[i];
        if (typeof item !== 'string') {
          warnings.push(`paths[${i}] is not a string; ignored`);
          continue;
        }
        const norm = normalizeHiddenPath(item);
        if (!norm) {
          warnings.push(`paths[${i}] must be an absolute path; ignored`);
          continue;
        }
        if (config.paths.length >= MAX_PATHS) {
          if (!capped) {
            warnings.push(`paths is capped at ${MAX_PATHS} entries; extra entries ignored`);
            capped = true;
          }
          continue;
        }
        const key = foldKey(norm);
        if (seen.has(key)) continue;
        seen.add(key);
        config.paths.push(norm);
      }
    }
  }

  return { config, warnings };
}

/**
 * Read-only bounded loader for ~/.config/kulis/hidden.json (or overridePath).
 * @param {{overridePath?: string, home?: string}} [o]
 * @returns {{config:{projects:string[], paths:string[]}, warnings:string[], error:string|null}}
 */
export function loadHiddenConfig({ overridePath, home } = {}) {
  const fail = (msg) => ({ config: emptyConfig(), warnings: [msg], error: msg });
  try {
    let file = null;
    if (typeof overridePath === 'string' && overridePath) file = overridePath;
    else if (typeof home === 'string' && home) file = join(home, '.config', 'kulis', 'hidden.json');
    if (!file) return { config: emptyConfig(), warnings: [], error: null };

    let st;
    try {
      st = lstatSync(file);
    } catch (e) {
      if (e && e.code === 'ENOENT') return { config: emptyConfig(), warnings: [], error: null };
      return fail('hidden config could not be read; using empty config');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return fail('hidden config must be a regular file; using empty config');
    }
    if (st.size > MAX_CONFIG_BYTES) {
      return fail(`hidden config exceeds ${MAX_CONFIG_BYTES / 1024} KB; using empty config`);
    }
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return fail('hidden config could not be read; using empty config');
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail('hidden config is not valid JSON; using empty config');
    }
    if (!isObj(parsed) && !Array.isArray(parsed)) {
      return fail('hidden config must be a JSON object or array; using empty config');
    }
    const { config, warnings } = normalizeHiddenConfig(parsed);
    return { config, warnings, error: null };
  } catch {
    return fail('hidden config could not be loaded; using empty config');
  }
}

/**
 * Build a throw-free matching filter from a config (normalized or raw).
 * @returns {{isHiddenProject:(name:unknown)=>boolean, isHiddenCwd:(cwd:unknown)=>boolean, hiddenCount:number}}
 */
export function createHiddenFilter(config) {
  let normalized;
  try {
    normalized = normalizeHiddenConfig(config).config;
  } catch {
    normalized = emptyConfig();
  }
  const projects = new Set();
  for (const p of normalized.projects) {
    const base = projectBase(p);
    if (base) projects.add(base);
  }
  const paths = [];
  for (const p of normalized.paths) {
    const norm = normalizeHiddenPath(p);
    if (norm) paths.push(foldKey(norm));
  }
  // Pathless archives only carry project names/keys; match their final path component
  // fail-closed so a hidden path also scrubs historical rows for a repo with that basename.
  const pathBases = new Set();
  for (const p of normalized.paths) {
    const base = projectBase(p);
    if (base) pathBases.add(base);
  }

  function isHiddenProject(name) {
    try {
      const base = projectBase(name);
      return Boolean(base) && projects.has(base);
    } catch {
      return false;
    }
  }

  function isHiddenCwd(cwd) {
    try {
      const norm = normalizeHiddenPath(cwd, MATCH_CWD_CHARS);
      if (!norm) return false;
      const lower = foldKey(norm);
      for (const prefix of paths) if (pathCovers(prefix, lower)) return true;
      const base = projectBase(norm);
      return Boolean(base) && projects.has(base);
    } catch {
      return false;
    }
  }

  function isHiddenArchiveName(name) {
    try {
      if (isHiddenProject(name)) return true;
      const base = projectBase(name);
      return Boolean(base) && pathBases.has(base);
    } catch {
      return false;
    }
  }

  return { isHiddenProject, isHiddenCwd, isHiddenArchiveName, hiddenCount: normalized.projects.length + normalized.paths.length };
}

/** Wrap an external filter so a throw degrades to "not hidden" for that query. */
function coerceFilter(filter) {
  if (filter && typeof filter.isHiddenProject === 'function') {
    const checkP = (v) => {
      try {
        return Boolean(filter.isHiddenProject(v));
      } catch {
        return false;
      }
    };
    const checkC = typeof filter.isHiddenCwd === 'function'
      ? (v) => {
          try {
            return Boolean(filter.isHiddenCwd(v));
          } catch {
            return false;
          }
        }
      : () => false;
    const checkA = typeof filter.isHiddenArchiveName === 'function'
      ? (v) => {
          try {
            return Boolean(filter.isHiddenArchiveName(v));
          } catch {
            return false;
          }
        }
      : checkP;
    return { isHiddenProject: checkP, isHiddenCwd: checkC, isHiddenArchiveName: checkA };
  }
  const built = createHiddenFilter(filter);
  return {
    isHiddenProject: (v) => {
      try {
        return built.isHiddenProject(v);
      } catch {
        return false;
      }
    },
    isHiddenCwd: (v) => {
      try {
        return built.isHiddenCwd(v);
      } catch {
        return false;
      }
    },
    isHiddenArchiveName: (v) => {
      try {
        return built.isHiddenArchiveName(v);
      } catch {
        return false;
      }
    },
  };
}

/** Recompute day-cell calls/tokens from kept bucket rows (only numeric, non-negative fields). */
function countBuckets(rows) {
  let calls = 0;
  let tokens = 0;
  for (const row of rows) {
    const c = fin(row[10]);
    if (c !== null && c > 0) calls += c;
    for (let i = 4; i <= 7; i++) {
      const v = fin(row[i]);
      if (v !== null && v > 0) tokens += v;
    }
  }
  return { calls, tokens };
}

/**
 * Pure scrub of stats.exportArchive()/loadArchive() input. Drops:
 *  - bucket rows whose project is hidden,
 *  - day/harness cells that become empty (recomputing calls/tokens from kept buckets),
 *  - project cells whose project is hidden,
 *  - archived model cells for any day where a hidden project had activity (they aggregate across projects),
 *  - records whose project names a hidden project.
 * Preserves all other days/records/sections and never mutates the input.
 */
export function filterArchivedStats(stats, filter) {
  try {
    const f = coerceFilter(filter);
    const src = isObj(stats) ? stats : {};
    const cloned = safeClone(src);
    const out = isObj(cloned) ? cloned : {};
    const affectedDays = new Set();

    const daysOut = {};
    if (isObj(src.days)) {
      for (const [day, harnesses] of Object.entries(src.days)) {
        if (!isObj(harnesses)) continue;
        const hsOut = {};
        for (const [harness, cell] of Object.entries(harnesses)) {
          if (!isObj(cell)) continue;
          const cellOut = isObj(safeClone(cell)) ? safeClone(cell) : {};
          const buckets = Array.isArray(cell.buckets) ? cell.buckets : [];
          const bp = Array.isArray(cell.bp) ? cell.bp : null;
          const kept = [];
          const keptBp = [];
          let dropped = false;
          for (let i = 0; i < buckets.length; i++) {
            const row = buckets[i];
            // Bucket rows are 11 fields (12 in a short-lived older format); malformed rows cannot be
            // attributed to a project, so fail closed and drop them.
            if (!Array.isArray(row) || row.length < 11) {
              dropped = true;
              continue;
            }
            if (f.isHiddenArchiveName(row[3])) {
              dropped = true;
              continue;
            }
            kept.push(row.slice());
            if (bp && i < bp.length) keptBp.push(bp[i]);
          }
          if (dropped) affectedDays.add(day);
          cellOut.buckets = kept;
          if (buckets.length > 0) {
            const { calls, tokens } = countBuckets(kept);
            cellOut.calls = calls;
            cellOut.tokens = tokens;
          }
          if (bp) {
            if (kept.length > 0 && keptBp.length === kept.length) cellOut.bp = keptBp;
            else delete cellOut.bp;
          }
          // A cell whose usage buckets were all hidden cannot be kept partially: its day-level session
          // counts aggregate projects too, so fail closed and drop the cell.
          if (dropped && kept.length === 0) continue;
          const roots = fin(cell.roots) ?? 0;
          const agents = fin(cell.agents) ?? 0;
          const calls = fin(cellOut.calls) ?? 0;
          const tokens = fin(cellOut.tokens) ?? 0;
          if (kept.length === 0 && buckets.length === 0 && calls === 0 && tokens === 0 && roots === 0 && agents === 0) continue;
          hsOut[harness] = cellOut;
        }
        if (Object.keys(hsOut).length > 0) daysOut[day] = hsOut;
      }
    }
    out.days = daysOut;

    const projectsOut = {};
    if (isObj(src.projects)) {
      for (const [day, cells] of Object.entries(src.projects)) {
        if (!isObj(cells)) continue;
        const cellsOut = {};
        for (const [key, cell] of Object.entries(cells)) {
          if (!isObj(cell)) continue;
          const fromKey = key.split('|')[1] ?? '';
          const pk = cell.pk ?? fromKey;
          if (f.isHiddenArchiveName(cell.nm) || f.isHiddenArchiveName(pk) || f.isHiddenArchiveName(fromKey)) {
            affectedDays.add(day);
            continue;
          }
          const copy = isObj(safeClone(cell)) ? safeClone(cell) : {};
          cellsOut[key] = copy;
        }
        if (Object.keys(cellsOut).length > 0) projectsOut[day] = cellsOut;
      }
    }
    out.projects = projectsOut;

    const modelsOut = {};
    if (isObj(src.models)) {
      for (const [day, cells] of Object.entries(src.models)) {
        if (affectedDays.has(day) || !isObj(cells)) continue;
        const cellsOut = {};
        for (const [key, cell] of Object.entries(cells)) {
          if (!isObj(cell)) continue;
          const copy = isObj(safeClone(cell)) ? safeClone(cell) : {};
          cellsOut[key] = copy;
        }
        if (Object.keys(cellsOut).length > 0) modelsOut[day] = cellsOut;
      }
    }
    out.models = modelsOut;

    const recsOut = {};
    if (isObj(src.records)) {
      for (const [k, v] of Object.entries(src.records)) {
        if (k === 'streakBest') {
          if (Number.isFinite(v)) recsOut.streakBest = v;
          continue;
        }
        if (!isObj(v)) {
          const copy = safeClone(v);
          if (copy !== null) recsOut[k] = copy;
          continue;
        }
        if (f.isHiddenArchiveName(v.project) || f.isHiddenArchiveName(v.projectKey) || f.isHiddenArchiveName(v.name)) continue;
        const copy = safeClone(v);
        if (isObj(copy)) recsOut[k] = copy;
      }
    }
    out.records = recsOut;

    return out;
  } catch {
    return { days: {}, records: {}, models: {}, projects: {} };
  }
}

/**
 * Pure filter of session-archive records (session-archive.js exportState/loadState shape):
 * removes records whose project matches a hidden project; returns copied records, never mutates input.
 */
export function filterSessionArchive(list, filter) {
  try {
    const f = coerceFilter(filter);
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const rec of list) {
      if (!isObj(rec)) continue;
      if (
        f.isHiddenArchiveName(rec.project) ||
        f.isHiddenArchiveName(rec.projectName) ||
        f.isHiddenArchiveName(rec.projectKey) ||
        f.isHiddenCwd(rec.cwd)
      ) continue;
      const copy = safeClone(rec);
      if (isObj(copy)) out.push(copy);
    }
    return out;
  } catch {
    return [];
  }
}
