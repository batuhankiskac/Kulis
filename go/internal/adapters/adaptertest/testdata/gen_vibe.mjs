// Regenerates golden_vibe.json.gz, the parity corpus of the vibe, agy, pi, qwen, gemini and copilot adapters:
// runs the JS test files that use them with each adapter's parse() (and agy's sqlite.read()) instrumented and
// records every call (inputs and the JS output). Run from the repo root:
//   node go/internal/adapters/adaptertest/testdata/gen_vibe.mjs
// For agy reads the database tables the reader looks at (schema + rows) and the file mtime are snapshotted, so
// the Go test can rebuild an equivalent database. The output is gzip (binary), so test inputs never appear as text.
import { writeFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
const IDS = ['vibe', 'agy', 'pi', 'qwen', 'gemini', 'copilot'];
const FILES = (process.env.KULIS_GEN_FILES || [
  'adapter-degrade', 'adapters-more', 'bughunt-r2-adapters', 'bughunt-r25', 'bughunt-r5-adapters', 'open-findings',
].join(',')).split(',');
const MAX_LINE_BYTES = 1 << 20;
const genNow = Date.now();

const LONE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;
function ser(v, depth = 0) {
  if (depth > 40) throw new Error('deep');
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string':
      if (LONE.test(v)) throw new Error('lone surrogate');
      return JSON.stringify(v);
    case 'number':
      if (Number.isNaN(v)) throw new Error('NaN');
      if (v === Infinity) return '1e999';
      if (v === -Infinity) return '-1e999';
      if (Object.is(v, -0)) return '-0';
      return JSON.stringify(v);
    case 'boolean':
      return String(v);
    case 'object': {
      if (Array.isArray(v)) {
        return `[${v.map((x) => { if (x === undefined) throw new Error('undefined in array'); return ser(x, depth + 1); }).join(',')}]`;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new Error('non-plain object');
      const parts = [];
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined) continue;
        if (LONE.test(k)) throw new Error('lone surrogate');
        parts.push(`${JSON.stringify(k)}:${ser(x, depth + 1)}`);
      }
      return `{${parts.join(',')}}`;
    }
  }
  throw new Error(`unsupported ${typeof v}`);
}
const trySer = (v) => { try { return ser(v); } catch { return null; } };

function strip(v, inTool = false) {
  if (Array.isArray(v)) return v.map((x) => strip(x));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === '' && !(inTool && (k === 'summary' || k === 'name'))) continue;
      out[k] = strip(x, k === 'tool');
    }
    return out;
  }
  return v;
}

const isoMax = (s) => {
  let max = 0;
  for (const m of s.matchAll(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?/g)) { const t = Date.parse(m[0]); if (t > max) max = t; }
  for (const m of s.matchAll(/\b1\d{12}\b/g)) { const t = Number(m[0]); if (t > max) max = t; }
  return max;
};

// ---- parse() calls, grouped per fileState object
const cases = [];
const byState = new WeakMap();
// ---- agy sqlite.read() calls
const reads = [];

// A SQLite value as JSON: {b: base64} for blobs, {i: "digits"} for bigint, else the plain value.
const cell = (v) => (v instanceof Uint8Array ? { b: Buffer.from(v).toString('base64') } : typeof v === 'bigint' ? { i: String(v) } : v);

function snapshot(db) {
  const tables = {};
  for (const t of ['steps', 'gen_metadata']) {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (!row) continue;
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name);
    const rows = db.prepare(`SELECT rowid AS __rowid, * FROM "${t}" ORDER BY rowid`).all().map((r) => [r.__rowid, ...cols.map((c) => cell(r[c]))]);
    tables[t] = { sql: row.sql, cols, rows };
  }
  return tables;
}

async function instrument() {
  for (const id of IDS) {
    const ad = (await import(path.join(repo, 'src/adapters', `${id}.js`))).default;
    const orig = ad.parse;
    ad.parse = function parse(ref, records, ctx = {}) {
      let c = null;
      const fs0 = ctx && ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : null;
      let bad = false;
      const refOut = {};
      if (ref && typeof ref === 'object') {
        for (const k of ['adapterId', 'path', 'kind', 'sessionHint', 'parentHint', 'runHint', 'home', 'layout']) {
          if (ref[k] === undefined || ref[k] === null) continue;
          if (typeof ref[k] !== 'string') bad = true;
          else refOut[k] = ref[k];
        }
      } else bad = true;
      let callCtx = ctx;
      if (!ctx || (typeof ctx.now !== 'number' && !(ctx.stat && typeof ctx.stat.mtimeMs === 'number'))) {
        callCtx = { ...(ctx || {}), now: Date.now() };
      }
      const bctx = { now: typeof callCtx.now === 'number' ? callCtx.now : 0, mtimeMs: callCtx.stat && typeof callCtx.stat.mtimeMs === 'number' ? callCtx.stat.mtimeMs : 0 };
      if (bctx.mtimeMs === 0 && callCtx.stat && callCtx.stat.mtimeMs !== undefined) bad = true;
      const lines = [];
      if (!Array.isArray(records)) bad = true;
      else {
        let size = 0;
        for (const r of records) {
          const obj = r && typeof r === 'object' ? r.obj : undefined;
          const line = obj === undefined ? 'null' : trySer(obj);
          const off = r && typeof r === 'object' && r.offset !== undefined && r.offset !== null ? r.offset : 0;
          if (line === null || typeof off !== 'number' || !Number.isInteger(off)) { bad = true; break; }
          size += line.length;
          lines.push({ line, offset: off });
        }
        if (size > MAX_LINE_BYTES * 8) bad = true;
      }
      if (fs0 && byState.has(fs0)) c = byState.get(fs0);
      else {
        if (fs0 && Object.keys(fs0).some((k) => k !== 'unknown' && k !== 'recognized')) bad = true;
        c = { adapter: id, ref: refOut, batches: [], expect: { events: [], unknown: 0, recognized: 0 }, bad: false, file: currentFile };
        if (fs0) byState.set(fs0, c);
        cases.push(c);
      }
      if (bad) c.bad = true;
      const useCtx = fs0 ? callCtx : { ...callCtx, fileState: (c.fs ||= {}) };
      const evs = orig.call(this, ref, records, useCtx);
      const st = fs0 || c.fs;
      if (!c.bad) {
        if (JSON.stringify(refOut) !== JSON.stringify(c.ref)) c.bad = true;
        c.batches.push({ ctx: bctx, lines });
        try {
          c.expect.events.push(...JSON.parse(JSON.stringify(evs)).map((e) => strip(e)));
        } catch { c.bad = true; }
        c.expect.unknown = st.unknown || 0;
        c.expect.recognized = st.recognized || 0;
        // A timestamp after generation time: toMs's future cap would judge it differently later.
        if (isoMax(lines.map((l) => l.line).join('\n')) > genNow + 3600e3) c.bad = true;
      }
      return evs;
    };
    if (id === 'agy') {
      const read = ad.sqlite.read;
      ad.sqlite.read = function r(db, cursor, opts = {}) {
        let snap = null;
        try { snap = snapshot(db); } catch { snap = null; }
        const p = opts && typeof opts.path === 'string' ? opts.path : '';
        let mtime = null;
        try { mtime = statSync(p).mtimeMs; } catch { mtime = null; }
        const cur = cursor === undefined ? null : trySer(cursor);
        let out;
        try {
          out = read.call(this, db, cursor, opts);
        } catch (e) {
          throw e; // busy: not recorded
        }
        if (snap && cur !== null) {
          reads.push({ name: currentFile, path: p, base: path.basename(p), mtime, cursor: JSON.parse(cur), tables: snap,
            expect: { events: JSON.parse(JSON.stringify(out.events)).map((e) => strip(e)), cursor: JSON.parse(JSON.stringify(out.cursor)) } });
        }
        return out;
      };
    }
  }
}

let currentFile = '';
await instrument();
process.on('exit', () => {
  const good = cases.filter((c) => !c.bad && c.batches.length).map(({ adapter, ref, batches, expect, file }) => ({ name: file, adapter, ref, batches, expect }));
  writeFileSync(path.join(here, 'golden_vibe.json.gz'), gzipSync(JSON.stringify({ genNow, cases: good, reads }), { level: 9 }));
  const per = {};
  for (const c of good) per[c.adapter] = (per[c.adapter] || 0) + 1;
  process.stderr.write(`gen_vibe: ${good.length} parse cases (${cases.length - good.length} skipped) ${JSON.stringify(per)}, ${reads.length} agy reads\n`);
});
for (const f of FILES) {
  currentFile = f;
  await import(path.join(repo, 'test', `${f}.test.js`));
}
