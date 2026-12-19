/** Runs view phase economics section: fake DOM rendering, unpriced/unknown handling, degradation and polling. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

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
const { createRunsView } = await import('../web/views/runs.js');

const NOW = 1_800_000_000_000;
const walk = (node, out = []) => {
  out.push(node);
  for (const c of node.children ?? []) walk(c, out);
  return out;
};
const byClass = (node, cls) => walk(node).filter((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(cls));
const byText = (node, tag, text) => walk(node).find((n) => n.tag === tag && n.textContent.trim() === text);
const click = (btn) => { for (const f of btn.listeners.click ?? []) f(); };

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

const ECON_RUN = {
  key: 'r1', sessionId: 'sess-1', harness: 'claude', runId: 'run-1', label: 'Deploy pipeline',
  project: 'kulis', model: 'claude-sonnet-4-5', sessionStatus: 'running', done: false, current: 'Build',
  phases: [{ title: 'Plan', status: 'completed' }, { title: 'Build', status: 'in_progress' }],
  agents: [],
  startedAt: NOW - 100_000, lastTs: NOW - 2_000, durationMs: 98_000,
  cost: { basis: 'notional', apiEquivalentUsd: 1.25 },
  phaseEconomics: {
    totalDurationMs: 80_000,
    phases: [
      { title: 'Plan', startedAt: NOW - 90_000, endedAt: NOW - 60_000, durationMs: 30_000, apiEquivalentUsd: 0.5, billedUsd: null, calls: 2, tokensTotal: 180, pricedCalls: 1, unpricedCalls: 1, agents: 1 },
      { title: 'Build', startedAt: NOW - 60_000, endedAt: NOW - 50_000, durationMs: 10_000, apiEquivalentUsd: null, billedUsd: null, calls: 1, tokensTotal: 7, pricedCalls: 0, unpricedCalls: 1, agents: 0 },
      { title: 'Plan', startedAt: NOW - 50_000, endedAt: null, durationMs: 50_000, apiEquivalentUsd: 1.0, billedUsd: 0.75, calls: 1, tokensTotal: 50, pricedCalls: 1, unpricedCalls: 0, agents: 2 },
    ],
  },
};

test('runs view renders phase economics rows, cost chips, rework and active marker', async () => {
  const timers = captureTimers();
  try {
    const calls = [], selected = [];
    const root = new Node_('section');
    const v = createRunsView(root, {
      fetchJson: async (p) => { calls.push(p); return { generatedAt: NOW, runs: [ECON_RUN] }; },
      select: (id) => selected.push(id),
    });
    v.show();
    await tick();
    assert.deepEqual(calls, ['/api/runs']);
    const t = root.textContent;
    for (const s of ['Workflows', 'Deploy pipeline', 'Phase economics', 'total 1m 20s', 'Plan', 'Build', '30s', '10s', '50s', '$0.50', '$1.25', 'API-equiv.', 'Billed $0.75', 'unpriced', '2 calls', '1 call', '180 tok', '7 tok', '1 agent', '2 agents', 'rework', 'active', 'Open session']) {
      assert.ok(t.includes(s), `missing ${s}`);
    }
    assert.doesNotMatch(t, /NaN|undefined(null)?/);
    const cards = byClass(root, 'run-card');
    assert.equal(cards.length, 1);
    assert.equal(byClass(cards[0], 'run-econ').length, 1);
    assert.equal(byClass(cards[0], 'run-econ-row').length, 3);
    assert.equal(byClass(cards[0], 'run-econ-rework').length, 1, 'repeated Plan row marked rework');
    assert.equal(byClass(cards[0], 'run-econ-active').length, 1, 'last row of an active run marked active');
    // Existing progress/phase strip and open-session action still work.
    assert.equal(byClass(cards[0], 'run-phase').length, 2);
    assert.ok(byClass(cards[0], 'chip-notional').length >= 1, 'notional/aPI-equiv chip rendered');
    assert.ok(byClass(cards[0], 'chip-billed').length >= 1, 'billed chip rendered');
    assert.ok(byClass(cards[0], 'chip-unpriced').length >= 1, 'unpriced chip rendered');
    const open = byText(cards[0], 'button', 'Open session');
    click(open);
    assert.deepEqual(selected, ['sess-1']);
    assert.equal(timers.pending().filter((x) => x.ms === 5000).length, 1);
    v.hide();
    assert.equal(timers.pending().length, 0);
  } finally { timers.restore(); }
});

test('runs view degrades safely when phase economics is absent, empty or malformed', async () => {
  const runs = [
    { key: 'r1', sessionId: 's1', label: 'No econ', phases: [{ title: 'A', status: 'completed' }], agents: [], cost: null },
    { key: 'r2', sessionId: 's2', label: 'Empty econ', phases: [{ title: 'A', status: 'completed' }], agents: [], phaseEconomics: { phases: [] } },
    { key: 'r3', sessionId: 's3', label: 'Garbage econ', phases: [{ title: 'A', status: 'completed' }], agents: [], phaseEconomics: 'nope', done: true },
    { key: 'r4', sessionId: 's4', label: 'Bad rows', phases: [{ title: 'A', status: 'completed' }], agents: [], done: true,
      phaseEconomics: { phases: [null, 'x', { title: 'Only', durationMs: 'bad', calls: 'nope', apiEquivalentUsd: NaN, billedUsd: null, pricedCalls: 0, unpricedCalls: 0, agents: null }] } },
  ];
  const root = new Node_('section');
  const v = createRunsView(root, { fetchJson: async () => ({ generatedAt: NOW, runs }), select() {} });
  v.show();
  await tick();
  const cards = byClass(root, 'run-card');
  assert.equal(cards.length, 4);
  assert.equal(byClass(cards[0], 'run-econ').length, 0, 'absent data renders only the existing card');
  assert.equal(byClass(cards[1], 'run-econ').length, 0);
  assert.equal(byClass(cards[2], 'run-econ').length, 0);
  assert.equal(byClass(cards[3], 'run-econ').length, 1, 'valid row among garbage still renders');
  assert.equal(byClass(cards[3], 'run-econ-row').length, 1);
  const t = root.textContent;
  assert.doesNotMatch(t, /NaN|undefined/);
  assert.ok(t.includes('Only'));
  assert.ok(t.includes('\u2014'));
  // A malformed run with no phases still renders its card without throwing.
  assert.ok(t.includes('Garbage econ'));
  v.hide();
});

test('runs view keeps previous phase economics on failed refresh and handles negative/unknown numbers', async () => {
  const timers = captureTimers();
  try {
    let fail = false;
    const root = new Node_('section');
    const v = createRunsView(root, {
      fetchJson: async () => {
        if (fail) throw new Error('down');
        return {
          generatedAt: NOW,
          runs: [{
            key: 'r1', sessionId: 's1', label: 'Odd', done: true, agents: [],
            phaseEconomics: {
              totalDurationMs: null,
              phases: [{ title: 'Solo', startedAt: NOW - 5000, endedAt: NOW, durationMs: -1, apiEquivalentUsd: null, billedUsd: 0, calls: 0, tokensTotal: 0, pricedCalls: 1, unpricedCalls: 0, agents: null }],
            },
          }],
        };
      },
      select() {},
    });
    v.show();
    await tick();
    assert.match(root.textContent, /Phase economics/);
    assert.match(root.textContent, /Solo/);
    assert.match(root.textContent, /Billed \$0\.00/);
    assert.doesNotMatch(root.textContent, /NaN|undefined|NaN%/);
    fail = true;
    timers.fire(5000);
    await tick();
    assert.match(root.textContent, /Solo/, 'previous data retained after failed refresh');
    assert.doesNotMatch(root.textContent, /Could not load/);
    v.hide();
  } finally { timers.restore(); }
});
