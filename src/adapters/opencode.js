/**
 * adapters/opencode.js - OpenCode (sst/opencode -> anomalyco/opencode) via its sqlite database; also the
 * factory used by kilo.js (Kilo Code v7 is an OpenCode fork with the same schema in kilo.db).
 * Confidence: FROM DOCS (read from the Drizzle schema files session.sql.ts / sql.ts on GitHub dev and
 * v1.19.6; OpenCode is not installed on the development machine, so no real database was opened).
 *
 * Source (read-only, opened readOnly by the core): <XDG_DATA_HOME | ~/.local/share>/opencode/opencode.db
 * (+ -wal/-shm; channel builds use opencode-<channel>.db). The same path rule applies on macOS, Linux and
 * Windows (%USERPROFILE%\.local\share). The pre-sqlite JSON tree (storage/session|message|part/*.json) is NOT
 * read: such an install is reported as 'unknown-format'.
 * Tables touched (ADAPTER_TABLES allowlist): session | session_v2, message, part. NEVER touched: account,
 * control_account, credential, kv, blob*, share tables (credentials / attachments).
 *
 * Two schema eras, chosen at runtime by looking for session_v2:
 *  - v1 (session/message/part): usage comes from assistant message rows (data.tokens, data.cost, data.modelID,
 *    data.providerID, data.finish), key <id>:<sid>:msg:<messageId>; tool activity from part rows with
 *    data.type 'tool' (data.tool, data.callID, data.state.input).
 *  - v2 (session_v2): the session row itself carries tokens_input/output/reasoning/cache_read/cache_write and
 *    cost (cumulative) plus model JSON {id, providerID}; one replace-by-key usage event <id>:<sid>:agg. v2 message
 *    payloads are not decoded. Never both for one db, so nothing double counts.
 * Rows are UPDATED IN PLACE (streaming), so reads use `time_updated >= cursor` (safeSelectSince) instead of a
 * rowid cursor; event keys make re-delivery idempotent. Timestamps are epoch milliseconds.
 * session.parent_id is OpenCode's own child-session link (explicit). Reasoning tokens count as output.
 */
import fs from 'node:fs';
import path from 'node:path';
import { clip, toMs, safeCount, safeCost, safeColumns, safeSelectSince, adapterRoots, isBusyError, dirExists } from './safe.js';
import { detectRoots, isObj, str } from './kit.js';

const PAGE = 1000;
const MAX_PAGES = 8;
const json = (s) => {
  try {
    return typeof s === 'string' ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

function argSummary(i) {
  if (!isObj(i)) return '';
  for (const k of ['command', 'filePath', 'path', 'pattern', 'query', 'url', 'description', 'prompt']) {
    if (typeof i[k] === 'string' && i[k]) return clip(i[k], 100);
  }
  return '';
}

/** Page through rows updated at/after cursor; returns {rows, next} with next = max time_updated seen. */
function pages(db, table, cols, since, adapterId) {
  const rows = [];
  let cur = since;
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = safeSelectSince(db, table, cols, 'time_updated', cur, { limit: PAGE, adapterId });
    rows.push(...r);
    if (r.length < PAGE) break;
    const last = Number(r[r.length - 1].time_updated) || cur;
    if (last === cur) break; // a whole page shares one timestamp: do not loop forever
    cur = last;
  }
  const max = rows.reduce((m, r) => Math.max(m, Number(r.time_updated) || 0), since);
  return { rows, next: max };
}

export function createOpenCodeAdapter({ id, label, color, dbStem, extraDetect, extraDiscover }) {
  const dbRe = new RegExp(`^${dbStem}(-[a-z0-9]+)?\\.db$`, 'i');
  const dbFiles = (env) => {
    const out = [];
    for (const root of adapterRoots(id, env)) {
      if (!dirExists(root)) continue;
      try {
        for (const n of fs.readdirSync(root)) if (dbRe.test(n)) out.push(path.join(root, n));
      } catch {
        /* unreadable dir */
      }
    }
    return out;
  };

  return {
    id, label, color,
    confidence: 'from docs',
    apiVersion: 1,

    roots: (env) => adapterRoots(id, env),

    detect(env) {
      try {
        if (dbFiles(env).length) return { state: 'ok', reason: `${dbStem}.db present (schema read from source, not run against a real database) [from docs]` };
        const legacy = adapterRoots(id, env).some((r) => dirExists(path.join(r, 'storage')));
        const extra = extraDetect && extraDetect(env);
        if (extra && extra.state !== 'absent') return extra;
        if (legacy) return { state: 'unknown-format', reason: 'pre-sqlite JSON storage found; only the sqlite database is read [from docs]' };
        return { state: 'absent', reason: `no ${dbStem}.db under the XDG data directory` };
      } catch (e) {
        return { state: 'absent', reason: String(e && e.message) };
      }
    },

    // Sessions come from sqlite (adapter.sqlite); only legacy extras (kilo task files) are listed as refs.
    discover: (env, opts = {}) => (extraDiscover ? extraDiscover(env, opts) : []),
    parse: () => [], // no file refs of its own (kilo.js overrides for legacy task files)

    sqlite: {
      paths: (env) => dbFiles(env),
      /** @param {{s?:number,m?:number,p?:number}|null} cursor */
      read(db, cursor) {
        const cur = { s: Number(cursor && cursor.s) || 0, m: Number(cursor && cursor.m) || 0, p: Number(cursor && cursor.p) || 0 };
        const events = [];
        try {
          const v2 = safeColumns(db, 'session_v2', id).length > 0;
          const stable = v2 ? 'session_v2' : 'session';
          const have = new Set(safeColumns(db, stable, id));
          if (!have.has('id')) return { events, cursor: cur };
          const cols = ['id', 'parent_id', 'directory', 'title', 'time_created', 'time_updated', 'model', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'].filter((c) => have.has(c));
          const { rows, next } = pages(db, stable, cols, cur.s, id);
          cur.s = next;
          for (const r of rows) {
            const sid = str(r.id);
            if (!sid) continue;
            const created = toMs(r.time_created) ?? Date.now();
            const updated = toMs(r.time_updated) ?? created;
            const parent = str(r.parent_id);
            events.push({
              harness: id, sessionId: sid, ts: created, key: `${id}:${sid}:session`, type: 'session',
              ...(parent && parent !== sid ? { parentSessionId: parent } : {}),
              ...(str(r.directory) ? { cwd: r.directory } : {}),
              ...(str(r.title) ? { title: clip(r.title, 120) } : {}),
            });
            events.push({ harness: id, sessionId: sid, ts: updated, key: `${id}:${sid}:touch`, type: 'session' });
            if (v2) {
              const mj = json(r.model);
              const model = isObj(mj) ? str(mj.id) : undefined;
              const provider = isObj(mj) ? str(mj.providerID) : undefined;
              if (model) events.push({ harness: id, sessionId: sid, ts: updated, key: `${id}:${sid}:model`, type: 'model', model, ...(provider ? { provider } : {}) });
              const tin = safeCount(r.tokens_input);
              const tout = safeCount(r.tokens_output) + safeCount(r.tokens_reasoning);
              if (tin || tout || safeCount(r.tokens_cache_read) || safeCount(r.tokens_cache_write)) {
                const rc = safeCost(r.cost);
                events.push({
                  harness: id, sessionId: sid, ts: updated, key: `${id}:${sid}:agg`, type: 'usage',
                  ...(model ? { model } : {}), ...(provider ? { provider } : {}),
                  tokens: { in: tin, out: tout, cacheRead: safeCount(r.tokens_cache_read), cacheWrite: safeCount(r.tokens_cache_write) },
                  ...(rc !== undefined ? { reportedCost: rc } : {}),
                });
              }
            }
          }
          if (!v2) {
            const mcols = ['id', 'session_id', 'time_created', 'time_updated', 'data'].filter((c) => safeColumns(db, 'message', id).includes(c));
            if (mcols.includes('data') && mcols.includes('session_id')) {
              const m = pages(db, 'message', mcols, cur.m, id);
              cur.m = m.next;
              for (const r of m.rows) {
                const d = json(r.data);
                if (!isObj(d) || d.role !== 'assistant' || !isObj(d.tokens)) continue;
                const t = d.tokens;
                const c = isObj(t.cache) ? t.cache : {};
                const rc = safeCost(d.cost);
                const done = isObj(d.time) ? toMs(d.time.completed) : null;
                events.push({
                  harness: id, sessionId: String(r.session_id), ts: done ?? toMs(r.time_updated) ?? Date.now(),
                  key: `${id}:${r.session_id}:msg:${r.id}`, type: 'usage',
                  ...(str(d.modelID) ? { model: d.modelID } : {}), ...(str(d.providerID) ? { provider: d.providerID } : {}),
                  ...(str(d.finish) ? { stopReason: d.finish } : {}),
                  tokens: { in: safeCount(t.input), out: safeCount(t.output) + safeCount(t.reasoning), cacheRead: safeCount(c.read), cacheWrite: safeCount(c.write) },
                  ...(rc !== undefined ? { reportedCost: rc } : {}),
                });
              }
            }
            const pcols = ['id', 'session_id', 'time_updated', 'data'].filter((c) => safeColumns(db, 'part', id).includes(c));
            if (pcols.includes('data') && pcols.includes('session_id')) {
              const p = pages(db, 'part', pcols, cur.p, id);
              cur.p = p.next;
              for (const r of p.rows) {
                const d = json(r.data);
                if (!isObj(d) || d.type !== 'tool' || !str(d.tool)) continue;
                events.push({
                  harness: id, sessionId: String(r.session_id), ts: toMs(r.time_updated) ?? Date.now(),
                  key: `${id}:${r.session_id}:tool:${str(d.callID) || r.id}`, type: 'tool',
                  tool: { name: d.tool, summary: argSummary(isObj(d.state) ? d.state.input : null) },
                });
              }
            }
          }
        } catch (e) {
          if (isBusyError(e)) throw e; // transient: the registry retries with backoff
          /* schema drift / denied table: whatever was collected so far stays valid */
        }
        return { events, cursor: cur };
      },
    },
  };
}

export default createOpenCodeAdapter({ id: 'opencode', label: 'OpenCode', color: '#38bdf8', dbStem: 'opencode' });
