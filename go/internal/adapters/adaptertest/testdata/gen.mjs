// Regenerates golden.json.gz: runs the JS adapter test files with the claude/codex/omp adapters and the
// safe/kit/codex helpers instrumented, and records every call (inputs and the JS output) as a parity corpus for
// the Go port. Run from the repo root: node go/internal/adapters/adaptertest/testdata/gen.mjs
// The output is gzip (binary), so test inputs such as fake keys never appear as text in a tracked file.
import { register } from 'node:module';
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
register(pathToFileURL(path.join(here, 'hooks.mjs')));

const FILES = (process.env.KULIS_GEN_FILES || [
  'adapter-claude', 'adapter-degrade', 'adapter-omp', 'adapter-perf', 'adapter-tool-outcomes', 'adapter-toolfields',
  'adapters-more', 'bughunt-r1-adapters', 'bughunt-r2-adapters', 'bughunt-r25', 'bughunt-r5-adapters', 'bughunt-r5-core',
  'bughunt-r95', 'open-findings', 'progress-adapter', 'review-fixes-4', 'review-fixes', 'review-perf-fixes', 'review-round2',
  'runtime-guarantees', 'safe-network-guards', 'safe', 'spawn-events', 'registry', 'tailer', 'bughunt-r18-tailer',
].join(',')).split(',');

const MAX_LINE_BYTES = 1 << 20;
const PER_FN_MAX = 4000;
const genNow = Date.now();

// ---- JSON-safe serialisation of JS values (null when the value cannot round-trip through JSON.parse)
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

// ---- helper-function calls
const calls = [];
const seen = new Map();
let depth = 0;
globalThis.__kulisRec = (mod, name, args, run) => {
  depth++;
  let result;
  let threw = null;
  try {
    result = run();
  } catch (e) {
    threw = e;
  } finally {
    depth--;
  }
  const fn = `${mod}.${name}`;
  const a = args.map((x) => (x === undefined ? 'undefined' : trySer(x)));
  if (!a.includes(null) && a.reduce((n, x) => n + x.length, 0) <= 256 * 1024 && (seen.get(fn) || 0) < PER_FN_MAX) {
    const key = fn + '\u0000' + a.join('\u0001');
    if (!seen.has(key)) {
      seen.set(key, 1);
      const r = threw ? null : result === undefined ? 'undefined' : trySer(result);
      if (threw || r !== null) {
        seen.set(fn, (seen.get(fn) || 0) + 1);
        calls.push({ fn, args: a, ...(threw ? { throws: String(threw.code || threw.message) } : { result: r }), now: Date.now() });
      }
    }
  }
  if (threw) throw threw;
  return result;
};

// ---- adapter parse() calls, grouped per fileState object
const cases = [];
const byState = new WeakMap();
const JOURNAL = /[\\/]([^\\/]+)[\\/]subagents[\\/]workflows[\\/]([^\\/]+)[\\/]journal\.jsonl$/;
const isoMax = (s) => {
  let max = 0;
  for (const m of s.matchAll(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?/g)) { const t = Date.parse(m[0]); if (t > max) max = t; }
  for (const m of s.matchAll(/\b1\d{12}\b/g)) { const t = Number(m[0]); if (t > max) max = t; }
  return max;
};

async function instrument() {
  for (const id of ['claude', 'codex', 'omp']) {
    const ad = (await import(path.join(repo, 'src/adapters', `${id}.js`))).default;
    const orig = ad.parse;
    ad.parse = function parse(ref, records, ctx = {}) {
      let c = null;
      const fs0 = ctx && ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : null;
      let bad = false;
      const refOut = {};
      if (ref && typeof ref === 'object') {
        for (const k of ['adapterId', 'path', 'kind', 'sessionHint', 'parentHint', 'runHint', 'home']) {
          if (ref[k] === undefined || ref[k] === null) continue;
          if (typeof ref[k] !== 'string') bad = true;
          else refOut[k] = ref[k];
        }
      } else bad = true;
      if (id === 'claude' && refOut.path && JOURNAL.test(refOut.path) && !refOut.parentHint) bad = true; // reads files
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
        if (isoMax(lines.map((l) => l.line).join('\n')) > genNow - 86400e3 * 0) {
          // A timestamp at or after generation time: toMs's future cap would judge it differently later.
          if (isoMax(lines.map((l) => l.line).join('\n')) > genNow + 3600e3) c.bad = true;
        }
      }
      return evs;
    };
  }
}

let currentFile = '';
await instrument();
process.on('exit', () => {
  const good = cases.filter((c) => !c.bad && c.batches.length).map(({ adapter, ref, batches, expect, file }) => ({ name: file, adapter, ref, batches, expect }));
  const out = { genNow, cases: good, calls };
  writeFileSync(path.join(here, 'golden.json.gz'), gzipSync(JSON.stringify(out), { level: 9 }));
  process.stderr.write(`gen: ${good.length} parse cases (${cases.length - good.length} skipped), ${calls.length} helper calls\n`);
});
for (const f of FILES) {
  currentFile = f;
  await import(path.join(repo, 'test', `${f}.test.js`));
}
