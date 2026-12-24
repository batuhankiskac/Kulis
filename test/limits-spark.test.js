// Limits window sparkline: optional [ts, usedPct] sample history rendered as a compact SVG.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimitsView, sampleSeries } from '../web/views/limits.js';

const HOUR = 3600_000;

function withDom(fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const mk = (tag) => {
    const n = {
      tagName: String(tag).toUpperCase(), childNodes: [], parentNode: null, attrs: {}, className: '', title: '', _text: null,
      style: { setProperty() {}, removeProperty() {} },
      append(...c) {
        for (const x of c) {
          if (x == null) continue;
          if (typeof x === 'object') x.parentNode = this;
          this.childNodes.push(x);
        }
      },
      replaceChildren(...c) { this.childNodes = []; this.append(...c); },
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
      get textContent() { return this._text ?? this.childNodes.map((c) => c.textContent ?? '').join(''); },
      set textContent(v) { this._text = String(v); this.childNodes = []; },
    };
    return new Proxy(n, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? () => null : undefined), set: (t, k, v) => ((t[k] = v), true) });
  };
  globalThis.document = { createElement: mk, createElementNS: (_, t) => mk(t) };
  try {
    return fn(mk);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
}

const walk = (node, out = []) => {
  for (const c of node.childNodes ?? []) { out.push(c); walk(c, out); }
  return out;
};
const byClass = (root, cls) => walk(root).filter((n) => String(n.className ?? '').split(/\s+/).includes(cls));

const payload = (windows) => ({ generatedAt: Date.now(), providers: [{ id: 'claude', label: 'Claude', source: 'live', windows }] });

test('sampleSeries: finite clamped percentages, malformed entries ignored', () => {
  assert.deepEqual(
    sampleSeries({ samples: [[1, -5], [2, 50], [3, 150], [4, NaN], null, { x: 1 }, [5], [6, '90'], [7, Infinity]] }),
    [0, 50, 100],
  );
  assert.deepEqual(sampleSeries({ samples: [] }), []);
  assert.deepEqual(sampleSeries({ samples: 'nope' }), []);
  assert.deepEqual(sampleSeries(null), []);
});

test('limits view: window with samples renders a sparkline and keeps its percentage and reset text', () => {
  withDom((mk) => {
    const now = Date.now();
    const root = mk('div');
    const view = createLimitsView(root);
    view.update({
      limitsLoaded: true,
      limits: payload([{
        id: '5h', label: '5-hour', usedPct: 62, resetsAt: now + 2 * HOUR + 60_000, windowMs: 5 * HOUR,
        samples: [[now - 30 * 60_000, 10], [now - 10 * 60_000, 62]],
      }]),
    });
    assert.match(root.textContent, /62%/);
    assert.match(root.textContent, /resets in 2h/);
    const wraps = byClass(root, 'lim-spark');
    assert.equal(wraps.length, 1);
    assert.equal(wraps[0].title, 'Usage samples for this window');
    const chart = wraps[0].childNodes[0];
    assert.equal(chart.tagName, 'SVG');
    assert.equal(chart.attrs.class, 'spark');
    assert.equal(chart.attrs.width, '90');
    assert.equal(chart.attrs.height, '16');
    assert.ok(chart.childNodes.length >= 2, 'sparkline draws its shapes');
  });
});

test('limits view: malformed samples never throw and add no sparkline', () => {
  withDom((mk) => {
    const now = Date.now();
    for (const samples of [undefined, [], [[1, NaN], null, 'x', [2, 'bad']], 'not-an-array', [[1, 50]]]) {
      const root = mk('div');
      const view = createLimitsView(root);
      assert.doesNotThrow(() => view.update({
        limitsLoaded: true,
        limits: payload([{ id: '5h', usedPct: 42, resetsAt: now + HOUR, samples }]),
      }));
      assert.match(root.textContent, /42%/);
      assert.equal(byClass(root, 'lim-spark').length, 0);
    }
  });
});

test('limits view: a window without samples renders no extra sparkline markup', () => {
  withDom((mk) => {
    const now = Date.now();
    const root = mk('div');
    const view = createLimitsView(root);
    view.update({ limitsLoaded: true, limits: payload([{ id: '5h', usedPct: 20, resetsAt: now + HOUR }]) });
    assert.match(root.textContent, /20%/);
    assert.equal(byClass(root, 'lim-spark').length, 0);
    assert.equal(walk(root).filter((n) => n.tagName === 'SVG').length, 0);
  });
});
