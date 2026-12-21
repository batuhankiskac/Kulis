// Reference driver for the Go adapter parity tests: feeds the same JSONL records to the JS adapters and prints
// the events they emit. Input (stdin): {cases:[{adapter, ref, batches:[{ctx:{now, mtimeMs}, lines:[{line, offset}]}]}]}.
// Output (stdout): [{events:[...], unknown, recognized}] in the same order. Records whose line is not valid JSON
// are skipped (the tailer drops them before parse()). Empty-string fields are removed (the Go event type cannot
// tell "" from absent), except tool.name and tool.summary.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../../../../../src/adapters');
const ids = ['claude', 'codex', 'omp'];
const adapters = {};
for (const id of ids) adapters[id] = (await import(path.join(src, `${id}.js`))).default;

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
const results = [];
for (const c of input.cases) {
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
  results.push({ events, unknown: fileState.unknown || 0, recognized: fileState.recognized || 0 });
}
process.stdout.write(JSON.stringify(results));
