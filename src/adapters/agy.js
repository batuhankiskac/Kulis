/**
 * adapters/agy.js - Antigravity CLI ("agy") adapter: mtime liveness PLUS read-only model/token/parent data
 * decoded from the per-conversation sqlite databases.
 * Confidence: VERIFIED (structure) / INFERRED (field meaning). The schema and protobuf layout below were
 * observed on real conversation databases on the development machine (structure only: table/column names,
 * protobuf field numbers and integer values; no text content was read). Google publishes no schema, so what
 * each protobuf field MEANS is inferred from the values (e.g. field 5 grows monotonically across a session
 * like a prompt cache) and can break with any Antigravity update; every decode failure degrades silently.
 *
 * Source (read-only): ~/.gemini/antigravity/conversations/<cascade uuid>.db (+ -wal) and brain/<uuid>/ (mtime only).
 * conversation db tables (all columns blob-typed except idx/status): trajectory_meta, steps(idx, step_type, status,
 * metadata blob, step_payload blob, ...), gen_metadata(idx, data blob), executor_metadata, parent_references,
 * trajectory_metadata_blob, battle_mode_infos. Only steps(idx, step_type, status, metadata) and
 * gen_metadata(idx, data) are read (ADAPTER_TABLES.agy); step_payload (the content) is never selected.
 * Protobuf (wire format decoded with a tiny bounded decoder, integers and ids only):
 *  - steps.metadata: field 1 {seconds,nanos} = step creation time; for step_type 15 (a model response) field 8
 *    {seconds,nanos} = completion time and field 9 = usage message {2: input (uncached), 3: output,
 *    4: cache write, 5: cache read, 1/6: model/provider enums}.
 *  - gen_metadata row k belongs to the k-th step_type-15 step (equal row counts on all inspected dbs); field 1.19 is
 *    the model name string; field 1.20 is a list of {key,value} strings incl. root_cascade_id (a differing value is
 *    reported as an INFERRED parent link).
 * Invariants: one usage event per model-response step, key agy:<cascade>:step:<idx> (idempotent); the cursor only
 * advances past completed (status 3) steps so in-flight steps are re-read; never throws; the mtime session event
 * (agy:<uuid>:mtime) stays so liveness works even when decoding fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cutoffMs, dirExists, safeSelect, safeCount, isBusyError } from './safe.js';

const ID = 'agy';
const homeOf = (env) => (env && typeof env.home === 'string' ? env.home : null);
const base = (env) => (homeOf(env) ? path.join(homeOf(env), '.gemini', 'antigravity') : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const mtimeOf = (p) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
};


// ---------------------------------------------------------------- minimal protobuf reader

const MAX_FIELDS = 4096;

/** Decode one protobuf message into [[field, bigint|Uint8Array]...]. Tolerant: returns what it could read. */
function pbFields(buf) {
  const out = [];
  let p = 0;
  const varint = () => {
    let r = 0n;
    let s = 0n;
    while (p < buf.length && s < 70n) {
      const c = buf[p++];
      r |= BigInt(c & 127) << s;
      s += 7n;
      if (!(c & 128)) return r;
    }
    throw new Error('varint');
  };
  try {
    while (p < buf.length && out.length < MAX_FIELDS) {
      const tag = varint();
      const f = Number(tag >> 3n);
      const w = Number(tag & 7n);
      if (w === 0) out.push([f, varint()]);
      else if (w === 2) {
        const l = Number(varint());
        if (l < 0 || p + l > buf.length) break;
        out.push([f, buf.subarray(p, p + l)]);
        p += l;
      } else if (w === 1) p += 8;
      else if (w === 5) p += 4;
      else break;
    }
  } catch {
    /* truncated blob: keep the fields read so far */
  }
  return out;
}
const sub = (fs_, n) => {
  const v = fs_.find((x) => x[0] === n && x[1] instanceof Uint8Array);
  return v ? pbFields(v[1]) : null;
};
const int = (fs_, n) => {
  const v = fs_ && fs_.find((x) => x[0] === n && typeof x[1] === 'bigint');
  return v ? safeCount(Number(v[1])) : 0;
};
const text = (fs_, n) => {
  const v = fs_ && fs_.find((x) => x[0] === n && x[1] instanceof Uint8Array);
  return v ? Buffer.from(v[1]).toString('utf8') : undefined;
};
/** {seconds, nanos} timestamp message at field n -> epoch ms, or null. */
const tsAt = (fs_, n) => {
  const t = fs_ && sub(fs_, n);
  const s = t && int(t, 1);
  return s && s > 1e9 && s < 4e9 ? s * 1000 + Math.floor(int(t, 2) / 1e6) : null;
};

const convDbs = (env, cutoff) => {
  const b = base(env);
  const conv = b && path.join(b, 'conversations');
  if (!conv || !dirExists(conv)) return [];
  const out = [];
  for (const name of fs.readdirSync(conv)) {
    if (!/^[0-9a-f-]{36}\.db$/i.test(name)) continue;
    const p = path.join(conv, name);
    if ((mtimeOf(p) ?? 0) >= (cutoff ?? 0) || (mtimeOf(p + '-wal') ?? 0) >= (cutoff ?? 0)) out.push(p);
  }
  return out;
};

const sqliteSource = {
  paths: (env, o = {}) => {
    try {
      return convDbs(env, o.cutoff);
    } catch {
      return [];
    }
  },
  /** @param {{step?:number, n?:number}|null} cursor step = last completed steps.idx, n = model-response steps consumed */
  read(db, cursor, { path: dbPath } = {}) {
    // step starts at -1 (nothing read): steps.idx is the rowid and can be 0, so a 0 cursor would skip that row.
    const step0 = cursor && cursor.step !== undefined ? Number(cursor.step) : -1;
    const cur = { step: Number.isFinite(step0) ? step0 : -1, n: Number(cursor && cursor.n) || 0, parent: cursor ? cursor.parent : undefined };
    const events = [];
    const cid = path.basename(dbPath || '', '.db');
    const dbMtime = mtimeOf(dbPath || '') ?? 0; // fallback timestamp: never Date.now(), which would fake live activity
    try {
      const rows = safeSelect(db, 'steps', ['idx', 'step_type', 'status', 'metadata'], { afterRowid: cur.step, limit: 500, adapterId: ID });
      const resp = [];
      let stop = false;
      let lastDone = cur.step;
      for (const r of rows) {
        if (stop) break;
        const isResp = Number(r.step_type) === 15;
        if (isResp && Number(r.status) !== 3) {
          stop = true; // in flight: re-read next scan
          break;
        }
        lastDone = Number(r.idx);
        // Every response step holds a gen_metadata ordinal, even one whose metadata blob is missing (R66-01).
        if (isResp) resp.push({ idx: Number(r.idx), md: r.metadata instanceof Uint8Array ? pbFields(r.metadata) : null });
      }
      // gen_metadata row k <-> k-th model-response step (ordinal), fetched in one range.
      const gens = resp.length ? safeSelect(db, 'gen_metadata', ['idx', 'data'], { afterRowid: cur.n - 1, limit: resp.length, adapterId: ID }) : [];
      resp.forEach((s, k) => {
        const g = gens[k] && gens[k].data instanceof Uint8Array ? sub(pbFields(gens[k].data), 1) : null;
        const model = text(g, 19);
        if (g && cur.parent === undefined) {
          for (const [f, v] of g) {
            if (f !== 20 || !(v instanceof Uint8Array)) continue;
            const kv = pbFields(v);
            if (text(kv, 1) === 'root_cascade_id') cur.parent = text(kv, 2) || null;
          }
        }
        const u = s.md ? sub(s.md, 9) : null;
        const ts = (s.md && (tsAt(s.md, 8) ?? tsAt(s.md, 1))) ?? dbMtime;
        if (u) {
          const tokens = { in: int(u, 2), out: int(u, 3), cacheRead: int(u, 5), cacheWrite: int(u, 4) };
          events.push({ harness: ID, sessionId: cid, ts, key: `${ID}:${cid}:step:${s.idx}`, type: 'usage', ...(model ? { model, provider: 'google' } : {}), tokens });
        } else if (model) events.push({ harness: ID, sessionId: cid, ts, key: `${ID}:${cid}:model:${s.idx}`, type: 'model', model });
      });
      cur.n += resp.length;
      cur.step = lastDone;
      if (cur.parent === undefined && !resp.length) cur.parent = undefined;
      if (cur.parent && cur.parent !== cid) {
        events.push({ harness: ID, sessionId: cid, ts: events.length ? events[0].ts : dbMtime, key: `${ID}:${cid}:meta`, type: 'session', parentSessionId: cur.parent, inferredParent: true });
      }
    } catch (e) {
      if (isBusyError(e)) throw e;
      /* unknown schema / blobs: keep mtime-only behaviour */
    }
    return { events, cursor: cur };
  },
};

const adapter = {
  id: ID,
  label: 'Antigravity',
  color: '#4285f4',
  confidence: 'verified (structure); field meaning inferred',
  apiVersion: 1,

  roots(env) {
    const b = base(env);
    return b ? [path.join(b, 'conversations'), path.join(b, 'brain')] : [];
  },

  detect(env) {
    try {
      const b = base(env);
      if (!b || !dirExists(b)) return { state: 'absent', reason: 'no ~/.gemini/antigravity directory' };
      if (!dirExists(path.join(b, 'conversations')) && !dirExists(path.join(b, 'brain'))) {
        return { state: 'absent', reason: 'no conversations/ or brain/ directory' };
      }
      return { state: 'ok', reason: 'conversation databases decoded read-only; protobuf field meaning is inferred, not documented [verified structure]' };
    } catch (e) {
      return { state: 'absent', reason: String(e && e.message) };
    }
  },

  discover(env, opts = {}) {
    try {
      const b = base(env);
      if (!b) return [];
      const now = typeof env.now === 'number' ? env.now : Date.now();
      const minM = cutoffMs(opts.sinceMs ?? 30 * 86400000, now);
      const maxFiles = opts.maxFiles ?? 20000;
      /** uuid -> {path, m} newest candidate */
      const best = new Map();
      const offer = (uuid, p, m) => {
        if (m === null) return;
        const cur = best.get(uuid);
        if (!cur || m > cur.m) best.set(uuid, { path: p, m });
      };
      const conv = path.join(b, 'conversations');
      if (dirExists(conv)) {
        for (const name of fs.readdirSync(conv)) {
          const m = /^([0-9a-f-]{36})\.db(-wal)?$/i.exec(name);
          if (m) offer(m[1], path.join(conv, name), mtimeOf(path.join(conv, name)));
        }
      }
      const brain = path.join(b, 'brain');
      if (dirExists(brain)) {
        for (const e of fs.readdirSync(brain, { withFileTypes: true })) {
          if (!e.isDirectory() || e.isSymbolicLink() || !UUID.test(e.name)) continue;
          const dir = path.join(brain, e.name);
          offer(e.name, dir, mtimeOf(dir));
          try {
            for (const c of fs.readdirSync(dir).slice(0, 200)) offer(e.name, path.join(dir, c), mtimeOf(path.join(dir, c)));
          } catch {
            /* unreadable brain dir: dir mtime already offered */
          }
        }
      }
      return [...best.entries()]
        .filter(([, v]) => v.m >= minM)
        .sort((a, c) => c[1].m - a[1].m)
        .slice(0, maxFiles)
        .map(([uuid, v]) => ({ adapterId: ID, path: v.path, kind: 'mtime', sessionHint: uuid }));
    } catch {
      return [];
    }
  },

  parse(ref, records, ctx = {}) {
    try {
      const hint = ref.sessionHint || path.basename(ref.path || 'unknown').replace(/\.db(-wal)?$/, '');
      const ts = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
      if (ctx.fileState && typeof ctx.fileState === 'object' && Array.isArray(records) && records.length) {
        ctx.fileState.unknown = (ctx.fileState.unknown || 0) + records.length; // agy never has parsed records
      }
      return [{ key: `${ID}:${hint}:mtime`, harness: ID, sessionId: hint, ts, type: 'session' }];
    } catch {
      return [];
    }
  },

  sqlite: sqliteSource,
};

export default adapter;
