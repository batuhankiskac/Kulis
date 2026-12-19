import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateBudget } from '../src/core/budget.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const local = (y, m, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, mi, s, ms).getTime();
const dayFractionOf = (t) => {
  const d = new Date(t);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  return (t - start) / (end - start);
};
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

const CONFIG = { dailyUsd: 10, weeklyUsd: 50, monthlyUsd: 100, warnPct: 80, critPct: 100, anomalyFactor: 2 };

test('projection: dayFraction tracks local midnight elapsed with injected now', () => {
  const at = local(2026, 6, 15, 12, 0, 0);
  const r = evaluateBudget({
    config: {},
    windows: { today: { apiEquivalentUsd: 0 }, d7: { apiEquivalentUsd: 0 }, d30: { apiEquivalentUsd: 0 } },
    now: at,
  });
  assert.equal(r.projection.generatedAt, at);
  near(r.projection.dayFraction, 0.5, 1e-6);
  assert.ok(r.projection.dayFraction >= 0 && r.projection.dayFraction <= 1);

  const midnight = local(2026, 6, 15, 0, 0, 0);
  const m = evaluateBudget({ config: {}, windows: {}, now: midnight });
  assert.equal(m.projection.dayFraction, 0);
  assert.equal(m.projection.daily.projectedEodUsd, null, 'midnight fraction is too small to project');
  assert.equal(m.projection.generatedAt, midnight);

  // Injected historical clock: projection must use it rather than Date.now().
  const past = local(2020, 1, 1, 12, 0, 0);
  const p = evaluateBudget({ config: CONFIG, windows: { today: { apiEquivalentUsd: 4 } }, now: past });
  assert.equal(p.projection.generatedAt, past);
  near(p.projection.dayFraction, 0.5, 1e-6);
  assert.equal(p.projection.daily.projectedEodUsd, 8);
});

test('projection: daily EOD uses today / dayFraction and goes null below 5% elapsed', () => {
  const at = local(2026, 6, 15, 6, 0, 0);
  near(dayFractionOf(at), 0.25, 1e-6);
  const r = evaluateBudget({
    config: CONFIG,
    windows: { today: { apiEquivalentUsd: 5 }, d7: {}, d30: {} },
    now: at,
  });
  assert.equal(r.projection.dayFraction, dayFractionOf(at));
  assert.equal(r.projection.daily.spentUsd, 5);
  assert.equal(r.projection.daily.projectedEodUsd, 20);
  assert.equal(r.projection.daily.budgetUsd, 10);
  assert.equal(r.projection.daily.projectedOverBudget, true);
  assert.equal(r.projection.daily.remainingUsd, 5);

  // 00:30 is ~2% through the day: suppression avoids wild early-day extrapolation.
  const early = local(2026, 6, 15, 0, 30, 0);
  assert.ok(dayFractionOf(early) < 0.05);
  const e = evaluateBudget({ config: CONFIG, windows: { today: { apiEquivalentUsd: 5 } }, now: early });
  assert.equal(e.projection.daily.spentUsd, 5);
  assert.equal(e.projection.daily.projectedEodUsd, null);
  assert.equal(e.projection.daily.projectedOverBudget, null);
  assert.equal(e.projection.daily.remainingUsd, 5);

  // Just after the 5% threshold projections resume.
  const later = local(2026, 6, 15, 1, 13, 0);
  assert.ok(dayFractionOf(later) >= 0.05);
  const l = evaluateBudget({ config: CONFIG, windows: { today: { apiEquivalentUsd: 5 } }, now: later });
  near(l.projection.daily.projectedEodUsd, 5 / dayFractionOf(later), 1e-4);
});

test('projection: unpriced/unknown windows stay null, never 0', () => {
  const at = local(2026, 6, 15, 12, 0, 0);
  const r = evaluateBudget({
    config: CONFIG,
    windows: { today: { apiEquivalentUsd: null }, d7: {}, d30: { apiEquivalentUsd: null } },
    now: at,
  });
  assert.equal(r.projection.daily.spentUsd, null);
  assert.equal(r.projection.daily.projectedEodUsd, null);
  assert.equal(r.projection.daily.projectedOverBudget, null);
  assert.equal(r.projection.daily.remainingUsd, null);
  assert.equal(r.projection.next7d.paceUsd, null);
  assert.equal(r.projection.next7d.projectedUsd, null);
  assert.equal(r.projection.next7d.projectedOverBudget, null);
  assert.equal(r.projection.next30d.paceUsd, null);
  assert.equal(r.projection.next30d.projectedUsd, null);
  assert.equal(r.projection.next30d.projectedOverBudget, null);
  assert.equal(r.projection.next30d.daysToBudget, null);
  assert.equal(r.projection.next30d.hitsBudgetAt, null);
  assert.equal(typeof r.projection.dayFraction, 'number');

  // Malformed inputs never throw and stay unknown.
  assert.doesNotThrow(() => evaluateBudget({ config: null, windows: null, projects: null, now: at }));
  const bad = evaluateBudget({ config: null, windows: 'nope', now: NaN });
  assert.equal(bad.projection.daily.projectedEodUsd, null);
  assert.equal(bad.projection.next30d.hitsBudgetAt, null);
});

test('projection: partial windows do not produce estimates', () => {
  const at = local(2026, 6, 15, 6, 0, 0);
  const r = evaluateBudget({
    config: CONFIG,
    windows: {
      today: { apiEquivalentUsd: 2, partial: true },
      d7: { apiEquivalentUsd: 70, partial: true },
      d30: { apiEquivalentUsd: 40, partial: true },
    },
    now: at,
  });
  assert.equal(r.projection.daily.spentUsd, 2, 'existing partial spend value is preserved');
  assert.equal(r.projection.daily.projectedEodUsd, null);
  assert.equal(r.projection.daily.projectedOverBudget, null);
  assert.equal(r.projection.daily.remainingUsd, 8);
  assert.equal(r.projection.next7d.paceUsd, null);
  assert.equal(r.projection.next7d.projectedUsd, null);
  assert.equal(r.projection.next30d.projectedUsd, null);
  assert.equal(r.projection.next30d.daysToBudget, null);
  assert.equal(r.projection.next30d.hitsBudgetAt, null);
  assert.equal(r.projection.next30d.remainingUsd, 60);

  // A partial d30 lower bound already at/over budget is still certainly at/over.
  const over = evaluateBudget({
    config: CONFIG,
    windows: { d7: { apiEquivalentUsd: 70 }, d30: { apiEquivalentUsd: 130, partial: true } },
    now: at,
  });
  assert.equal(over.projection.next30d.daysToBudget, 0);
  assert.equal(over.projection.next30d.hitsBudgetAt, at);
});

test('projection: no budgets yields pace/estimates but null budget comparisons', () => {
  const at = local(2026, 6, 15, 6, 0, 0);
  const r = evaluateBudget({
    config: {},
    windows: {
      today: { apiEquivalentUsd: 5 },
      d7: { apiEquivalentUsd: 70 },
      d30: { apiEquivalentUsd: 400 },
    },
    now: at,
  });
  assert.equal(r.projection.daily.projectedEodUsd, 20);
  assert.equal(r.projection.daily.budgetUsd, null);
  assert.equal(r.projection.daily.projectedOverBudget, null);
  assert.equal(r.projection.daily.remainingUsd, null);
  assert.equal(r.projection.next7d.paceUsd, 10);
  assert.equal(r.projection.next7d.projectedUsd, 70);
  assert.equal(r.projection.next7d.budgetUsd, null);
  assert.equal(r.projection.next7d.projectedOverBudget, null);
  assert.equal(r.projection.next7d.remainingUsd, null);
  assert.equal(r.projection.next30d.projectedUsd, 300);
  assert.equal(r.projection.next30d.projectedOverBudget, null);
  assert.equal(r.projection.next30d.daysToBudget, null);
  assert.equal(r.projection.next30d.hitsBudgetAt, null);
});

test('projection: pace from d7 drives next 7d/30d projections and over-budget flags', () => {
  const at = local(2026, 6, 15, 12, 0, 0);
  const r = evaluateBudget({
    config: { weeklyUsd: 100, monthlyUsd: 250 },
    windows: { d7: { apiEquivalentUsd: 35 }, d30: { apiEquivalentUsd: 90 } },
    now: at,
  });
  assert.equal(r.projection.next7d.paceUsd, 5);
  assert.equal(r.projection.next7d.projectedUsd, 35);
  assert.equal(r.projection.next7d.projectedOverBudget, false);
  assert.equal(r.projection.next7d.remainingUsd, 65);
  assert.equal(r.projection.next30d.paceUsd, 5);
  assert.equal(r.projection.next30d.projectedUsd, 150);
  assert.equal(r.projection.next30d.projectedOverBudget, false);
  assert.equal(r.projection.next30d.remainingUsd, 160);

  // Zero d7 spend is a known zero pace (not null), but has no finite days-to-budget.
  const zero = evaluateBudget({
    config: { weeklyUsd: 100, monthlyUsd: 100 },
    windows: { d7: { apiEquivalentUsd: 0 }, d30: { apiEquivalentUsd: 20 } },
    now: at,
  });
  assert.equal(zero.projection.next7d.paceUsd, 0);
  assert.equal(zero.projection.next7d.projectedUsd, 0);
  assert.equal(zero.projection.next30d.projectedUsd, 0);
  assert.equal(zero.projection.next30d.daysToBudget, null);
  assert.equal(zero.projection.next30d.hitsBudgetAt, null);

  // Over-budget comparisons require both projected amount and budget.
  const over = evaluateBudget({
    config: { weeklyUsd: 30, monthlyUsd: 100 },
    windows: { d7: { apiEquivalentUsd: 70 }, d30: { apiEquivalentUsd: 40 } },
    now: at,
  });
  assert.equal(over.projection.next7d.projectedUsd, 70);
  assert.equal(over.projection.next7d.projectedOverBudget, true);
  assert.equal(over.projection.next30d.projectedUsd, 300);
  assert.equal(over.projection.next30d.projectedOverBudget, true);
});

test('projection: daysToBudget and hitsBudgetAt for monthly budget', () => {
  const at = local(2026, 6, 15, 12, 0, 0);
  const r = evaluateBudget({
    config: { dailyUsd: 10, weeklyUsd: 50, monthlyUsd: 100 },
    windows: {
      today: { apiEquivalentUsd: 5 },
      d7: { apiEquivalentUsd: 70 },
      d30: { apiEquivalentUsd: 40 },
    },
    now: at,
  });
  assert.equal(r.projection.next30d.daysToBudget, 6);
  assert.equal(r.projection.next30d.hitsBudgetAt, at + 6 * DAY_MS);

  // Already exactly at budget -> 0 days, hits now.
  const atBudget = evaluateBudget({
    config: { monthlyUsd: 100 },
    windows: { d7: { apiEquivalentUsd: 70 }, d30: { apiEquivalentUsd: 100 } },
    now: at,
  });
  assert.equal(atBudget.projection.next30d.daysToBudget, 0);
  assert.equal(atBudget.projection.next30d.hitsBudgetAt, at);

  // Over monthly budget -> 0 days, hits now (never negative).
  const over = evaluateBudget({
    config: { monthlyUsd: 100 },
    windows: { d7: { apiEquivalentUsd: 70 }, d30: { apiEquivalentUsd: 130 } },
    now: at,
  });
  assert.equal(over.projection.next30d.daysToBudget, 0);
  assert.equal(over.projection.next30d.hitsBudgetAt, at);

  // No monthly budget, no d30 spend, or no pace -> unknown.
  const noBudget = evaluateBudget({
    config: { weeklyUsd: 50 },
    windows: { d7: { apiEquivalentUsd: 70 }, d30: { apiEquivalentUsd: 40 } },
    now: at,
  });
  assert.equal(noBudget.projection.next30d.daysToBudget, null);
  assert.equal(noBudget.projection.next30d.hitsBudgetAt, null);

  const noD30 = evaluateBudget({
    config: { monthlyUsd: 100 },
    windows: { d7: { apiEquivalentUsd: 70 }, d30: { apiEquivalentUsd: null } },
    now: at,
  });
  assert.equal(noD30.projection.next30d.daysToBudget, null);
  assert.equal(noD30.projection.next30d.hitsBudgetAt, null);

  const noPace = evaluateBudget({
    config: { monthlyUsd: 100 },
    windows: { d7: { apiEquivalentUsd: null }, d30: { apiEquivalentUsd: 40 } },
    now: at,
  });
  assert.equal(noPace.projection.next30d.paceUsd, null);
  assert.equal(noPace.projection.next30d.daysToBudget, null);
  assert.equal(noPace.projection.next30d.hitsBudgetAt, null);
});
