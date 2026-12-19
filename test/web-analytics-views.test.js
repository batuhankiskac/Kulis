// Analytics views (Tools, Tests & builds, Waste, Trends, Commits): fake DOM + fake fetch,
// polling/show/hide lifecycle, stale-drop guard, empty/error states, null costs and controls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise((r) => realSetTimeout(r, ms));

class Node_ {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {};
    this.style = { setProperty() {} };
    this._text = ''; this.className = ''; this.hidden = false; this.title = '';
  }
  append(...c) {
    for (const x of c) {
      if (x === null || x === undefined) continue;
      this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x);
    }
  }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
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

const { createToolsView } = await import('../web/views/tools.js');
const { createTestsView } = await import('../web/views/tests.js');
const { createWasteView } = await import('../web/views/waste.js');
const { createTrendsView } = await import('../web/views/trends.js');
const { createCommitsView } = await import('../web/views/commits.js');

const NOW = 1_800_000_000_000;
const walk = (node, out = []) => { out.push(node); for (const c of node.children ?? []) walk(c, out); return out; };
const byClass = (node, cls) => walk(node).filter((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(cls));
const byText = (node, tag, text) => walk(node).find((n) => n.tag === tag && n.textContent.trim() === text);
const click = (btn) => { for (const f of btn.listeners.click ?? []) f(); };
const assertClean = (root) => assert.doesNotMatch(root.textContent, /NaN|undefined/);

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

// ---- payloads ---------------------------------------------------------------------------------------
const TOOLS = {
  generatedAt: NOW,
  tools: [
    { name: 'Bash', mcp: null, calls: 12, errors: 2, errorRate: 2 / 12, p50Ms: 420, p95Ms: 1500, latencySamples: 10, lastTs: NOW - 60_000, lastErrorAt: NOW - 120_000 },
    { name: 'mcp__github__search', mcp: 'github', calls: 4, errors: 0, errorRate: 0, p50Ms: null, p95Ms: null, latencySamples: 0, lastTs: null, lastErrorAt: null },
  ],
  mcp: [
    { server: 'github', calls: 4, errors: 0, errorRate: 0, p50Ms: 30, p95Ms: 80, latencySamples: 3, tools: 2, lastTs: NOW - 30_000, lastErrorAt: null },
  ],
  totals: { calls: 16, errors: 2, latencySamples: 13 },
};

const TESTS = {
  generatedAt: NOW,
  projects: [
    {
      project: 'kulis', lastTest: { ts: NOW - 120_000, kind: 'test', command: 'node --test test/web-analytics-views.test.js --long-command-tail', ok: false, durationMs: 45_000, harness: 'claude' },
      lastBuild: { ts: NOW - 300_000, kind: 'build', command: 'npm run build', ok: true, durationMs: 12_000, harness: 'claude' },
      pass: 8, fail: 1, unknown: 0, redSince: NOW - 120_000, redMs: 60_000,
      timeline: [
        { ts: NOW - 300_000, kind: 'build', ok: true, command: 'npm run build', durationMs: 12_000 },
        { ts: NOW - 120_000, kind: 'test', ok: false, command: 'node --test', durationMs: 45_000 },
      ],
    },
    { project: 'empty', lastTest: null, lastBuild: null, pass: 0, fail: 0, unknown: 2, redSince: null, redMs: 0, timeline: [] },
  ],
  totals: { runs: 2, pass: 1, fail: 1, projects: 2 },
};

const WASTE = {
  generatedAt: NOW,
  windows: {
    today: {
      failedCalls: 3, failedTokens: 1200, failedApiUsd: 1.25, failedBilledUsd: null, failedPartial: true,
      retryCalls: 2, retryTokens: 800, retryApiUsd: 0.5, stuckCalls: 1, stuckTokens: 400, stuckApiUsd: null,
      categories: [{ kind: 'rate_limit', calls: 2, tokens: 700, apiUsd: 0.75 }, { kind: 'stuck', calls: 1, tokens: 400, apiUsd: null }],
    },
    d7: { failedCalls: 4, failedTokens: 2000, failedApiUsd: 2, failedPartial: false, retryCalls: 1, retryTokens: 100, retryApiUsd: 0.1, stuckCalls: 0, stuckTokens: 0, stuckApiUsd: 0, categories: [] },
    d30: {
      failedCalls: 9, failedTokens: 9000, failedApiUsd: 9.5, failedBilledUsd: 9.5, failedPartial: false,
      retryCalls: 5, retryTokens: 5000, retryApiUsd: 5, stuckCalls: 2, stuckTokens: 200, stuckApiUsd: 0.25,
      categories: [{ kind: 'server', calls: 5, tokens: 5000, apiUsd: 5 }],
    },
  },
  rows: {
    byModel: [
      { name: 'claude-sonnet-4-5', failedCalls: 2, failedTokens: 800, failedApiUsd: null, failedPartial: false, retryCalls: 1, retryApiUsd: 0.2, stuckCalls: 0, stuckApiUsd: 0, totalCalls: 20 },
    ],
    byHarness: [{ name: 'claude', failedCalls: 3, failedTokens: 1200, failedApiUsd: 1.25, failedPartial: true, retryCalls: 2, retryApiUsd: 0.5, stuckCalls: 1, stuckApiUsd: null, totalCalls: 30 }],
    byProject: [{ name: 'kulis', failedCalls: 1, failedTokens: 200, failedApiUsd: 0.25, failedPartial: false, retryCalls: 0, retryApiUsd: 0, stuckCalls: 0, stuckApiUsd: 0, totalCalls: 10 }],
  },
  stuck: { active: 1, reasons: { repeat: 1, error: 0, burn: 0 }, sessions: [{ id: 'sess-stuck-1', reason: 'repeat', since: NOW - 600_000, cost: null }] },
};

const TRENDS = {
  generatedAt: NOW,
  series: [
    { day: '2026-12-17', tokens: 1000, apiEquivalentUsd: 0.5, calls: 2, errorRate: 0, cacheHit: 0.2, speedTps: 40 },
    { day: '2026-12-18', tokens: 2500, apiEquivalentUsd: 1.25, calls: 4, errorRate: 0.1, cacheHit: 0.5, speedTps: 55 },
    { day: '2026-12-19', tokens: 4000, apiEquivalentUsd: null, calls: 6, errorRate: 0.05, cacheHit: 0.4, speedTps: 60 },
  ],
  comparisons: {
    d7: {
      current: { tokens: 7500, apiEquivalentUsd: 1.75, calls: 12, errors: 1, errorRate: 0.08, cacheHit: 0.4, speedTps: 52 },
      previous: { tokens: 6000, apiEquivalentUsd: 2, calls: 10, errors: 2, errorRate: 0.06, cacheHit: 0.4, speedTps: 46 },
      deltas: { tokensPct: 25, apiPct: -10, callsPct: null, errorRatePts: 2.5, cacheHitPts: 0, speedPct: 12 },
    },
    d30: {
      current: { tokens: 30000, apiEquivalentUsd: null, calls: 80, errors: 2, errorRate: 0.025, cacheHit: null, speedTps: null },
      previous: null,
      deltas: { tokensPct: 50, apiPct: null, callsPct: 20, errorRatePts: null, cacheHitPts: null, speedPct: null },
    },
  },
  models: [
    { model: 'claude-opus-4-5', tokens: 5000, previousTokens: 3000, tokenSharePct: 42.5, shareDeltaPts: 7.5, apiEquivalentUsd: 4.2 },
    { model: 'claude-haiku-4', tokens: 2500, previousTokens: 3000, tokenSharePct: null, shareDeltaPts: -7.5, apiEquivalentUsd: null },
  ],
};

const COMMITS = {
  generatedAt: NOW,
  total: 3,
  projects: [
    {
      key: 'kulis', name: 'kulis', branch: 'main', commits: [
        { sha: 'abcdef1234567890', short: 'abcdef1', ts: NOW - 120_000, message: 'Feat: add analytics views with a very long message that should be clipped nicely', kind: 'commit', ref: 'HEAD', matched: { id: 'sess-9', harness: 'claude', distanceMs: 30_000 } },
        { sha: '1234567890abcdef', short: '1234567', ts: NOW - 400_000, message: 'Merge branch feature', kind: 'merge', matched: null },
      ],
    },
    {
      key: 'other', name: 'other repo', branch: 'dev', commits: [
        { sha: 'fedcba9876543210', short: 'fedcba9', ts: NOW - 900_000, message: 'Checkout', kind: 'checkout', matched: { id: 'sess-10', harness: 'omp', distanceMs: 5000 } },
      ],
    },
  ],
};

// ---- tools -----------------------------------------------------------------------------------------
test('Tools view renders summary, tools table, MCP table and unknown dashes', async () => {
  const calls = [];
  const root = new Node_('section');
  const v = createToolsView(root, { fetchJson: async (p) => { calls.push(p); return TOOLS; } });
  v.show();
  assert.match(root.textContent, /Loading/);
  await tick();
  assert.deepEqual(calls, ['/api/tools']);
  const t = root.textContent;
  for (const s of ['Tools', 'Tools observed', 'MCP servers', 'Tool calls', 'Tool errors', 'Bash', 'mcp__github__search', 'github', '12', '2', '17%', '420 ms', '1.5 s', '1m ago']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assert.equal(byClass(root, 'tools-tbl').length, 2);
  assertClean(root);
  v.hide();
  assert.equal(root.hidden, true);
});

test('Tools view polls every 10s while visible, clears on hide and drops stale responses', async () => {
  const timers = captureTimers();
  try {
    const calls = [];
    let release = null;
    const fresh = { ...TOOLS, tools: [{ name: 'fresh-tool', calls: 1, errors: 0, errorRate: 0, p50Ms: 1, p95Ms: 2, latencySamples: 1, lastTs: NOW }], mcp: [] };
    const stale = { ...TOOLS, tools: [{ name: 'stale-tool', calls: 99, errors: 0, errorRate: 0, p50Ms: 1, p95Ms: 2, latencySamples: 1, lastTs: NOW }], mcp: [] };
    const root = new Node_('section');
    const v = createToolsView(root, {
      fetchJson: () => {
        calls.push(1);
        if (calls.length === 1) return new Promise((r) => { release = r; });
        return Promise.resolve(fresh);
      },
    });
    v.show();
    await tick();
    v.hide();
    v.show();
    await tick();
    assert.match(root.textContent, /fresh-tool/);
    release(stale);
    await tick();
    assert.match(root.textContent, /fresh-tool/);
    assert.doesNotMatch(root.textContent, /stale-tool/);
    assert.equal(timers.pending().filter((x) => x.ms === 10000).length, 1);
    const before = calls.length;
    timers.fire(10000);
    await tick();
    assert.equal(calls.length, before + 1);
    v.hide();
    assert.equal(timers.pending().length, 0);
  } finally { timers.restore(); }
});

test('Tools view handles empty, malformed and failing payloads', async () => {
  const root = new Node_('section');
  const v = createToolsView(root, { fetchJson: async () => ({ generatedAt: NOW, tools: [], mcp: [], totals: {} }) });
  v.show(); await tick();
  assert.match(root.textContent, /No tool results observed yet\./);
  assert.match(root.textContent, /No MCP server calls observed yet\./);
  assertClean(root);
  v.hide();

  const root2 = new Node_('section');
  const v2 = createToolsView(root2, { fetchJson: async () => ({ nope: true }) });
  v2.show(); await tick();
  assert.match(root2.textContent, /Could not load tool health\./);
  v2.hide();

  const root3 = new Node_('section');
  const v3 = createToolsView(root3, { fetchJson: async () => { throw new Error('offline'); } });
  v3.show(); await tick();
  assert.match(root3.textContent, /Could not load tool health\./);
  v3.hide();
});

// ---- tests -----------------------------------------------------------------------------------------
test('Tests view renders project cards, last test/build status, red state and timeline', async () => {
  const root = new Node_('section');
  const v = createTestsView(root, { fetchJson: async () => TESTS });
  v.show(); await tick();
  const t = root.textContent;
  for (const s of ['Tests & builds', 'Projects', 'Runs', 'Passed', 'Failed', 'kulis', 'empty', 'Last test', 'Last build', 'pass', 'fail', 'unknown', 'pass 8', 'fail 1', 'unknown 0', 'red for 2m', 'since 2m ago', 'node --test', 'npm run build', '45s', '12s', 'No test run yet.', 'No build run yet.', 'Timeline']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assert.equal(byClass(root, 'test-proj').length, 2);
  const dots = byClass(root, 'test-dot');
  assert.equal(dots.length, 2);
  assert.ok(dots[0].className.includes('ok'));
  assert.ok(dots[1].className.includes('fail'));
  assertClean(root);
  v.hide();
});

test('Tests view shows historical red time neutrally after the latest run passed', async () => {
  const root = new Node_('section');
  const payload = {
    generatedAt: NOW,
    projects: [{
      project: 'resolved', lastTest: { ts: NOW - 60_000, kind: 'test', command: 'npm test', ok: true, durationMs: 1000, harness: 'claude' },
      lastBuild: null, pass: 4, fail: 1, unknown: 0, redSince: null, redMs: 60_000, timeline: [],
    }],
    totals: { runs: 5, pass: 4, fail: 1, projects: 1 },
  };
  const v = createTestsView(root, { fetchJson: async () => payload });
  v.show(); await tick();
  assert.equal(byClass(root, 'test-red-chip').length, 0);
  assert.match(root.textContent, /red total 1m/);
  assert.match(root.textContent, /pass 4/);
  assertClean(root);
  v.hide();
});

test('Tests view empty/error and timer cleanup', async () => {
  const timers = captureTimers();
  try {
    const root = new Node_('section');
    const v = createTestsView(root, { fetchJson: async () => ({ generatedAt: NOW, projects: [], totals: { runs: 0, pass: 0, fail: 0, projects: 0 } }) });
    v.show(); await tick();
    assert.match(root.textContent, /No test or build runs observed yet\./);
    assert.equal(timers.pending().filter((x) => x.ms === 10000).length, 1);
    v.hide();
    assert.equal(timers.pending().length, 0);

    const root2 = new Node_('section');
    const v2 = createTestsView(root2, { fetchJson: async () => { throw new Error('down'); } });
    v2.show(); await tick();
    assert.match(root2.textContent, /Could not load test health\./);
    v2.hide();
  } finally { timers.restore(); }
});

// ---- waste -----------------------------------------------------------------------------------------
test('Waste view renders KPIs, categories, entity tables and stuck sessions per window', async () => {
  const root = new Node_('section');
  const v = createWasteView(root, { fetchJson: async () => WASTE });
  v.show(); await tick();
  const t = root.textContent;
  for (const s of ['Waste', 'Today', '7d', '30d', 'Failed calls', 'Failed API-equiv. USD', 'Retry calls', 'Stuck calls', '$1.25+', 'partial pricing', 'Categories may overlap', 'rate_limit', 'stuck', 'By model (last 30 days)', 'claude-sonnet-4-5', 'By harness (last 30 days)', 'claude', 'By project (last 30 days)', 'kulis', 'Stuck sessions', 'sess-stuck-1', 'repeat', 'cost —']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assertClean(root);

  const seg = byClass(root, 'waste-seg')[0];
  const buttons = walk(seg).filter((n) => n.tag === 'button');
  assert.deepEqual(buttons.map((b) => b.textContent), ['Today', '7d', '30d']);
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  click(buttons[2]);
  assert.equal(buttons[2].getAttribute('aria-pressed'), 'true');
  const t2 = root.textContent;
  assert.ok(t2.includes('$9.50'), '30d failed cost shown');
  assert.ok(t2.includes('server'), '30d category shown');
  const kpis = byClass(root, 'waste-kpi').map((n) => n.textContent).join(' | ');
  assert.ok(kpis.includes('$9.50'), '30d failed cost KPI shown');
  assert.equal(kpis.includes('$1.25+'), false, 'today KPI replaced');
  assertClean(root);
  v.hide();
});

test('Waste view handles missing windows, empty payloads and errors', async () => {
  const root = new Node_('section');
  const v = createWasteView(root, { fetchJson: async () => ({ generatedAt: NOW, windows: {}, rows: {}, stuck: { active: 0, sessions: [] } }) });
  v.show(); await tick();
  assert.match(root.textContent, /No waste recorded for this window yet\./);
  assert.match(root.textContent, /No data for this window yet\./);
  assert.match(root.textContent, /No active stuck sessions\./);
  assertClean(root);
  v.hide();

  const root2 = new Node_('section');
  const v2 = createWasteView(root2, { fetchJson: async () => null });
  v2.show(); await tick();
  assert.match(root2.textContent, /Could not load waste report\./);
  v2.hide();
});

// ---- trends ----------------------------------------------------------------------------------------
test('Trends view renders comparisons, inline SVG chart and model movers; metric toggle redraws', async () => {
  const calls = [];
  const root = new Node_('section');
  const v = createTrendsView(root, { fetchJson: async (p) => { calls.push(p); return TRENDS; } });
  v.show(); await tick();
  assert.deepEqual(calls, ['/api/trends']);
  const t = root.textContent;
  for (const s of ['Trends', 'Last 7 days', 'Last 30 days', 'Tokens', 'API-equiv. USD', 'Calls', 'Error rate', 'Cache hit', 'Speed', '+25.0%', '-10.0%', '+2.5 pts', '0 pts', '+12.0%', 'Daily tokens', '2026-12-17', '2026-12-19', 'Model movers (last 7 days)', 'claude-opus-4-5', '42.5%', '+7.5 pts', '$4.20']) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assertClean(root);
  const chart = byClass(root, 'trend-chart')[0];
  assert.ok(chart, 'svg chart present');
  assert.equal(chart.tag, 'svg');
  assert.ok(byClass(root, 'trend-line').length >= 1, 'line path drawn');
  assert.equal(calls.length, 1);

  const seg = byClass(root, 'trend-seg')[0];
  const buttons = walk(seg).filter((n) => n.tag === 'button');
  assert.deepEqual(buttons.map((b) => b.textContent), ['Tokens', 'Cost', 'Cache hit', 'Speed']);
  click(buttons[1]);
  assert.equal(calls.length, 1, 'metric toggle does not refetch');
  assert.equal(buttons[1].getAttribute('aria-pressed'), 'true');
  assert.match(root.textContent, /Daily cost/);
  assert.ok(byClass(root, 'trend-line').length >= 1, 'cost line path drawn');
  click(buttons[3]);
  assert.match(root.textContent, /Daily speed/);
  assert.equal(byClass(root, 'trend-chart').length, 1);
  assertClean(root);
  v.hide();
});

test('Trends view handles empty, malformed, failed payloads and hide cleanup', async () => {
  const timers = captureTimers();
  try {
    const root = new Node_('section');
    const v = createTrendsView(root, { fetchJson: async () => ({ generatedAt: NOW, series: [] }) });
    v.show(); await tick();
    assert.match(root.textContent, /No trend data yet\./);
    assert.equal(timers.pending().filter((x) => x.ms === 10000).length, 1);
    v.hide();
    assert.equal(timers.pending().length, 0);

    const root2 = new Node_('section');
    const v2 = createTrendsView(root2, { fetchJson: async () => ({ comparisons: {}, series: [{ day: 'x', tokens: null }] }) });
    v2.show(); await tick();
    assert.match(root2.textContent, /No tokens samples yet\./);
    assertClean(root2);
    v2.hide();

    const root3 = new Node_('section');
    const v3 = createTrendsView(root3, { fetchJson: async () => { throw new Error('down'); } });
    v3.show(); await tick();
    assert.match(root3.textContent, /Could not load trends\./);
    v3.hide();
  } finally { timers.restore(); }
});

// ---- commits ---------------------------------------------------------------------------------------
test('Commits view renders projects, branches, messages and matched session buttons', async () => {
  const timers = captureTimers();
  try {
    const selected = [];
    const root = new Node_('section');
    const v = createCommitsView(root, { fetchJson: async () => COMMITS, select: (id) => selected.push(id) });
    v.show(); await tick();
    const t = root.textContent;
    for (const s of ['Commits', 'kulis', 'main', 'abcdef1', 'Feat: add analytics', 'merge', 'Merge branch feature', 'other repo', 'dev', 'fedcba9', 'Checkout', 'Claude Code', 'oh-my-pi', 'Open session']) {
      assert.ok(t.includes(s), `missing ${s}`);
    }
    assertClean(root);
    const openButtons = byClass(root, 'commit-open');
    assert.equal(openButtons.length, 2, 'only matched commits with an id get a button');
    for (const b of openButtons) assert.equal(b.type, 'button');
    click(openButtons[0]);
    click(openButtons[1]);
    assert.deepEqual(selected, ['sess-9', 'sess-10']);
    assert.equal(timers.pending().filter((x) => x.ms === 15000).length, 1);
    v.hide();
    assert.equal(timers.pending().length, 0);
  } finally { timers.restore(); }
});

test('Commits view handles empty, malformed and failing payloads', async () => {
  const root = new Node_('section');
  const v = createCommitsView(root, { fetchJson: async () => ({ generatedAt: NOW, total: 0, projects: [] }) });
  v.show(); await tick();
  assert.match(root.textContent, /No commits observed yet\./);
  assertClean(root);
  v.hide();

  const root2 = new Node_('section');
  const v2 = createCommitsView(root2, { fetchJson: async () => ({ projects: [{ name: 'g', commits: [null, { sha: null, message: 7 }] }] }) });
  v2.show(); await tick();
  assert.match(root2.textContent, /g/);
  assert.doesNotMatch(root2.textContent, /NaN|undefined/);
  assert.equal(byClass(root2, 'commit-open').length, 0);
  v2.hide();

  const root3 = new Node_('section');
  const v3 = createCommitsView(root3, { fetchJson: async () => { throw new Error('down'); } });
  v3.show(); await tick();
  assert.match(root3.textContent, /Could not load commits\./);
  v3.hide();
});

test('Analytics CSS defines styles for all five views without remote URLs', () => {
  const css = readFileSync(new URL('../web/analytics.css', import.meta.url), 'utf8');
  for (const cls of ['.an-body', '.waste-seg', '.trend-chart', '.commit-row', '.test-timeline']) {
    assert.ok(css.includes(cls), `css missing ${cls}`);
  }
  assert.doesNotMatch(css, /@import|url\(\s*['"]?https?:/i);
});
