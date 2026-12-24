// New views (Workflows, Budget, Waiting room): fake DOM + fake fetch, polling lifecycle, empty/error states.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise((r) => realSetTimeout(r, ms));

class Node_ {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.style = { setProperty() {} };
    this._text = ''; this.className = ''; this.listeners = {}; this.hidden = false;
  }
  get classList() {
    const self = this;
    return {
      toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); on ? set.add(c) : set.delete(c); self.className = [...set].join(' '); },
      add(c) { this.toggle(c, true); },
      remove(c) { this.toggle(c, false); },
    };
  }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  set innerHTML(_) { throw new Error('innerHTML must not be used'); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(' '); }
}
globalThis.document = {
  createElement: (t) => new Node_(t),
  createElementNS: (_, t) => new Node_(t),
  createTextNode: (t) => Object.assign(new Node_('#text'), { _text: String(t) }),
};
const { createRunsView, runProgress } = await import('../web/views/runs.js');
const { createBudgetView, fmtUsedPct } = await import('../web/views/budget.js');
const { costText } = await import('../web/lib/session.js');
const { createWaitingView, kindLabel } = await import('../web/views/waiting.js');

const NOW = 1_800_000_000_000;

/** Capture global timers so polling and hide() can be checked without real waits. */
function captureTimers() {
  const savedSet = globalThis.setTimeout, savedClear = globalThis.clearTimeout;
  let next = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms) => { const id = next++; timers.set(id, { fn, ms, cleared: false }); return id; };
  globalThis.clearTimeout = (id) => { const t = timers.get(id); if (t) t.cleared = true; };
  return {
    pending: () => [...timers.values()].filter((t) => !t.cleared),
    fire(ms) {
      for (const [id, t] of [...timers]) {
        if (!t.cleared && t.ms === ms) { timers.delete(id); t.fn(); }
      }
    },
    restore() { globalThis.setTimeout = savedSet; globalThis.clearTimeout = savedClear; },
  };
}

const walk = (node, out = []) => {
  out.push(node);
  for (const c of node.children ?? []) walk(c, out);
  return out;
};
const byClass = (node, cls) => walk(node).filter((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(cls));
const byText = (node, tag, text) => walk(node).find((n) => n.tag === tag && n.textContent.trim() === text);
const click = (btn) => { for (const f of btn.listeners.click ?? []) f(); };

// ---- runs -------------------------------------------------------------------------------------------
const RUNS = {
  generatedAt: NOW,
  runs: [
    {
      key: 'r1', sessionId: 'sess-1', harness: 'claude', runId: 'run-1', label: 'Deploy pipeline',
      project: 'kulis', model: 'claude-sonnet-4-5', sessionStatus: 'running', done: 2, current: 'Review',
      phases: [
        { title: 'Plan', status: 'completed' }, { title: 'Build', status: 'completed' },
        { title: 'Review', status: 'in_progress' }, { title: 'Ship', status: 'pending' },
      ],
      agents: Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, label: `agent-${i}`, phase: i % 2 ? 'Build' : 'Review', active: i === 0 })),
      startedAt: NOW - 600_000, lastTs: NOW - 5_000, durationMs: 595_000,
      cost: { basis: 'notional', apiEquivalentUsd: 1.25, partial: false },
      stuck: { reason: 'repeat', since: NOW - 120_000 }, conflictCount: 2, agentsTotal: 10,
    },
    {
      key: 'r2', sessionId: 'sess-2', harness: 'omp', label: 'Long workflow', sessionStatus: 'finished',
      phases: Array.from({ length: 60 }, (_, i) => ({ title: `Step ${i + 1}`, status: i < 30 ? 'completed' : i === 30 ? 'in_progress' : 'pending' })),
      agents: [], startedAt: NOW - 10_000, lastTs: NOW - 1_000, cost: { basis: 'unpriced' },
    },
  ],
};

test('runProgress limits phases to 50 and counts all of them', () => {
  const p = runProgress(RUNS.runs[1]);
  assert.equal(p.segs.length, 50);
  assert.equal(p.total, 60);
  assert.equal(p.done, 30);
  assert.equal(p.current.title, 'Step 31');
  assert.equal(p.segs[30].isCurrent, true);
  assert.deepEqual(runProgress({ phases: null }), { segs: [], total: 0, done: 0, current: null });
});

test('Runs view renders cards, phase strip, agents cap, badges, cost and Open session', async () => {
  const calls = [], selected = [];
  const root = new Node_('section');
  const v = createRunsView(root, { fetchJson: async (p) => { calls.push(p); return RUNS; }, select: (id) => selected.push(id) });
  v.show();
  await tick();
  assert.deepEqual(calls, ['/api/runs']);
  const t = root.textContent;
  for (const s of ['Workflows', 'Deploy pipeline', 'Claude Code', 'oh-my-pi', 'kulis', 'sonnet-4-5', '2/4', 'Now: Review', 'Stuck', 'repeat', '2 conflicts', 'API-equiv.', '$1.25', '+2 more', 'Open session']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assert.doesNotMatch(t, /NaN|undefined|null/);
  const cards = byClass(root, 'run-card');
  assert.equal(cards.length, 2);
  assert.equal(byClass(cards[0], 'run-phase').length, 4);
  assert.equal(byClass(cards[1], 'run-phase').length, 50, 'phase strip is capped at 50');
  assert.equal(byClass(cards[0], 'run-phase').filter((n) => n.className.includes('current')).length, 1);
  assert.equal(byClass(cards[0], 'run-agent').length, 8);
  const open = byText(cards[0], 'button', 'Open session');
  assert.equal(open.type, 'button');
  click(open);
  assert.deepEqual(selected, ['sess-1']);
  v.hide();
});

test('Runs view polls while visible, stops on hide, ignores stale responses', async () => {
  const timers = captureTimers();
  try {
    const calls = [];
    let release = null;
    const root = new Node_('section');
    const v = createRunsView(root, {
      fetchJson: (p) => {
        calls.push(p);
        if (calls.length === 1) return new Promise((r) => { release = r; });
        return Promise.resolve(RUNS);
      },
      select() {},
    });
    v.show();
    await tick();
    assert.equal(calls.length, 1);
    assert.match(root.textContent, /Loading/);
    v.hide();
    v.show();
    await tick();
    assert.equal(calls.length, 2);
    assert.match(root.textContent, /Deploy pipeline/);
    release(RUNS); // stale first response after hide/show must be ignored
    await tick();
    assert.match(root.textContent, /Deploy pipeline/);
    assert.equal(timers.pending().filter((x) => x.ms === 5000).length, 1);
    const before = calls.length;
    timers.fire(5000);
    await tick();
    assert.equal(calls.length, before + 1, 'timer chain refetches');
    v.hide();
    assert.equal(timers.pending().length, 0, 'hide clears the poll timer');
  } finally { timers.restore(); }
});

test('Runs view degrades on empty, missing and failing payloads', async () => {
  const root = new Node_('section');
  const v = createRunsView(root, { fetchJson: async () => ({ generatedAt: NOW, runs: [] }), select() {} });
  v.show();
  await tick();
  assert.match(root.textContent, /No workflow runs observed yet\./);
  v.hide();

  const root2 = new Node_('section');
  const v2 = createRunsView(root2, { fetchJson: async () => ({ nope: 1 }), select() {} });
  assert.doesNotThrow(() => v2.show());
  await tick();
  assert.match(root2.textContent, /No workflow runs observed yet|Could not load/);
  assert.doesNotMatch(root2.textContent, /NaN|undefined/);
  v2.hide();

  const root3 = new Node_('section');
  const v3 = createRunsView(root3, { fetchJson: async () => { throw new Error('offline'); }, select() {} });
  assert.doesNotThrow(() => v3.show());
  await tick();
  assert.match(root3.textContent, /Could not load/);
  v3.hide();
});

test('Runs view keeps previous data after a failed refresh and tolerates garbage runs', async () => {
  const timers = captureTimers();
  try {
    let fail = false;
    const root = new Node_('section');
    const v = createRunsView(root, {
      fetchJson: async () => {
        if (fail) throw new Error('down');
        return { generatedAt: NOW, runs: [{ sessionId: 's', phases: [null, { title: 'X' }], agents: [null, { label: 'a' }], cost: null }] };
      },
      select() {},
    });
    v.show();
    await tick();
    assert.match(root.textContent, /Workflows/);
    fail = true;
    timers.fire(5000);
    await tick();
    assert.ok(byClass(root, 'run-phase').some((n) => n.title === 'X'));
    assert.doesNotMatch(root.textContent, /Could not load|NaN|undefined/);
    v.hide();
  } finally { timers.restore(); }
});

// ---- budget -----------------------------------------------------------------------------------------
const CONFIGURED = {
  configured: true, warnPct: 80, critPct: 100,
  windows: {
    today: { spentUsd: 12.5, partial: true, budgetUsd: 20, remainingUsd: 7.5, usedPct: 62.5, level: 'ok' },
    d7: { spentUsd: null, partial: false, budgetUsd: 100, remainingUsd: null, usedPct: null, level: 'none' },
    d30: { spentUsd: 350, partial: false, budgetUsd: 300, remainingUsd: -50, usedPct: 116.67, level: 'over' },
  },
  projects: [
    { name: 'kulis', spentUsd: 15, partial: false, budgetUsd: 50, remainingUsd: 35, usedPct: 30, level: 'ok' },
    { name: 'warnproj', spentUsd: 85, partial: false, budgetUsd: 100, remainingUsd: 15, usedPct: 85, level: 'warn' },
    { name: 'scratch', spentUsd: null, partial: false, budgetUsd: 10, remainingUsd: null, usedPct: null, level: 'none' },
  ],
  anomaly: { todayUsd: 12.5, baselineUsd: 2, factor: 6.25, flagged: true },
  configPath: '~/.config/kulis/budget.json',
  warnings: ['dailyUsd must be a finite number > 0; ignored'],
};

test('budget helpers: percentages are 0..100, null spend is never $0', () => {
  assert.equal(fmtUsedPct(62.5), '62.5%');
  assert.equal(fmtUsedPct(50), '50%');
  assert.equal(fmtUsedPct(null), '—');
  assert.equal(fmtUsedPct(NaN), '—');
  assert.equal(costText(1.2, true, '—'), '$1.20+');
  assert.equal(costText(null, false, '—'), '—');
  assert.equal(costText(0, false, '—'), '$0.00');
});

test('Budget view renders gauges, anomaly, project table, warnings and polls', async () => {
  const timers = captureTimers();
  try {
    const calls = [];
    const root = new Node_('section');
    const v = createBudgetView(root, { fetchJson: async (p) => { calls.push(p); return CONFIGURED; } });
    v.show();
    await tick();
    assert.deepEqual(calls, ['/api/budget']);
    const t = root.textContent;
    for (const s of ['Budget', 'Today', 'Last 7 days', 'Last 30 days', '$12.50+', '$20.00', '62.5%', '116.7%', 'over by $50.00', 'Over budget', 'Within budget', 'Spending anomaly', '6.3×', 'Project budgets', 'kulis', 'scratch', 'Config warnings', 'dailyUsd must be a finite number']) {
      assert.ok(t.includes(s), `missing ${s}`);
    }
    assert.doesNotMatch(t, /NaN|undefined|null/);
    assert.doesNotMatch(t, /\$0\.00/, 'unpriced spend must not render as $0');
    assert.equal(byClass(root, 'bud-card').length, 3);
    assert.equal(byClass(root, 'bud-anomaly').length, 1);
    assert.equal(byClass(root, 'bud-projects').length, 1);
    assert.equal(timers.pending().filter((x) => x.ms === 10000).length, 1);
    const before = calls.length;
    timers.fire(10000);
    await tick();
    assert.equal(calls.length, before + 1);
    v.hide();
    assert.equal(timers.pending().length, 0);
  } finally { timers.restore(); }
});

test('Budget view: unconfigured shows the config path and example keys; errors degrade', async () => {
  const root = new Node_('section');
  const v = createBudgetView(root, { fetchJson: async () => ({ configured: false, warnings: [] }) });
  v.show();
  await tick();
  const t = root.textContent;
  for (const s of ['Budget', '~/.config/kulis/budget.json', 'dailyUsd', 'weeklyUsd', 'monthlyUsd', 'projects', 'notification']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assert.doesNotMatch(t, /NaN|undefined/);
  v.hide();

  const root2 = new Node_('section');
  const v2 = createBudgetView(root2, { fetchJson: async () => { throw new Error('x'); } });
  assert.doesNotThrow(() => v2.show());
  await tick();
  assert.match(root2.textContent, /Could not load budget/);
  v2.hide();

  const root3 = new Node_('section');
  const v3 = createBudgetView(root3, { fetchJson: async () => ({ configured: true, windows: {}, projects: [], anomaly: { flagged: false } }) });
  v3.show();
  await tick();
  assert.equal(byClass(root3, 'bud-card').length, 3);
  assert.doesNotMatch(root3.textContent, /NaN|undefined|Spending anomaly/);
  assert.equal(byClass(root3, 'bud-anomaly').length, 0);
  v3.hide();
});

// ---- waiting ----------------------------------------------------------------------------------------
const WAITING = {
  now: NOW,
  queue: [
    { id: 'sess-abc12345', harness: 'claude', kind: 'input', since: NOW - 90_000, waitedMs: 90_000, status: 'waiting', tool: '', title: 'Fix the failing test', project: 'kulis', model: 'claude-sonnet-4-5' },
    { id: 'sess-def67890', harness: 'omp', kind: 'permission', since: NOW - 30_000, waitedMs: 30_000, status: 'waiting', tool: 'bash', title: '', project: 'kulis' },
    { id: 'sess-ghi00000', harness: 'codex', kind: 'stalled', since: NOW - 300_000, waitedMs: 300_000, status: 'running', tool: 'edit', title: 'Quiet one', project: 'scratch' },
  ],
  totals: { waiting: 3, longestMs: 300_000, resolvedToday: 4, totalWaitedTodayMs: 600_000, medianWaitTodayMs: 45_000, longestWaitTodayMs: 420_000 },
  byHarness: [
    { harness: 'claude', waiting: 1, longestMs: 90_000, resolvedToday: 2, totalWaitedTodayMs: 200_000 },
    { harness: 'omp', waiting: 1, longestMs: 30_000, resolvedToday: 1, totalWaitedTodayMs: 100_000 },
  ],
  recent: [
    { id: 'sess-old00001', harness: 'claude', kind: 'permission', since: NOW - 500_000, resolvedAt: NOW - 400_000, waitedMs: 100_000 },
  ],
};

test('kindLabel maps known waiting kinds and tolerates unknown', () => {
  assert.deepEqual(['input', 'permission', 'stalled'].map(kindLabel), ['Your turn', 'Approval', 'Quiet']);
  assert.equal(kindLabel('other'), 'other');
  assert.equal(kindLabel(null), 'Waiting');
});

test('Waiting view renders stats, queue, Open button, harness breakdown and recent resolves', async () => {
  const calls = [], selected = [];
  const root = new Node_('section');
  const v = createWaitingView(root, { fetchJson: async (p) => { calls.push(p); return WAITING; }, select: (id) => selected.push(id) });
  v.show();
  await tick();
  assert.deepEqual(calls, ['/api/waiting']);
  const t = root.textContent;
  for (const s of ['Waiting room', 'not a control plane', 'Waiting now', 'Longest wait now', 'Median wait resolved today', 'Total waited today', 'Your turn', 'Approval', 'Quiet', 'Fix the failing test', 'sess-def', 'Claude Code', 'oh-my-pi', 'kulis', 'scratch', '1m 30s', '5m', '45s', '10m', 'bash', 'By harness', 'Recently resolved', 'waited 1m 40s', 'resolved 6m ago']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assert.doesNotMatch(t, /NaN|undefined/);
  const table = byClass(root, 'wt-queue')[0];
  assert.ok(table);
  const opens = walk(table).filter((n) => n.tag === 'button' && n.textContent.trim() === 'Open');
  assert.equal(opens.length, 3);
  click(opens[1]);
  assert.deepEqual(selected, ['sess-def67890']);
  v.hide();
});

test('Waiting view polls while visible, hide stops it; empty and failed states degrade', async () => {
  const timers = captureTimers();
  try {
    const calls = [];
    const root = new Node_('section');
    const v = createWaitingView(root, { fetchJson: async (p) => { calls.push(p); return WAITING; }, select() {} });
    v.show();
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(timers.pending().filter((x) => x.ms === 2000).length, 1);
    timers.fire(2000);
    await tick();
    assert.equal(calls.length, 2);
    v.hide();
    assert.equal(timers.pending().length, 0);
  } finally { timers.restore(); }

  const root2 = new Node_('section');
  const v2 = createWaitingView(root2, { fetchJson: async () => ({ now: NOW, queue: [], totals: {}, byHarness: [], recent: [] }), select() {} });
  v2.show();
  await tick();
  assert.match(root2.textContent, /Nothing is waiting on you\./);
  assert.doesNotMatch(root2.textContent, /NaN|undefined/);
  v2.hide();

  const root3 = new Node_('section');
  const v3 = createWaitingView(root3, { fetchJson: async () => { throw new Error('x'); }, select() {} });
  assert.doesNotThrow(() => v3.show());
  await tick();
  assert.match(root3.textContent, /Could not load waiting/);
  v3.hide();

  // A valid empty payload followed by a failure keeps the previous render.
  const root4 = new Node_('section');
  let fail = false;
  const v4 = createWaitingView(root4, { fetchJson: async () => { if (fail) throw new Error('down'); return WAITING; }, select() {} });
  v4.show();
  await tick();
  fail = true;
  v4.hide();
  v4.show();
  await tick();
  assert.match(root4.textContent, /Fix the failing test/);
  v4.hide();
});

// ---- guards -----------------------------------------------------------------------------------------
test('new view assets: no innerHTML, no remote origins, no pill radii', () => {
  const WEB = join(import.meta.dirname, '..', 'web');
  const read = (f) => readFileSync(join(WEB, f), 'utf8');
  for (const f of ['views/runs.js', 'views/budget.js', 'views/waiting.js']) {
    const src = read(f);
    assert.doesNotMatch(src, /\.innerHTML\b/);
    assert.doesNotMatch(src, /https?:\/\//);
    assert.doesNotMatch(src, /\bfetch\s*\(/);
  }
  for (const f of ['runs.css', 'budget.css', 'waiting.css']) {
    const css = read(f);
    assert.doesNotMatch(css, /https?:\/\//);
    for (const m of css.matchAll(/border-radius:\s*([^;]+);/g)) {
      for (const v of m[1].matchAll(/(\d+(?:\.\d+)?)px/g)) assert.ok(Number(v[1]) <= 8, `${f}: radius ${v[1]}px`);
      assert.doesNotMatch(m[1], /%|rem|em/, `${f}: relative radius ${m[1]}`);
    }
  }
});
