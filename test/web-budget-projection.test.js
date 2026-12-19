// Budget view projection card: fake DOM + fake fetch, unknown/partial states, no innerHTML.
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
const { createBudgetView } = await import('../web/views/budget.js');

const walk = (node, out = []) => {
  out.push(node);
  for (const c of node.children ?? []) walk(c, out);
  return out;
};
const byClass = (node, cls) => walk(node).filter((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(cls));

const AT = new Date(2026, 5, 15, 12, 0, 0).getTime();
const WINDOWS = {
  today: { spentUsd: 6, partial: false, budgetUsd: 20, remainingUsd: 14, usedPct: 30, level: 'ok' },
  d7: { spentUsd: 70, partial: false, budgetUsd: 100, remainingUsd: 30, usedPct: 70, level: 'ok' },
  d30: { spentUsd: 250, partial: false, budgetUsd: 300, remainingUsd: 50, usedPct: 83.33, level: 'warn' },
};
const PROJECTION = {
  generatedAt: AT,
  dayFraction: 0.5,
  daily: { spentUsd: 6, projectedEodUsd: 12, budgetUsd: 20, projectedOverBudget: false, remainingUsd: 14 },
  next7d: { paceUsd: 10, projectedUsd: 70, budgetUsd: 50, projectedOverBudget: true, remainingUsd: 30 },
  next30d: { paceUsd: 10, projectedUsd: 300, budgetUsd: 300, projectedOverBudget: false, remainingUsd: 50, daysToBudget: 5, hitsBudgetAt: AT + 5 * 86_400_000 },
};
const CONFIGURED = {
  configured: true, warnPct: 80, critPct: 100,
  windows: WINDOWS, projects: [], anomaly: { todayUsd: 6, baselineUsd: 2, factor: 3, flagged: false },
  projection: PROJECTION, configPath: '~/.config/kulis/budget.json', warnings: [],
};

test('Budget view renders a projection card from /api/budget projection', async () => {
  const calls = [];
  const root = new Node_('section');
  const v = createBudgetView(root, { fetchJson: async (p) => { calls.push(p); return CONFIGURED; } });
  v.show();
  await tick();
  assert.deepEqual(calls, ['/api/budget']);
  const card = byClass(root, 'bud-projection')[0];
  assert.ok(card, 'projection card exists');
  const t = root.textContent;
  for (const s of [
    'Projection', 'Estimated from recent pace', 'Today EOD estimate', '~$12.00',
    'Next 7 days', '$10.00/day', '~$70.00', 'projected over budget',
    'Next 30 days', '~$300.00', 'Days to monthly budget', '~5 days', '2026-06-20',
  ]) {
    assert.ok(t.includes(s), `missing ${s}`);
  }
  assert.equal(byClass(root, 'bud-card').length, 3, 'existing gauge cards are unchanged');
  assert.equal(byClass(card, 'bud-proj-row').length, 4);
  assert.equal(byClass(card, 'over').length, 1, 'only the over-budget 7d row is marked');
  assert.doesNotMatch(t, /NaN|undefined|null/);
  v.hide();
});

test('Budget view projection: unknown/missing/partial states render em dashes, never $0 or null', async () => {
  const unknown = {
    configured: true, windows: WINDOWS, projects: [], anomaly: { flagged: false }, warnings: [],
    projection: {
      generatedAt: AT, dayFraction: 0.02,
      daily: { spentUsd: null, projectedEodUsd: null, budgetUsd: 20, projectedOverBudget: null, remainingUsd: null },
      next7d: { paceUsd: null, projectedUsd: null, budgetUsd: 100, projectedOverBudget: null, remainingUsd: null },
      next30d: {
        paceUsd: null, projectedUsd: null, budgetUsd: 300, projectedOverBudget: null,
        remainingUsd: null, daysToBudget: null, hitsBudgetAt: null,
      },
    },
  };
  const root = new Node_('section');
  const v = createBudgetView(root, { fetchJson: async () => unknown });
  v.show();
  await tick();
  const card = byClass(root, 'bud-projection')[0];
  assert.ok(card);
  assert.equal(byClass(card, 'bud-proj-val').length, 4);
  for (const n of byClass(card, 'bud-proj-val')) assert.equal(n.textContent.trim(), '—', 'unknown renders as an em dash');
  assert.doesNotMatch(root.textContent, /NaN|undefined|null|\$0\.00/);
  v.hide();

  // Missing projection block from an older payload degrades to dashes with no crash.
  const { projection: _drop, ...old } = CONFIGURED;
  const root2 = new Node_('section');
  const v2 = createBudgetView(root2, { fetchJson: async () => old });
  v2.show();
  await tick();
  const card2 = byClass(root2, 'bud-projection')[0];
  assert.ok(card2);
  for (const n of byClass(card2, 'bud-proj-val')) assert.equal(n.textContent.trim(), '—');
  assert.doesNotMatch(root2.textContent, /NaN|undefined|null|\$0\.00/);
  v2.hide();

  // At/over monthly budget reads clearly.
  const over = {
    ...CONFIGURED,
    projection: {
      ...PROJECTION,
      next30d: { ...PROJECTION.next30d, daysToBudget: 0, hitsBudgetAt: AT },
    },
  };
  const root3 = new Node_('section');
  const v3 = createBudgetView(root3, { fetchJson: async () => over });
  v3.show();
  await tick();
  assert.match(root3.textContent, /At or over monthly budget/);
  assert.ok(byClass(root3, 'bud-projection')[0]);
  v3.hide();
});

test('Budget projection assets stay local and safe', () => {
  const WEB = join(import.meta.dirname, '..', 'web');
  const src = readFileSync(join(WEB, 'views/budget.js'), 'utf8');
  assert.doesNotMatch(src, /\.innerHTML\b/);
  assert.doesNotMatch(src, /https?:\/\//);
  const css = readFileSync(join(WEB, 'budget.css'), 'utf8');
  assert.doesNotMatch(css, /https?:\/\//);
  for (const m of css.matchAll(/border-radius:\s*([^;]+);/g)) {
    for (const v of m[1].matchAll(/(\d+(?:\.\d+)?)px/g)) assert.ok(Number(v[1]) <= 8, `radius ${v[1]}px`);
    assert.doesNotMatch(m[1], /%|rem|em/, `relative radius ${m[1]}`);
  }
});
