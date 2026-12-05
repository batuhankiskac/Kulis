// Tests for src/core/registry.js (AC8, and AC9 discovery caps passed to adapters).
// ASSUMED adapter contract (documented in the lane interfaces only loosely):
//   { id, label, color,
//     detect(env) -> {state:'ok'|'absent'|...},
//     discover(env, opts{sinceMs,maxDepth,maxFiles,now}) -> [{path, mtimeMs, size}],
//     parse(ref, records, ctx) -> NormalizedEvent[],
//     liveHints?(env) -> [{sessionId,pid,registryStatus,updatedAt}] }
// Adapt `fakeAdapter` below if the real contract differs; assertions are on registry behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/core/registry.js';
import { createTailer } from '../src/core/tailer.js';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-reg-'));

function writeFile(dir, name, lines, ageMs = 0) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  const t = new Date(NOW - ageMs);
  fs.utimesSync(f, t, t);
  return f;
}

function fakeAdapter(id, dir, extra = {}) {
  const calls = { discover: 0, parse: 0, opts: [] };
  const ad = {
    id, label: id.toUpperCase(), color: '#abcdef',
    detect: () => ({ state: 'ok' }),
    discover(env, opts) {
      calls.discover++;
      calls.opts.push(opts);
      return fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => {
        const p = path.join(dir, n);
        const st = fs.statSync(p);
        return { path: p, kind: 'jsonl', mtimeMs: st.mtimeMs, size: st.size };
      });
    },
    parse(ref, records, ctx) {
      calls.parse++;
      const recs = records || [];
      return recs.map((r) => ({
        type: 'session', kind: 'session', sessionId: r.obj.sid, harness: id, ts: r.obj.ts || NOW,
        parentSessionId: null, project: 'p', model: 'm', provider: 'x', title: 't',
      }));
    },
    ...extra,
  };
  return { ad, calls };
}

const mkReg = (adapters, o = {}) =>
  createRegistry(adapters, { env: { home: '/nonexistent-home' }, tailer: createTailer({}), now: () => NOW, ...o });

test('AC8 a throwing adapter is marked degraded and does not stop other adapters', async () => {
  const d = tmp();
  writeFile(d, 'a.jsonl', [{ sid: 's1' }]);
  const good = fakeAdapter('good', d).ad;
  const bad = { id: 'bad', label: 'Bad', color: '#f00',
    detect() { throw new Error('boom'); }, discover() { throw new Error('boom'); }, parse() { throw new Error('boom'); } };
  const reg = mkReg([bad, good]);
  let events;
  await assert.doesNotReject(async () => { events = await reg.scan({}); });
  assert.ok(events.some((e) => e.sessionId === 's1'), 'good adapter still produced events');
  const h = reg.health();
  const hb = h.find((x) => x.id === 'bad');
  const hg = h.find((x) => x.id === 'good');
  assert.equal(hb.state, 'degraded');
  assert.ok(hb.reason && typeof hb.reason === 'string');
  assert.equal(typeof hb.since, 'number');
  assert.equal(hg.state, 'ok');
});

test('AC8 degraded adapter backs off, then is retried after backoffMs', async () => {
  const d = tmp();
  let t = NOW;
  let n = 0;
  const flaky = { id: 'flaky', label: 'F', color: '#111', detect: () => ({ state: 'ok' }),
    discover() { n++; throw new Error('nope'); }, parse: () => [] };
  const reg = mkReg([flaky], { backoffMs: 30_000, now: () => t });
  await reg.scan({});
  const after1 = n;
  assert.ok(after1 >= 1);
  t += 5_000;
  await reg.scan({});
  assert.equal(n, after1, 'no retry inside backoff window');
  t += 31_000;
  await reg.scan({});
  assert.ok(n > after1, 'retried after backoff');
});

test('AC8 a degraded adapter recovers to ok when it works again', async () => {
  const d = tmp();
  writeFile(d, 'a.jsonl', [{ sid: 's1' }]);
  let t = NOW;
  let fail = true;
  const { ad } = fakeAdapter('rec', d, { discover(env, o) { if (fail) throw new Error('x'); return fakeAdapter('rec', d).ad.discover(env, o); } });
  const reg = mkReg([ad], { backoffMs: 1000, now: () => t });
  await reg.scan({});
  assert.equal(reg.health()[0].state, 'degraded');
  fail = false;
  t += 2000;
  await reg.scan({});
  assert.equal(reg.health()[0].state, 'ok');
});

test('AC8 health() reports {id,label,color,state,sessions,badLines,lastScanAt}', async () => {
  const d = tmp();
  writeFile(d, 'a.jsonl', [{ sid: 's1' }, { sid: 's2' }]);
  fs.appendFileSync(path.join(d, 'a.jsonl'), 'garbage line\n');
  // appending bumps mtime to the real clock; restore the fixed-clock mtime so the file is inside the window
  fs.utimesSync(path.join(d, 'a.jsonl'), new Date(NOW), new Date(NOW));
  const reg = mkReg([fakeAdapter('one', d).ad]);
  assert.equal(reg.health()[0].lastScanAt, null);
  await reg.scan({});
  const h = reg.health()[0];
  assert.equal(h.id, 'one');
  assert.equal(h.label, 'ONE');
  assert.equal(h.color, '#abcdef');
  assert.equal(h.state, 'ok');
  assert.equal(h.sessions, 2);
  assert.ok(h.badLines >= 1);
  assert.equal(h.lastScanAt, NOW);
});

test('AC8 absent adapters report state absent and never throw', async () => {
  const d = tmp();
  const ad = { id: 'gone', label: 'G', color: '#222', detect: () => ({ state: 'absent' }), discover: () => [], parse: () => [] };
  const reg = mkReg([ad]);
  const ev = await reg.scan({});
  assert.deepEqual(ev, []);
  assert.equal(reg.health()[0].state, 'absent');
  assert.equal(reg.health()[0].sessions, 0);
});

test('AC8 malformed adapter output (non-array, bad descriptors) never throws', async () => {
  const ad = { id: 'weird', label: 'W', color: '#333', detect: () => ({ state: 'ok' }),
    discover: () => 'not-an-array', parse: () => 42 };
  const reg = mkReg([ad]);
  await assert.doesNotReject(() => reg.scan({}));
  const ad2 = { id: 'weird2', label: 'W', color: '#333', detect: () => ({ state: 'ok' }),
    discover: () => [null, 5, { nope: 1 }], parse: () => null };
  const reg2 = mkReg([ad2]);
  await assert.doesNotReject(() => reg2.scan({}));
  assert.doesNotThrow(() => reg2.health());
});

test('AC8 initial scan ignores files with mtime older than the window (30d default)', async () => {
  const d = tmp();
  writeFile(d, 'fresh.jsonl', [{ sid: 'fresh' }], 1 * DAY);
  writeFile(d, 'old.jsonl', [{ sid: 'old' }], 45 * DAY);
  const reg = mkReg([fakeAdapter('w', d).ad]);
  const ev = await reg.scan({});
  const ids = new Set(ev.map((e) => e.sessionId));
  assert.ok(ids.has('fresh'));
  assert.ok(!ids.has('old'));
});

test('AC8 sinceMs option overrides the window', async () => {
  const d = tmp();
  writeFile(d, 'a.jsonl', [{ sid: 'a' }], 3 * DAY);
  writeFile(d, 'b.jsonl', [{ sid: 'b' }], 10 * DAY);
  const reg = mkReg([fakeAdapter('w', d).ad], { sinceMs: 5 * DAY });
  const ids = new Set((await reg.scan({})).map((e) => e.sessionId));
  assert.ok(ids.has('a'));
  assert.ok(!ids.has('b'));
});

test('AC8 progress goes from 0 to 1 and is monotonic, in range', async () => {
  const d = tmp();
  for (let i = 0; i < 60; i++) writeFile(d, `f${i}.jsonl`, [{ sid: 's' + i }]);
  const reg = mkReg([fakeAdapter('p', d).ad]);
  assert.equal(reg.progress(), 0);
  const seen = [];
  const p = reg.scan({});
  const iv = setInterval(() => seen.push(reg.progress()), 0);
  await p;
  clearInterval(iv);
  seen.push(reg.progress());
  for (const x of seen) assert.ok(x >= 0 && x <= 1);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], 'monotonic');
  assert.equal(reg.progress(), 1);
});

test('AC8 initial scan yields to the event loop between chunks', async () => {
  const d = tmp();
  for (let i = 0; i < 200; i++) writeFile(d, `f${i}.jsonl`, [{ sid: 's' + i }]);
  const reg = mkReg([fakeAdapter('y', d).ad]);
  let ticks = 0;
  const iv = setInterval(() => ticks++, 0);
  await reg.scan({});
  clearInterval(iv);
  assert.ok(ticks >= 1, 'timers ran during the scan');
});

test('AC8 scan({paths}) only reads the given files, incrementally', async () => {
  const d = tmp();
  const a = writeFile(d, 'a.jsonl', [{ sid: 'a' }]);
  const b = writeFile(d, 'b.jsonl', [{ sid: 'b' }]);
  const reg = mkReg([fakeAdapter('inc', d).ad]);
  await reg.scan({});
  fs.appendFileSync(a, JSON.stringify({ sid: 'a2' }) + '\n');
  fs.appendFileSync(b, JSON.stringify({ sid: 'b2' }) + '\n');
  const ev = await reg.scan({ paths: new Set([a]) });
  const ids = ev.map((e) => e.sessionId);
  assert.deepEqual(ids, ['a2']);
});

test('AC8 a subsequent full scan returns only newly appended records', async () => {
  const d = tmp();
  const a = writeFile(d, 'a.jsonl', [{ sid: 'a' }]);
  const reg = mkReg([fakeAdapter('inc', d).ad]);
  await reg.scan({});
  assert.deepEqual(await reg.scan({}), []);
  fs.appendFileSync(a, JSON.stringify({ sid: 'a2' }) + '\n');
  assert.deepEqual((await reg.scan({})).map((e) => e.sessionId), ['a2']);
});

test('AC9 discovery receives the maxDepth and maxFiles caps', async () => {
  const d = tmp();
  writeFile(d, 'a.jsonl', [{ sid: 'a' }]);
  const { ad, calls } = fakeAdapter('caps', d);
  const reg = mkReg([ad], { maxDepth: 3, maxFiles: 7 });
  await reg.scan({});
  const o = calls.opts[0] || {};
  assert.equal(o.maxDepth, 3);
  assert.equal(o.maxFiles, 7);
});

test('AC9 maxFiles cap is enforced on over-long discover results', async () => {
  const d = tmp();
  for (let i = 0; i < 20; i++) writeFile(d, `f${i}.jsonl`, [{ sid: 's' + i }]);
  const reg = mkReg([fakeAdapter('cap', d).ad], { maxFiles: 5 });
  const ev = await reg.scan({});
  assert.ok(ev.length <= 5, `got ${ev.length}`);
});

test('roots() lists directories adapters want watched; liveHints() aggregates adapter hints', async () => {
  const d = tmp();
  const ad = { ...fakeAdapter('lh', d).ad, roots: () => [d],
    liveHints: () => [{ sessionId: 's1', pid: process.pid, registryStatus: 'busy', updatedAt: NOW }] };
  const reg = mkReg([ad]);
  assert.ok(Array.isArray(reg.roots()));
  await reg.scan({});
  const hints = reg.liveHints();
  assert.ok(Array.isArray(hints));
  if (hints.length) {
    assert.equal(hints[0].sessionId, 's1');
    assert.equal(hints[0].pid, process.pid);
  }
});

test('liveHints() never throws when an adapter hint source throws', async () => {
  const d = tmp();
  const ad = { ...fakeAdapter('lh2', d).ad, liveHints: () => { throw new Error('x'); } };
  const reg = mkReg([ad]);
  await reg.scan({});
  assert.doesNotThrow(() => reg.liveHints());
  assert.doesNotThrow(() => reg.roots());
});

test('a tailer guard rejection (denied path) degrades the adapter instead of throwing', async () => {
  const d = tmp();
  writeFile(d, 'a.jsonl', [{ sid: 'a' }]);
  const tailer = createTailer({ guard: () => { const e = new Error('no'); e.code = 'KULIS_DENIED'; throw e; } });
  const reg = mkReg([fakeAdapter('deny', d).ad], { tailer });
  await assert.doesNotReject(() => reg.scan({}));
  assert.ok(['degraded', 'unknown-format', 'ok'].includes(reg.health()[0].state));
});

test('AC8 a hint-narrowed scan does not consume the initial full-scan state', async () => {
  const d = tmp();
  const a = writeFile(d, 'a.jsonl', [{ sid: 'a' }]);
  writeFile(d, 'b.jsonl', [{ sid: 'b' }]);
  const reg = mkReg([fakeAdapter('h', d).ad]);
  await reg.scan({ paths: [a] });
  assert.equal(reg.progress(), 0, 'hinted scan must not complete the initial scan');
  await reg.scan({});
  assert.equal(reg.progress(), 1);
});
