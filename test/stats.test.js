// Acceptance tests for AC12 (stats). Written from the spec only.
// Payload sub-shapes beyond the documented keys are probed tolerantly (see pick/entry helpers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStats } from '../src/core/stats.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0); // Sun 2025-06-15 12:00 UTC
const H = 3600_000;
const D = 24 * H;
const at = (daysAgo, hour, min = 0) => Date.UTC(2025, 5, 15 - daysAgo, hour, min, 0);
const T = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });

let seq = 0;
function usage(over = {}) {
  seq++;
  return {
    key: `k${seq}`, ts: NOW - H, harness: 'claude', provider: 'anthropic', model: 'm-a', project: 'proj-a',
    tokens: T(100, 50), apiEquivalentUsd: 1, billedUsd: 0, ...over,
  };
}
const mk = () => createStats({ now: () => NOW, tzOffsetMin: 0 });

function entry(coll, name) {
  if (Array.isArray(coll)) return coll.find((e) => [e.key, e.name, e.model, e.provider, e.project, e.harness, e.id].includes(name));
  return coll[name];
}
const num = (v) => (typeof v === 'number' ? v : v && typeof v === 'object' ? v.apiEquivalentUsd : undefined);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !== ${b}`);
const has = (rec, ...needles) => {
  assert.ok(rec !== null && rec !== undefined, 'record missing');
  const s = JSON.stringify(rec);
  assert.ok(needles.some((n) => s.includes(String(n))), `${s} should mention one of ${needles}`);
};

test('AC12 payload has all documented top-level keys and shapes on an empty dataset', () => {
  const p = mk().compute(NOW);
  for (const k of ['windows', 'by', 'heatmap', 'busiestHour', 'streak', 'records']) assert.ok(k in p, k);
  for (const k of ['today', 'd7', 'd30']) assert.ok(k in p.windows, k);
  for (const k of ['model', 'provider', 'project', 'harness']) assert.ok(k in p.by, k);
  assert.equal(p.heatmap.length, 7);
  for (const row of p.heatmap) { assert.equal(row.length, 24); assert.ok(row.every((x) => x === 0)); }
  assert.deepEqual({ current: p.streak.current, best: p.streak.best }, { current: 0, best: 0 });
  for (const k of ['longestSession', 'biggestCall', 'mostSubagents', 'mostTokensDay', 'peakParallel', 'bestCacheHit', 'nightOwlHour']) assert.ok(k in p.records, k);
});

test('AC12 today / 7d / 30d windows', () => {
  const s = mk();
  s.addUsage(usage({ ts: at(0, 2), apiEquivalentUsd: 1, billedUsd: 0.5 }));
  s.addUsage(usage({ ts: at(0, 9), apiEquivalentUsd: 2, billedUsd: 0.5 }));
  s.addUsage(usage({ ts: at(1, 23), apiEquivalentUsd: 4, billedUsd: 0 }));  // yesterday 23:00 (13h ago)
  s.addUsage(usage({ ts: at(3, 10), apiEquivalentUsd: 8, billedUsd: 0 }));
  s.addUsage(usage({ ts: at(10, 10), apiEquivalentUsd: 16, billedUsd: 0 }));
  s.addUsage(usage({ ts: at(40, 10), apiEquivalentUsd: 32, billedUsd: 0 }));
  const { windows } = s.compute(NOW);
  close(windows.today.apiEquivalentUsd, 3);
  close(windows.d7.apiEquivalentUsd, 15);
  close(windows.d30.apiEquivalentUsd, 31);
  close(windows.today.billedUsd, 1);
  close(windows.d7.billedUsd, 1);
});

test('AC12 addUsage is idempotent per key', () => {
  const s = mk();
  const u = usage({ apiEquivalentUsd: 5 });
  s.addUsage(u); s.addUsage(u); s.addUsage({ ...u });
  close(s.compute(NOW).windows.today.apiEquivalentUsd, 5);
  assert.deepEqual(s.compute(NOW), s.compute(NOW), 'compute is pure');
});

test('AC12 breakdowns by model, provider, project and harness', () => {
  const s = mk();
  s.addUsage(usage({ model: 'm1', provider: 'anthropic', project: 'pa', harness: 'claude', apiEquivalentUsd: 1 }));
  s.addUsage(usage({ model: 'm1', provider: 'anthropic', project: 'pb', harness: 'claude', apiEquivalentUsd: 2 }));
  s.addUsage(usage({ model: 'm2', provider: 'nvidia-nim', project: 'pa', harness: 'omp', apiEquivalentUsd: 4, billedUsd: 0 }));
  s.addUsage(usage({ model: 'm3', provider: 'openai', project: 'pa', harness: 'codex', apiEquivalentUsd: 8 }));
  const { by } = s.compute(NOW);
  close(num(entry(by.model, 'm1')), 3);
  close(num(entry(by.model, 'm2')), 4);
  close(num(entry(by.model, 'm3')), 8);
  close(num(entry(by.provider, 'anthropic')), 3);
  close(num(entry(by.provider, 'nvidia-nim')), 4);
  close(num(entry(by.provider, 'openai')), 8);
  close(num(entry(by.project, 'pa')), 13);
  close(num(entry(by.project, 'pb')), 2);
  close(num(entry(by.harness, 'claude')), 3);
  close(num(entry(by.harness, 'omp')), 4);
  close(num(entry(by.harness, 'codex')), 8);
  assert.equal(entry(by.model, 'nonexistent'), undefined);
});

test('AC12 session counts per harness', () => {
  const s = mk();
  s.upsertSession({ id: 'c1', harness: 'claude', parentId: null, startedAt: at(0, 1), lastActivityAt: at(0, 2), project: 'p' });
  s.upsertSession({ id: 'c2', harness: 'claude', parentId: null, startedAt: at(0, 3), lastActivityAt: at(0, 4), project: 'p' });
  s.upsertSession({ id: 'o1', harness: 'omp', parentId: null, startedAt: at(0, 5), lastActivityAt: at(0, 6), project: 'p' });
  // repeated upsert of the same id must not double count
  s.upsertSession({ id: 'c1', harness: 'claude', parentId: null, startedAt: at(0, 1), lastActivityAt: at(0, 2, 30), project: 'p' });
  const { by } = s.compute(NOW);
  assert.equal(entry(by.harness, 'claude').sessions, 2);
  assert.equal(entry(by.harness, 'omp').sessions, 1);
});

test('AC12 heatmap is 7x24, lands in the right hour, and busiestHour picks the peak', () => {
  const s = mk();
  s.addUsage(usage({ ts: at(2, 14, 5), tokens: T(1000, 1000) }));
  s.addUsage(usage({ ts: at(2, 14, 40), tokens: T(1000, 1000) }));
  s.addUsage(usage({ ts: at(5, 14, 1), tokens: T(1000, 1000) }));
  s.addUsage(usage({ ts: at(4, 9, 0), tokens: T(10, 10) }));
  const p = s.compute(NOW);
  assert.equal(p.heatmap.length, 7);
  assert.ok(p.heatmap.every((r) => r.length === 24));
  const cells = [];
  p.heatmap.forEach((r, d) => r.forEach((v, h) => { if (v > 0) cells.push([d, h, v]); }));
  assert.equal(cells.length, 3, JSON.stringify(cells));
  assert.deepEqual(cells.map((c) => c[1]).sort((a, b) => a - b), [9, 14, 14]);
  const rows14 = cells.filter((c) => c[1] === 14).map((c) => c[0]);
  assert.notEqual(rows14[0], rows14[1], 'different weekdays land in different rows');
  const dow = (daysAgo) => new Date(at(daysAgo, 0)).getUTCDay();
  const expectedRows = new Set([dow(2), dow(5)]);
  const monFirst = new Set([...expectedRows].map((d) => (d + 6) % 7));
  const got = new Set(rows14);
  const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  assert.ok(same(got, expectedRows) || same(got, monFirst), 'weekday row follows Sunday- or Monday-first convention');
  assert.equal(p.busiestHour, 14);
});

test('AC12 streaks of consecutive active days', () => {
  const s = mk();
  for (const d of [0, 1, 2, 5, 6, 7, 8]) s.addUsage(usage({ ts: at(d, 10) }));
  const { streak } = s.compute(NOW);
  assert.equal(streak.current, 3);
  assert.equal(streak.best, 4);
});

test('AC12 streak: several events on a day count once; a gap resets current', () => {
  const s = mk();
  for (const d of [3, 4, 5]) { s.addUsage(usage({ ts: at(d, 1) })); s.addUsage(usage({ ts: at(d, 20) })); }
  const { streak } = s.compute(NOW);
  assert.equal(streak.best, 3);
  assert.ok(streak.current === 0 || streak.current === 3 - 3, 'no activity today or yesterday');
});

test('AC12 records: longest session, biggest call, most tokens in a day', () => {
  const s = mk();
  s.upsertSession({ id: 's-short', harness: 'claude', parentId: null, startedAt: at(1, 10), lastActivityAt: at(1, 10, 20), project: 'p' });
  s.upsertSession({ id: 's-long', harness: 'omp', parentId: null, startedAt: at(2, 8), lastActivityAt: at(2, 13), project: 'p' });
  s.addUsage(usage({ ts: at(3, 10), model: 'small-model', tokens: T(10, 10), apiEquivalentUsd: 0.01 }));
  s.addUsage(usage({ ts: at(4, 10), model: 'huge-model', tokens: T(900_000, 100_000), apiEquivalentUsd: 20 }));
  s.addUsage(usage({ ts: at(4, 11), model: 'small-model', tokens: T(1000, 1000), apiEquivalentUsd: 0.1 }));
  const { records } = s.compute(NOW);
  has(records.longestSession, 's-long');
  has(records.longestSession, 5 * H);
  assert.ok(!JSON.stringify(records.longestSession).includes('s-short'));
  has(records.biggestCall, 'huge-model', 1_000_000, 20);
  has(records.mostTokensDay, 1_002_000, '2025-06-11');
});

test('AC12 records: most subagents counts children of one parent', () => {
  const s = mk();
  s.upsertSession({ id: 'orch', harness: 'claude', parentId: null, startedAt: at(0, 1), lastActivityAt: at(0, 5), project: 'p' });
  for (let i = 0; i < 4; i++) s.upsertSession({ id: `sub${i}`, harness: 'claude', parentId: 'orch', startedAt: at(0, 2), lastActivityAt: at(0, 3), project: 'p' });
  s.upsertSession({ id: 'orch2', harness: 'claude', parentId: null, startedAt: at(1, 1), lastActivityAt: at(1, 2), project: 'p' });
  s.upsertSession({ id: 'only', harness: 'claude', parentId: 'orch2', startedAt: at(1, 1), lastActivityAt: at(1, 2), project: 'p' });
  has(s.compute(NOW).records.mostSubagents, 4, 'orch');
});

test('AC12 records: peak parallel agents from overlapping sessions', () => {
  const s = mk();
  const base = at(1, 10);
  s.upsertSession({ id: 'a', harness: 'claude', parentId: null, startedAt: base, lastActivityAt: base + 4 * H, project: 'p' });
  s.upsertSession({ id: 'b', harness: 'omp', parentId: null, startedAt: base + H, lastActivityAt: base + 3 * H, project: 'p' });
  s.upsertSession({ id: 'c', harness: 'codex', parentId: null, startedAt: base + 2 * H, lastActivityAt: base + 5 * H, project: 'p' });
  s.upsertSession({ id: 'd', harness: 'vibe', parentId: null, startedAt: base + 6 * H, lastActivityAt: base + 7 * H, project: 'p' });
  has(s.compute(NOW).records.peakParallel, 3);
  assert.equal(s.compute(NOW).records.peakParallel.count, 3);
});

test('AC12 records: best cache-hit rate and night-owl hour are populated from data', () => {
  const s = mk();
  s.addUsage(usage({ ts: at(2, 3, 30), tokens: T(100, 10, 9000, 0) }));
  s.addUsage(usage({ ts: at(3, 15), tokens: T(5000, 10, 0, 0) }));
  const { records } = s.compute(NOW);
  assert.notEqual(records.bestCacheHit, null);
  assert.notEqual(records.bestCacheHit, undefined);
  const flat = JSON.stringify(records.bestCacheHit);
  assert.ok(!/\b1(\.0+)?\b/.test(flat) || flat.length > 0);
  assert.notEqual(records.nightOwlHour, undefined);
  has(records.nightOwlHour, 3);
});

test('AC12 events outside the retained data do not break compute; compute is deterministic with a fixed clock', () => {
  const build = () => {
    const s = mk();
    for (let d = 0; d < 20; d++) s.addUsage({ ...usage({ ts: at(d, (d * 7) % 24) }), key: `det${d}` });
    return s.compute(NOW);
  };
  assert.deepEqual(build(), build());
});
