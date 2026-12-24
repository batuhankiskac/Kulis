// Today view: fetch/poll lifecycle, summary/feed rendering, session open and local exports.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const realSetTimeout = globalThis.setTimeout;
const tick = (ms = 5) => new Promise((r) => realSetTimeout(r, ms));

class Node_ {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.style = { setProperty() {} };
    this._text = ''; this.className = ''; this.listeners = {}; this.hidden = false; this.disabled = false;
  }
  get classList() {
    const self = this;
    return {
      add(c) { this.toggle(c, true); },
      remove(c) { this.toggle(c, false); },
      toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); on ? set.add(c) : set.delete(c); self.className = [...set].join(' '); return !!on; },
      contains(c) { return self.className.split(/\s+/).includes(c); },
    };
  }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); }
  getAttribute(k) { return k === 'class' ? this.className : (this.attrs[k] ?? null); }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent ?? '').join(' '); }
  add(c) { this.classList.add(c); }
}

const canvases = [];
globalThis.document = {
  createElement: (t) => {
    if (t === 'canvas') {
      const c = new Node_('canvas');
      c.width = 0; c.height = 0;
      c.getContext = () => ({ fillRect() {}, strokeRect() {}, fillText() {}, measureText: (s) => ({ width: String(s).length * 10 }) });
      canvases.push(c);
      return c;
    }
    return new Node_(t);
  },
  createElementNS: (_, t) => new Node_(t),
  createTextNode: (t) => Object.assign(new Node_('#text'), { _text: String(t) }),
};

const { createTodayView } = await import('../web/views/today.js');

const NOW = 1_800_000_000_000;
const PAYLOAD = {
  generatedAt: NOW, day: '2026-12-19',
  summary: { started: 2, finished: 1, waitingStarted: 1, waitingResolved: 1, alerts: 2, records: 1 },
  totals: { sessions: 4, tokens: { in: 1000, out: 200, cacheRead: 3000, cacheWrite: 0 }, apiEquivalentUsd: 1.25, billedUsd: null, partial: true },
  top: { model: 'claude-sonnet-4-5-20250929', harness: 'claude', project: 'alpha' },
  events: [
    { id: 'e1', type: 'session_started', ts: NOW - 60_000, sessionId: 'sess-1', harness: 'claude', project: 'alpha', model: 'claude-sonnet-4-5-20250929', title: 'Build the thing' },
    { id: 'e2', type: 'alert', ts: NOW - 50_000, level: 'warn', alertKind: 'budget' },
    { id: 'e3', type: 'waiting_resolved', ts: NOW - 40_000, waitKind: 'permission', waitMs: 5000 },
    { id: 'e4', type: 'record', ts: NOW - 30_000, recordName: 'longestSession', value: '2h' },
    { id: 'e5', type: 'session_finished', ts: NOW - 20_000, sessionId: 'sess-2', harness: 'omp', project: 'beta', title: 'Done task' },
  ],
};

function walk(node, out = []) {
  out.push(node);
  for (const c of node.children ?? []) if (c && typeof c === 'object') walk(c, out);
  return out;
}
const byClass = (root, cls) => walk(root).filter((n) => (n.className ?? '').split(/\s+/).includes(cls));
const byText = (root, tag, text) => walk(root).find((n) => n.tag === tag && n.textContent.trim() === text);

function captureTimers() {
  const savedSet = globalThis.setTimeout, savedClear = globalThis.clearTimeout;
  let next = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms) => { const id = next++; timers.set(id, { fn, ms, cleared: false }); return id; };
  globalThis.clearTimeout = (id) => { const t = timers.get(id); if (t) t.cleared = true; };
  return {
    pending: () => [...timers.values()].filter((t) => !t.cleared),
    fire(ms) {
      for (const [id, t] of [...timers]) if (!t.cleared && t.ms === ms) { timers.delete(id); t.fn(); }
    },
    restore() { globalThis.setTimeout = savedSet; globalThis.clearTimeout = savedClear; },
  };
}

test('Today view: fetches /api/today, renders summary/feed, selects sessions and exports locally', async () => {
  const timers = captureTimers();
  try {
    const calls = [], selected = [], downloads = [];
    const root = new Node_('section');
    const v = createTodayView(root, {
      fetchJson: async (p) => { calls.push(p); return PAYLOAD; },
      select: (id) => selected.push(id),
      download: (name, text, mime) => downloads.push({ name, text, mime }),
    });
    v.show();
    assert.equal(root.children[0].children[0].textContent, 'Today');
    await tick();
    assert.deepEqual(calls, ['/api/today']);
    const text = root.textContent;
    for (const needle of ['Sessions started', 'Sessions finished', 'Waiting', 'Alerts', 'Records', 'Sessions today', 'Tokens today', 'Cost today', '$1.25+', '2026-12-19', 'Build the thing', 'Claude Code', 'budget', 'longestSession', 'permission', 'waited 5s']) {
      assert.ok(text.includes(needle), `missing ${needle}`);
    }
    assert.doesNotMatch(text, /NaN|undefined|null|\[object Object\]/);
    assert.equal(byClass(root, 'today-stat').length, 8);
    const events = byClass(root, 'today-ev');
    assert.equal(events.length, 5);
    // chronological oldest -> newest
    assert.match(events[0].textContent, /Build the thing/);
    assert.match(events[4].textContent, /Done task/);
    assert.match(events[0].textContent, /\d{2}:\d{2}:\d{2}/);
    assert.equal(events[0].classList.contains('clickable'), true);
    assert.equal(events[1].classList.contains('clickable'), false);

    // Session row click selects; the inner Open button also selects.
    events[0].listeners.click[0]();
    const openBtn = byText(events[4], 'button', 'Open');
    assert.ok(openBtn);
    openBtn.listeners.click[0]({ stopPropagation() {} });
    assert.deepEqual(selected, ['sess-1', 'sess-2']);

    // Actions enabled after data; share card draws a 1200x630 canvas without throwing.
    const shareBtn = byText(root, 'button', 'Share day card');
    const mdBtn = byText(root, 'button', 'Export MD');
    const jsonBtn = byText(root, 'button', 'Export JSON');
    assert.equal(shareBtn.disabled, false);
    assert.equal(mdBtn.disabled, false);
    assert.equal(jsonBtn.disabled, false);
    shareBtn.listeners.click[0]();
    assert.ok(canvases.length >= 1);
    assert.equal(canvases.at(-1).width, 1200);
    assert.equal(canvases.at(-1).height, 630);

    mdBtn.listeners.click[0]();
    jsonBtn.listeners.click[0]();
    assert.equal(downloads.length, 2);
    assert.match(downloads[0].name, /\.md$/);
    assert.match(downloads[0].text, /^# Today — 2026-12-19/);
    assert.match(downloads[0].text, /Build the thing/);
    assert.match(downloads[1].name, /\.json$/);
    const parsed = JSON.parse(downloads[1].text);
    assert.equal(parsed.kind, 'day');
    assert.equal(parsed.events.length, 5);

    // Polls every 5 s while visible; hide clears timer and ignores in-flight answers.
    assert.deepEqual(timers.pending().map((t) => t.ms), [5000]);
    timers.fire(5000);
    await tick();
    assert.equal(calls.length, 2);
    v.hide();
    assert.equal(root.hidden, true);
    assert.equal(timers.pending().length, 0);
    assert.equal(v.update, undefined, 'not repainted from the page state: no refetch on SSE traffic');
  } finally { timers.restore(); }
});

test('Today view: a day with only unpriced calls reads "unpriced", never $0.00 billed', async () => {
  const timers = captureTimers();
  try {
    const root = new Node_('section');
    const totals = { sessions: 1, tokens: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, apiEquivalentUsd: null, billedUsd: 0, partial: false };
    const v = createTodayView(root, { fetchJson: async () => ({ ...PAYLOAD, totals }) });
    v.show();
    await tick();
    const cost = byClass(root, 'today-stat').find((c) => c.textContent.includes('Cost today')).textContent;
    assert.match(cost, /unpriced.*unknown, not zero/);
    assert.doesNotMatch(cost, /\$0/);
    v.hide();
  } finally { timers.restore(); }
});

test('Today view: empty feed, error state and stale responses after hide', async () => {
  const timers = captureTimers();
  try {
    // Empty feed still renders totals and enables exports.
    const emptyRoot = new Node_('section');
    const empty = createTodayView(emptyRoot, {
      fetchJson: async () => ({ day: '2026-12-19', summary: {}, totals: null, events: [] }),
      download() {},
    });
    empty.show();
    await tick();
    assert.match(emptyRoot.textContent, /No events recorded yet today/);
    assert.doesNotMatch(emptyRoot.textContent, /\$0\.00/);
    empty.hide();

    // Error state.
    const errRoot = new Node_('section');
    const err = createTodayView(errRoot, { fetchJson: async () => { throw new Error('offline'); } });
    err.show();
    await tick();
    assert.match(errRoot.textContent, /Could not load today's events/);
    const md = walk(errRoot).find((n) => n.tag === 'button' && n.textContent === 'Export MD');
    assert.equal(md.disabled, true);
    md.listeners.click[0](); // no throw, no download while empty
    err.hide();

    // A response landing after hide() must not render or schedule a poll.
    let resolveFetch;
    const staleRoot = new Node_('section');
    const stale = createTodayView(staleRoot, { fetchJson: () => new Promise((r) => { resolveFetch = r; }) });
    stale.show();
    assert.equal(timers.pending().filter((t) => t.ms === 5000).length, 0);
    stale.hide();
    resolveFetch(PAYLOAD);
    await tick();
    assert.equal(staleRoot.hidden, true);
    assert.equal(timers.pending().filter((t) => t.ms === 5000).length, 0);
    assert.doesNotMatch(staleRoot.textContent, /Build the thing/);
  } finally { timers.restore(); }
});
