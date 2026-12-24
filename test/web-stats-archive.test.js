// Tests for the monthly card, the stats period toggle and the cached session archive table.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { cardModel, drawCard } = await import('../web/views/weekly.js');
const { createStatsView } = await import('../web/views/stats.js');
const { fmtLocalDate, fmtUsd } = await import('../web/lib/format.js');

const tick = () => new Promise((r) => setImmediate(r));

function makeDom() {
  const all = (node, pred, out = []) => {
    if (node && typeof node === 'object') {
      if (pred(node)) out.push(node);
      for (const c of node.children ?? []) all(c, pred, out);
    }
    return out;
  };
  const whereText = (root, text, tag) => all(root, (n) => n._text === text && (!tag || n.tag === tag));
  const hasClass = (n, cls) => String(n.className ?? '').split(/\s+/).includes(cls);
  const makeNode = (tag) => {
    const kids = [];
    const cls = new Set();
    const listeners = {};
    const n = {
      tag, children: kids, listeners, attrs: {}, dataset: {}, hidden: false, title: '',
      style: { setProperty() {}, removeProperty() {} },
      _text: '',
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); },
      get classList() {
        return {
          add: (c) => cls.add(c),
          remove: (c) => cls.delete(c),
          toggle: (c, force) => { const on = force === undefined ? !cls.has(c) : !!force; if (on) cls.add(c); else cls.delete(c); },
          contains: (c) => cls.has(c),
        };
      },
      get textContent() { return this._text + kids.map((c) => (typeof c === 'string' ? c : c?.textContent ?? '')).join(''); },
      set textContent(v) { this._text = String(v); kids.length = 0; },
      append(...items) { for (const c of items) { if (c == null) continue; if (typeof c === 'object') c.parentNode = this; kids.push(c); } },
      replaceChildren(...items) { kids.length = 0; this.append(...items); },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(t, f) { (listeners[t] ??= []).push(f); },
      click() { for (const f of listeners.click ?? []) f({}); },
    };
    if (tag === 'canvas') {
      const texts = [];
      const ctx = new Proxy({ textAlign: 'left', textBaseline: 'alphabetic', font: '', fillStyle: '', strokeStyle: '', lineWidth: 1 }, {
        get(t, k) {
          if (k === 'measureText') return (s) => ({ width: String(s).length * 8 });
          if (k === 'fillText') return (s) => { texts.push(String(s)); };
          return k in t ? t[k] : () => ({ addColorStop() {} });
        },
        set(t, k, v) { t[k] = v; return true; },
      });
      n.width = 0; n.height = 0; n._texts = texts;
      n.getContext = () => ctx;
      n.toBlob = (cb) => cb(null);
    }
    return n;
  };
  const doc = {
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (t) => ({ _text: String(t), children: [], textContent: String(t) }),
  };
  const install = () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
    globalThis.document = doc;
    return () => {
      if (saved) Object.defineProperty(globalThis, 'document', saved);
      else delete globalThis.document;
    };
  };
  return { doc, makeNode, all, whereText, hasClass, install };
}

const baseStats = (over = {}) => ({
  windows: {
    today: { tokens: 10, apiEquivalentUsd: 1, sessions: 1, agents: 1 },
    d7: { tokens: { in: 100, out: 50 }, apiEquivalentUsd: 2.5, sessions: 2, agents: 3 },
    d30: { tokens: { in: 900, out: 100 }, apiEquivalentUsd: 7.25, sessions: 8, agents: 12 },
  },
  byWindow: {
    d7: {
      model: [{ name: 'claude-sonnet-4', tokens: { in: 100 }, apiEquivalentUsd: 2 }],
      harness: [{ name: 'claude', tokens: { in: 100 }, apiEquivalentUsd: 2 }],
      project: [{ name: 'week-secret', tokens: { in: 100 }, apiEquivalentUsd: 2 }],
    },
    d30: {
      model: [
        { name: 'claude-opus-4-5', tokens: { in: 800 }, apiEquivalentUsd: 6 },
        { name: 'claude-haiku-4', tokens: { in: 100 }, apiEquivalentUsd: 1 },
      ],
      harness: [{ name: 'codex', tokens: { in: 900 }, apiEquivalentUsd: 7 }],
      project: [{ name: 'month-secret', tokens: { in: 900 }, apiEquivalentUsd: 7 }],
    },
  },
  by: { model: [], provider: [], project: [], harness: [] },
  heatmap: null,
  busiestHour: 14,
  streak: { current: 2, best: 5 },
  history: { firstDay: null, days: 0 },
  records: {
    longestSession: { durationMs: 7_200_000, project: 'month-secret', id: 'sess-secret' },
    peakParallel: { count: 4 },
  },
  ...over,
});

test('monthly card model uses the d30 window and leaks no project, title or id', () => {
  const m = cardModel(baseStats(), 'd30');
  assert.equal(m.range, 'Last 30 days');
  assert.equal(m.tokens, 1000);
  assert.equal(m.usd, 7.25);
  assert.equal(m.sessions, 8);
  assert.equal(m.agents, 12);
  assert.deepEqual(m.models.map((x) => x.name), ['opus-4-5', 'haiku-4']);
  assert.deepEqual(m.harnesses.map((x) => x.id), ['codex']);
  assert.deepEqual(m.facts.map((f) => f.label), ['Longest ever', 'Peak agents ever']);
  assert.doesNotMatch(JSON.stringify(m), /month-secret|week-secret|sess-secret/);
});

test('monthly card range is bounded by history coverage up to 30 days', () => {
  const firstDay = fmtLocalDate(Date.now() - 4 * 86400e3);
  const m = cardModel({ ...baseStats(), history: { firstDay, days: 5 } }, 'd30');
  assert.match(m.range, /^Last 5 days$/);
  const d7 = cardModel(baseStats(), 'd7');
  assert.equal(d7.range, 'Last 7 days');
  assert.equal(d7.tokens, 150);
});

test('drawCard draws the monthly subtitle and range for d30 while d7 stays weekly', () => {
  const dom = makeDom();
  const restore = dom.install();
  try {
    const canvas = dom.doc.createElement('canvas');
    drawCard(canvas, baseStats(), Date.now(), 'd30');
    assert.ok(canvas._texts.includes('my month backstage'), JSON.stringify(canvas._texts));
    assert.ok(!canvas._texts.includes('my week backstage'));
    assert.ok(canvas._texts.includes('L A S T   3 0   D A Y S'));

    const weekCanvas = dom.doc.createElement('canvas');
    drawCard(weekCanvas, baseStats(), Date.now());
    assert.ok(weekCanvas._texts.includes('my week backstage'));
    assert.ok(!weekCanvas._texts.includes('my month backstage'));
  } finally {
    restore();
  }
});

test('stats view period toggle switches the card button, heading, filename and aria label', async () => {
  const dom = makeDom();
  const restore = dom.install();
  try {
    const root = dom.makeNode('div');
    const view = createStatsView(root);
    view.update(baseStats());

    const weeklyBtn = dom.whereText(root, 'Weekly card', 'button')[0];
    const monthToggle = dom.whereText(root, '30 days', 'button')[0];
    const weekToggle = dom.whereText(root, '7 days', 'button')[0];
    assert.ok(weeklyBtn && monthToggle && weekToggle);

    // Default d7 card.
    weeklyBtn.click();
    await tick(); await tick();
    let heading = dom.whereText(root, 'Weekly card', 'h3')[0];
    assert.ok(heading);
    let canvas = dom.all(root, (n) => n.tag === 'canvas')[0];
    assert.equal(canvas.attrs['aria-label'], 'Weekly summary card preview');
    let link = dom.all(root, (n) => n.tag === 'a' && /kulis-week-\d{4}-\d{2}-\d{2}\.png/.test(n.download ?? ''));
    assert.equal(link.length, 1);

    // Switch to monthly and redraw the card.
    monthToggle.click();
    assert.equal(weeklyBtn._text, 'Monthly card');
    weeklyBtn.click();
    await tick(); await tick();
    heading = dom.whereText(root, 'Monthly card', 'h3')[0];
    assert.ok(heading);
    canvas = dom.all(root, (n) => n.tag === 'canvas' && n.attrs['aria-label'] === 'Monthly summary card preview')[0];
    assert.ok(canvas);
    assert.ok(canvas._texts.includes('my month backstage'));
    link = dom.all(root, (n) => n.tag === 'a' && /kulis-month-\d{4}-\d{2}-\d{2}\.png/.test(n.download ?? ''));
    assert.equal(link.length, 1);

    // Back to weekly.
    weekToggle.click();
    assert.equal(weeklyBtn._text, 'Weekly card');
  } finally {
    restore();
  }
});

test('archive: loads on show, renders capped rows with costs, caches on update and throttles', async () => {
  const dom = makeDom();
  const restore = dom.install();
  const realNow = Date.now;
  try {
    const root = dom.makeNode('div');
    const calls = [];
    const baseTs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const sessions = Array.from({ length: 55 }, (_, i) => ({
      // The record as go/internal/sessionarchive writes it: h is the hash of the session id.
      h: i.toString(16).padStart(12, '0'), ts: baseTs - i * 86400e3, end: baseTs - i * 86400e3 + 1000,
      harness: 'codex', model: 'claude-sonnet-4', project: i === 1 ? null : 'proj',
      tokens: 1500,
      api: i === 2 || i === 3 ? null : 1.25,
      billed: i === 0 ? 0.9 : i === 2 || i === 3 ? null : 0,
      basis: i === 0 ? 'billed' : i === 2 ? 'unpriced' : i === 3 ? null : 'notional',
      partial: i === 4,
    }));
    sessions[1].harness = null;
    const payload = { days: 30, sessions };
    let secondResolve;
    let fetchCount = 0;
    const fetchJson = (url) => {
      calls.push(url);
      fetchCount++;
      if (fetchCount === 1) return new Promise((resolve) => { secondResolve = resolve; });
      return Promise.resolve({ days: 30, sessions: [] });
    };
    const view = createStatsView(root, { fetchJson });
    view.update(baseStats());
    assert.equal(calls.length, 0, 'update never fetches the archive');
    assert.equal(dom.whereText(root, 'Session archive', 'h3').length, 1);
    assert.ok(dom.whereText(root, 'Loading…', 'div').length >= 1);

    view.show();
    await tick();
    assert.deepEqual(calls, ['/api/archive?days=30']);
    assert.ok(dom.whereText(root, 'Loading…', 'div').length >= 1);
    secondResolve(payload);
    await tick(); await tick();

    assert.equal(dom.whereText(root, 'Loading…', 'div').length, 0);
    const headers = dom.all(root, (n) => n.tag === 'th').map((n) => n._text);
    assert.deepEqual(headers, ['Day', 'Harness', 'Model', 'Project', 'Tokens', 'Cost']);
    const tbody = dom.all(root, (n) => n.tag === 'tbody')[0];
    assert.equal(tbody.children.length, 50);
    const row0 = tbody.children[0].children.map((c) => c.textContent);
    assert.equal(row0[0], fmtLocalDate(baseTs));
    assert.equal(row0[1], 'Codex');
    assert.equal(row0[2], 'claude-sonnet-4');
    assert.equal(row0[3], 'proj');
    assert.equal(row0[4], '1.5k');
    assert.equal(row0[5], `Billed ${fmtUsd(0.9)}`);
    const row1 = tbody.children[1].children.map((c) => c.textContent);
    assert.equal(row1[1], '—', 'the hash never stands in for the harness');
    assert.equal(row1[3], '—');
    assert.equal(row1[5], `API-equiv. ${fmtUsd(1.25)}`);
    const row2 = tbody.children[2].children.map((c) => c.textContent);
    assert.equal(row2[5], 'unpriced');
    assert.equal(tbody.children[3].children[5].textContent, '—', 'no basis: nothing to say');
    assert.equal(tbody.children[4].children[5].textContent, `API-equiv. ${fmtUsd(1.25)}+`);

    // Cached archive is drawn on update without another fetch.
    view.update(baseStats());
    assert.equal(calls.length, 1);
    assert.equal(dom.all(root, (n) => n.tag === 'tbody')[0].children.length, 50);

    // Re-show inside the throttle window does not refetch.
    view.show();
    await tick();
    assert.equal(calls.length, 1);

    // After 10 s a show refreshes again.
    Date.now = () => realNow() + 11_000;
    view.show();
    await tick(); await tick();
    Date.now = realNow;
    assert.equal(calls.length, 2);
    assert.ok(dom.whereText(root, 'No archived sessions yet.', 'div').length >= 1);

  } finally {
    Date.now = realNow;
    restore();
  }
});

test('archive: empty, malformed, failure and kept previous data', async () => {
  const dom = makeDom();
  const restore = dom.install();
  const realNow = Date.now;
  try {
    // Empty payload and malformed payload both show the empty state.
    for (const payload of [{ days: 30, sessions: [] }, { days: 30, sessions: 'bad' }]) {
      const root = dom.makeNode('div');
      const view = createStatsView(root, { fetchJson: async () => payload });
      view.update(baseStats());
      view.show();
      await tick(); await tick();
      assert.ok(dom.whereText(root, 'No archived sessions yet.', 'div').length >= 1);
      assert.equal(dom.all(root, (n) => n.tag === 'tbody').length, 0);
    }

    // Failure before any data shows the failure note.
    const root = dom.makeNode('div');
    let mode = 'ok';
    let calls = 0;
    const fetchJson = async () => {
      calls++;
      if (mode === 'throw') throw new Error('offline');
      if (mode === 'null') return null;
      return { days: 30, sessions: [{ h: '0123456789ab', ts: Date.now() - 1000, harness: 'claude', model: 'm', project: 'p', tokens: 100, api: 0.5, billed: 0, basis: 'notional', partial: false }] };
    };
    const view = createStatsView(root, { fetchJson });
    view.update(baseStats());
    view.show();
    await tick(); await tick();
    assert.equal(calls, 1);
    assert.equal(dom.all(root, (n) => n.tag === 'tbody')[0].children.length, 1);

    // A later failed refresh keeps the previous rows and shows the failure note.
    const orig = Date.now;
    Date.now = () => orig() + 11_000;
    try {
      mode = 'throw';
      view.show();
      await tick(); await tick();
    } finally {
      Date.now = orig;
    }
    assert.equal(calls, 2);
    assert.ok(dom.whereText(root, 'Could not load the archive.', 'div').length >= 1);
    assert.equal(dom.all(root, (n) => n.tag === 'tbody')[0].children.length, 1);

    // No fetchJson: no archive card and show stays harmless.
    const plainRoot = dom.makeNode('div');
    const plain = createStatsView(plainRoot);
    plain.update(baseStats());
    plain.show();
    assert.equal(dom.whereText(plainRoot, 'Session archive', 'h3').length, 0);
  } finally {
    Date.now = realNow;
    restore();
  }
});
