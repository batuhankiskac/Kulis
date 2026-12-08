/**
 * config.js - resolves which notes folder (the "vault") Kulis may show in the Brain view.
 *
 * Sources, in order of precedence: the `--vault <path>` CLI flag, then ~/.config/kulis/vault.json
 * ({ "path": "...", "hidePrivate": false }). The server is GET-only by design, so there is no endpoint
 * that can choose or change the vault: configuration is a file or a flag, nothing else.
 *
 * Invariants: read-only (readFileSync/realpathSync/statSync only); never throws; the file is capped at
 * 64 KB; the flag is never persisted; a leading `~` expands against the injected home directory.
 * `hidePrivate` is read from the file even when the flag names the path (it is a display preference).
 * Side effects: none.
 */
import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_MAX_BYTES = 64 * 1024;

/** @typedef {{connected: true, root: string, hidePrivate: boolean} | {connected: false, reason: 'none'|'bad_json'|'unreadable'|'not_absolute'|'not_found'|'not_dir'|'too_large'}} VaultConfig */

function expandHome(p, home) {
  if (p === '~') return home || p;
  if (home && (p.startsWith('~/') || p.startsWith('~\\'))) return path.join(home, p.slice(2));
  return p;
}

/** Validates a configured path; returns the realpath of a directory or a failure reason. */
function resolveRoot(raw, home) {
  if (typeof raw !== 'string' || !raw.trim()) return { reason: 'none' };
  const p = expandHome(raw.trim(), home);
  if (!path.isAbsolute(p)) return { reason: 'not_absolute' };
  let real;
  try {
    real = fs.realpathSync(p);
  } catch {
    return { reason: 'not_found' };
  }
  try {
    if (!fs.statSync(real).isDirectory()) return { reason: 'not_dir' };
  } catch {
    return { reason: 'not_found' };
  }
  return { root: real };
}

/** True when the deepest existing component of `file` (itself or an ancestor) is a symlink whose target is gone:
 * the user set a config up there, it is just not reachable now (R40-02, R41-03). */
function danglingOnPath(file) {
  for (let p = file; ; p = path.dirname(p)) {
    try {
      if (!fs.lstatSync(p).isSymbolicLink()) return false;
      try { fs.statSync(p); return false; } catch { return true; }
    } catch { /* missing: look one level up */ }
    if (path.dirname(p) === p) return false;
  }
}

/** Reads and parses the config file. Returns {data} or {reason}; a missing file is {reason: 'none'}. */
function readFile(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    // Only a file that is not there counts as no config; anything else (EACCES, ELOOP, a link whose target
    // is gone) is a config the user set up but Kulis cannot read: it fails closed (R39-01, R40-02).
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return { reason: 'unreadable' };
    return { reason: danglingOnPath(file) ? 'unreadable' : 'none' };
  }
  if (!st.isFile()) return { reason: 'unreadable' };
  if (st.size > CONFIG_MAX_BYTES) return { reason: 'too_large' };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); // tolerate a UTF-8 BOM
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { reason: 'bad_json' };
    return { data };
  } catch {
    return { reason: 'bad_json' };
  }
}

/**
 * @param {{home?: string, overridePath?: string, flag?: string}} [opts]
 * @returns {VaultConfig}
 */
export function readVaultConfig({ home, overridePath, flag } = {}) {
  try {
    const file = overridePath || (home ? path.join(home, '.config', 'kulis', 'vault.json') : null);
    const f = file ? readFile(file) : { reason: 'none' };
    // A config file that exists but cannot be read fails closed: private notes stay hidden (R38-01).
    // "true"/"yes"/1 typed instead of true still mean hide: a typo must not show private notes.
    const hp = f.data?.hidePrivate;
    const hidePrivate = f.data ? hp === true || hp === 1 || (typeof hp === 'string' && /^(true|yes|on|1)$/i.test(hp.trim())) : f.reason !== 'none';
    if (typeof flag === 'string' && flag.trim()) {
      const r = resolveRoot(flag, home);
      return r.root ? { connected: true, root: r.root, hidePrivate } : { connected: false, reason: r.reason };
    }
    if (!f.data) return { connected: false, reason: f.reason };
    const r = resolveRoot(f.data.path, home);
    return r.root ? { connected: true, root: r.root, hidePrivate } : { connected: false, reason: r.reason };
  } catch {
    return { connected: false, reason: 'bad_json' };
  }
}
