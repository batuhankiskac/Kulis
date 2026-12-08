/**
 * setup-status.js - read-only report on the optional agent workflow around Kulis (the Health view's Setup section).
 * Invariants:
 *  - Reads files only: no process is ever started (no subprocess module imported), nothing is written, nothing is executed.
 *    Helper CLIs are looked up by stat + the executable bit on each PATH entry, never by running them.
 *  - Reads exactly one JSON file of its own accord, <home>/.claude/plugins/installed_plugins.json (regular file, size
 *    capped) and lstat/realpath on <home>/.claude/workflows/team.js (target never read).
 *  - Output carries only fixed labels, versions and fixed hint sentences: never an install path or a PATH entry.
 *  - Hints name the installer scripts without their directory and always say to run them in a terminal; the
 *    dashboard itself never runs them.
 *  - Never throws: every failure becomes a "missing" row.
 * Side effects: lstat/stat/realpath/access/read calls only.
 */
import nodeFs from 'node:fs';
import path from 'node:path';

// The plugin is named my-skills; the marketplace part of the key (my-skills@<marketplace>) is not pinned.
const PLUGIN_PREFIX = 'my-skills@';
const MAX_JSON = 256 * 1024;
const HELPERS = [['agy', 'agy (Antigravity CLI)'], ['omp', 'omp (oh-my-pi CLI)'], ['ffmpeg', 'ffmpeg']];
const MIN_NODE = 24;

const defaultFs = {
  readFileSync: nodeFs.readFileSync, lstatSync: nodeFs.lstatSync, realpathSync: nodeFs.realpathSync,
  statSync: nodeFs.statSync, accessSync: nodeFs.accessSync, constants: nodeFs.constants,
};

const row = (id, label, state, detail, hint = '') => ({ id, label, state, detail, hint });

/** Numeric dotted-version compare; non-numeric parts count as 0. */
function cmpVersion(a, b) {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0), pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

/** Newest version string for the skills plugin from installed_plugins.json (v2 array shape, v1 object/array shapes). */
function pluginVersion(json) {
  if (!json || typeof json !== 'object') return null;
  const pick = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).filter((k) => k.startsWith(PLUGIN_PREFIX)).map((k) => o[k]) : []);
  const found = [...pick(json.plugins), ...pick(json)]; // v2 nests under "plugins"; a v1 file may keep the keys at the top
  if (!found.length) return null;
  const list = found.flatMap((e) => (Array.isArray(e) ? e : [e]));
  let best = null, seen = false;
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    seen = true;
    const v = typeof e.version === 'string' ? e.version.replace(/[^0-9A-Za-z.+-]/g, '').slice(0, 32) : '';
    if (v && (best === null || cmpVersion(v, best) > 0)) best = v;
  }
  return seen ? (best ?? 'unknown') : null;
}

function skillsRow(home, fs) {
  const hint = 'Run install.sh in a terminal to install the skills plugin.';
  const label = 'Skills plugin';
  try {
    const file = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
    let st = null;
    try { st = fs.statSync(file); } catch { /* the read below decides */ }
    if (st && (!st.isFile() || st.size > MAX_JSON)) return row('skills', label, 'missing', 'plugin list unreadable', hint);
    const text = String(fs.readFileSync(file, 'utf8'));
    if (text.length > MAX_JSON) return row('skills', label, 'missing', 'plugin list unreadable', hint);
    const v = pluginVersion(JSON.parse(text));
    if (v === null) return row('skills', label, 'missing', 'not installed', hint);
    return row('skills', label, 'ok', v === 'unknown' ? 'installed' : `installed, version ${v}`);
  } catch (e) {
    // Only a missing file means "not installed": a corrupt or unreadable list must not send the user to reinstall.
    return row('skills', label, 'missing', e && e.code === 'ENOENT' ? 'not installed' : 'plugin list unreadable', hint);
  }
}

function teamRow(home, fs) {
  const label = 'Team workflow';
  const hint = 'Run install.sh in a terminal to link the team workflow (doctor.sh shows what is wrong).';
  const link = path.join(home, '.claude', 'workflows', 'team.js');
  let lst;
  try { lst = fs.lstatSync(link); } catch { return row('team', label, 'missing', 'not linked', hint); }
  try {
    fs.realpathSync(link);
    return row('team', label, 'ok', lst.isSymbolicLink() ? 'linked' : 'present');
  } catch {
    return row('team', label, 'missing', 'broken link', hint);
  }
}

function onPath(name, pathEnv, fs, platform = process.platform, pathExt = '') {
  // Windows has no executable bit: a helper is NAME plus one of PATHEXT's extensions (ffmpeg.exe, omp.cmd) (R38-02).
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const names = win
    ? [name, ...String(pathExt || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => name + e)]
    : [name];
  for (const raw of String(pathEnv ?? '').split(win ? ';' : ':')) {
    // Windows accepts a quoted entry ("C:\\Program Files\\ffmpeg\\bin"); cmd.exe and CreateProcess strip the quotes.
    const dir = win && /^".*"$/.test(raw) ? raw.slice(1, -1) : raw;
    if (!dir || !p.isAbsolute(dir)) continue;
    for (const n of names) {
      try {
        const f = p.join(dir, n);
        if (!fs.statSync(f).isFile()) continue;
        if (!win) fs.accessSync(f, fs.constants.X_OK);
        return true;
      } catch { /* next entry */ }
    }
  }
  return false;
}

function nodeRow(nodeVersion) {
  const m = String(nodeVersion ?? '').match(/^v?(\d+)/);
  const major = m ? Number(m[1]) : 0;
  const shown = String(nodeVersion ?? '').replace(/^v/, '').slice(0, 24);
  if (major >= MIN_NODE) return row('node', 'Node.js', 'ok', `${shown} (needs >= ${MIN_NODE})`);
  return row('node', 'Node.js', 'missing', `${shown || 'unknown'}, needs >= ${MIN_NODE}`, `Kulis needs Node ${MIN_NODE} or newer; run doctor.sh in a terminal to check.`);
}

/**
 * @param {{home:string, pathEnv?:string, pathExt?:string, platform?:string, nodeVersion?:string, vaultStatus?:{connected?:boolean}|null, fs?:object}} o
 * @returns {Promise<{rows:{id:string,label:string,state:'ok'|'missing'|'optional-missing',detail:string,hint:string}[]}>}
 */
export async function readSetup({ home, pathEnv = '', pathExt = '', platform = process.platform, nodeVersion = process.versions.node, vaultStatus = null, fs = defaultFs } = {}) {
  const f = { ...defaultFs, ...fs };
  const rows = [skillsRow(home, f), teamRow(home, f)];
  for (const [id, label] of HELPERS) {
    rows.push(onPath(id, pathEnv, f, platform, pathExt)
      ? row(id, label, 'ok', 'found on PATH')
      : row(id, label, 'optional-missing', 'not found on PATH', `Optional helper. Run doctor.sh in a terminal to see how to install ${id}.`));
  }
  rows.push(nodeRow(nodeVersion));
  rows.push(vaultStatus?.connected
    ? row('vault', 'Notes vault', 'ok', 'connected')
    : row('vault', 'Notes vault', 'optional-missing', 'not connected', 'Optional. Start Kulis with --vault <folder> (or set "path" in vault.json); run install.sh in a terminal to set up a notes system.'));
  return { rows };
}

/** Fixed synthetic rows for demo mode: reads nothing. */
export function demoSetup() {
  return {
    rows: [
      row('skills', 'Skills plugin', 'ok', 'installed, version 1.0.0'),
      row('team', 'Team workflow', 'ok', 'linked'),
      row('agy', 'agy (Antigravity CLI)', 'ok', 'found on PATH'),
      row('omp', 'omp (oh-my-pi CLI)', 'optional-missing', 'not found on PATH', 'Optional helper. Run doctor.sh in a terminal to see how to install omp.'),
      row('ffmpeg', 'ffmpeg', 'ok', 'found on PATH'),
      row('node', 'Node.js', 'ok', '24.0.0 (needs >= 24)'),
      row('vault', 'Notes vault', 'ok', 'connected'),
    ],
  };
}
