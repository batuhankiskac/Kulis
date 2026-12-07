// Tests for src/core/tailer.js (AC5). Synthetic temp files only.
// Invariants checked: partial lines wait for newline, reset on truncation/inode change,
// oversize lines skipped+counted, bad JSON counted, each read yields only new bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTailer } from '../src/core/tailer.js';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-tailer-'));
}
const line = (o) => JSON.stringify(o) + '\n';

test('AC5 partial line yields nothing until newline, then exactly one record', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, '');
  const t = createTailer({});
  assert.deepEqual((await t.read(f)).records, []);
  fs.appendFileSync(f, '{"a":');
  let r = await t.read(f);
  assert.equal(r.records.length, 0);
  assert.equal(r.badLines, 0);
  fs.appendFileSync(f, '1}');
  r = await t.read(f);
  assert.equal(r.records.length, 0);
  fs.appendFileSync(f, '\n');
  r = await t.read(f);
  assert.equal(r.records.length, 1);
  assert.deepEqual(r.records[0].obj, { a: 1 });
  r = await t.read(f);
  assert.equal(r.records.length, 0);
});

test('AC5 each read returns only bytes appended since last offset', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }) + line({ n: 2 }));
  const t = createTailer({});
  let r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj.n), [1, 2]);
  assert.equal(r.reset, false);
  fs.appendFileSync(f, line({ n: 3 }));
  r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj.n), [3]);
  const st = t.state(f);
  assert.equal(st.offset, fs.statSync(f).size);
  assert.equal(st.size, fs.statSync(f).size);
});

test('AC5 record offsets are byte offsets of the line start', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  const l1 = line({ s: 'héllo' });
  fs.writeFileSync(f, l1 + line({ s: 'x' }));
  const t = createTailer({});
  const r = await t.read(f);
  assert.equal(r.records.length, 2);
  assert.equal(r.records[0].offset, 0);
  assert.equal(r.records[1].offset, Buffer.byteLength(l1));
});

test('AC5 multi-byte chars and lines spanning chunk boundaries survive', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  const objs = Array.from({ length: 50 }, (_, i) => ({ i, s: 'ğüşiöç€'.repeat(20) }));
  fs.writeFileSync(f, objs.map(line).join(''));
  const t = createTailer({ maxChunk: 37 });
  const r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj), objs);
  assert.equal(r.badLines, 0);
});

test('AC5 truncation (size < offset) resets offset to 0 and sets reset:true', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }) + line({ n: 2 }) + line({ n: 3 }));
  const t = createTailer({});
  await t.read(f);
  fs.writeFileSync(f, line({ n: 9 }));
  const r = await t.read(f);
  assert.equal(r.reset, true);
  assert.deepEqual(r.records.map((x) => x.obj.n), [9]);
  const r2 = await t.read(f);
  assert.equal(r2.reset, false);
  assert.equal(r2.records.length, 0);
});

test('AC5 inode change (file replaced) resets, even if the new file is larger', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }));
  const t = createTailer({});
  await t.read(f);
  const f2 = path.join(d, 'b.jsonl');
  fs.writeFileSync(f2, line({ n: 7 }) + line({ n: 8 }) + line({ n: 9 }));
  fs.renameSync(f2, f);
  const r = await t.read(f);
  assert.equal(r.reset, true);
  assert.deepEqual(r.records.map((x) => x.obj.n), [7, 8, 9]);
});

test('AC5 invalid JSON increments badLines and valid lines still parse', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }) + 'not json\n' + '{"broken":\n' + line({ n: 2 }));
  const t = createTailer({});
  const r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj.n), [1, 2]);
  assert.equal(r.badLines, 2);
  assert.ok(t.state(f).badLines >= 2);
});

test('AC5 line over maxLine is skipped and counted; following lines still parse', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  const big = JSON.stringify({ blob: 'x'.repeat(5000) });
  fs.writeFileSync(f, line({ n: 1 }) + big + '\n' + line({ n: 2 }));
  const t = createTailer({ maxLine: 1024, maxChunk: 512 });
  const r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj.n), [1, 2]);
  assert.ok(r.badLines >= 1);
});

test('AC5 oversize line still unterminated is skipped, rest of it is not parsed as a record', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }));
  const t = createTailer({ maxLine: 256, maxChunk: 64 });
  await t.read(f);
  fs.appendFileSync(f, '{"blob":"' + 'y'.repeat(2000)); // no newline yet
  let r = await t.read(f);
  assert.equal(r.records.length, 0);
  fs.appendFileSync(f, '"}\n' + line({ n: 2 }));
  r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj.n), [2]);
});

test('AC5 default 8MB limit: a 9MB line is skipped and counted', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  const big = '{"blob":"' + 'z'.repeat(9 * 1024 * 1024) + '"}\n';
  fs.writeFileSync(f, line({ n: 1 }) + big + line({ n: 2 }));
  const t = createTailer({});
  const r = await t.read(f);
  assert.deepEqual(r.records.map((x) => x.obj.n), [1, 2]);
  assert.ok(r.badLines >= 1);
});

test('missing file resolves with empty records', async () => {
  const d = tmp();
  const t = createTailer({});
  const r = await t.read(path.join(d, 'nope.jsonl'));
  assert.deepEqual(r.records, []);
  assert.equal(t.state(path.join(d, 'nope.jsonl')), undefined);
});

test('guard errors propagate as rejections and the file is not read', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }));
  const seen = [];
  const t = createTailer({
    guard: (p) => {
      seen.push(p);
      const e = new Error('denied');
      e.code = 'KULIS_DENIED';
      throw e;
    },
  });
  await assert.rejects(() => t.read(f), (e) => e.code === 'KULIS_DENIED');
  assert.ok(seen.includes(f));
  assert.equal(t.state(f), undefined);
});

test('guard is invoked for allowed paths and does not block reading', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }));
  let calls = 0;
  const t = createTailer({ guard: () => { calls++; } });
  const r = await t.read(f);
  assert.equal(r.records.length, 1);
  assert.ok(calls >= 1);
});

test('forget(path) drops state so the file is re-read from the start', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, line({ n: 1 }));
  const t = createTailer({});
  await t.read(f);
  assert.ok(t.state(f));
  t.forget(f);
  assert.equal(t.state(f), undefined);
  const r = await t.read(f);
  assert.equal(r.records.length, 1);
});

test('property: arbitrary append splits yield every record exactly once, in order', async () => {
  const d = tmp();
  const f = path.join(d, 'a.jsonl');
  fs.writeFileSync(f, '');
  const objs = Array.from({ length: 40 }, (_, i) => ({ i, pad: 'ab'.repeat(i % 7) }));
  const blob = Buffer.from(objs.map(line).join(''));
  const t = createTailer({ maxChunk: 53 });
  const got = [];
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let pos = 0;
  while (pos < blob.length) {
    const n = Math.max(1, Math.floor(rnd() * 40));
    fs.appendFileSync(f, blob.subarray(pos, pos + n));
    pos += n;
    const r = await t.read(f);
    assert.equal(r.badLines, 0);
    got.push(...r.records.map((x) => x.obj));
  }
  assert.deepEqual(got, objs);
});

test('R46-02 blank and whitespace-only lines (also a BOM-only first line) are not bad lines', async () => {
  const d = tmp();
  const f = path.join(d, 'b.jsonl');
  fs.writeFileSync(f, '﻿\n' + line({ a: 1 }) + '   \n\t\r\n' + line({ b: 2 }));
  const r = await createTailer({}).read(f);
  assert.equal(r.records.length, 2);
  assert.equal(r.badLines, 0);
  fs.rmSync(d, { recursive: true, force: true });
});
