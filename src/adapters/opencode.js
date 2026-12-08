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
import { clip, toMs, safeCount, safeCost, safeColumns, guardTable, adapterRoots, isBusyError, dirExists } from './safe.js';
import { detectRoots, isObj, str } from './kit.js';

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

/**
 * Compound-cursor paging for tables updated in place (opencode session/message/part, goose sessions).
 *
 * Cursor = (t, r): time_updated and rowid of the last row delivered. A page is
 *   WHERE (time_updated, rowid) > (t, r) ORDER BY time_updated, rowid LIMIT n
 * so every read makes progress however many rows share one timestamp, nothing is skipped and nothing delivered is
 * read again; a row whose time_updated changes later sorts after the cursor again and is delivered once more.
 *
 * Same-tick guarantee (why the old code used >=): a row may be written/updated with the SAME timestamp as the cursor
 * row but a lower rowid (timestamps are ms, goose's whole seconds). While the cursor timestamp is "recent"
 * (isRecent, GRACE_MS) the scan restarts at (t, 0) so such rows are picked up; once older, the plain (t, r)
 * cursor is used and an idle poll reads nothing. Event keys are idempotent, so the bounded re-read is harmless.
 *
 * Reads go through guardTable() and only columns safeColumns() accepted, so the secret table/column denylist
 * still applies (safe.js has no compound-cursor helper).
 */
export const PAGE = 1000;
export const MAX_PAGES = 8;
export const GRACE_MS = 5000;

/** @returns {{rows:object[], t:any, r:number}} rows plus the advanced cursor (unchanged when nothing was read) */
export function readPaged(db, table, cols, tcol, { t, r, adapterId, isRecent }) {
  guardTable(table, adapterId);
  const ok = new Set(safeColumns(db, table, adapterId));
  for (const c of [...cols, tcol]) {
    if (!ok.has(c)) {
      const err = new Error(`kulis: sqlite column denied: ${String(c).slice(0, 40)}`);
      err.code = 'KULIS_DENIED';
      throw err;
    }
  }
  const stmt = db.prepare(`SELECT rowid AS _rowid, ${cols.map((c) => `"${c}"`).join(', ')} FROM "${table}" WHERE ("${tcol}", rowid) > (?, ?) ORDER BY "${tcol}", rowid LIMIT ?`);
  const rows = [];
  let ct = t;
  let cr = isRecent && isRecent(t) ? 0 : r;
  let moved = false;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = stmt.all(ct, cr, PAGE);
    if (!page.length) break;
    rows.push(...page);
    const last = page[page.length - 1];
    ct = last[tcol];
    cr = Number(last._rowid) || 0;
    moved = true;
    if (page.length < PAGE) break;
  }
  // nothing new: keep the stored cursor exactly (the grace rewind must not lower it)
  return moved ? { rows, t: ct, r: cr } : { rows, t, r };
}

const recentMs = (t) => Number(t) > Date.now() - GRACE_MS;

function pages(db, table, cols, pos, adapterId) {
  const o = readPaged(db, table, cols, 'time_updated', { t: pos.t, r: pos.r, adapterId, isRecent: recentMs });
  return { rows: o.rows, next: Number(o.t) || 0, nextRowid: o.r };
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
      /** @param {{s?:number,m?:number,p?:number,sq?:number,mq?:number,pq?:number}|null} cursor time + rowid per table */
      read(db, cursor) {
        const cur = { s: Number(cursor && cursor.s) || 0, m: Number(cursor && cursor.m) || 0, p: Number(cursor && cursor.p) || 0, sq: Number(cursor && cursor.sq) || 0, mq: Number(cursor && cursor.mq) || 0, pq: Number(cursor && cursor.pq) || 0 };
        const events = [];
        try {
          const v2 = safeColumns(db, 'session_v2', id).length > 0;
          const stable = v2 ? 'session_v2' : 'session';
          const have = new Set(safeColumns(db, stable, id));
          if (!have.has('id')) return { events, cursor: cur };
          const cols = ['id', 'parent_id', 'directory', 'title', 'time_created', 'time_updated', 'model', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'].filter((c) => have.has(c));
          const { rows, next, nextRowid } = pages(db, stable, cols, { t: cur.s, r: cur.sq }, id);
          cur.s = next;
          cur.sq = nextRowid;
          for (const r of rows) {
            const sid = str(r.id);
            if (!sid) continue;
            const created = toMs(r.time_created) ?? toMs(r.time_updated) ?? Date.now(); // never later than the last activity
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
              const m = pages(db, 'message', mcols, { t: cur.m, r: cur.mq }, id);
              cur.m = m.next;
              cur.mq = m.nextRowid;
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
              const p = pages(db, 'part', pcols, { t: cur.p, r: cur.pq }, id);
              cur.p = p.next;
              cur.pq = p.nextRowid;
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
