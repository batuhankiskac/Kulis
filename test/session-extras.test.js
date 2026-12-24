// Fake-DOM tests for the session film card, compare mode in the sessions view and masked drawer details.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../web/lib/api.js';
import { createCurtain } from '../web/lib/curtain.js';
import { createPinStore } from '../web/lib/pins.js';

const NOW = 1_800_000_000_000;

function setupDom() {
  const saved = ['document', 'fetch', 'setTimeout', 'clearTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const doc = { activeElement: null, hidden: false };
  const mk = (tag) => {
    const cls = new Set();
    const n = {
      tagName: String(tag).toUpperCase(), childNodes: [], parentNode: null, listeners: {}, attrs: {}, dataset: {},
      style: { setProperty() {}, removeProperty() {} }, _text: null, type: '', value: '', min: '', max: '', hidden: false,
      title: '', href: '', placeholder: '', colSpan: 1, offsetWidth: 0,
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); },
      classList: {
        add: (...cs) => cs.forEach((c) => cls.add(c)),
        remove: (...cs) => cs.forEach((c) => cls.delete(c)),
        toggle: (c, force) => { const on = force === undefined ? !cls.has(c) : !!force; if (on) cls.add(c); else cls.delete(c); return on; },
        contains: (c) => cls.has(c),
      },
      append(...items) {
        for (const x of items) {
          if (x == null) continue;
          const node = typeof x === 'object' ? x : { nodeType: 3, textContent: String(x), parentNode: null };
          if (node.parentNode && node.parentNode !== this) node.parentNode.removeChild?.(node);
          node.parentNode = this;
          this.childNodes.push(node);
        }
      },
      replaceChildren(...items) {
        for (const c of this.childNodes) if (c && typeof c === 'object') c.parentNode = null;
        this.childNodes = []; this._text = null; this.append(...items);
      },
      appendChild(x) { this.append(x); return x; },
      insertBefore(x, ref) {
        if (x.parentNode) x.parentNode.removeChild?.(x);
        const i = ref ? this.childNodes.indexOf(ref) : -1;
        x.parentNode = this;
        if (i >= 0) this.childNodes.splice(i, 0, x); else this.childNodes.push(x);
        return x;
      },
      removeChild(x) { this.childNodes = this.childNodes.filter((c) => c !== x); if (x) x.parentNode = null; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      get children() { return this.childNodes.filter((c) => c && c.tagName); },
      get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent ?? '').join('') : (this._text ?? ''); },
      set textContent(v) { this._text = String(v); this.childNodes = []; },
      setAttribute(k, v) { if (k === 'class') this.className = String(v); else this.attrs[k] = String(v); },
      getAttribute(k) { return k === 'class' ? this.className : (k in this.attrs ? this.attrs[k] : null); },
      addEventListener(t, f) { (this.listeners[t] ??= []).push(f); },
      removeEventListener() {},
      dispatch(t, ev = {}) { for (const f of this.listeners[t] ?? []) f(ev); },
      contains(o) { for (let p = o; p; p = p.parentNode) if (p === this) return true; return false; },
      querySelectorAll(sel) {
        const out = [];
        const matches = (x) => (sel.startsWith('.') ? x.classList.contains(sel.slice(1)) : x.tagName.toLowerCase() === sel.toLowerCase());
        const walk = (x) => { for (const c of x.childNodes ?? []) { if (c && c.tagName) { if (matches(c)) out.push(c); walk(c); } } };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      focus(opts) { doc.activeElement = this; doc.focusOpts = opts; },
    };
    return n;
  };
  doc.createElement = (t) => mk(t);
  doc.createElementNS = (_, t) => mk(t);
  doc.createTextNode = (t) => ({ nodeType: 3, textContent: String(t), parentNode: null, remove() { if (this.parentNode) this.parentNode.removeChild?.(this); } });
  doc.addEventListener = () => {};
  globalThis.document = doc;
  return {
    doc, mk,
    restore() {
      for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    },
  };
}

const byText = (nodes, text) => nodes.find((n) => n.textContent === text);

test('filmCard: renders summary, chart, range and updates the selected frame and marker', async () => {
  const dom = setupDom();
  try {
    const { filmCard } = await import('../web/views/film.js');
    assert.equal(filmCard(null), null);
    assert.equal(filmCard({ timeline: [] }), null);

    const detail = {
      timeline: [{ ts: NOW - 2000, type: 'message', text: 'hello event' }],
      usage: [
        { ts: NOW - 3000, model: 'claude-sonnet-4-5-20250929', provider: 'anthropic', tokens: { in: 100, out: 10, cacheRead: 300, cacheWrite: 50 }, apiEquivalentUsd: 0.25 },
        { ts: NOW - 1000, tokens: { in: 200, out: 5, cacheRead: 100, cacheWrite: 0 }, apiEquivalentUsd: null },
      ],
    };
    const card = filmCard(detail, NOW);
    assert.ok(card);
    assert.match(card.className, /film-card/);
    assert.equal(card.querySelectorAll('h3')[0].textContent, 'Session film');
    const summary = card.querySelectorAll('.film-summary')[0].textContent;
    assert.match(summary, /2calls/);
    assert.match(summary, /1event/);
    assert.match(summary, /450peak context/);
    assert.match(summary, /\$0\.25API-equiv\./);
    assert.match(card.querySelectorAll('.film-unpriced')[0].textContent, /1 unpriced call/);

    const chart = card.querySelectorAll('svg')[0];
    assert.equal(chart.getAttribute('viewBox'), '0 0 400 90');
    assert.equal(card.querySelectorAll('path').length, 2, 'context and cost lines');
    const range = card.querySelectorAll('input')[0];
    assert.equal(range.type, 'range');
    assert.equal(range.getAttribute('min'), '0');
    assert.equal(range.getAttribute('max'), '2');
    assert.equal(range.value, '2');
    assert.match(range.getAttribute('aria-label'), /film/i);

    const details = card.querySelectorAll('.film-detail')[0];
    const marker = card.querySelectorAll('.film-marker')[0];
    assert.match(details.textContent, /unpriced/);
    assert.match(details.textContent, /in 200/);
    assert.equal(marker.getAttribute('cx'), '392.0');

    range.value = '1';
    range.dispatch('input');
    assert.match(details.textContent, /hello event/);
    assert.match(details.textContent, /message/);
    assert.equal(marker.getAttribute('cx'), '200.0');

    range.value = '0';
    range.dispatch('input');
    assert.match(details.textContent, /call/);
    assert.match(details.textContent, /\$0\.25/);
    assert.match(details.textContent, /context 450/);
    assert.equal(marker.getAttribute('cx'), '8.0');
  } finally { dom.restore(); }
});

test('sessions view: compare mode picks two rows, replaces the oldest, opens and clears', async () => {
  const dom = setupDom();
  try {
    const { createSessionsView } = await import('../web/views/sessions.js');
    const base = {
      status: 'running', harness: 'claude', startedAt: NOW - 60_000, tokens: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0 },
      cost: { basis: 'notional', apiEquivalentUsd: 0.1 }, speed: { tps: 50, basis: 'measured' }, cache: { ratio: 0.5 }, ctx: { tokens: 1000, pct: 10 },
    };
    const sessions = new Map([
      ['s1', { ...base, id: 's1', title: 'One', lastActivityAt: NOW }],
      ['s2', { ...base, id: 's2', title: 'Two', lastActivityAt: NOW - 1000 }],
      ['s3', { ...base, id: 's3', title: 'Three', lastActivityAt: NOW - 2000 }],
    ]);
    const selected = [];
    const root = dom.mk('div');
    const view = createSessionsView(root, { select: (id) => selected.push(id), getSessions: () => sessions, pins: createPinStore(null) });
    view.update();

    const compareBtn = byText(root.querySelectorAll('button'), 'Compare');
    assert.ok(compareBtn);
    assert.equal(compareBtn.type, 'button');
    assert.equal(compareBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(root.querySelectorAll('.compare-panel').length, 0);

    compareBtn.dispatch('click');
    assert.equal(compareBtn.getAttribute('aria-pressed'), 'true');
    const panel = root.querySelectorAll('.compare-panel')[0];
    assert.ok(panel);
    assert.equal(root.childNodes[1], panel, 'panel sits between toolbar and table');
    assert.match(panel.textContent, /Pick two sessions to compare/);
    assert.equal(selected.length, 0);

    const sessRows = () => root.querySelectorAll('tr').filter((r) => r.classList.contains('s'));
    let rows = sessRows();
    assert.equal(rows.length, 3);
    rows[0].dispatch('click');
    assert.equal(selected.length, 0, 'compare pick must not open the drawer');
    assert.ok(rows[0].classList.contains('picked'));
    assert.equal(rows[1].classList.contains('picked'), false);
    assert.match(panel.textContent, /Pick two sessions to compare/);

    rows[1].dispatch('click');
    assert.equal(selected.length, 0);
    assert.ok(rows[0].classList.contains('picked') && rows[1].classList.contains('picked'));
    const tbl = panel.querySelectorAll('table')[0];
    assert.ok(tbl, 'comparison table');
    const labels = panel.querySelectorAll('th').map((x) => x.textContent);
    for (const label of ['Harness', 'Model', 'Project', 'Status', 'Run time', 'Cost', 'Speed', 'Cache', 'Context', 'Subagents']) {
      assert.ok(labels.includes(label), `missing row ${label}`);
    }
    assert.match(tbl.textContent, /One/);
    assert.match(tbl.textContent, /Two/);

    byText(panel.querySelectorAll('button'), 'Open A').dispatch('click');
    byText(panel.querySelectorAll('button'), 'Open B').dispatch('click');
    assert.deepEqual(selected, ['s1', 's2']);

    rows = sessRows();
    rows[2].dispatch('click');
    assert.equal(rows[0].classList.contains('picked'), false, 'third pick drops the oldest');
    assert.ok(rows[1].classList.contains('picked') && rows[2].classList.contains('picked'));
    const panelText = panel.textContent;
    assert.match(panelText, /Two/);
    assert.match(panelText, /Three/);
    byText(panel.querySelectorAll('button'), 'Open A').dispatch('click');
    assert.deepEqual(selected, ['s1', 's2', 's2']);

    byText(panel.querySelectorAll('button'), 'Clear').dispatch('click');
    assert.match(panel.textContent, /Pick two sessions to compare/);
    assert.equal(sessRows().filter((r) => r.classList.contains('picked')).length, 0);
    assert.deepEqual(selected, ['s1', 's2', 's2']);

    compareBtn.dispatch('click');
    assert.equal(compareBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(root.querySelectorAll('.compare-panel').length, 0);
    assert.equal(root.childNodes.length, 3);
    sessRows()[0].dispatch('click');
    assert.deepEqual(selected, ['s1', 's2', 's2', 's1'], 'normal row click still opens the drawer');
  } finally { dom.restore(); }
});

test('drawer: detail data is masked where it is fetched and the film card uses the masked copy', async () => {
  const dom = setupDom();
  const rawPayload = {
    timeline: [{ ts: NOW - 1000, type: 'message', text: 'SECRET raw text' }],
    usage: [{ ts: NOW - 500, tokens: { in: 100, out: 10, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: 0.1 }],
    vaultNotes: [{ path: 'Notes/SecretNote.md', edits: 1 }],
  };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => rawPayload });
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};
  try {
    const { createDrawer } = await import('../web/views/sessions.js');
    const s = { id: 's1', harness: 'claude', status: 'finished', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {}, activity: [], title: 'Session one' };
    let maskCalls = 0, sawRaw = false;
    const maskDetail = (d) => {
      maskCalls++;
      if (d.timeline?.[0]?.text === 'SECRET raw text') sawRaw = true;
      return { ...d, timeline: d.timeline.map((e) => ({ ...e, text: String(e.text ?? '').replaceAll('SECRET', 'masked') })), vaultNotes: [] };
    };
    const root = dom.mk('aside');
    const drawer = createDrawer(root, { getSession: (id) => (id === 's1' ? s : null), select() {}, pins: createPinStore(null), request: createApi({ curtain: { ...createCurtain(), active: () => true, maskDetail } }).request });
    drawer.open('s1');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const text = root.textContent;
    assert.ok(sawRaw, 'maskDetail receives the raw detail');
    assert.ok(maskCalls >= 1);
    assert.match(text, /Session film/);
    assert.match(text, /masked/);
    assert.doesNotMatch(text, /SECRET/);
    assert.doesNotMatch(text, /Notes edited|SecretNote/);
    drawer.close();
  } finally { dom.restore(); }
});

test('drawer: cache savings are always labelled API-equiv., also when the session itself was billed', async () => {
  const dom = setupDom();
  try {
    const { createDrawer } = await import('../web/views/sessions.js');
    const s = { id: 's1', status: 'finished', harness: 'claude', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0 },
      cost: { basis: 'billed', apiEquivalentUsd: 2, billedUsd: 1, partial: true }, cache: { ratio: 0.5, savedUsd: 1 } };
    const root = dom.mk('div');
    const drawer = createDrawer(root, { getSession: () => s, select() {}, request: async () => ({ ok: false, status: 404 }), pins: createPinStore(null), isCurtainActive: () => false });
    drawer.open('s1');
    assert.match(root.textContent, /Saved \(API-equiv\.\)\s*\$1\.00/);
    assert.match(root.textContent, /API-equivalent\s*\$2\.00\+\s*Actually billed\s*\$1\.00/);
    drawer.close();
  } finally { dom.restore(); }
});

test('segmented: one button is on, aria-pressed follows, and a click on the chosen one still picks', async () => {
  const dom = setupDom();
  try {
    const { segmented } = await import('../web/lib/dom.js');
    const picked = [];
    const seg = segmented([['a', 'A'], ['b', 'B']], 'a', (k) => picked.push(k), { label: 'Which' });
    const state = () => seg.childNodes.map((b) => `${b.className}/${b.getAttribute('aria-pressed')}`);
    assert.equal(seg.className, 'seg');
    assert.equal(seg.getAttribute('aria-label'), 'Which');
    assert.deepEqual(state(), ['on/true', '/false']);
    seg.childNodes[1].dispatch('click');
    seg.childNodes[1].dispatch('click');
    assert.deepEqual(state(), ['/false', 'on/true']);
    assert.deepEqual(picked, ['b', 'b']);
  } finally { dom.restore(); }
});
