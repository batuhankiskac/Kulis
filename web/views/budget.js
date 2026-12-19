// views/budget.js - API-equivalent spending budget guardrail (notifications only, no agent control).
// Data: GET /api/budget -> {configured, warnPct, critPct, windows:{today,d7,d30:{spentUsd,partial,budgetUsd,
//   remainingUsd,usedPct,level:'none'|'ok'|'warn'|'over'}}, projects:[{name,spentUsd,partial,budgetUsd,
//   remainingUsd,usedPct,level}], anomaly:{todayUsd,baselineUsd,factor,flagged}, configPath, warnings:[]}.
// Invariants (for the AI maintainer):
//  - Read-only; same-origin fetch through the injected fetchJson; all text via textContent / el().
//  - spentUsd null means unpriced (shown as an em dash, never $0). usedPct is already 0..100, not a 0..1 ratio.
//  - Budgets are a notification guardrail only: this page never implies Kulis pauses or blocks agents.
//  - Polls with a setTimeout chain only while visible (10 s); stale responses are dropped by a generation counter.
//  - Missing/garbage payload keeps the previous data; with no data it degrades to a message, never a throw.
import { el } from '../lib/charts.js';
import { fmtUsd } from '../lib/format.js';

const POLL_MS = 10_000;
const DASH = '—';
const DEFAULT_CONFIG_PATH = '~/.config/kulis/budget.json';
const WINDOWS = [['today', 'Today'], ['d7', 'Last 7 days'], ['d30', 'Last 30 days']];
const LEVELS = new Set(['none', 'ok', 'warn', 'over']);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Percent 0..100 as compact text: '42%', '42.5%', or an em dash for unknown. */
export function fmtUsedPct(p) {
  const n = num(p);
  if (n === null) return DASH;
  const r = Math.round(n * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)}%`;
}

/** '$1.20+' for a partial total, '—' for null (unpriced), never $0 for null. */
export function spentText(v, partial) {
  const n = num(v);
  if (n === null) return DASH;
  return `${fmtUsd(n)}${partial ? '+' : ''}`;
}

const levelOf = (v) => (LEVELS.has(v) ? v : 'none');
const pctWidth = (p) => {
  const n = num(p);
  return n === null ? 0 : Math.min(100, Math.max(0, n));
};

function gaugeCard(label, w) {
  const win = w && typeof w === 'object' ? w : {};
  const level = levelOf(win.level);
  const spent = num(win.spentUsd);
  const budget = num(win.budgetUsd);
  const remaining = num(win.remainingUsd);
  const used = num(win.usedPct);
  const partial = win.partial === true;
  const card = el('div', `card bud-card bud-lv-${level}`);

  const h = el('h3', '', label);
  if (budget !== null) h.append(el('small', '', `budget ${fmtUsd(budget)}`));
  card.append(h);

  const big = el('div', 'bud-spent mono', spentText(spent, partial));
  if (spent === null) big.title = 'Unpriced: no priced calls in this window (not zero).';
  else if (partial) big.title = 'Partial: some calls are unpriced, so this is a lower bound.';
  card.append(big);

  if (budget !== null) {
    const meter = el('div', 'bud-meter');
    const fill = el('i');
    fill.style.width = `${pctWidth(used)}%`;
    meter.append(fill);
    card.append(meter);
  }

  const meta = el('div', 'bud-meta');
  if (budget === null) {
    meta.append(el('span', '', 'No budget set for this window'));
  } else {
    if (used !== null) meta.append(el('span', 'bud-pct', `${fmtUsedPct(used)} used`));
    if (remaining !== null) {
      meta.append(el('span', `bud-rem${remaining < 0 ? ' over' : ''}`,
        remaining < 0 ? `over by ${fmtUsd(-remaining)}` : `${fmtUsd(remaining)} remaining`));
    } else if (spent === null) {
      meta.append(el('span', '', 'remaining unknown (unpriced)'));
    }
  }
  card.append(meta);

  const levelNote = level === 'over' ? 'Over budget'
    : level === 'warn' ? 'Near budget'
      : level === 'ok' ? 'Within budget'
        : 'No budget';
  card.append(el('div', `bud-level bud-lv-${level}`, levelNote));
  return card;
}

function anomalyCard(anomaly) {
  if (!anomaly || typeof anomaly !== 'object' || anomaly.flagged !== true) return null;
  const today = num(anomaly.todayUsd);
  const base = num(anomaly.baselineUsd);
  const factor = num(anomaly.factor);
  const card = el('div', 'card bud-anomaly');
  card.append(el('h3', '', 'Spending anomaly'));
  let msg = `Today's API-equivalent spend is ${today !== null ? fmtUsd(today) : DASH}`;
  if (factor !== null) msg += `, about ${Math.round(factor * 10) / 10}× the 30-day daily baseline`;
  if (base !== null) msg += ` (${fmtUsd(base)})`;
  msg += '.';
  card.append(el('p', 'note warn', msg));
  return card;
}

function projectTable(projects) {
  const rows = (Array.isArray(projects) ? projects : []).filter((p) => p && typeof p === 'object');
  if (!rows.length) return null;
  const card = el('div', 'card bud-projects');
  card.append(el('h3', '', 'Project budgets'));
  const t = el('table', 'tbl');
  const hr = el('tr');
  for (const h of ['Project', 'Spent', 'Budget', 'Remaining', 'Used']) hr.append(el('th', '', h));
  const thead = el('thead'); thead.append(hr); t.append(thead);
  const tb = el('tbody');
  for (const p of rows) {
    const tr = el('tr');
    const name = p.name !== undefined && p.name !== null ? String(p.name) : DASH;
    const used = num(p.usedPct);
    const level = levelOf(p.level);
    const spent = num(p.spentUsd);
    const remaining = num(p.remainingUsd);
    const spentCell = el('td', 'num', spentText(spent, p.partial === true));
    if (spent === null) spentCell.title = 'Unpriced (not zero)';
    const remCell = el('td', 'num', remaining === null ? DASH : fmtUsd(remaining));
    tr.append(
      el('td', '', name),
      spentCell,
      el('td', 'num', num(p.budgetUsd) === null ? DASH : fmtUsd(p.budgetUsd)),
      remCell,
      el('td', `num bud-used bud-lv-${level}`, fmtUsedPct(used)),
    );
    tb.append(tr);
  }
  t.append(tb);
  card.append(t);
  return card;
}

function setupCard(configPath) {
  const path = typeof configPath === 'string' && configPath ? configPath : DEFAULT_CONFIG_PATH;
  const card = el('div', 'card bud-setup');
  card.append(el('h3', '', 'No budget configured'));
  card.append(el('p', 'note', 'Create a budget file to turn on API-equivalent spend thresholds. Budgets only send notifications; they do not pause or control agents.'));
  const p1 = el('pre', 'bud-pre');
  p1.append(el('code', '', path));
  card.append(p1);
  const p2 = el('pre', 'bud-pre');
  p2.append(el('code', '', '{\n  "dailyUsd": 20,\n  "weeklyUsd": 100,\n  "monthlyUsd": 300,\n  "projects": { "my-project": 50 }\n}'));
  card.append(p2);
  card.append(el('p', 'sub', 'Optional keys: dailyUsd, weeklyUsd, monthlyUsd, projects; warnPct and critPct tune thresholds. Amounts are API-equivalent USD (list price of the same tokens), not money billed.'));
  return card;
}

export function createBudgetView(root, { fetchJson } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Budget'));
  head.append(el('span', 'sub', 'API-equivalent spend guardrail: notifications only, no control over agents.'));
  const body = el('div', 'budget-body');
  root.append(head, body);

  function schedule() {
    clearTimeout(timer); timer = 0;
    if (!visible) return;
    timer = setTimeout(() => { timer = 0; refetch(); }, POLL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function refetch() {
    if (!visible) return;
    const my = ++gen;
    let d = null;
    try { d = await fetchJson('/api/budget'); } catch { d = null; }
    if (my !== gen || !visible) return;
    if (d && typeof d === 'object' && !Array.isArray(d)) { data = d; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', failed ? 'Could not load budget data.' : loading ? 'Loading…' : ''));
      body.append(card);
      return;
    }
    if (data.configured !== true) {
      body.append(setupCard(data.configPath));
      const warnings = Array.isArray(data.warnings) ? data.warnings : [];
      if (warnings.length) body.append(warningsCard(warnings));
      return;
    }

    const wins = data.windows && typeof data.windows === 'object' ? data.windows : {};
    const grid = el('div', 'grid g3 bud-grid');
    for (const [key, label] of WINDOWS) grid.append(gaugeCard(label, wins[key]));
    body.append(grid);

    const anomaly = anomalyCard(data.anomaly);
    if (anomaly) body.append(anomaly);

    const projects = projectTable(data.projects);
    if (projects) body.append(projects);

    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    if (warnings.length) body.append(warningsCard(warnings));
  }

  function warningsCard(warnings) {
    const card = el('div', 'card bud-warnings');
    card.append(el('h3', '', 'Config warnings'));
    const ul = el('ul', 'bud-warn-list');
    for (const w of warnings) {
      if (w === undefined || w === null) continue;
      ul.append(el('li', '', String(w)));
    }
    card.append(ul);
    return card;
  }

  return {
    show() {
      visible = true;
      root.hidden = false;
      if (!data) { loading = true; failed = false; }
      draw();
      refetch();
    },
    hide() {
      visible = false;
      root.hidden = true;
      gen++;
      clearTimeout(timer); timer = 0;
    },
    update() { /* polled while visible; no extra refetch needed */ },
  };
}
