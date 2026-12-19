// stats.daily(): per-day trends feed (empty days, archive/live merge, unpriced costs, model caps, clamping).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStats } from '../src/core/stats.js';
import { buildTrends } from '../src/core/trends.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const H = 3_600_000;
const D = 24 * H;
const mk = () => createStats({ now: () => NOW, tzOffsetMin: 0 });
const rt = (o) => JSON.parse(JSON.stringify(o));
let seq = 0;

function use(st, daysAgo = 0, over = {}) {
  seq++;
  return st.addUsage({
    key: `d${seq}`,
    ts: NOW - daysAgo * D - H,
    harness: 'omp',
    provider: 'nim',
    model: 'big',
    project: 'p',
    tokens: { in: 100, out: 50, cacheRead: 30, cacheWrite: 10 },
    apiEquivalentUsd: 1,
    billedUsd: 0.25,
    cacheSavedUsd: 0.1,
    durationMs: 3000,
    ttftMs: 1000,
    speedBasis: 'measured',
    ...over,
  });
}

test('daily: empty days included, oldest first, with null/zero fields and clamped day count', () => {
  const st = mk();
  const res = st.daily(5, NOW);
  assert.equal(res.days, 5);
  assert.equal(res.tz, 0);
  assert.equal(res.from, '2025-06-11');
  assert.equal(res.rows.length, 5);
  assert.equal(res.rows[0].day, '2025-06-11');
  assert.equal(res.rows[4].day, '2025-06-15');
  for (const row of res.rows) {
    assert.equal(row.calls, 0);
    assert.equal(row.errors, 0);
    assert.equal(row.errorRate, null);
    assert.deepEqual(row.tokens, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
    assert.equal(row.apiEquivalentUsd, null);
    assert.equal(row.billedUsd, 0);
    assert.equal(row.pricedCalls, 0);
    assert.equal(row.unpricedCalls, 0);
    assert.equal(row.partial, false);
    assert.equal(row.cacheHit, null);
    assert.equal(row.cacheSavedUsd, null);
    assert.equal(row.speedTps, null);
    assert.equal(row.speedBasis, null);
    assert.deepEqual(row.models, []);
  }
  assert.equal(st.daily(0, NOW).days, 1);
  assert.equal(st.daily(0, NOW).rows.length, 1);
  const max = st.daily(500, NOW);
  assert.equal(max.days, 90);
  assert.equal(max.rows.length, 90);
  assert.equal(st.daily('not-a-number', NOW).days, 30);
  assert.equal(st.daily('', NOW).days, 30);
  assert.equal(st.daily(null, NOW).days, 30);
});

test('daily: totals, priced/unpriced partial logic, cache ratio, errors and measured speed', () => {
  const st = mk();
  use(st, 0, { apiEquivalentUsd: 1, billedUsd: 0.5, cacheSavedUsd: 0.2, ts: NOW - 2 * H });
  use(st, 0, { apiEquivalentUsd: null, billedUsd: null, cacheSavedUsd: null, tokens: { in: 10, out: 5 }, durationMs: undefined, ttftMs: undefined, speedBasis: undefined, ts: NOW - H });
  use(st, 1, { apiEquivalentUsd: 2, billedUsd: 0, cacheSavedUsd: null, ts: NOW - D - H });
  // all-unpriced day, error only
  use(st, 2, { apiEquivalentUsd: null, billedUsd: null, cacheSavedUsd: null, tokens: { in: 0, out: 0 }, durationMs: undefined, ttftMs: undefined, speedBasis: undefined, stopReason: 'error', errorStatus: 429, errorText: 'rate limited', ts: NOW - 2 * D - H });
  // all-unpriced, non-error day
  use(st, 3, { apiEquivalentUsd: null, billedUsd: null, cacheSavedUsd: null, tokens: { in: 7, out: 3 }, durationMs: undefined, ttftMs: undefined, speedBasis: undefined, ts: NOW - 3 * D - H });

  const res = st.daily(5, NOW);
  const byDay = Object.fromEntries(res.rows.map((r) => [r.day, r]));
  const today = byDay['2025-06-15'];
  assert.equal(today.calls, 2);
  assert.equal(today.pricedCalls, 1);
  assert.equal(today.unpricedCalls, 1);
  assert.equal(today.partial, true);
  assert.equal(today.apiEquivalentUsd, 1);
  assert.equal(today.billedUsd, 0.5);
  assert.deepEqual(today.tokens, { in: 110, out: 55, cacheRead: 30, cacheWrite: 10, total: 205 });
  assert.equal(today.cacheSavedUsd, 0.2);
  assert.ok(Math.abs(today.cacheHit - 30 / 150) < 1e-9);
  assert.equal(today.speedBasis, 'measured');
  assert.ok(today.speedTps > 0);
  assert.equal(today.errors, 0);
  assert.equal(today.errorRate, 0);

  const yest = byDay['2025-06-14'];
  assert.equal(yest.calls, 1);
  assert.equal(yest.apiEquivalentUsd, 2);
  assert.equal(yest.partial, false);
  assert.equal(yest.cacheSavedUsd, null);

  const errDay = byDay['2025-06-13'];
  assert.equal(errDay.errors, 1);
  assert.equal(errDay.errorRate, 1);
  assert.equal(errDay.apiEquivalentUsd, null);
  assert.equal(errDay.pricedCalls, 0);
  assert.equal(errDay.unpricedCalls, 1);
  assert.equal(errDay.partial, false);
  assert.equal(errDay.speedTps, null);
  assert.equal(errDay.speedBasis, null);

  const unpriced = byDay['2025-06-12'];
  assert.equal(unpriced.apiEquivalentUsd, null);
  assert.equal(unpriced.billedUsd, 0);
  assert.equal(unpriced.calls, 1);
});

test('daily: archive vs live uses one richer source and never double counts', () => {
  const a = mk();
  use(a, 0, { ts: NOW - 3 * H, apiEquivalentUsd: 1, durationMs: 2000, ttftMs: 500 });
  use(a, 0, { ts: NOW - 2 * H, apiEquivalentUsd: 2, model: 'other', durationMs: 4000, ttftMs: 500 });
  use(a, 1, { ts: NOW - D - H, apiEquivalentUsd: 3 });
  const arch = rt(a.exportArchive(NOW));
  const expected = rt(a.daily(3, NOW));

  const b = mk();
  b.loadArchive(arch);
  assert.deepEqual(rt(b.daily(3, NOW)), expected, 'archive-only matches the exporting instance');

  // A poorer live record must not be added to the richer archive cell for today.
  use(b, 0, { ts: NOW - H, apiEquivalentUsd: 0.5 });
  const afterPoor = rt(b.daily(3, NOW));
  assert.deepEqual(afterPoor.rows[2], expected.rows[2], 'today stays the richer archived cell');
  assert.equal(afterPoor.rows[2].calls, 2);

  // More live calls make live strictly richer than the archive: archive is replaced, not added.
  use(b, 0, { ts: NOW - 5 * H, apiEquivalentUsd: 0.5 });
  use(b, 0, { ts: NOW - 6 * H, apiEquivalentUsd: 0.5 });
  const afterRich = b.daily(3, NOW);
  assert.equal(afterRich.rows[2].calls, 3, 'live 3 calls replace archive 2, never 2+3');
  assert.equal(afterRich.rows[2].pricedCalls, 3);
  assert.ok(Math.abs(afterRich.rows[2].apiEquivalentUsd - 1.5) < 1e-9);
});

test('daily: archive without model cells keeps buckets and reports unknown model fields as null', () => {
  const a = mk();
  use(a, 0);
  const arch = rt(a.exportArchive(NOW));
  delete arch.models;
  const b = mk();
  b.loadArchive(arch);
  const row = b.daily(1, NOW).rows[0];
  assert.equal(row.calls, 1);
  assert.equal(row.tokens.total, 190);
  assert.equal(row.errorRate, null);
  assert.equal(row.speedTps, null);
  assert.equal(row.speedBasis, null);
  assert.equal(row.cacheSavedUsd, null);
});

test('daily: models top 8 by tokens with per-model priced cost and clipped names', () => {
  const st = mk();
  for (let i = 0; i < 10; i++) {
    use(st, 0, {
      model: `m${i}`,
      tokens: { in: 10 + i * 10, out: 0 },
      apiEquivalentUsd: i % 2 === 0 ? i + 1 : null,
      durationMs: undefined,
      ttftMs: undefined,
      speedBasis: undefined,
      ts: NOW - H - i,
    });
  }
  const row = st.daily(1, NOW).rows[0];
  assert.equal(row.models.length, 8);
  const tokens = row.models.map((m) => m.tokens);
  assert.deepEqual(tokens, [...tokens].sort((x, y) => y - x));
  assert.equal(row.models[0].model, 'm9');
  const m9 = row.models.find((m) => m.model === 'm9');
  assert.equal(m9.apiEquivalentUsd, null, 'unpriced model never shows $0');
  assert.equal(m9.calls, 1);
  const m8 = row.models.find((m) => m.model === 'm8');
  assert.equal(m8.apiEquivalentUsd, 9);

  const longName = 'x'.repeat(200);
  const c = mk();
  use(c, 0, { model: longName });
  assert.equal(c.daily(1, NOW).rows[0].models[0].model.length, 120);
});

test('daily: comparisons via trends use the daily rows', () => {
  const st = mk();
  // previous 7 days (days 7..1 ago): 2 calls/day-ish; current 7 days (today..6 ago): 4 calls/day-ish
  for (let i = 0; i < 7; i++) {
    use(st, i + 7, { apiEquivalentUsd: 1, billedUsd: 0, tokens: { in: 100, out: 50 } });
    for (let k = 0; k < 4; k++) use(st, i, { apiEquivalentUsd: 1, billedUsd: 0, tokens: { in: 100, out: 50 }, ts: NOW - i * D - H - k * 1000 });
  }
  const daily = st.daily(60, NOW);
  assert.equal(daily.rows.length, 60);
  const tr = buildTrends(daily, { at: NOW, seriesDays: 30 });
  assert.equal(tr.series.length, 30);
  assert.equal(tr.comparisons.d7.current.calls, 28);
  assert.equal(tr.comparisons.d7.previous.calls, 7);
  assert.equal(tr.comparisons.d7.deltas.callsPct, 300);
  assert.equal(tr.comparisons.d7.current.tokens, 28 * 150);
  assert.equal(tr.comparisons.d7.deltas.tokensPct, 300);
  assert.equal(tr.comparisons.d7.deltas.apiPct, 300);
  assert.equal(tr.comparisons.d30.previous.calls, 0);
  assert.equal(tr.comparisons.d30.deltas.callsPct, null);
  assert.ok(tr.models.length > 0);
});
