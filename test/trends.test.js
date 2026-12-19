// buildTrends(): pure series/comparison/mover maths, null/zero bases, malformed input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTrends } from '../src/core/trends.js';

// offset 0 = today, -1 = yesterday, ...
const dayLabel = (offset) => new Date(Date.UTC(2025, 5, 15 + offset)).toISOString().slice(0, 10);
const row = (offset, over = {}) => ({
  day: dayLabel(offset),
  calls: 1,
  errors: 0,
  errorRate: 0,
  tokens: { in: 100, out: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
  apiEquivalentUsd: 1,
  billedUsd: 0,
  pricedCalls: 1,
  unpricedCalls: 0,
  partial: false,
  cacheHit: 0.2,
  cacheSavedUsd: null,
  speedTps: 100,
  speedBasis: 'measured',
  models: [{ model: 'm', tokens: 150, apiEquivalentUsd: 1, calls: 1 }],
  ...over,
});
// n contiguous days, oldest first, offsets -(n-1)..0
const seriesRows = (n, fn) => Array.from({ length: n }, (_, i) => fn(i - (n - 1), i));
const emptyRow = (offset) =>
  row(offset, {
    calls: 0,
    errors: 0,
    errorRate: null,
    tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    apiEquivalentUsd: null,
    pricedCalls: 0,
    unpricedCalls: 0,
    partial: false,
    cacheHit: null,
    speedTps: null,
    speedBasis: null,
    models: [],
  });

test('buildTrends: malformed / empty input never throws and yields empty null-metric output', () => {
  for (const bad of [undefined, null, 5, 'x', [], {}, { rows: null }, { rows: 'nope' }, { rows: [null, 3, {}, { day: 'x' }] }]) {
    const tr = buildTrends(bad, { at: 12345 });
    assert.equal(tr.generatedAt, 12345);
    assert.deepEqual(tr.series, []);
    assert.deepEqual(tr.models, []);
    for (const k of ['d7', 'd30']) {
      const c = tr.comparisons[k];
      assert.deepEqual(c.current, { tokens: 0, apiEquivalentUsd: null, calls: 0, errors: 0, errorRate: null, cacheHit: null, speedTps: null });
      assert.deepEqual(c.previous, c.current);
      assert.deepEqual(c.deltas, { tokensPct: null, apiPct: null, callsPct: null, errorRatePts: null, cacheHitPts: null, speedPct: null });
    }
  }
});

test('buildTrends: series takes the last seriesDays rows and preserves fields', () => {
  const rows = seriesRows(10, (off) => row(off, { calls: 10 + off })); // calls 1..10
  const tr = buildTrends({ rows }, { at: 99, seriesDays: 3 });
  assert.equal(tr.series.length, 3);
  assert.equal(tr.series[2].day, dayLabel(0));
  assert.equal(tr.series[2].calls, 10);
  assert.equal(tr.series[0].calls, 8);
  assert.equal(tr.series[0].tokens, 150);
  assert.equal(tr.series[0].apiEquivalentUsd, 1);
  assert.equal(tr.series[0].errorRate, 0);
  assert.equal(tr.series[0].cacheHit, 0.2);
  assert.equal(tr.series[0].speedTps, 100);
  const all = buildTrends({ rows }, { at: 99, seriesDays: 100 });
  assert.equal(all.series.length, 10);
  const none = buildTrends({ rows }, { at: 99, seriesDays: 0 });
  assert.equal(none.series.length, 0);
});

test('buildTrends: d7/d30 comparisons, percent deltas and null/zero bases', () => {
  const rows = seriesRows(14, (off) =>
    off <= -7
      ? row(off, {
          calls: 10,
          errors: 1,
          errorRate: 0.1,
          tokens: { in: 60, out: 40, cacheRead: 0, cacheWrite: 0, total: 100 },
          apiEquivalentUsd: 10,
          cacheHit: 0.2,
          speedTps: 50,
        })
      : row(off, {
          calls: 15,
          errors: 3,
          errorRate: 0.2,
          tokens: { in: 90, out: 60, cacheRead: 0, cacheWrite: 0, total: 150 },
          apiEquivalentUsd: 15,
          cacheHit: 0.3,
          speedTps: 75,
        }),
  );
  const tr = buildTrends({ rows }, { at: 1 });
  const d7 = tr.comparisons.d7;
  assert.equal(d7.current.calls, 15 * 7);
  assert.equal(d7.previous.calls, 10 * 7);
  assert.equal(d7.current.tokens, 150 * 7);
  assert.equal(d7.previous.tokens, 100 * 7);
  assert.equal(d7.current.apiEquivalentUsd, 105);
  assert.equal(d7.current.errorRate, 0.2);
  assert.equal(d7.current.cacheHit, 0.3);
  assert.equal(d7.current.speedTps, 75);
  assert.equal(d7.deltas.tokensPct, 50);
  assert.equal(d7.deltas.apiPct, 50);
  assert.equal(d7.deltas.callsPct, 50);
  assert.equal(d7.deltas.errorRatePts, 10);
  assert.equal(d7.deltas.cacheHitPts, 10);
  assert.equal(d7.deltas.speedPct, 50);

  // d30: current has all 14 rows, previous is empty.
  const d30 = tr.comparisons.d30;
  assert.equal(d30.current.calls, 15 * 7 + 10 * 7);
  assert.equal(d30.previous.calls, 0);
  assert.equal(d30.deltas.callsPct, null);
  assert.equal(d30.deltas.tokensPct, null);
  assert.equal(d30.deltas.apiPct, null);
  assert.equal(d30.deltas.speedPct, null);
  assert.equal(d30.deltas.errorRatePts, null);
  assert.equal(d30.deltas.cacheHitPts, null);
});

test('buildTrends: zero bases stay null for percent deltas, partial unpriced current, null rates', () => {
  const prevZero = emptyRow(-8);
  const rows = seriesRows(14, (off) =>
    off <= -7
      ? row(off, { ...prevZero, day: dayLabel(off), apiEquivalentUsd: null })
      : row(off, {
          calls: 1,
          errors: 0,
          errorRate: 0,
          tokens: { in: 10, out: 0, cacheRead: 0, cacheWrite: 0, total: 10 },
          apiEquivalentUsd: null,
          cacheHit: 0.5,
          speedTps: 120,
          models: [{ model: 'x', tokens: 10, apiEquivalentUsd: null, calls: 1 }],
        }),
  );
  const d7 = buildTrends({ rows }).comparisons.d7;
  assert.equal(d7.previous.calls, 0);
  assert.equal(d7.previous.tokens, 0);
  assert.equal(d7.previous.apiEquivalentUsd, null);
  assert.equal(d7.previous.errorRate, null);
  assert.equal(d7.previous.cacheHit, null);
  assert.equal(d7.previous.speedTps, null);
  assert.equal(d7.current.apiEquivalentUsd, null);
  assert.equal(d7.deltas.callsPct, null);
  assert.equal(d7.deltas.tokensPct, null);
  assert.equal(d7.deltas.apiPct, null);
  assert.equal(d7.deltas.errorRatePts, null);
  assert.equal(d7.deltas.cacheHitPts, null);
  assert.equal(d7.deltas.speedPct, null);

  // A known previous api base of 0 is a zero base too (never Infinity).
  const rows2 = seriesRows(14, (off) =>
    off <= -7
      ? row(off, { apiEquivalentUsd: 0, tokens: { total: 1 } })
      : row(off, { apiEquivalentUsd: 5, tokens: { total: 1 } }),
  );
  assert.equal(buildTrends({ rows: rows2 }).comparisons.d7.deltas.apiPct, null);
});

test('buildTrends: cacheHit/speedTps are token-weighted within a period, falling back to calls/mean', () => {
  const a = row(-1, { tokens: { in: 100, out: 0, cacheRead: 0, cacheWrite: 0, total: 100 }, cacheHit: 0.2, speedTps: 100, calls: 1 });
  const b = row(0, { tokens: { in: 300, out: 0, cacheRead: 0, cacheWrite: 0, total: 300 }, cacheHit: 0.6, speedTps: 200, calls: 5 });
  const cur = buildTrends({ rows: [a, b] }).comparisons.d7.current;
  assert.ok(Math.abs(cur.cacheHit - (0.2 * 100 + 0.6 * 300) / 400) < 1e-9);
  assert.ok(Math.abs(cur.speedTps - (100 * 100 + 200 * 300) / 400) < 1e-9);

  // No token weights: calls-weighted.
  const c = row(-1, { tokens: { total: 0 }, cacheHit: 0.2, speedTps: 100, calls: 1 });
  const d = row(0, { tokens: { total: 0 }, cacheHit: 0.6, speedTps: 200, calls: 3 });
  const cur2 = buildTrends({ rows: [c, d] }).comparisons.d7.current;
  assert.ok(Math.abs(cur2.cacheHit - (0.2 * 1 + 0.6 * 3) / 4) < 1e-9);
  assert.ok(Math.abs(cur2.speedTps - (100 * 1 + 200 * 3) / 4) < 1e-9);

  // Neither weight available: plain mean of the non-null values.
  const e = row(-1, { tokens: { total: 0 }, cacheHit: 0.2, speedTps: 100, calls: 0 });
  const f = row(0, { tokens: { total: 0 }, cacheHit: 0.6, speedTps: 200, calls: 0 });
  const cur3 = buildTrends({ rows: [e, f] }).comparisons.d7.current;
  assert.ok(Math.abs(cur3.cacheHit - 0.4) < 1e-9);
  assert.ok(Math.abs(cur3.speedTps - 150) < 1e-9);
});

test('buildTrends: model movers top 10 by current tokens, shares and deltas', () => {
  const curModels = [];
  for (let i = 1; i <= 12; i++) curModels.push({ model: `m${i}`, tokens: i * 10, apiEquivalentUsd: i % 2 ? i : null, calls: 1 });
  const rows = seriesRows(14, (off) => {
    if (off === -7) return row(off, { tokens: { total: 1000 }, models: [{ model: 'dropped', tokens: 100, apiEquivalentUsd: 2, calls: 1 }] });
    if (off === 0) return row(off, { tokens: { total: 1000 }, models: curModels });
    return emptyRow(off);
  });
  const tr = buildTrends({ rows });
  assert.equal(tr.models.length, 10);
  assert.equal(tr.models[0].model, 'm12');
  assert.equal(tr.models[0].tokens, 120);
  assert.equal(tr.models[0].previousTokens, 0);
  assert.equal(tr.models[0].tokenSharePct, 12);
  assert.equal(tr.models[0].shareDeltaPts, 12);
  assert.equal(tr.models[0].apiEquivalentUsd, null, 'm12 is unpriced');
  assert.equal(tr.models[1].model, 'm11');
  assert.equal(tr.models[1].apiEquivalentUsd, 11);
  assert.equal(tr.models[2].model, 'm10');
  assert.equal(tr.models[2].apiEquivalentUsd, null, 'unpriced model cost stays null');
  assert.equal(tr.models.find((m) => m.model === 'm1'), undefined, 'top 10 by current tokens excludes m1 and m2');

  // With few current models a vanishing model is still a mover.
  const rows2 = seriesRows(14, (off) => {
    if (off === -7) return row(off, { tokens: { total: 200 }, models: [{ model: 'old', tokens: 200, apiEquivalentUsd: 1, calls: 2 }] });
    if (off === 0) return row(off, { tokens: { total: 100 }, models: [{ model: 'new', tokens: 100, apiEquivalentUsd: 1, calls: 1 }] });
    return emptyRow(off);
  });
  const tr2 = buildTrends({ rows: rows2 });
  assert.equal(tr2.models.length, 2);
  const nu = tr2.models.find((m) => m.model === 'new');
  const old = tr2.models.find((m) => m.model === 'old');
  assert.equal(nu.tokenSharePct, 100);
  assert.equal(nu.shareDeltaPts, 100);
  assert.equal(old.tokens, 0);
  assert.equal(old.previousTokens, 200);
  assert.equal(old.tokenSharePct, 0);
  assert.equal(old.shareDeltaPts, -100);
  assert.equal(old.apiEquivalentUsd, null);
});

test('buildTrends: unsorted rows and missing token components still work', () => {
  const rows = [row(0, { tokens: { total: 50 } }), row(-1, { tokens: { in: 10, out: 5 } })];
  const tr = buildTrends({ rows }, { seriesDays: 2 });
  assert.equal(tr.series[0].day, dayLabel(-1));
  assert.equal(tr.series[0].tokens, 15);
  assert.equal(tr.series[1].tokens, 50);
});
