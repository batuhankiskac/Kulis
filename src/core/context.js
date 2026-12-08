/**
 * context.js - model context-window table (tokens), bundled JSON plus a hand-edited user override.
 *
 * Maintainer notes (invariants):
 *  - Same loader pattern as pricing.js: user entries (~/.config/kulis/context.json) come BEFORE bundled ones,
 *    first match wins. Kulis only READS the override; it never writes it.
 *  - lookup() returns null for unknown models. Callers must then show tokens without a percentage; never guess.
 *  - Never throws on bad input: problems become warnings. A missing override file is silent.
 *  - Entry shape: {match, provider?, window:positive finite number}. Matching reuses pricing.js compileMatcher.
 */
import fs from 'node:fs';
import { compileMatcher } from './pricing.js';

const norm = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

function readJson(p) {
  try {
    // A FIFO or device at the path would block the synchronous read (and startup) forever; 4 MiB is far above any real table.
    const st = fs.statSync(p);
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
    if (st.size > 4 * 1024 * 1024) throw Object.assign(new Error('file too large'), { code: 'EFBIG' });
    return { value: JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) }; // tolerate a UTF-8 BOM
  } catch (err) {
    return { error: err };
  }
}

function prepare(list, source, warnings) {
  const out = [];
  if (list === undefined) return out;
  if (!Array.isArray(list)) {
    warnings.push(`${source}: "models" must be an array`);
    return out;
  }
  list.forEach((e, i) => {
    try {
      if (!e || typeof e.match !== 'string' || !e.match) throw new Error('missing "match"');
      if (!Number.isFinite(e.window) || e.window <= 0) throw new Error('"window" must be a positive number');
      const entry = { match: e.match, window: e.window, source };
      if (e.provider !== undefined) entry.provider = e.provider;
      Object.defineProperty(entry, '_re', { value: compileMatcher(e.match), enumerable: false });
      Object.defineProperty(entry, '_providers', {
        value: e.provider === undefined ? null : [].concat(e.provider).map(norm),
        enumerable: false,
      });
      out.push(entry);
    } catch (err) {
      warnings.push(`${source}: models[${i}] skipped (${err.message})`);
    }
  });
  return out;
}

/** @returns {{entries:Array<{match:string,provider?:any,window:number,source:'bundled'|'user'}>, warnings:string[]}} */
export function loadContext({ bundledPath, overridePath } = {}) {
  const warnings = [];
  let bundled = {};
  if (bundledPath) {
    const r = readJson(bundledPath);
    if (r.error) warnings.push(`bundled context unreadable: ${r.error.message}`);
    else if (r.value && typeof r.value === 'object' && !Array.isArray(r.value)) bundled = r.value;
    else warnings.push('bundled context is not an object');
  }
  let override = {};
  if (overridePath) {
    const r = readJson(overridePath);
    if (r.error) {
      if (r.error.code !== 'ENOENT') warnings.push(`override ignored: ${r.error.message}`);
    } else if (r.value && typeof r.value === 'object' && !Array.isArray(r.value)) override = r.value;
    else warnings.push('override ignored: not a JSON object');
  }
  return {
    entries: [...prepare(override.models, 'user', warnings), ...prepare(bundled.models, 'bundled', warnings)],
    warnings,
  };
}

export function createContextTable(table = { entries: [], warnings: [] }) {
  const entries = table.entries || [];
  return {
    /** Window in tokens for model (+ optional provider), or null when unknown. */
    lookup(model, provider) {
      if (typeof model !== 'string' || !model) return null;
      const p = norm(provider);
      for (const e of entries) {
        if (e._providers && p && !e._providers.includes(p)) continue;
        if (e._re.test(model)) return e.window;
      }
      return null;
    },
    describe() {
      return { entries: entries.map((e) => ({ ...e })), warnings: [...(table.warnings || [])] };
    },
  };
}
