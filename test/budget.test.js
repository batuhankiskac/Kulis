import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUDGET_DEFAULTS,
  normalizeBudgetConfig,
  loadBudgetConfig,
  evaluateBudget,
  createBudgetAlerts,
} from '../src/core/budget.js';

const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const monthKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`; };
const weekKey = (t) => {
  const d = new Date(t);
  const off = (d.getDay() + 6) % 7;
  const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - off, 12);
  return `${mon.getFullYear()}-${pad2(mon.getMonth() + 1)}-${pad2(mon.getDate())}`;
};
const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kulis-budget-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};
const writeConfig = (home, text) => {
  mkdirSync(join(home, '.config', 'kulis'), { recursive: true });
  writeFileSync(join(home, '.config', 'kulis', 'budget.json'), text);
};

test('BUDGET_DEFAULTS has the documented shape', () => {
  assert.deepEqual({ ...BUDGET_DEFAULTS }, {
    dailyUsd: null, weeklyUsd: null, monthlyUsd: null, projects: {}, warnPct: 80, critPct: 100, anomalyFactor: 2,
  });
});

test('normalizeBudgetConfig accepts valid input and ignores unknown keys', () => {
  const { config, warnings } = normalizeBudgetConfig({
    dailyUsd: 5, weeklyUsd: 20, monthlyUsd: 100, projects: { alpha: 12.5, beta: 3 },
    warnPct: 70, critPct: 120, anomalyFactor: 3, extra: 'ignored',
  });
  assert.deepEqual(warnings, []);
  assert.equal(config.dailyUsd, 5);
  assert.equal(config.weeklyUsd, 20);
  assert.equal(config.monthlyUsd, 100);
  assert.deepEqual(config.projects, { alpha: 12.5, beta: 3 });
  assert.equal(config.warnPct, 70);
  assert.equal(config.critPct, 120);
  assert.equal(config.anomalyFactor, 3);
  assert.ok(!('extra' in config));

  const empty = normalizeBudgetConfig(undefined);
  assert.deepEqual(empty, { config: { ...BUDGET_DEFAULTS, projects: {} }, warnings: [] });
  // null/absent budgets are silent
  assert.deepEqual(normalizeBudgetConfig({ dailyUsd: null }).warnings, []);
});

test('normalizeBudgetConfig rejects invalid numbers, pcts, anomaly factor and project entries', () => {
  const { config, warnings } = normalizeBudgetConfig({
    dailyUsd: 0, weeklyUsd: -4, monthlyUsd: 'lots',
    warnPct: 0, critPct: 5000, anomalyFactor: 1,
    projects: { good: 10, zero: 0, neg: -1, nan: NaN, text: 'x' },
  });
  assert.equal(config.dailyUsd, null);
  assert.equal(config.weeklyUsd, null);
  assert.equal(config.monthlyUsd, null);
  assert.equal(config.warnPct, 80);
  assert.equal(config.critPct, 100);
  assert.equal(config.anomalyFactor, 2);
  assert.deepEqual(config.projects, { good: 10 });
  assert.ok(warnings.length >= 8);

  const swapped = normalizeBudgetConfig({ warnPct: 90, critPct: 60 });
  assert.equal(swapped.config.critPct, 90, 'critPct is clamped up to warnPct');
  assert.ok(swapped.warnings.some((w) => w.includes('critPct')));
  assert.equal(normalizeBudgetConfig({ anomalyFactor: Infinity }).config.anomalyFactor, 2);
  assert.equal(normalizeBudgetConfig({ anomalyFactor: 2.5 }).config.anomalyFactor, 2.5);
});

test('normalizeBudgetConfig caps projects at 100 and tolerates JSON strings', () => {
  const many = {};
  for (let i = 0; i < 130; i++) many[`p${i}`] = i + 1;
  const { config, warnings } = normalizeBudgetConfig({ projects: many });
  assert.equal(Object.keys(config.projects).length, 100);
  assert.ok(warnings.some((w) => w.includes('capped')));

  const fromStr = normalizeBudgetConfig(JSON.stringify({ dailyUsd: 4 }));
  assert.equal(fromStr.config.dailyUsd, 4);
  const bad = normalizeBudgetConfig('{nope');
  assert.equal(bad.config.dailyUsd, null);
  assert.ok(bad.warnings.length === 1);
  const arr = normalizeBudgetConfig([1, 2]);
  assert.ok(arr.warnings.length === 1);
  assert.deepEqual(normalizeBudgetConfig({ projects: [] }).config.projects, {});
});

test('loadBudgetConfig: missing file, no path, and defaults are quiet', () => {
  const { dir, cleanup } = tempHome();
  try {
    const missing = loadBudgetConfig({ home: dir });
    assert.equal(missing.error, null);
    assert.deepEqual(missing.warnings, []);
    assert.equal(missing.config.dailyUsd, null);
    const noPath = loadBudgetConfig();
    assert.equal(noPath.error, null);
    assert.deepEqual(noPath.warnings, []);
  } finally { cleanup(); }
});

test('loadBudgetConfig reads a BOM-prefixed config and prefers overridePath', () => {
  const { dir, cleanup } = tempHome();
  try {
    writeConfig(dir, '\uFEFF' + JSON.stringify({ dailyUsd: 7, projects: { app: 25 } }));
    const r = loadBudgetConfig({ home: dir });
    assert.equal(r.error, null);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.config.dailyUsd, 7);
    assert.deepEqual(r.config.projects, { app: 25 });

    const alt = join(dir, 'alt.json');
    writeFileSync(alt, JSON.stringify({ monthlyUsd: 30 }));
    const o = loadBudgetConfig({ home: dir, overridePath: alt });
    assert.equal(o.error, null);
    assert.equal(o.config.monthlyUsd, 30);
    assert.equal(o.config.dailyUsd, null);
  } finally { cleanup(); }
});

test('loadBudgetConfig reports bad JSON, huge files, non-files and symlinks without paths', () => {
  const { dir, cleanup } = tempHome();
  try {
    writeConfig(dir, '{bad json');
    const bad = loadBudgetConfig({ home: dir });
    assert.equal(bad.error !== null, true);
    assert.equal(bad.config.dailyUsd, null);
    assert.ok(bad.warnings.length > 0);
    assert.ok(!bad.error.includes(dir));
    assert.ok(!bad.warnings.join(' ').includes(dir));

    writeFileSync(join(dir, '.config', 'kulis', 'budget.json'), '{"dailyUsd":5,"pad":"' + 'x'.repeat(70 * 1024) + '"}');
    const huge = loadBudgetConfig({ home: dir });
    assert.ok(huge.error && huge.error.includes('KB'));

    const dirTarget = join(dir, 'adir');
    mkdirSync(dirTarget);
    const notFile = loadBudgetConfig({ overridePath: dirTarget });
    assert.ok(notFile.error);

    const link = join(dir, 'link.json');
    try {
      symlinkSync(join(dir, '.config', 'kulis', 'budget.json'), link);
      const sym = loadBudgetConfig({ overridePath: link });
      assert.ok(sym.error && sym.error.includes('regular file'));
    } catch { /* symlink creation unsupported on this platform */ }

    const nonJson = join(dir, 'scalar.json');
    writeFileSync(nonJson, '42');
    const scalar = loadBudgetConfig({ overridePath: nonJson });
    assert.ok(scalar.error);
  } finally { cleanup(); }
});

test('loadBudgetConfig never throws on weird paths', () => {
  const r = loadBudgetConfig({ overridePath: '\u0000bad' });
  assert.equal(r.config.dailyUsd, null);
  assert.equal(typeof r.error, 'string');
  assert.deepEqual(r.warnings.length, 1);
});

test('evaluateBudget: unconfigured, unknown spend and levels', () => {
  const none = evaluateBudget();
  assert.equal(none.configured, false);
  assert.equal(none.windows.today.level, 'none');
  assert.equal(none.windows.today.spentUsd, null);
  assert.equal(none.windows.d7.usedPct, null);
  assert.equal(none.projects.length, 0);
  assert.equal(none.anomaly.flagged, false);

  const config = { dailyUsd: 10, weeklyUsd: 50, monthlyUsd: 100, projects: {}, warnPct: 80, critPct: 100, anomalyFactor: 2 };
  const r = evaluateBudget({
    config,
    windows: {
      today: { apiEquivalentUsd: 4, billedUsd: 3 },
      d7: { apiEquivalentUsd: 40, partial: true },
      d30: { apiEquivalentUsd: 120 },
    },
    now: 1000,
  });
  assert.equal(r.configured, true);
  assert.equal(r.warnPct, 80);
  assert.equal(r.critPct, 100);
  assert.equal(r.windows.today.usedPct, 40);
  assert.equal(r.windows.today.remainingUsd, 6);
  assert.equal(r.windows.today.level, 'ok');
  assert.equal(r.windows.d7.usedPct, 80);
  assert.equal(r.windows.d7.partial, true);
  assert.equal(r.windows.d7.level, 'warn');
  assert.equal(r.windows.d30.usedPct, 120);
  assert.equal(r.windows.d30.level, 'over');
  assert.equal(r.windows.d30.remainingUsd, -20);

  // Unpriced spend is unknown, never $0 / ok, even when a budget is configured.
  const unknown = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: null }, d7: {} } });
  assert.equal(unknown.windows.today.spentUsd, null);
  assert.equal(unknown.windows.today.usedPct, null);
  assert.equal(unknown.windows.today.remainingUsd, null);
  assert.equal(unknown.windows.today.level, 'none');
  assert.equal(unknown.windows.d7.budgetUsd, 50);
  assert.equal(unknown.windows.d7.level, 'none');

  // No budget: spent is kept but pct/remaining are null and level none.
  const free = evaluateBudget({ config: {}, windows: { today: { apiEquivalentUsd: 9 } } });
  assert.equal(free.windows.today.spentUsd, 9);
  assert.equal(free.windows.today.budgetUsd, null);
  assert.equal(free.windows.today.usedPct, null);
  assert.equal(free.windows.today.level, 'none');
  assert.equal(free.configured, false);

  // Rounding usedPct to 2 decimals.
  const rounded = evaluateBudget({ config: { dailyUsd: 3 }, windows: { today: { apiEquivalentUsd: 1 } } });
  assert.equal(rounded.windows.today.usedPct, 33.33);
});

test('evaluateBudget projects: budgets, unknowns, sorting and partial copy', () => {
  const config = { projects: { alpha: 10, beta: 100, gamma: 5, delta: 20 } };
  const r = evaluateBudget({
    config,
    projects: [
      { name: 'alpha', usd: 8, partial: true },
      { name: 'beta', usd: 105 },
      { name: 'unbudgeted', usd: 999 },
      { name: 'alpha', usd: 1 }, // duplicate name: first row wins
    ],
  });
  assert.deepEqual(r.projects.map((p) => p.name), ['beta', 'alpha', 'delta', 'gamma']);
  const beta = r.projects[0];
  assert.equal(beta.usedPct, 105);
  assert.equal(beta.level, 'over');
  assert.equal(beta.remainingUsd, -5);
  assert.equal(beta.partial, false);
  const alpha = r.projects[1];
  assert.equal(alpha.usedPct, 80);
  assert.equal(alpha.level, 'warn');
  assert.equal(alpha.partial, true);
  const delta = r.projects[2];
  assert.equal(delta.spentUsd, null);
  assert.equal(delta.usedPct, null);
  assert.equal(delta.remainingUsd, null);
  assert.equal(delta.level, 'none');
  assert.equal(delta.budgetUsd, 20);
  assert.equal(r.configured, true);
});

test('evaluateBudget anomaly: baseline excludes today and respects factor/edge cases', () => {
  const config = { anomalyFactor: 2 };
  // d30 = 58 -> baseline = (58 - 10) / 29 = 1.655..., today 10 >= 2x baseline -> flagged
  const hot = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: 10 }, d30: { apiEquivalentUsd: 58 } } });
  assert.ok(Math.abs(hot.anomaly.baselineUsd - 48 / 29) < 1e-9);
  assert.ok(Math.abs(hot.anomaly.factor - 10 / (48 / 29)) < 1e-9);
  assert.equal(hot.anomaly.todayUsd, 10);
  assert.equal(hot.anomaly.flagged, true);

  const calm = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: 1 }, d30: { apiEquivalentUsd: 30 } } });
  assert.equal(calm.anomaly.flagged, false);
  assert.equal(calm.anomaly.factor, 1);

  const zeroBase = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: 5 }, d30: { apiEquivalentUsd: 5 } } });
  assert.equal(zeroBase.anomaly.baselineUsd, 0);
  assert.equal(zeroBase.anomaly.factor, null);
  assert.equal(zeroBase.anomaly.flagged, false);

  const zeroToday = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: 0 }, d30: { apiEquivalentUsd: 30 } } });
  assert.equal(zeroToday.anomaly.flagged, false);

  const inverted = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: 40 }, d30: { apiEquivalentUsd: 10 } } });
  assert.equal(inverted.anomaly.baselineUsd, null);
  assert.equal(inverted.anomaly.flagged, false);

  const missing = evaluateBudget({ config, windows: { today: { apiEquivalentUsd: 10 }, d30: { apiEquivalentUsd: null } } });
  assert.equal(missing.anomaly.baselineUsd, null);
  assert.equal(missing.anomaly.factor, null);
  assert.equal(missing.anomaly.flagged, false);

  const disabled = evaluateBudget({ config: { anomalyFactor: null }, windows: { today: { apiEquivalentUsd: 10 }, d30: { apiEquivalentUsd: 580 } } });
  assert.equal(disabled.anomaly.flagged, false);
  assert.ok(disabled.anomaly.factor > 0);

  const custom = evaluateBudget({ config: { anomalyFactor: 10 }, windows: { today: { apiEquivalentUsd: 10 }, d30: { apiEquivalentUsd: 58 } } });
  assert.equal(custom.anomaly.flagged, false);
});

// Local time: Tuesday 2026-03-10 12:00 -> week Monday is 2026-03-09.
const AT = new Date(2026, 2, 10, 12, 0, 0).getTime();

const evalWith = (dayPct, extra = {}) => evaluateBudget({
  config: { dailyUsd: 10, weeklyUsd: 10, monthlyUsd: 10, projects: { alpha: 10 }, warnPct: 80, critPct: 100 },
  windows: {
    today: { apiEquivalentUsd: dayPct / 10 },
    d7: { apiEquivalentUsd: (extra.weekPct ?? 0) / 10 },
    d30: { apiEquivalentUsd: (extra.monthPct ?? 0) / 10 },
  },
  projects: [{ name: 'alpha', usd: (extra.projPct ?? 0) / 10 }],
});

test('createBudgetAlerts fires once per level and once across warn/crit crossing', () => {
  const calls = [];
  const alerts = createBudgetAlerts({ alert: (k, title, body) => { calls.push({ k, title, body }); return true; }, now: () => AT });
  const day = dayKey(AT);
  alerts.observe(evalWith(85), AT);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].k, `budget:day:${day}:80`);
  assert.ok(calls[0].title.includes('Daily'));
  assert.ok(calls[0].body.includes('$8.50'));
  assert.ok(calls[0].body.includes('$10.00'));
  alerts.observe(evalWith(85), AT);
  assert.equal(calls.length, 1, 'warn level deduped');
  alerts.observe(evalWith(101), AT);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].k, `budget:day:${day}:100`);
  alerts.observe(evalWith(150), AT);
  assert.equal(calls.length, 2, 'crit level deduped');
});

test('createBudgetAlerts: first observation over both fires only highest and marks lower', () => {
  const calls = [];
  const alerts = createBudgetAlerts({ alert: (k) => { calls.push(k); return { ok: true }; }, now: () => AT });
  const day = dayKey(AT);
  alerts.observe(evalWith(130), AT);
  assert.deepEqual(calls, [`budget:day:${day}:100`]);
  alerts.observe(evalWith(90), AT);
  assert.equal(calls.length, 1, 'lower level was marked fired');
  assert.deepEqual(alerts.exportState().instances[`day:${day}`], [80, 100]);
});

test('createBudgetAlerts retries when alert returns null/undefined or throws', () => {
  const calls = [];
  let mode = 'null';
  const alerts = createBudgetAlerts({
    alert: (k) => {
      calls.push(k);
      if (mode === 'null') return null;
      if (mode === 'throw') throw new Error('boom');
      return true;
    },
    now: () => AT,
  });
  alerts.observe(evalWith(85), AT);
  assert.equal(calls.length, 1);
  assert.equal(alerts.exportState(), null, 'nothing marked fired');
  alerts.observe(evalWith(85), AT);
  assert.equal(calls.length, 2);
  mode = 'throw';
  alerts.observe(evalWith(85), AT);
  assert.equal(calls.length, 3);
  assert.equal(alerts.exportState(), null);
  mode = 'ok';
  alerts.observe(evalWith(85), AT);
  assert.equal(calls.length, 4);
  assert.deepEqual(alerts.exportState().instances[`day:${dayKey(AT)}`], [80]);
});

test('createBudgetAlerts keys roll over by day, week, month and project', () => {
  const calls = [];
  const alerts = createBudgetAlerts({ alert: (k) => { calls.push(k); return true; } });
  const nextDay = AT + 24 * 3600_000;
  alerts.observe(evalWith(85, { projPct: 85 }), AT);
  assert.deepEqual(calls, [`budget:day:${dayKey(AT)}:80`, `budget:proj:alpha:${monthKey(AT)}:80`]);
  calls.length = 0;
  alerts.observe(evalWith(85, { projPct: 85 }), nextDay);
  assert.deepEqual(calls, [`budget:day:${dayKey(nextDay)}:80`]);
  calls.length = 0;
  // Weekly and monthly keys
  alerts.observe(evalWith(0, { weekPct: 90, monthPct: 90 }), AT);
  assert.deepEqual(calls, [`budget:week:${weekKey(AT)}:80`, `budget:month:${monthKey(AT)}:80`]);
  // Next Monday rolls the week key.
  const nextMon = new Date(2026, 2, 16, 12, 0, 0).getTime();
  calls.length = 0;
  alerts.observe(evalWith(0, { weekPct: 90, monthPct: 90 }), nextMon);
  assert.deepEqual(calls, [`budget:week:${weekKey(nextMon)}:80`]);
  // Next month rolls weekly+monthly keys.
  const nextMonth = new Date(2026, 3, 1, 12, 0, 0).getTime();
  calls.length = 0;
  alerts.observe(evalWith(0, { weekPct: 90, monthPct: 90, projPct: 90 }), nextMonth);
  assert.deepEqual(calls, [
    `budget:week:${weekKey(nextMonth)}:80`,
    `budget:month:${monthKey(nextMonth)}:80`,
    `budget:proj:alpha:${monthKey(nextMonth)}:80`,
  ]);
});

test('createBudgetAlerts exports sanitized state and never refires after reload', () => {
  const calls = [];
  const opts = { alert: (k) => { calls.push(k); return true; }, now: () => AT };
  const first = createBudgetAlerts(opts);
  first.observe(evalWith(105, { weekPct: 85 }), AT);
  const state = first.exportState();
  assert.equal(state.v, 1);
  assert.ok(state.instances[`day:${dayKey(AT)}`].includes(100));
  calls.length = 0;
  const second = createBudgetAlerts({ ...opts, state: JSON.parse(JSON.stringify(state)) });
  second.observe(evalWith(105, { weekPct: 85 }), AT);
  assert.equal(calls.length, 0, 'restored levels are not re-fired');

  const malformed = createBudgetAlerts({
    alert: (k) => { calls.push(k); return true; },
    now: () => AT,
    state: { v: 1, instances: { bad: 'x', good: [80, 'nope', null], '': [100], [`day:${dayKey(AT)}`]: [80] } },
  });
  malformed.observe(evalWith(85), AT);
  assert.equal(calls.length, 0, 'sanitized state kept the valid 80 level');

  const throwingState = { instances: { get x() { throw new Error('bad'); } } };
  const safe = createBudgetAlerts({ state: throwingState });
  assert.doesNotThrow(() => safe.observe(evalWith(85), AT));
  assert.doesNotThrow(() => safe.observe(null, NaN));
  assert.equal(createBudgetAlerts().exportState(), null);
});

test('createBudgetAlerts state stays bounded to 200 instances', () => {
  const alerts = createBudgetAlerts({ alert: () => true });
  let at = AT;
  for (let i = 0; i < 205; i++) {
    at = new Date(2026, 2, 10 + i, 12).getTime();
    alerts.observe(evalWith(85), at);
  }
  const state = alerts.exportState();
  assert.equal(Object.keys(state.instances).length, 200);
  assert.ok(!(`day:${dayKey(AT)}` in state.instances), 'oldest instance pruned');
});
