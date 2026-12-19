/**
 * budget.js - pure spending-budget evaluation and the stateful budget alert tracker.
 *
 * Invariants:
 *  - No app imports, no throws on malformed input. Unknown stays null, never 0: a missing/unpriced
 *    apiEquivalentUsd yields spentUsd null and level 'none' (unknown is not "ok").
 *  - normalizeBudgetConfig() is pure and bounded (at most 100 project entries). 0 or invalid budgets
 *    become null with a warning; invalid percentages fall back to defaults; critPct >= warnPct.
 *  - loadBudgetConfig() is the only I/O: read-only, regular files only (symlinks rejected via lstat),
 *    size <= 64 KB, BOM tolerated, missing file silent. Error strings never contain paths.
 *  - createBudgetAlerts() keys instances on the local calendar period (day / ISO Monday week / month).
 *    warnPct and critPct fire once per instance/level. A level is recorded only after the injected
 *    alert() returned a non-null value (a throw counts as null so the alert can retry). Crossing both
 *    levels at once fires only the highest and marks the lower fired. State is JSON-safe and pruned
 *    to the 200 most recent instances, and restoring it never re-fires anything.
 * Side effects: loadBudgetConfig reads one file; createBudgetAlerts calls the injected alert().
 * evaluateBudget() adds a pure, additive `projection` block derived from the same windows and the
 * injected `now`. Projections fail closed: an unpriced/partial window, a day fraction under 5% (too
 * noisy), or a missing budget yields null rather than 0 or a made-up number. Budgets never block.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const BUDGET_DEFAULTS = Object.freeze({
  dailyUsd: null,
  weeklyUsd: null,
  monthlyUsd: null,
  projects: {},
  warnPct: 80,
  critPct: 100,
  anomalyFactor: 2,
});

const MAX_PROJECTS = 100;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ALERT_INSTANCES = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_DAY_FRACTION = 0.05;
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const r2 = (x) => Math.round(x * 100) / 100;
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const defaults = () => ({
  dailyUsd: null,
  weeklyUsd: null,
  monthlyUsd: null,
  projects: {},
  warnPct: BUDGET_DEFAULTS.warnPct,
  critPct: BUDGET_DEFAULTS.critPct,
  anomalyFactor: BUDGET_DEFAULTS.anomalyFactor,
});

/**
 * Accepts a config object (or a JSON string) and returns a clean config plus warnings.
 * @param {unknown} raw
 * @returns {{config: ReturnType<typeof defaults>, warnings: string[]}}
 */
export function normalizeBudgetConfig(raw) {
  const warnings = [];
  const config = defaults();
  let input = raw;
  if (typeof raw === 'string') {
    try {
      input = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch {
      warnings.push('budget config is not valid JSON; using defaults');
      return { config, warnings };
    }
  }
  if (input === undefined || input === null) return { config, warnings };
  if (!isPlainObject(input)) {
    warnings.push('budget config must be an object; using defaults');
    return { config, warnings };
  }

  for (const k of ['dailyUsd', 'weeklyUsd', 'monthlyUsd']) {
    const v = input[k];
    if (v === undefined || v === null) continue;
    const n = fin(v);
    if (n === null || n <= 0) {
      warnings.push(`${k} must be a finite number > 0; ignored`);
      continue;
    }
    config[k] = n;
  }

  const pct = (k, dflt) => {
    const v = input[k];
    if (v === undefined || v === null) return dflt;
    const n = fin(v);
    if (n === null || n < 1 || n > 1000) {
      warnings.push(`${k} must be a finite number in 1..1000; using ${dflt}`);
      return dflt;
    }
    return n;
  };
  config.warnPct = pct('warnPct', BUDGET_DEFAULTS.warnPct);
  config.critPct = pct('critPct', BUDGET_DEFAULTS.critPct);
  if (config.critPct < config.warnPct) {
    warnings.push('critPct must be >= warnPct; using warnPct');
    config.critPct = config.warnPct;
  }

  if (input.anomalyFactor !== undefined && input.anomalyFactor !== null) {
    const n = fin(input.anomalyFactor);
    if (n === null || n <= 1) {
      warnings.push(`anomalyFactor must be a finite number > 1; using ${BUDGET_DEFAULTS.anomalyFactor}`);
    } else {
      config.anomalyFactor = n;
    }
  }

  if (input.projects !== undefined && input.projects !== null) {
    if (!isPlainObject(input.projects)) {
      warnings.push('projects must be an object; ignored');
    } else {
      const entries = Object.entries(input.projects);
      if (entries.length > MAX_PROJECTS) {
        warnings.push(`projects is capped at ${MAX_PROJECTS} entries; extra entries ignored`);
      }
      for (const [name, value] of entries.slice(0, MAX_PROJECTS)) {
        if (typeof name !== 'string' || !name.trim()) continue;
        const n = fin(value);
        if (n === null || n <= 0) {
          warnings.push(`project "${name.slice(0, 80)}" budget must be a finite number > 0; ignored`);
          continue;
        }
        config.projects[name] = n;
      }
    }
  }

  return { config, warnings };
}

/**
 * Read-only bounded loader for the budget override file.
 * @param {{overridePath?: string, home?: string}} [o]
 * @returns {{config: ReturnType<typeof defaults>, warnings: string[], error: string|null}}
 */
export function loadBudgetConfig({ overridePath, home } = {}) {
  const fail = (msg) => {
    const { config } = normalizeBudgetConfig(null);
    return { config, warnings: [msg], error: msg };
  };
  try {
    let path = null;
    if (typeof overridePath === 'string' && overridePath) path = overridePath;
    else if (typeof home === 'string' && home) path = join(home, '.config', 'kulis', 'budget.json');
    if (!path) return { config: defaults(), warnings: [], error: null };

    let st;
    try {
      st = lstatSync(path);
    } catch (e) {
      if (e && e.code === 'ENOENT') return { config: defaults(), warnings: [], error: null };
      return fail('budget config could not be read; using defaults');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return fail('budget config must be a regular file; using defaults');
    }
    if (st.size > MAX_CONFIG_BYTES) {
      return fail(`budget config exceeds ${MAX_CONFIG_BYTES / 1024} KB; using defaults`);
    }
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return fail('budget config could not be read; using defaults');
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail('budget config is not valid JSON; using defaults');
    }
    if (!isPlainObject(parsed)) {
      return fail('budget config must be a JSON object; using defaults');
    }
    const { config, warnings } = normalizeBudgetConfig(parsed);
    return { config, warnings, error: null };
  } catch {
    return fail('budget config could not be loaded; using defaults');
  }
}

const levelFor = (pct, warnPct, critPct) => (pct >= critPct ? 'over' : pct >= warnPct ? 'warn' : 'ok');

/**
 * Local fraction of the current day elapsed, 0..1. Uses the actual local midnight boundaries so
 * 23/25-hour DST days stay correct. Invalid timestamps yield 0 (no daily projection).
 */
function localDayFraction(t) {
  const d = new Date(t);
  const time = d.getTime();
  if (!Number.isFinite(time)) return 0;
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  if (!(end > start)) return 0;
  return Math.min(1, Math.max(0, (time - start) / (end - start)));
}

function evalWindow(w, budgetUsd, warnPct, critPct) {
  const spent = fin(w?.apiEquivalentUsd);
  const partial = w?.partial === true;
  const merged = budgetUsd;
  if (merged === null) {
    return { spentUsd: spent, partial, budgetUsd: null, remainingUsd: null, usedPct: null, level: 'none' };
  }
  if (spent === null) {
    return { spentUsd: null, partial, budgetUsd: merged, remainingUsd: null, usedPct: null, level: 'none' };
  }
  const usedPct = r2((spent / merged) * 100);
  const remainingUsd = r6(merged - spent);
  // Compare the rounded percentage so the displayed level matches the displayed number.
  return { spentUsd: spent, partial, budgetUsd: merged, remainingUsd, usedPct, level: levelFor(usedPct, warnPct, critPct) };
}

/**
 * Pure evaluation of spend windows, project budgets and the today-vs-baseline anomaly.
 * @param {{config?: any, windows?: any, projects?: any[], now?: number}} [o]
 */
export function evaluateBudget({ config, windows = {}, projects = [], now = Date.now() } = {}) {
  const cfg = config;
  const budgetOf = (v) => {
    const n = fin(v);
    return n !== null && n > 0 ? n : null;
  };
  let warnPct = fin(cfg?.warnPct);
  if (warnPct === null || warnPct < 1 || warnPct > 1000) warnPct = BUDGET_DEFAULTS.warnPct;
  let critPct = fin(cfg?.critPct);
  if (critPct === null || critPct < 1 || critPct > 1000) critPct = BUDGET_DEFAULTS.critPct;
  if (critPct < warnPct) critPct = warnPct;
  const afRaw = fin(cfg?.anomalyFactor);
  const anomalyFactor = afRaw !== null && afRaw > 1 ? afRaw : null;

  const daily = budgetOf(cfg?.dailyUsd);
  const weekly = budgetOf(cfg?.weeklyUsd);
  const monthly = budgetOf(cfg?.monthlyUsd);
  const projectBudgets = [];
  if (isPlainObject(cfg?.projects)) {
    for (const [name, value] of Object.entries(cfg.projects)) {
      if (typeof name !== 'string' || !name) continue;
      const b = budgetOf(value);
      if (b !== null) projectBudgets.push([name, b]);
    }
  }

  const w = isPlainObject(windows) ? windows : {};
  const evToday = evalWindow(w.today, daily, warnPct, critPct);
  const ev7 = evalWindow(w.d7, weekly, warnPct, critPct);
  const ev30 = evalWindow(w.d30, monthly, warnPct, critPct);

  const rows = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || typeof p.name !== 'string') continue;
    if (!rows.has(p.name)) rows.set(p.name, p);
  }
  const projectOut = projectBudgets.map(([name, budgetUsd]) => {
    const row = rows.get(name);
    const spent = fin(row?.usd);
    const partial = row?.partial === true;
    let remainingUsd = null;
    let usedPct = null;
    let level = 'none';
    if (spent !== null) {
      usedPct = r2((spent / budgetUsd) * 100);
      remainingUsd = r6(budgetUsd - spent);
      level = levelFor(usedPct, warnPct, critPct);
    }
    return { name, spentUsd: spent, partial, budgetUsd, remainingUsd, usedPct, level };
  });
  projectOut.sort((a, b) => {
    const au = a.usedPct;
    const bu = b.usedPct;
    if (au === null && bu === null) return cmpStr(a.name, b.name);
    if (au === null) return 1;
    if (bu === null) return -1;
    return bu - au || cmpStr(a.name, b.name);
  });

  const todayUsd = fin(w.today?.apiEquivalentUsd);
  const d7Usd = fin(w.d7?.apiEquivalentUsd);
  const d30 = fin(w.d30?.apiEquivalentUsd);
  const todayPartial = w.today?.partial === true;
  const d7Partial = w.d7?.partial === true;
  const d30Partial = w.d30?.partial === true;
  let baselineUsd = null;
  let factor = null;
  let flagged = false;
  if (todayUsd !== null && d30 !== null && d30 >= todayUsd) {
    baselineUsd = (d30 - todayUsd) / 29;
    factor = baselineUsd > 0 ? todayUsd / baselineUsd : null;
    if (anomalyFactor !== null && baselineUsd > 0 && todayUsd > 0 && todayUsd >= anomalyFactor * baselineUsd) {
      flagged = true;
    }
  }

  // Additive projection. Every derived number is null unless its inputs are fully known; a partial
  // (some unpriced calls) window is treated as unknown so estimates never silently understate spend.
  const nowMs = fin(now) ?? Date.now();
  const dayFraction = localDayFraction(nowMs);
  const projectedEodUsd =
    todayUsd !== null && !todayPartial && dayFraction >= MIN_DAY_FRACTION
      ? r6(todayUsd / dayFraction)
      : null;
  const dailyProjection = {
    spentUsd: todayUsd,
    projectedEodUsd,
    budgetUsd: daily,
    projectedOverBudget: projectedEodUsd !== null && daily !== null ? projectedEodUsd > daily : null,
    // Mirrors the existing window: budget - current window spent (null when either is unknown).
    remainingUsd: evToday.remainingUsd,
  };

  const paceRaw = d7Usd !== null && !d7Partial ? d7Usd / 7 : null;
  const paceUsd = paceRaw === null ? null : r6(paceRaw);
  const projected7dUsd = paceRaw === null ? null : r6(paceRaw * 7);
  const projected30dUsd = paceRaw === null ? null : r6(paceRaw * 30);
  const next7d = {
    paceUsd,
    projectedUsd: projected7dUsd,
    budgetUsd: weekly,
    projectedOverBudget: projected7dUsd !== null && weekly !== null ? projected7dUsd > weekly : null,
    remainingUsd: ev7.remainingUsd,
  };

  let daysToBudget = null;
  if (monthly !== null && d30 !== null) {
    const remainingMonthly = monthly - d30;
    if (remainingMonthly <= 0) {
      // A partial d30 sum is a lower bound, so at/over is still certain.
      daysToBudget = 0;
    } else if (paceRaw !== null && paceRaw > 0 && !d30Partial) {
      const days = remainingMonthly / paceRaw;
      if (Number.isFinite(days)) daysToBudget = r6(days);
    }
  }
  const hitsBudgetAt = daysToBudget !== null ? nowMs + daysToBudget * DAY_MS : null;
  const next30d = {
    paceUsd,
    projectedUsd: projected30dUsd,
    budgetUsd: monthly,
    projectedOverBudget: projected30dUsd !== null && monthly !== null ? projected30dUsd > monthly : null,
    remainingUsd: ev30.remainingUsd,
    daysToBudget,
    hitsBudgetAt,
  };

  return {
    configured: daily !== null || weekly !== null || monthly !== null || projectBudgets.length > 0,
    warnPct,
    critPct,
    anomalyFactor: anomalyFactor === null ? BUDGET_DEFAULTS.anomalyFactor : anomalyFactor,
    windows: { today: evToday, d7: ev7, d30: ev30 },
    projects: projectOut,
    anomaly: { todayUsd, baselineUsd, factor, flagged },
    projection: {
      generatedAt: nowMs,
      dayFraction,
      daily: dailyProjection,
      next7d,
      next30d,
    },
  };
}

const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const monthKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
};
const weekKey = (t) => {
  const d = new Date(t);
  const offset = (d.getDay() + 6) % 7; // Monday = 0
  const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset, 12);
  return `${mon.getFullYear()}-${pad2(mon.getMonth() + 1)}-${pad2(mon.getDate())}`;
};
const money = (x) => `$${(Math.round(x * 100) / 100).toFixed(2)}`;
const pctText = (x) => `${Math.round(x * 10) / 10}%`;
const cleanKey = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, '').slice(0, 200) : null);

/**
 * Stateful budget threshold alerts.
 * @param {{alert?:(key:string,title:string,body:string)=>any, now?:()=>number, state?:any}} [o]
 */
export function createBudgetAlerts({ alert = () => null, now = Date.now, state = null } = {}) {
  /** @type {Map<string, Set<number>>} insertion order = recency (oldest first) */
  const instances = new Map();

  try {
    const src = isPlainObject(state) && isPlainObject(state.instances) ? state.instances : null;
    if (src) {
      const entries = Object.entries(src).slice(-MAX_ALERT_INSTANCES);
      for (const [rawKey, rawFired] of entries) {
        const key = cleanKey(rawKey);
        if (!key) continue;
        const fired = new Set();
        for (const lv of Array.isArray(rawFired) ? rawFired.slice(0, 8) : []) {
          const n = fin(lv);
          if (n !== null) fired.add(n);
        }
        if (fired.size) instances.set(key, fired);
      }
    }
  } catch { /* a malformed state is ignored */ }

  const prune = () => {
    while (instances.size > MAX_ALERT_INSTANCES) {
      instances.delete(instances.keys().next().value);
    }
  };

  const fire = (key, title, body) => {
    try {
      return alert(key, title, body) != null;
    } catch {
      return false;
    }
  };

  const touch = (key) => {
    let fired = instances.get(key);
    if (fired) {
      instances.delete(key);
      instances.set(key, fired);
    } else {
      fired = new Set();
      instances.set(key, fired);
    }
    return fired;
  };

  function consider(baseKey, label, periodPhrase, spentUsd, budgetUsd, pct, warnPct, critPct, subject = '') {
    if (fin(spentUsd) === null || fin(budgetUsd) === null || fin(pct) === null) return;
    const fired = instances.get(baseKey);
    const warnCrossed = pct >= warnPct && !(fired && fired.has(warnPct));
    const critCrossed = pct >= critPct && !(fired && fired.has(critPct));
    if (!warnCrossed && !critCrossed) {
      if (fired) touch(baseKey);
      return;
    }
    const levels = [];
    if (warnCrossed) levels.push(warnPct);
    if (critCrossed) levels.push(critPct);
    const top = Math.max(...levels);
    const key = `budget:${baseKey}:${top}`;
    const who = subject ? `${subject} ` : '';
    const title = `${subject ? subject : `${label} budget`} ${top}% threshold reached`;
    const body = `${who}spent ${money(spentUsd)} of ${money(budgetUsd)} ${periodPhrase} (${pctText(pct)} used).`;
    if (!fire(key, title, body)) return;
    const set = touch(baseKey);
    for (const lv of levels) set.add(lv);
  }

  function observe(evaluation, at = now()) {
    try {
      if (!isPlainObject(evaluation)) return;
      const t = fin(at) ?? fin(now());
      if (t === null) return;
      const warnPct = fin(evaluation.warnPct) ?? BUDGET_DEFAULTS.warnPct;
      const critPct = fin(evaluation.critPct) ?? BUDGET_DEFAULTS.critPct;
      const wins = isPlainObject(evaluation.windows) ? evaluation.windows : {};
      const day = dayKey(t);
      const week = weekKey(t);
      const month = monthKey(t);
      const check = (w, baseKey, label, phrase) => {
        if (!w || w.budgetUsd === null || w.usedPct === null) return;
        consider(baseKey, label, phrase, w.spentUsd, w.budgetUsd, w.usedPct, warnPct, critPct);
      };
      check(wins.today, `day:${day}`, 'Daily', 'today');
      check(wins.d7, `week:${week}`, 'Weekly', 'in the last 7 days');
      check(wins.d30, `month:${month}`, 'Monthly', 'in the last 30 days');
      for (const p of Array.isArray(evaluation.projects) ? evaluation.projects : []) {
        if (!p || typeof p.name !== 'string' || !p.name) continue;
        if (p.budgetUsd === null || p.usedPct === null) continue;
        const name = p.name.slice(0, 120);
        consider(`proj:${name}:${month}`, 'Project', 'in the last 30 days', p.spentUsd, p.budgetUsd, p.usedPct, warnPct, critPct, `Project "${name}":`);
      }
      prune();
    } catch { /* alert observation is best-effort */ }
  }

  function exportState() {
    prune();
    if (!instances.size) return null;
    const out = {};
    for (const [k, fired] of instances) out[k] = [...fired].sort((a, b) => a - b);
    return { v: 1, instances: out };
  }

  return { observe, exportState };
}
