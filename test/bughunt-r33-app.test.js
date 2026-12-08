// R33-01: a stale replay (older snapshot of the same message) must not overwrite cost/stats/limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApp } from '../src/app.js';
import { makeFakeHome } from './fixtures/make.js';

const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(b)); }).on('error', rej));

test('R33-01 stats keep the newest snapshot of a message when an older one is replayed', async () => {
  const S = 'aaaaaaaa-1111-2222-3333-444444444444';
  const now = Date.now();
  const iso = (o) => new Date(now - 3600_000 + o).toISOString();
  const mk = (t, out) => JSON.stringify({ type: 'assistant', sessionId: S, uuid: `u${t}`, timestamp: iso(t), cwd: '/work/demo', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-work-demo/${S}.jsonl`]: [] } } });
  const f = join(home, `.claude/projects/-work-demo/${S}.jsonl`);
  writeFileSync(f, `${mk(60000, 500)}\n`);
  const app = await startApp({ home, port: 0, notify: false });
  try {
    const out = async () => JSON.parse(await get(app.port, '/api/stats')).windows.today.tokens.out;
    for (let i = 0; i < 40 && (await out()) !== 500; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await out(), 500);
    writeFileSync(f, `${mk(60000, 500)}\n${mk(0, 100)}\n`);
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(await out(), 500);
  } finally {
    await app.close();
    await cleanup();
  }
});

test('R36-02 a far-future replay the store clamps and drops does not reprice the session', async () => {
  const S = 'bbbbbbbb-1111-2222-3333-444444444444';
  const now = Date.now();
  const iso = (o) => new Date(now + o).toISOString();
  const mk = (t, out, u) => JSON.stringify({ type: 'assistant', sessionId: S, uuid: u, timestamp: iso(t), cwd: '/work/demo', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-work-demo/${S}.jsonl`]: [] } } });
  const f = join(home, `.claude/projects/-work-demo/${S}.jsonl`);
  writeFileSync(f, `${mk(5 * 60000, 500, 'a')}\n`);
  const app = await startApp({ home, port: 0, notify: false });
  try {
    const cost = async () => JSON.parse(await get(app.port, '/api/snapshot')).sessions.find((x) => x.id === S)?.cost?.apiEquivalentUsd;
    for (let i = 0; i < 40 && !(await cost()); i++) await new Promise((r) => setTimeout(r, 100));
    const before = await cost();
    assert.ok(before > 0);
    writeFileSync(f, `${mk(5 * 60000, 500, 'a')}\n${mk(20 * 60000, 100, 'b')}\n`);
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(await cost(), before);
  } finally {
    await app.close();
    await cleanup();
  }
});

test('R40-01 a burst of toasts evicts the oldest non-permission toast, not an unread permission request', async () => {
  const el = () => {
    const n = { className: '', children: [], classList: { add() {}, remove() {} }, parent: null,
      setAttribute() {}, addEventListener() {}, append(...c) { for (const x of c) { x.parent = n; n.children.push(x); } },
      remove() { if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n); } };
    return n;
  };
  const host = el();
  host.prepend = (x) => { x.parent = host; host.children.unshift(x); };
  Object.defineProperty(host, 'lastElementChild', { get: () => host.children[host.children.length - 1] });
  const saved = { document: globalThis.document, raf: globalThis.requestAnimationFrame, st: globalThis.setTimeout };
  globalThis.document = { createElement: el };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.setTimeout = () => 0;
  try {
    const { initToasts, toast } = await import('../web/lib/toast.js');
    initToasts(host);
    toast({ title: 'Needs permission', body: 'a', kind: 'permission', level: 'warn' });
    for (let i = 0; i < 6; i++) toast({ title: 'Agent finished', body: 'b' + i, kind: 'finished' });
    assert.equal(host.children.length, 5);
    assert.ok(host.children.some((c) => c.className.includes('toast-k-permission')), 'the permission toast survives the burst');
  } finally {
    globalThis.document = saved.document; globalThis.requestAnimationFrame = saved.raf; globalThis.setTimeout = saved.st;
  }
});

test('R41-02/R42-05 with five permission toasts up, a finish is not shown and a new permission replaces the oldest', async () => {
  const el = () => {
    const n = { className: '', children: [], classList: { add() {}, remove() {} }, parent: null, body: '',
      setAttribute() {}, addEventListener() {}, append(...c) { for (const x of c) { x.parent = n; n.children.push(x); } },
      remove() { if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n); } };
    return n;
  };
  const host = el();
  host.prepend = (x) => { x.parent = host; host.children.unshift(x); };
  Object.defineProperty(host, 'lastElementChild', { get: () => host.children[host.children.length - 1] });
  const saved = { document: globalThis.document, raf: globalThis.requestAnimationFrame, st: globalThis.setTimeout };
  globalThis.document = { createElement: el };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.setTimeout = () => 0;
  try {
    const { initToasts, toast } = await import('../web/lib/toast.js');
    initToasts(host);
    for (let i = 0; i < 5; i++) toast({ title: 'perm' + i, body: '', kind: 'permission' });
    toast({ title: 'done', body: '', kind: 'finished' });
    let titles = host.children.map((c) => c.children[0].textContent);
    assert.equal(host.children.length, 5);
    assert.ok(!titles.includes('done'), 'R42-05: a finish never hides an unread permission request');
    for (let i = 0; i < 5; i++) assert.ok(titles.includes('perm' + i));
    toast({ title: 'perm5', body: '', kind: 'permission' });
    titles = host.children.map((c) => c.children[0].textContent);
    assert.equal(titles[0], 'perm5');
    assert.ok(!titles.includes('perm0'), 'a newer permission request replaces the oldest one');
  } finally {
    globalThis.document = saved.document; globalThis.requestAnimationFrame = saved.raf; globalThis.setTimeout = saved.st;
  }
});

test('R42-01 drawer summary marks spend and subagent count as lower bounds past the tree cap', async () => {
  const { summaryModel, TREE_MAX } = await import('../web/lib/drawer.js');
  const N = 500;
  const kids = Array.from({ length: N }, (_, i) => 'k' + i);
  const m = new Map([['root', { id: 'root', status: 'finished', children: kids, cost: { usd: 0 } }]]);
  for (const k of kids) m.set(k, { id: k, status: 'finished', children: [], cost: { usd: 1 } });
  const s = m.get('root');
  const model = summaryModel(s, null, (id) => m.get(id), Date.now());
  const spent = model.stats[1].value, subs = model.stats[3].value;
  assert.ok(spent.endsWith('+'), `spent ${spent} must read as a lower bound`);
  assert.equal(subs, `${TREE_MAX}+`);
});

test('R42-02 weekly card is stamped with the local date, not the UTC date', async () => {
  const { drawCard } = await import('../web/views/weekly.js');
  const texts = [];
  const ctx = new Proxy({}, {
    get: (t, k) => k === 'fillText' ? (s) => texts.push(String(s)) : k === 'measureText' ? (s) => ({ width: String(s).length * 8 }) : k in t ? t[k] : () => ({ addColorStop() {} }),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const savedTZ = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    drawCard({ width: 0, height: 0, getContext: () => ctx }, { windows: {}, byWindow: {} }, Date.parse('2026-12-08T07:30:00Z'));
    assert.ok(texts.includes('2026-12-07'), String(texts));
  } finally { if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ; }
});

test('R42-03 the brain time label and the weekly PNG name use the local date', async () => {
  const { fmtLocalDate } = await import('../web/lib/format.js');
  const savedTZ = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try { assert.equal(fmtLocalDate(Date.parse('2026-12-08T07:30:00Z')), '2026-12-07'); assert.equal(fmtLocalDate(NaN), ''); }
  finally { if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ; }
  const fs = await import('node:fs');
  for (const f of ['web/views/brain.js', 'web/views/stats.js', 'web/views/weekly.js']) {
    assert.ok(!/toISOString\(\)\.slice\(0, 10\)/.test(fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8')), f);
  }
});

test('R43-01 heatmap: switching range after a failed refresh shows Loading, not "not available"', async () => {
  class N {
    constructor(t) { this.tag = t; this.children = []; this.style = { setProperty() {} }; this._t = ''; this.className = ''; this.l = {}; this.hidden = false; }
    get classList() { return { toggle() {}, add() {} }; }
    append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new N('#t'), { _t: x }) : x); }
    replaceChildren(...c) { this.children = []; this.append(...c); }
    setAttribute() {} addEventListener(t, f) { this.l[t] = f; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, bottom: 20 }; }
    set textContent(v) { this._t = String(v); this.children = []; }
    get textContent() { return this._t + this.children.map((c) => c.textContent).join(' '); }
    all(p, o = []) { if (p(this)) o.push(this); for (const c of this.children) c.all?.(p, o); return o; }
  }
  const saved = globalThis.document;
  globalThis.document = { createElement: (t) => new N(t), createElementNS: (_, t) => new N(t), createTextNode: (t) => Object.assign(new N('#t'), { _t: t }) };
  try {
    const { createHeatmapView } = await import('../web/views/heatmap.js');
    const P = { days: 28, from: '2025-06-12', projects: ['a'], models: ['m'], rows: [[1, 9, 0, 0, 100, 1, 1]] };
    let n = 0;
    const tick = () => new Promise((r) => setImmediate(r));
    const root = new N('s');
    const v = createHeatmapView(root, { fetchJson: async () => { n++; return n === 2 ? null : n === 3 ? new Promise(() => {}) : P; } });
    v.show(); await tick(); await tick();
    v.hide(); v.show(); await tick(); await tick();
    root.all((x) => x.tag === 'button')[0].l.click();
    const msg = root.all((x) => x.className === 'empty').map((x) => x.textContent);
    assert.deepEqual(msg, ['Loading…']);
  } finally { globalThis.document = saved; }
});

test('R43-02 demo limits: every reset time stays in the future however long the demo runs', async () => {
  const { createDemo } = await import('../src/demo.js');
  const t0 = Date.UTC(2026, 0, 31, 12);
  const d = createDemo({ now: () => t0 });
  for (const dt of [0, 4 * 3600e3, 6 * 86400e3, 40 * 86400e3]) {
    const at = t0 + dt;
    for (const p of d.limits(at).providers) for (const w of p.windows) {
      if (Number.isFinite(w.resetsAt)) assert.ok(w.resetsAt > at, `${p.id}/${w.id} resets ${(w.resetsAt - at) / 3600e3}h from now at +${dt / 3600e3}h`);
    }
  }
});

test('R43-03 demo history: no calendar day of the always-active stretch is skipped across a DST change', async () => {
  const { createDemo } = await import('../src/demo.js');
  const savedTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const t0 = new Date(2026, 2, 10, 0, 30).getTime(); // just after midnight; spring forward was Sun Mar 8
    const h = createDemo({ now: () => t0 }).history();
    const days = new Set(h.filter((e) => e.type === 'session' && !e.parentSessionId).map((e) => new Date(e.ts).toDateString()));
    for (let i = 1; i <= 8; i++) {
      const d = new Date(2026, 2, 10 - i).toDateString();
      assert.ok(days.has(d), `${d} has no demo sessions`);
    }
  } finally { if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ; }
});

const scoreHarness = async () => {
  const { createScore } = await import('../web/views/score.js');
  const calls = []; const ls = {}; const strokes = [];
  const ctx = new Proxy({}, { get: (t, k) => k === 'measureText' ? () => ({ width: 10 }) : k === 'stroke' ? () => strokes.push(t.strokeStyle) : (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
  const cv = { getContext: () => ctx, clientWidth: 800, clientHeight: 400, width: 0, height: 0, style: {}, addEventListener: (k, f) => { (ls[k] ||= []).push(f); }, ownerDocument: null, getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  const clock = { now: 1e12 }; const tl = [];
  const sc = createScore({ canvas: cv, fetchJson: async (u) => { calls.push(u); return u.startsWith('/api/session') ? { timeline: tl } : null; }, reducedMotion: true, clockNow: () => clock.now });
  const mk = (act) => new Map([['a', { id: 'a', startedAt: clock.now - 600000, lastActivityAt: clock.now, status: 'running', harness: 'claude', activity: act, title: 't' }]]);
  const ev = (ts, i) => ({ ts, type: 'tool', text: 'Read f' + i, key: 'k' + i });
  return { sc, calls, ls, strokes, clock, tl, mk, ev };
};

test('R45-02 score: a reconnect (hello reset) re-fetches session timelines the snapshot cannot hold', async () => {
  const { sc, calls, clock, tl, mk, ev } = await scoreHarness();
  const fetches = () => calls.filter((c) => c.startsWith('/api/session')).length;
  sc.start();
  sc.setSessions(mk([ev(clock.now - 1000, 0)]));
  await new Promise((r) => setTimeout(r, 1200));
  const before = fetches();
  clock.now += 120000;
  const all = [...Array(30)].map((_, i) => ev(clock.now - 110000 + i * 3000, i + 1));
  tl.push(...all);
  sc.setSessions(mk(all.slice(-8)), { reset: true });
  await new Promise((r) => setTimeout(r, 1200));
  sc.stop();
  assert.ok(fetches() > before, 'timeline fetched again after the reconnect');
  assert.ok(sc.layout.notes.filter((n) => !n.ev.coarse).length >= 30);
});

test('R45-03 score: the hovered note keeps its ring across redraws', async () => {
  const { sc, ls, strokes, clock, mk, ev } = await scoreHarness();
  sc.start();
  sc.setSessions(mk([ev(clock.now - 60000, 0)]));
  const n = sc.layout.notes.find((x) => !x.ev.coarse);
  for (const f of ls.mousemove ?? ls.pointermove ?? []) f({ clientX: n.x, clientY: n.y });
  strokes.length = 0;
  sc.resize(); sc.setSessions(mk([ev(clock.now - 60000, 0)]));
  sc.stop();
  assert.ok(strokes.includes('#ffffff'), 'hover ring drawn after a redraw');
});
