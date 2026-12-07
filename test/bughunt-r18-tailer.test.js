// Bug hunt round 18: tailer read stability.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, openSync, writeSync, ftruncateSync, closeSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTailer } from '../src/core/tailer.js';

const line = (k, n) => JSON.stringify({ pad: 'x'.repeat(n), k }) + '\n'; // the record id sits in the 32-byte tail fingerprint
test('R18-01 an in-place rewrite landing between the tail check and the chunk read is detected, not read as an append', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r18b-'));
  const f = join(dir, 's.jsonl');
  const A = line('a1', 40) + line('a2', 40);
  writeFileSync(f, A);
  const t = createTailer({});
  const r1 = await t.read(f);
  assert.deepEqual(r1.records.map((r) => r.obj.k), ['a1', 'a2']);
  // Rewrite in place (same inode) with entirely new, longer content, at the moment the tailer reads past the check.
  const B = line('b1', 40) + line('b2', 40) + line('b3', 40) + line('b4', 40);
  const ino = statSync(f).ino;
  const fh0 = await open(f, 'r');
  const proto = Object.getPrototypeOf(fh0);
  await fh0.close();
  const orig = proto.read;
  writeFileSync(f, A + line('a3', 40)); // agent appends; next scan will read the new bytes
  let reads = 0;
  proto.read = async function (buf, off, len, pos) {
    reads++;
    if (reads === 2) { // 1st = sameTail check (passes on A), 2nd = the chunk read at the old offset
      const fd = openSync(f, 'r+'); ftruncateSync(fd, 0); writeSync(fd, B, 0); closeSync(fd);
    }
    return orig.call(this, buf, off, len, pos);
  };
  let r2;
  try { r2 = await t.read(f); } finally { proto.read = orig; }
  assert.equal(statSync(f).ino, ino);
  const r3 = await t.read(f);
  const seen = [...r2.records, ...r3.records].map((r) => r.obj.k);
  assert.ok(seen.includes('b1') && seen.includes('b2'), `rewritten file's first records never emitted: got ${seen}`);
});

test('R19-01 a transcript swapped for a FIFO does not block the tailer (registry json refs use the same non-blocking open)', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'r19-'));
  const fifo = join(dir, 'x.jsonl');
  execFileSync('mkfifo', [fifo]);
  try {
    const r = await createTailer({}).read(fifo);
    assert.deepEqual(r.records, []);
  } finally {
    try { fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* no blocked reader */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
