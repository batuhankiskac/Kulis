// Tests for src/core/watcher.js (AC9). Real temp directories, short timers.
// Discovery caps (maxDepth/maxFiles) are exercised in registry.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWatcher } from '../src/core/watcher.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-watch-'));
const timers = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;

async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(20);
  }
  return pred();
}

test('AC9 fs.watch hints are coalesced: a burst of writes yields few onHint calls', async () => {
  const d = tmp();
  const hints = [];
  const w = createWatcher({ roots: [d], coalesceMs: 150, rescanMs: 60_000, onHint: (h) => hints.push(h) });
  w.start();
  try {
    await sleep(100);
    const files = [];
    for (let i = 0; i < 10; i++) {
      const f = path.join(d, `f${i}.jsonl`);
      files.push(f);
      fs.writeFileSync(f, '{}\n');
      fs.appendFileSync(f, '{}\n');
    }
    await waitFor(() => hints.length > 0);
    await sleep(400);
    const pathHints = hints.filter((h) => h instanceof Set);
    const rescans = hints.filter((h) => h === 'rescan');
    assert.ok(pathHints.length + rescans.length >= 1, 'got a hint');
    assert.ok(hints.length <= 3, `coalesced, got ${hints.length}`);
    const union = new Set(pathHints.flatMap((s) => [...s]));
    if (pathHints.length) {
      for (const f of files) assert.ok([...union].some((p) => p.endsWith(path.basename(f))), 'hint includes ' + f);
    }
  } finally {
    w.stop();
  }
});

test('AC9 hints are delivered no sooner than roughly the coalesce window', async () => {
  const d = tmp();
  let first = 0;
  const w = createWatcher({ roots: [d], coalesceMs: 200, rescanMs: 60_000, onHint: () => { first ||= Date.now(); } });
  w.start();
  try {
    await sleep(100);
    const t0 = Date.now();
    fs.writeFileSync(path.join(d, 'x.jsonl'), '{}\n');
    await waitFor(() => first > 0);
    assert.ok(first > 0);
    assert.ok(first - t0 >= 100, `delayed ${first - t0}ms`);
  } finally {
    w.stop();
  }
});

test('AC9 periodic stat rescan fires even when fs.watch delivers nothing', async () => {
  const d = tmp();
  const hints = [];
  // A root that does not exist cannot be fs.watch-ed, so only the timer can produce hints.
  const w = createWatcher({ roots: [path.join(d, 'missing-root'), d], coalesceMs: 20, rescanMs: 60, onHint: (h) => hints.push(h) });
  w.start();
  try {
    await waitFor(() => hints.filter((h) => h === 'rescan').length >= 2, 2000);
    assert.ok(hints.filter((h) => h === 'rescan').length >= 2);
  } finally {
    w.stop();
  }
});

test('AC9 missing roots do not throw on start/stop', () => {
  const w = createWatcher({ roots: ['/nonexistent-kulis-root-xyz'], rescanMs: 1000, onHint: () => {} });
  assert.doesNotThrow(() => w.start());
  assert.doesNotThrow(() => w.stop());
});

test('AC9 stop() clears every timer and handle and no hints arrive afterwards', async () => {
  const d = tmp();
  const baseTimers = timers();
  const baseFs = process.getActiveResourcesInfo().filter((x) => x === 'FSEvent' || x === 'FSWatcher').length;
  const hints = [];
  const w = createWatcher({ roots: [d], coalesceMs: 30, rescanMs: 40, onHint: (h) => hints.push(h) });
  w.start();
  await sleep(120);
  fs.writeFileSync(path.join(d, 'a.jsonl'), '{}\n');
  w.stop();
  const n = hints.length;
  await sleep(300);
  assert.equal(hints.length, n, 'no hints after stop');
  assert.ok(timers() <= baseTimers, `timers leaked: ${timers()} > ${baseTimers}`);
  const nowFs = process.getActiveResourcesInfo().filter((x) => x === 'FSEvent' || x === 'FSWatcher').length;
  assert.ok(nowFs <= baseFs, 'fs watch handles leaked');
});

test('AC9 stop() is idempotent and start() after stop works', async () => {
  const d = tmp();
  const hints = [];
  const w = createWatcher({ roots: [d], coalesceMs: 20, rescanMs: 50, onHint: (h) => hints.push(h) });
  w.start();
  w.stop();
  assert.doesNotThrow(() => w.stop());
  w.start();
  try {
    await waitFor(() => hints.length > 0, 2000);
    assert.ok(hints.length > 0);
  } finally {
    w.stop();
  }
});

test('R15-01 a watched root deleted and recreated is watched again (no dead handle kept)', async () => {
  const base = tmp();
  const d = path.join(base, 'root');
  fs.mkdirSync(d);
  const hints = [];
  const w = createWatcher({ roots: [d], coalesceMs: 20, rescanMs: 150, onHint: (h) => { if (h instanceof Set) hints.push(...h); } });
  w.start();
  try {
    await sleep(100);
    fs.rmSync(d, { recursive: true });
    await sleep(50);
    fs.mkdirSync(d);
    await sleep(400); // a rescan tick notices the new directory
    hints.length = 0;
    fs.writeFileSync(path.join(d, 'b.jsonl'), '{}\n');
    assert.ok(await waitFor(() => hints.some((h) => h.endsWith('b.jsonl'))), 'no hint from the recreated root');
  } finally { w.stop(); }
});

test('R16-03 a root removed and recreated at once (same inode number) is watched again', async () => {
  const base = tmp();
  const d = path.join(base, 'root');
  fs.mkdirSync(d);
  const hints = [];
  const w = createWatcher({ roots: [d], coalesceMs: 20, rescanMs: 150, onHint: (h) => { if (h instanceof Set) hints.push(...h); } });
  w.start();
  try {
    await sleep(100);
    fs.rmSync(d, { recursive: true });
    fs.mkdirSync(d);
    await sleep(500);
    hints.length = 0;
    fs.writeFileSync(path.join(d, 'c.jsonl'), '{}\n');
    assert.ok(await waitFor(() => hints.some((h) => h.endsWith('c.jsonl'))), 'no hint from the recreated root');
  } finally { w.stop(); }
});
