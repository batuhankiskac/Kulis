/**
 * adapters/goose.js - Goose (block/goose -> aaif-goose/goose) via its sqlite session store.
 * Confidence: FROM DOCS (read from crates/goose/src/session/session_manager.rs and config/paths.rs at v1.62;
 * Goose is not installed on the development machine, so no real database was opened).
 *
 * Source (read-only, opened readOnly by the core): <XDG_DATA_HOME | ~/.local/share>/goose/sessions/sessions.db
 * (also <GOOSE_PATH_ROOT>/data/sessions). Schema version 18. Never read: config.yaml / secrets.yaml, the
 * `sessions` columns recipe_json, user_recipe_values_json, extension_data, system_prompt_*, and the
 * `messages` table (content can hold pasted secrets and is not needed).
 * Tables touched (ADAPTER_TABLES): sessions, usage_ledger.
 *  - sessions: id, name, working_dir, created_at/updated_at (TEXT 'YYYY-MM-DD HH:MM:SS' in UTC), session_type
 *    ('sub_agent' rows carry parent_session_id = Goose's own explicit link), provider_name, model_config_json
 *    ({model_name,...}), accumulated_{input,output,cache_read,cache_write}_tokens, accumulated_cost.
 *  - usage_ledger: append-only per-call rows (session_id, created_timestamp, model, *_tokens, cost). When the
 *    table exists it is the only token source (rowid cursor, key <id>:<sid>:ledger:<rowid>); otherwise the
 *    session's accumulated_* totals become ONE replace-by-key event <id>:<sid>:agg. Never both.
 * Sessions are updated in place, so they are re-read by `updated_at >= cursor` (idempotent keys).
 */
import fs from 'node:fs';
import path from 'node:path';
import { clip, toMs, safeCount, safeCost, safeColumns, safeSelect, adapterRoots, isBusyError, dirExists } from './safe.js';
import { isObj, str } from './kit.js';
import { readPaged, GRACE_MS } from './opencode.js';

const ID = 'goose';
const PAGE = 1000;

/** Goose writes naive UTC text via datetime('now'); Date.parse would read it as local time. */
function utcMs(v) {
  if (typeof v === 'number') return toMs(v);
  if (typeof v !== 'string' || !v) return null;
  if (/^\s*\d+(\.\d+)?\s*$/.test(v)) return toMs(v.trim()); // epoch digits stored as TEXT: toMs reads them
  return toMs(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v.replace(' ', 'T') + 'Z');
}
const json = (s) => {
  try {
    return typeof s === 'string' ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

const dbFiles = (env) => {
  const out = [];
  for (const root of adapterRoots(ID, env)) {
    const p = path.join(root, 'sessions.db');
    try {
      if (fs.statSync(p).isFile()) out.push(p);
    } catch {
      /* absent */
    }
  }
  return out;
};

export default {
  id: ID,
  label: 'Goose',
  color: '#94a3b8',
  confidence: 'from docs',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),
  detect(env) {
    try {
      if (dbFiles(env).length) return { state: 'ok', reason: 'sessions.db present (schema read from source, not run against a real database) [from docs]' };
      return { state: 'absent', reason: 'no goose/sessions/sessions.db under the XDG data directory' };
    } catch (e) {
      return { state: 'absent', reason: String(e && e.message) };
    }
  },
  discover: () => [],
  parse: () => [],

  sqlite: {
    paths: (env) => dbFiles(env),
    read(db, cursor) {
      const cur = { s: (cursor && cursor.s) || '', l: Number(cursor && cursor.l) || 0, sq: Number(cursor && cursor.sq) || 0 };
      const events = [];
      try {
        const have = new Set(safeColumns(db, 'sessions', ID));
        if (!have.has('id')) return { events, cursor: cur };
        const ledgerCols = ['session_id', 'created_timestamp', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost'].filter((c) => safeColumns(db, 'usage_ledger', ID).includes(c));
        const hasLedger = ledgerCols.includes('session_id') && ledgerCols.includes('input_tokens');
        const cols = ['id', 'name', 'working_dir', 'created_at', 'updated_at', 'session_type', 'parent_session_id', 'provider_name', 'model_config_json', 'accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_cache_read_tokens', 'accumulated_cache_write_tokens', 'accumulated_cost'].filter((c) => have.has(c));
        let since = cur.s;
        const process = (rows) => {
          for (const r of rows) {
            const sid = str(r.id);
            if (!sid) continue;
            // A missing created_at falls back to updated_at (stable across re-reads), now() only when both are absent.
            const created = utcMs(r.created_at) ?? utcMs(r.updated_at) ?? Date.now();
            const updated = utcMs(r.updated_at) ?? created;
            const parent = str(r.parent_session_id);
            const mc = json(r.model_config_json);
            const model = isObj(mc) && str(mc.model_name) ? clip(mc.model_name, 120) : undefined;
            const provider = str(r.provider_name) ? clip(r.provider_name, 64) : undefined;
            events.push({
              harness: ID, sessionId: sid, ts: created, key: `${ID}:${sid}:session`, type: 'session',
              ...(parent && parent !== sid ? { parentSessionId: parent } : {}),
              ...(str(r.working_dir) && r.working_dir.length <= 4096 ? { cwd: r.working_dir } : {}),
              ...(str(r.name) ? { title: clip(r.name, 120) } : {}),
            });
            events.push({ harness: ID, sessionId: sid, ts: updated, key: `${ID}:${sid}:touch`, type: 'session' });
            if (model) events.push({ harness: ID, sessionId: sid, ts: updated, key: `${ID}:${sid}:model`, type: 'model', model, ...(provider ? { provider } : {}) });
            if (!hasLedger) {
              const t = { in: safeCount(r.accumulated_input_tokens), out: safeCount(r.accumulated_output_tokens), cacheRead: safeCount(r.accumulated_cache_read_tokens), cacheWrite: safeCount(r.accumulated_cache_write_tokens) };
              if (t.in || t.out || t.cacheRead || t.cacheWrite) {
                const rc = safeCost(r.accumulated_cost);
                events.push({ harness: ID, sessionId: sid, ts: updated, key: `${ID}:${sid}:agg`, type: 'usage', ...(model ? { model } : {}), ...(provider ? { provider } : {}), tokens: t, ...(rc !== undefined ? { reportedCost: rc } : {}) });
              }
            }
          }
        };
        // compound cursor (updated_at, rowid); see readPaged in opencode.js
        const o = readPaged(db, 'sessions', cols, 'updated_at', { t: since, r: cur.sq, adapterId: ID, isRecent: (t) => { const m = utcMs(t); return m !== null && m > Date.now() - GRACE_MS; } });
        process(o.rows);
        since = o.t;
        cur.sq = o.r;
        cur.s = since;
        if (hasLedger) {
          for (let i = 0; i < 8; i++) {
            const rows = safeSelect(db, 'usage_ledger', ledgerCols, { afterRowid: cur.l, limit: PAGE, adapterId: ID });
            for (const r of rows) {
              cur.l = Math.max(cur.l, Number(r._rowid) || 0);
              if (!str(r.session_id)) continue;
              const rc = safeCost(r.cost);
              events.push({
                harness: ID, sessionId: r.session_id, ts: utcMs(r.created_timestamp) ?? Date.now(), key: `${ID}:${r.session_id}:ledger:${r._rowid}`, type: 'usage',
                ...(str(r.model) ? { model: clip(r.model, 120) } : {}),
                tokens: { in: safeCount(r.input_tokens), out: safeCount(r.output_tokens), cacheRead: safeCount(r.cache_read_tokens), cacheWrite: safeCount(r.cache_write_tokens) },
                ...(rc !== undefined ? { reportedCost: rc } : {}),
              });
            }
            if (rows.length < PAGE) break;
          }
        }
      } catch (e) {
        if (isBusyError(e)) throw e;
        /* schema drift / denied table: keep what was collected */
      }
      return { events, cursor: cur };
    },
  },
};
