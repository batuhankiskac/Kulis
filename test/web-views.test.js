// Pure-logic tests for the web UI helpers: attention, limits pace, timeline geometry, weekly card model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../web/lib/api.js';
import { createCurtain } from '../web/lib/curtain.js';
import { createPinStore } from '../web/lib/pins.js';

const att = await import('../web/lib/attention.js');
const lim = await import('../web/lib/limits.js');
const tl = await import('../web/lib/timeline.js');
const { cardModel } = await import('../web/views/weekly.js');

const NOW = 1_800_000_000_000;
const sess = (o) => ({ id: 'a', status: 'running', ...o });

test('attention: kinds count except the soft tool-quiet hint', () => {
  assert.equal(att.needsUser(sess({ attention: { kind: 'input', since: NOW } })), true);
  assert.equal(att.needsUser(sess({ attention: { kind: 'permission', since: NOW, tool: 'bash' } })), true);
  assert.equal(att.needsUser(sess({ attention: { kind: 'stalled', since: NOW } })), true);
  assert.equal(att.needsUser(sess({ attention: { kind: 'tool-quiet', since: NOW } })), false);
  assert.equal(att.needsUser(sess({ attention: null })), false);
  assert.equal(att.needsUser(sess({ status: 'finished', attention: { kind: 'input', since: NOW } })), false);
});

test('attention: servers without the field fall back to status waiting; explicit null wins', () => {
  assert.equal(att.needsUser(sess({ status: 'waiting' })), true);
  assert.equal(att.needsUser(sess({ status: 'waiting', attention: null })), false);
  assert.equal(att.needsUser(sess({ attention: { kind: 'bogus' } })), false);
  assert.equal(att.countNeedingUser(new Map([['a', sess({ status: 'waiting' })], ['b', sess({})]])), 1);
});

test('attention: sentences name the reason and the duration', () => {
  const s = sess({ attention: { kind: 'permission', since: NOW - 4 * 60_000, tool: 'bash' } });
  assert.match(att.attentionShort(s), /approval.*bash/);
  assert.match(att.attentionFor(s, NOW), /4m/);
  assert.match(att.attentionSentence(s, NOW), /approval.*bash.*4m/);
  assert.equal(att.attentionShort(sess({})), '');
});

test('limits: pace text compares fill time with reset', () => {
  const w = { usedPct: 62, resetsAt: NOW + 3 * 3600_000, windowMs: 5 * 3600_000, projection: { pctPerHour: 30, fullAt: NOW + 80 * 60_000 } };
  assert.match(lim.paceText(w, NOW), /full in 1h 20m.*1h 40m before it resets/);
  assert.equal(lim.windowLevel(w, NOW), 'hot');
  const safe = { ...w, projection: { pctPerHour: 5, fullAt: null } };
  assert.match(lim.paceText(safe, NOW), /not fill before it resets/);
  assert.equal(lim.windowLevel({ usedPct: 20, projection: null }, NOW), 'ok');
  assert.match(lim.paceText({ usedPct: null }, NOW), /No usage reading/);
  assert.equal(lim.windowLevel({ usedPct: null }, NOW), 'unknown');
});

test('limits: estimates read as estimates and never throw on null fields', () => {
  assert.match(lim.sourceText({ source: 'estimate', asOf: NOW - 600_000 }, NOW), /^Estimate.*10m ago/);
  assert.match(lim.sourceText({ source: 'official', asOf: NOW - 60_000 }, NOW), /^Official.*1m ago/);
  assert.match(lim.sourceText({ source: 'none', asOf: null }, NOW), /No local limit data/);
  assert.equal(lim.hasLimitData({ source: 'none', windows: [], rates: [], value: null }), false);
  assert.equal(lim.hasLimitData({ source: 'local', windows: [{}], rates: [] }), true);
  assert.equal(lim.fmtReset(null, NOW), 'reset time unknown');
  assert.equal(lim.elapsedFrac({ resetsAt: NOW + 50, windowMs: 100 }, NOW + 0), 0.5);
  assert.equal(lim.valueMultiple({ apiEquivalentUsd30d: 300, planUsd: 100 }), 3);
  assert.equal(lim.valueMultiple(null), null);
});

test('limits: closest limit picks the hottest window', () => {
  const data = { providers: [
    { id: 'a', windows: [{ id: 'x', usedPct: 40, resetsAt: NOW + 1, windowMs: 10 }] },
    { id: 'b', windows: [{ id: 'y', usedPct: 93 }, { id: 'z', usedPct: null }] },
    { id: 'c', windows: [] },
  ] };
  assert.equal(lim.mostUrgent(data, NOW).window.id, 'y');
  assert.equal(lim.mostUrgent({ providers: [{ windows: [{ usedPct: null }] }] }, NOW), null);
  assert.equal(lim.mostUrgent(null, NOW), null);
});

test('timeline: events cleaned, capped, gaps found, lanes ordered', () => {
  const ev = tl.cleanEvents([{ ts: 5, type: 'tool' }, { ts: 'x', type: 'tool' }, { ts: 2, type: 'user' }, { ts: 3, type: 'nope' }, null]);
  assert.deepEqual(ev.map((e) => e.ts), [2, 5]);
  const many = Array.from({ length: 1000 }, (_, i) => ({ ts: i, type: 'tool' }));
  assert.equal(tl.cleanEvents(many).length, tl.EVENT_CAP);
  const gaps = tl.findGaps([{ ts: 0 }, { ts: 60_000 }, { ts: 600_000 }], 610_000);
  assert.equal(gaps.length, 1); assert.equal(gaps[0].from, 60_000);
  const sc = tl.timeScale(1000, 3000, 200);
  assert.equal(sc.x(2000), 100); assert.equal(sc.x(0), 0); assert.equal(tl.timeScale(5, 5, 10).t1 > 5, true);
  const kids = { k1: { startedAt: 20, lastActivityAt: 50, status: 'finished' }, k2: { startedAt: 10, lastActivityAt: 30, status: 'running' } };
  const { lanes } = tl.laneLayout({ children: ['k1', 'k2', 'missing'] }, (id) => kids[id], 100);
  assert.deepEqual(lanes.map((l) => [l.id, l.end]), [['k2', 100], ['k1', 50]]);
});

test('weekly card: model holds aggregates only, no project names or paths', () => {
  const stats = {
    windows: { d7: { tokens: { in: 1, out: 2, cacheRead: 3, cacheWrite: 4, total: 10 }, apiEquivalentUsd: 12.5, sessions: 3, agents: 5 } },
    byWindow: { d7: { model: [{ name: 'claude-opus-4-5', tokens: { total: 8, in: 8 }, apiEquivalentUsd: 9 }], harness: [{ name: 'claude', tokens: { in: 5 }, apiEquivalentUsd: 9 }], project: [{ name: 'secret-project', tokens: { in: 5 } }] } },
    busiestHour: 18, streak: { current: 4, best: 9 }, history: { firstDay: new Date(Date.now() - 2 * 86400e3 - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 10), days: 2 }, // span 3 days, 2 active (R58-01)
    records: { longestSession: { durationMs: 7_200_000, project: 'secret-project', id: 'sess-1' }, peakParallel: { count: 6 } },
  };
  const m = cardModel(stats);
  assert.equal(m.range, 'Last 3 days');
  assert.equal(m.models[0].name, 'opus-4-5');
  assert.deepEqual(m.facts.map((f) => f.label), ['Longest ever', 'Peak agents ever']);
  assert.doesNotMatch(JSON.stringify(m), /secret-project|sess-1/);
  assert.equal(cardModel(null).range, 'Last 7 days'); // empty stats must not throw
});

test('weekly card: record strip is labelled all-time, never as a 7-day figure', () => {
  const m = cardModel({ records: { longestSession: { durationMs: 1000 }, peakParallel: { count: 2 }, biggestCall: { tokens: 5 }, mostSubagents: { count: 3 } } });
  assert.ok(m.facts.length > 0 && m.facts.every((f) => /ever$/.test(f.label)), m.facts.map((f) => f.label).join());
});

test('drawer: reopening the same session while a detail fetch is in flight keeps ONE polling chain', async () => {
  // Minimal DOM: enough for el()/svg() and the drawer; unknown members are inert functions.
  const mkNode = (tag) => {
    const kids = [];
    const cls = new Set();
    const n = {
      tag, children: kids, style: { setProperty() {} }, dataset: {}, textContent: '',
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c) => (cls.has(c) ? cls.delete(c) : cls.add(c)), contains: (c) => cls.has(c) },
      set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); }, get className() { return [...cls].join(' '); },
      append(...x) { kids.push(...x); }, replaceChildren(...x) { kids.length = 0; kids.push(...x); }, setAttribute() {}, addEventListener() {},
    };
    return new Proxy(n, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? () => null : undefined), set: (t, k, v) => ((t[k] = v), true) });
  };
  const timers = new Map();
  let tid = 0;
  const fetches = [];
  const saved = ['document', 'fetch', 'setTimeout', 'clearTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  globalThis.document = { hidden: false, createElement: mkNode, createElementNS: (_, t) => mkNode(t), createTextNode: (t) => ({ t }), addEventListener() {} };
  globalThis.fetch = () => new Promise((resolve) => fetches.push(resolve));
  globalThis.setTimeout = (fn, ms) => { timers.set(++tid, { fn, ms }); return tid; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  try {
    const { createDrawer } = await import('../web/views/sessions.js');
    const s = { id: 's1', harness: 'claude', status: 'running', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {}, activity: [] };
    const drawer = createDrawer(mkNode('aside'), { getSession: (id) => (id === 's1' ? s : null), select() {}, pins: createPinStore(null), request: createApi({ curtain: createCurtain() }).request });
    drawer.open('s1');
    drawer.open('s1'); // user clicks the same row again while the first request is still in flight
    assert.equal(fetches.length, 2);
    for (const resolve of fetches) resolve({ ok: false, status: 500, json: async () => ({}) });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal([...timers.values()].filter((t) => t.ms === 4000).length, 1, 'exactly one pending poll');
    drawer.close();
    assert.equal(timers.size, 0, 'closing stops polling');
  } finally {
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
});

test('sessions view: cache savings are always labelled API-equiv., even when the session cost basis is billed', async () => {
  const { cacheSavedLabel } = await import('../web/views/sessions.js');
  assert.match(cacheSavedLabel({ basis: 'billed', savedUsd: 1 }), /API-equiv/);
  assert.match(cacheSavedLabel({ basis: 'notional', savedUsd: 1 }), /API-equiv/);
  assert.doesNotMatch(cacheSavedLabel({ basis: 'billed', savedUsd: 1 }), /billed/i);
});

test('R68-01: a drawer refresh keeps keyboard focus, and a missing detail endpoint shows "—" files, not "…" forever', async () => {
  const { summaryModel } = await import('../web/lib/drawer.js');
  const s0 = { id: 's1', harness: 'claude', status: 'done', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {}, activity: [] };
  const filesStat = (d) => summaryModel(s0, d, () => null, NOW).stats.find((x) => /file/.test(x.label)).value;
  assert.equal(filesStat(false), '—');
  assert.equal(filesStat(null), '…');

  const doc = { activeElement: null };
  const mk = (tag) => {
    const n = { tagName: String(tag).toUpperCase(), childNodes: [], parentNode: null, listeners: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: { setProperty() {}, removeProperty() {} }, dataset: {}, attrs: {},
      append(...c) { for (const x of c) { if (x == null) continue; const k = typeof x === 'object' ? x : { t: String(x), childNodes: [], get textContent() { return this.t; } }; k.parentNode = this; this.childNodes.push(k); } },
      replaceChildren(...c) { this.childNodes = []; this.append(...c); },
      get textContent() { return this._text ?? this.childNodes.map((c) => c.textContent ?? c.t ?? '').join(''); }, set textContent(v) { this._text = String(v); this.childNodes = []; },
      contains(o) { for (let p = o; p; p = p.parentNode) if (p === this) return true; return false; },
      querySelectorAll(t) { const out = []; const walk = (x) => { for (const c of x.childNodes || []) { if (c.tagName && c.tagName.toLowerCase() === t) out.push(c); walk(c); } }; walk(this); return out; },
      addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }, removeEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; },
      focus(o) { doc.activeElement = this; doc.focusOpts = o; }, remove() {} };
    return new Proxy(n, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? () => null : undefined), set: (t, k, v) => ((t[k] = v), true) });
  };
  const saved = ['document', 'fetch', 'setTimeout', 'clearTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  Object.assign(doc, { hidden: false, createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => ({ t: String(t), childNodes: [], get textContent() { return this.t; } }), createDocumentFragment: () => mk('#frag'), addEventListener() {} });
  globalThis.document = doc;
  globalThis.fetch = () => new Promise(() => {});
  globalThis.setTimeout = () => 1; globalThis.clearTimeout = () => {};
  try {
    const { createDrawer } = await import('../web/views/sessions.js');
    const root = mk('aside');
    const drawer = createDrawer(root, { getSession: (id) => (id === 's1' ? s0 : null), select() {}, pins: createPinStore(null), request: createApi({ curtain: createCurtain() }).request });
    drawer.open('s1');
    const close = root.querySelectorAll('button').find((b) => b.textContent === 'Close');
    close.focus();
    drawer.update?.();
    const now = root.querySelectorAll('button').find((b) => b.textContent === 'Close');
    assert.ok(now && doc.activeElement === now, 'focus moved to the rebuilt Close button');
    assert.equal(doc.focusOpts?.preventScroll, true, 'R69-02: restoring focus must not scroll the drawer back to the control');
  } finally {
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
});

test('R69-03: the "N sub" count matches the children shown under the filter, and a collapsed parent flags a child that needs the user', async () => {
  const doc = { activeElement: null };
  const mk = (tag) => {
    const n = { tagName: String(tag).toUpperCase(), childNodes: [], parentNode: null, listeners: {}, className: '', classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: { setProperty() {}, removeProperty() {} }, dataset: {}, attrs: {},
      append(...c) { for (const x of c) { if (x == null) continue; const k = typeof x === 'object' ? x : { t: String(x), childNodes: [], get textContent() { return this.t; } }; k.parentNode = this; this.childNodes.push(k); } },
      replaceChildren(...c) { this.childNodes = []; this.append(...c); },
      get children() { return this.childNodes.filter((c) => c.tagName); },
      get textContent() { return this._text ?? this.childNodes.map((c) => c.textContent ?? c.t ?? '').join(''); }, set textContent(v) { this._text = String(v); this.childNodes = []; },
      contains(o) { for (let p = o; p; p = p.parentNode) if (p === this) return true; return false; },
      querySelectorAll(t) { const out = []; const walk = (x) => { for (const c of x.childNodes || []) { if (c.tagName && c.tagName.toLowerCase() === t) out.push(c); walk(c); } }; walk(this); return out; },
      addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }, removeEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; },
      insertBefore(x) { this.append(x); }, appendChild(x) { this.append(x); return x; }, removeChild(x) { this.childNodes = this.childNodes.filter((c) => c !== x); },
      focus() { doc.activeElement = this; }, remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this); } };
    return new Proxy(n, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? () => null : undefined), set: (t, k, v) => ((t[k] = v), true) });
  };
  const saved = ['document'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  Object.assign(doc, { hidden: false, createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => ({ t: String(t), childNodes: [], get textContent() { return this.t; } }), createDocumentFragment: () => mk('#frag'), addEventListener() {} });
  globalThis.document = doc;
  try {
    const { createSessionsView } = await import('../web/views/sessions.js');
    const base = { harness: 'claude', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {} };
    const sessions = new Map([
      ['p', { ...base, id: 'p', title: 'parent', status: 'running' }],
      ['c1', { ...base, id: 'c1', parentId: 'p', title: 'live kid', status: 'running' }],
      ['c2', { ...base, id: 'c2', parentId: 'p', title: 'done kid', status: 'finished' }],
      ['c3', { ...base, id: 'c3', parentId: 'p', title: 'done kid 2', status: 'finished' }],
    ]);
    const root = mk('div');
    const view = createSessionsView(root, { select() {}, getSessions: () => sessions, pins: createPinStore(null), request: createApi({ curtain: createCurtain() }).request });
    view.update();
    const subs = () => { const out = []; const walk = (x) => { for (const c of x.childNodes || []) { if (/(^| )sub( |$)/.test(c.className ?? '') && /sub$/.test(c.textContent)) out.push(c.textContent); walk(c); } }; walk(root); return out; };
    assert.deepEqual(subs(), ['1 sub'], 'Active filter shows one child, so the parent says 1 sub');
    // Collapse the parent while a child waits for approval: the parent's dot must say "needs".
    sessions.set('c1', { ...sessions.get('c1'), status: 'waiting', attention: { kind: 'permission', since: NOW - 1000, tool: 'Bash' } });
    const caret = (() => { let f; const walk = (x) => { for (const c of x.childNodes || []) { if (!f && /caret has/.test(c.className ?? '')) f = c; walk(c); } }; walk(root); return f; })();
    caret.listeners.click[0]({ stopPropagation() {} });
    const dots = []; const walk = (x) => { for (const c of x.childNodes || []) { if (/^dot /.test(c.className ?? '')) dots.push(c.className); walk(c); } }; walk(root);
    assert.equal(dots.length, 1, 'collapsed: only the parent row');
    assert.match(dots[0], /needs/, 'collapsed parent flags the hidden child that needs the user');
  } finally {
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
});

test('R71-01: two repos with the same folder name get distinct project rows', async () => {
  const { projectRows } = await import('../web/views/projects.js');
  const rows = projectRows({ projects: [{ key: 'app#a1b2c3', name: 'app' }, { key: 'app#d4e5f6', name: 'app' }, { key: 'web#000001', name: 'web' }] });
  const names = rows.map((r) => r.name);
  assert.equal(new Set(names).size, 3, names.join(','));
  assert.equal(names[2], 'web');
});
