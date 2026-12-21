// Reference driver for the Go parity fuzz of the vibe, agy, pi, qwen, gemini and copilot adapters (see run.mjs).
// Input (stdin): {cases:[{adapter, ref, batches:[{ctx:{now, mtimeMs}, lines:[{line, offset}]}]}],
//                 reads:[{db, path, cursor}], discover:[{adapter, env, opts}]}
//   (reads: agy sqlite.read on a database file opened read-only; discover: discover() and detect()).
// Output (stdout): {cases:[{events, unknown, recognized}], reads:[{events, cursor} | {error}],
//                   discover:[{refs, detect, roots, paths}]}.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../../../../../src/adapters');
const adapters = {};
for (const id of ['vibe', 'agy', 'pi', 'qwen', 'gemini', 'copilot']) adapters[id] = (await import(path.join(src, `${id}.js`))).default;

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

const input = JSON.parse(readFileSync(0, 'utf8'));
const cases = [];
for (const c of input.cases || []) {
  const ad = adapters[c.adapter];
  const fileState = { unknown: 0 };
  const events = [];
  for (const batch of c.batches) {
    const records = [];
    for (const r of batch.lines) {
      try { records.push({ obj: JSON.parse(r.line), offset: r.offset }); } catch { /* skipped like the tailer */ }
    }
    const evs = ad.parse(c.ref, records, { now: batch.ctx.now, stat: { mtimeMs: batch.ctx.mtimeMs, size: 0 }, fileState });
    events.push(...JSON.parse(JSON.stringify(evs)).map((e) => strip(e)));
  }
  cases.push({ events, unknown: fileState.unknown || 0, recognized: fileState.recognized || 0 });
}
const reads = [];
for (const r of input.reads || []) {
  try {
    const db = new DatabaseSync(r.db, { readOnly: true });
    try {
      const out = adapters.agy.sqlite.read(db, r.cursor, { path: r.path });
      reads.push({ events: JSON.parse(JSON.stringify(out.events)).map((e) => strip(e)), cursor: JSON.parse(JSON.stringify(out.cursor)) });
    } finally { db.close(); }
  } catch (e) {
    reads.push({ error: String(e && e.message) });
  }
}
const discover = [];
for (const d of input.discover || []) {
  const ad = adapters[d.adapter];
  discover.push({ refs: ad.discover(d.env, d.opts || {}), detect: ad.detect(d.env), roots: ad.roots(d.env),
    paths: ad.sqlite ? ad.sqlite.paths(d.env, { cutoff: 0 }) : null });
}
process.stdout.write(JSON.stringify({ cases, reads, discover }));
