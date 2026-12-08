// Tests for the Models tab and the speed/cache/context helpers in web/. Pure logic plus a tiny fake DOM:
// the views only use createElement/createElementNS/textContent/classList-style APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const fmt = await import('../web/lib/format.js');

test('fmtTps labels estimated and mixed speeds and never prints NaN', () => {
  assert.equal(fmt.fmtTps(84.2, 'measured'), '84.2 tok/s');
  assert.equal(fmt.fmtTps(84, 'estimated'), '84 tok/s est.');
  assert.equal(fmt.fmtTps(120.4, 'mixed'), '120 tok/s est.');
  for (const bad of [null, undefined, NaN, 0, -3, 'x']) assert.equal(fmt.fmtTps(bad, 'measured'), '—');
});

test('fmtMs, fmtPct and ctxLevelClass are total functions', () => {
  assert.equal(fmt.fmtMs(420), '420 ms');
  assert.equal(fmt.fmtMs(1300), '1.3 s');
  assert.equal(fmt.fmtMs(undefined), '—');
  assert.equal(fmt.fmtPct(0.842), '84%');
  assert.equal(fmt.fmtPct(null), '—');
  assert.equal(fmt.ctxLevelClass('ok'), 'ctx-ok');
  assert.equal(fmt.ctxLevelClass('warn'), 'ctx-warn');
  assert.equal(fmt.ctxLevelClass('crit'), 'ctx-crit');
  assert.equal(fmt.ctxLevelClass('unknown'), 'ctx-unknown');
  assert.equal(fmt.ctxLevelClass(undefined), 'ctx-unknown');
});

test('liveDecodeTps: max measured speed over running sessions only', () => {
  const m = new Map([
    ['a', { status: 'running', speed: { tps: 40, basis: 'measured' } }],
    ['b', { status: 'running', speed: { tps: 90, basis: 'measured' } }],
    ['c', { status: 'running', speed: { tps: 500, basis: 'estimated' } }], // estimates never drive the stage
    ['d', { status: 'finished', speed: { tps: 900, basis: 'measured' } }],
    ['e', { status: 'running' }],
  ]);
  assert.equal(fmt.liveDecodeTps(m), 90);
  assert.equal(fmt.liveDecodeTps(new Map([['e', { status: 'running' }]])), null);
  assert.equal(fmt.liveDecodeTps(new Map()), null);
  assert.equal(fmt.liveDecodeTps(undefined), null);
});

// ---- minimal DOM for the view code -----------------------------------------------------------------
class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.style = { setProperty() {} }; this._text = ''; this.className = ''; this.listeners = {}; }
  get classList() { const self = this; return { toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); on ? set.add(c) : set.delete(c); self.className = [...set].join(' '); } }; }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, f) { this.listeners[t] = f; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
}
globalThis.document = { createElement: (t) => new Node_(t), createElementNS: (_, t) => new Node_(t), createTextNode: (t) => Object.assign(new Node_('#text'), { _text: t }) };
const { createModelsView, providerTable, rowCost } = await import('../web/views/models.js');
const { ctxMeter } = await import('../web/views/sessions.js');
const { sparkline } = await import('../web/lib/charts.js');

const ROWS = {
  window: '7d',
  rows: [
    { provider: 'nim', model: 'qwen-3-coder', harness: 'omp', calls: 40, errors: 4, errorRate: 0.1, tpsP50: 84, tpsP90: 120, speedBasis: 'measured', ttftP50: 420, cacheRatio: 0.62, cacheSavedUsd: 1.5, tokens: { in: 100, out: 50, cacheRead: 300, cacheWrite: 0 }, apiEquivalentUsd: 2.5, billedUsd: 0 },
    { provider: 'anthropic', model: 'claude-sonnet-4-5', harness: 'claude', calls: 10, errors: 0, errorRate: 0, tpsP50: 55, tpsP90: 80, speedBasis: 'estimated', ttftP50: null, cacheRatio: 0.9, cacheSavedUsd: null, tokens: 5000, apiEquivalentUsd: null, billedUsd: null },
  ],
  providers: [{ provider: 'flaky', calls: 10, errors: 3, errorRate: 0.3, lastErrorAt: Date.now() - 60000, byStatus: { 530: 2, 429: 1 }, byKind: { tunnel: 2, rate_limit: 1 }, lastErrorText: 'HTML error page (status 530)' }],
};
const texts = (n) => n.textContent;

test('Models view renders rows, est. tag, dashes for null savings and a provider block', async () => {
  const calls = [];
  const root = new Node_('section');
  const v = createModelsView(root, { fetchJson: async (p) => { calls.push(p); return ROWS; } });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls[0], '/api/models?window=7d');
  const t = texts(root);
  assert.match(t, /84 \/ 120/);
  assert.match(t, /est\./);
  assert.match(t, /HTML error page \(status 530\)/);
  assert.match(t, /530×2/);
  assert.doesNotMatch(t, /NaN|undefined|null/);
  assert.match(t, /API-equiv\. \$2\.50/);
  assert.match(t, /unpriced/);
  v.update(); v.update(); // throttled: no refetch inside REFETCH_MS
  assert.equal(calls.length, 1);
  v.hide();
});

test('Models view window selector refetches with the chosen window', async () => {
  const calls = [];
  const root = new Node_('section');
  const v = createModelsView(root, { fetchJson: async (p) => { calls.push(p); return { rows: [], providers: [] }; } });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  const seg = root.children[0].children.find((c) => c.className === 'seg');
  seg.children[0].listeners.click();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.at(-1), '/api/models?window=today');
  assert.match(texts(root), /No model calls in this window/);
});

test('rowCost prefers billed, then notional, never invents $0', () => {
  assert.equal(rowCost({ billedUsd: 3, apiEquivalentUsd: 4 }).basis, 'billed');
  assert.equal(rowCost({ billedUsd: 0, apiEquivalentUsd: 4 }).basis, 'notional');
  assert.equal(rowCost({ billedUsd: null, apiEquivalentUsd: null }).basis, 'unpriced');
});

test('providerTable tolerates empty and partial input', () => {
  assert.match(texts(providerTable([])), /No provider calls/);
  assert.match(texts(providerTable([{ provider: 'p' }])), /p/);
  assert.doesNotMatch(texts(providerTable([{ provider: 'p' }])), /NaN|undefined/);
});

test('ctxMeter: warn/crit classes, unknown window shows tokens without percent', () => {
  assert.match(ctxMeter({ tokens: 70000, window: 200000, pct: 35, level: 'ok' }).className, /ctx-ok/);
  assert.match(ctxMeter({ tokens: 164000, window: 200000, pct: 82, level: 'warn' }).className, /ctx-warn/);
  assert.match(ctxMeter({ tokens: 192000, window: 200000, pct: 96, level: 'crit' }).className, /ctx-crit/);
  const u = ctxMeter({ tokens: 84000, window: null, pct: null, level: 'unknown' });
  assert.match(u.className, /ctx-unknown/);
  assert.equal(texts(u), 'ctx 84k');
  assert.equal(ctxMeter(undefined), null);
});

test('sparkline tolerates empty input', () => {
  assert.doesNotThrow(() => sparkline([]));
  assert.doesNotThrow(() => sparkline([1, NaN, 3], { w: 50, h: 10 }));
});

test('web assets add no remote origins and no pill radii on the new UI', () => {
  for (const f of ['views/models.js', 'views/sessions.js', 'lib/format.js']) {
    const src = readFileSync(join(import.meta.dirname, '..', 'web', f), 'utf8');
    assert.doesNotMatch(src, /https?:\/\/(?!www\.w3\.org)/, f);
  }
  const css = readFileSync(join(import.meta.dirname, '..', 'web', 'styles.css'), 'utf8');
  const block = css.slice(css.indexOf('speed, cache, context fill'));
  assert.doesNotMatch(block, /border-radius:\s*(9|[1-9]\d)+px|border-radius:\s*50%/);
  assert.ok(readdirSync(join(import.meta.dirname, '..', 'web', 'views')).includes('models.js'));
});

test('liveDecodeTps: stale or non-live measured speed falls back (null)', () => {
  const now = 1_000_000;
  const m = new Map([['a', { status: 'running', speed: { tps: 100, basis: 'measured', ts: now - 300_000, live: true } }]]);
  assert.equal(fmt.liveDecodeTps(m, now), null);
  m.set('b', { status: 'running', speed: { tps: 70, basis: 'measured', ts: now - 5_000, live: true } });
  assert.equal(fmt.liveDecodeTps(m, now), 70);
  m.set('c', { status: 'running', speed: { tps: 80, basis: 'measured', ts: now - 1000, live: false } });
  assert.equal(fmt.liveDecodeTps(m, now), 70);
});

test('top bar: search shrinks, chip/chime labels hide on narrow widths, dropdown is viewport-bound', () => {
  const css = readFileSync(join(import.meta.dirname, '..', 'web', 'styles.css'), 'utf8');
  const html = readFileSync(join(import.meta.dirname, '..', 'web', 'index.html'), 'utf8');
  assert.match(css, /\.search \{[^}]*flex: 1 1 190px;[^}]*min-width: 140px;/);
  assert.match(css, /\.search input\[type=search\] \{ width: 100%;/);
  assert.match(css, /\.search-results \{[^}]*width: min\(520px, 100vw - 24px\);[^}]*max-width: calc\(100vw - 24px\)/);
  assert.match(css, /@media \(max-width: 1180px\) \{ \.top-limit span, #sound-btn \.lbl \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 1100px\) \{ \.top \{ flex-wrap: wrap;/);
  assert.match(html, /id="sound-btn"[^>]*aria-label="Finish chime"><span class="lbl">Finish chime<\/span>/);
});

test('R72-01: a model row with some unpriced calls marks its cost as a lower bound', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const NOW = Date.now();
  const st = createStats({ now: () => NOW });
  const base = { ts: NOW - 60_000, harness: 'omp', provider: 'nim', model: 'big', project: 'p', tokens: { in: 1000, out: 100, cacheRead: 0, cacheWrite: 0 }, billedUsd: 0 };
  st.addUsage({ ...base, key: 'a', apiEquivalentUsd: 0.3 });
  st.addUsage({ ...base, key: 'b', apiEquivalentUsd: null });
  assert.equal(st.compare('today', NOW)[0].partial, true);
  assert.equal(rowCost({ apiEquivalentUsd: 0.3, partial: true }).partial, true);
  const root = new Node_('section');
  const rows = { rows: [{ ...ROWS.rows[0], apiEquivalentUsd: 0.3, partial: true }], providers: [] };
  const v = createModelsView(root, { fetchJson: async () => rows });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  assert.match(texts(root), /API-equiv\. \$0\.30\+/);
  v.hide();
});

test('R72-02: a stalled provider-status request does not hold the models table back', async () => {
  const root = new Node_('section');
  const v = createModelsView(root, { fetchJson: async () => ROWS, fetchStatus: () => new Promise(() => {}) });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  assert.match(texts(root), /84 \/ 120/);
  v.hide();
});
