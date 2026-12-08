// Activity heat map: stats.activity() aggregation, /api/activity route, pure lib/heatmap.js logic and the view's DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createStats } from '../src/core/stats.js';
import { createServer } from '../src/server.js';
import { buildHeat, level, addDays, weekdayOf, hourTicks, cellLines, LEVELS } from '../web/lib/heatmap.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0); // Sunday
const DAY = 86400000, HOUR = 3600000;
const T = (i, o) => ({ input: i, output: o, cacheRead: 0, cacheWrite: 0 });
let seq = 0;
const use = (o = {}) => ({ key: `k${++seq}`, ts: NOW, harness: 'claude', provider: 'anthropic', model: 'm-a', project: 'alpha', tokens: T(100, 50), apiEquivalentUsd: 1, billedUsd: 0, sessionId: 's', session: 's', ...o });
const mk = (tz = 0) => createStats({ now: () => NOW, tzOffsetMin: tz });

test('activity: buckets by local day and hour, newest day is today, rows sparse', () => {
  const s = mk();
  s.addUsage(use({ ts: NOW }));                       // today 12h
  s.addUsage(use({ ts: NOW - 2 * DAY - 5 * HOUR }));  // 2 days ago, 07h
  s.addUsage(use({ ts: NOW - 40 * DAY }));            // outside 28 days
  const a = s.activity(28, NOW);
  assert.equal(a.days, 28);
  assert.equal(a.from, '2025-05-19');
  assert.equal(a.rows.length, 2);
  assert.deepEqual(a.rows.map((r) => [r[0], r[1]]), [[25, 7], [27, 12]]);
  assert.equal(a.rows[1][4], 150);
  assert.equal(a.rows[1][5], 1);
  assert.equal(a.rows[1][6], 1);
});

test('activity: honours the timezone offset for the hour', () => {
  const s = mk(120);
  s.addUsage(use({ ts: NOW }));
  assert.equal(s.activity(7, NOW).rows[0][1], 14);
});

test('activity: days clamped, junk means default, future usage ignored, replace-by-key not double counted', () => {
  const s = mk();
  const u = use();
  s.addUsage(u); s.addUsage({ ...u });
  s.addUsage(use({ ts: NOW + 3 * DAY }));
  assert.equal(s.activity(9999, NOW).days, 90);
  assert.equal(s.activity(0, NOW).days, 1);
  assert.equal(s.activity('abc', NOW).days, 28);
  assert.equal(s.activity(null, NOW).days, 28);
  const a = s.activity(7, NOW);
  assert.equal(a.rows.length, 1);
  assert.equal(a.rows[0][6], 1);
});

test('activity: projects and models are capped at 12 plus other, so the payload stays bounded', () => {
  const s = mk();
  for (let i = 0; i < 40; i++) s.addUsage(use({ project: `p${i}`, model: `m${i}`, tokens: T(1000 - i, 0) }));
  const a = s.activity(7, NOW);
  assert.equal(a.projects.length, 13);
  assert.equal(a.models.length, 13);
  assert.equal(a.projects[12], 'other');
  assert.equal(a.projects[0], 'p0');
  assert.ok(a.rows.length <= 13 * 13);
  const total = a.rows.reduce((t, r) => t + r[4], 0);
  assert.equal(total, Array.from({ length: 40 }, (_, i) => 1000 - i).reduce((x, y) => x + y, 0));
});

test('activity: no "other" bucket when everything fits, empty stats give an empty payload', () => {
  const s = mk();
  assert.deepEqual(s.activity(7, NOW).rows, []);
  s.addUsage(use());
  assert.deepEqual(s.activity(7, NOW).projects, ['alpha']);
});

test('GET /api/activity is routed only when the api member exists and passes days through', async () => {
  const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res({ status: r.statusCode, body: b })); }).on('error', rej));
  const base = { snapshot: () => ({ sessions: [] }), stats: () => ({}), health: () => ({}), pricing: () => ({}) };
  let srv = await createServer({ port: 0, api: base, bus: new EventEmitter() });
  try { assert.equal((await get(srv.port, '/api/activity')).status, 404); } finally { await srv.close(); }
  const seen = [];
  srv = await createServer({ port: 0, api: { ...base, activity: (d) => { seen.push(d); return { days: 1, from: '2025-01-01', tz: 0, projects: [], models: [], rows: [] }; } }, bus: new EventEmitter() });
  try {
    const r = await get(srv.port, '/api/activity?days=14');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).days, 1);
    assert.deepEqual(seen, ['14']);
  } finally { await srv.close(); }
});

// ---- pure lib ----------------------------------------------------------------------------------------------
const PAYLOAD = {
  days: 3, from: '2025-06-13', tz: 0, projects: ['alpha', 'beta'], models: ['m-a', 'm-b'],
  rows: [[0, 9, 0, 0, 1000, 2, 4], [0, 9, 1, 1, 3000, 1, 2], [2, 23, 1, 0, 500, 0.5, 1], ['x'], [9, 1, 0, 0, 5, 5, 5], [1, 30, 0, 0, 5, 5, 5], null],
};

test('addDays / weekdayOf / hourTicks', () => {
  assert.equal(addDays('2025-06-13', 3), '2025-06-16');
  assert.equal(addDays('2025-12-31', 1), '2026-01-01');
  assert.equal(addDays('nope', 1), null);
  assert.equal(weekdayOf('2025-06-15'), 0);
  assert.equal(weekdayOf('2025-06-16'), 1);
  assert.equal(weekdayOf('x'), null);
  assert.deepEqual(hourTicks().map((t) => t.label), ['00', '03', '06', '09', '12', '15', '18', '21']);
});

test('level: 0 only for no activity, monotonic, bounded, never NaN', () => {
  assert.equal(level(0, 10), 0);
  assert.equal(level(NaN, 10), 0);
  assert.equal(level(5, 0), 0);
  assert.equal(level(0.0001, 1e9), 1);
  assert.equal(level(10, 10), LEVELS);
  let prev = 0;
  for (let v = 0; v <= 100; v += 5) { const l = level(v, 100); assert.ok(l >= prev && l <= LEVELS); prev = l; }
});

test('buildHeat: grid, totals, peak, breakdowns; bad rows are skipped', () => {
  const g = buildHeat(PAYLOAD, { metric: 'tokens' });
  assert.equal(g.days.length, 3);
  assert.equal(g.days[0].label, '2025-06-13');
  assert.equal(g.days[0].weekday, 5);
  assert.equal(g.cells[0][9].tokens, 4000);
  assert.equal(g.cells[0][9].calls, 6);
  assert.equal(g.total, 4500);
  assert.equal(g.max, 4000);
  assert.deepEqual(g.peak, { day: 0, hour: 9, value: 4000 });
  assert.equal(g.hourTotals[23], 500);
  assert.deepEqual(g.byProject.map((x) => [x.name, x.value]), [['beta', 3500], ['alpha', 1000]]);
  assert.deepEqual(g.byModel.map((x) => x.name), ['m-b', 'm-a']);
});

test('buildHeat: cost metric and cross-filtered breakdowns', () => {
  const g = buildHeat(PAYLOAD, { metric: 'usd', project: 'beta' });
  assert.equal(g.total, 1.5);
  assert.equal(g.cells[0][9].usd, 1);
  assert.deepEqual(g.byModel.map((x) => [x.name, x.value]), [['m-b', 1], ['m-a', 0.5]]);
  assert.deepEqual(g.byProject.map((x) => x.name), ['alpha', 'beta']); // projects ignore the project filter itself
});

test('buildHeat: unknown filter matches nothing; empty and malformed payloads are safe', () => {
  assert.equal(buildHeat(PAYLOAD, { project: 'ghost' }).total, 0);
  assert.equal(buildHeat(PAYLOAD, { model: 'ghost' }).peak, null);
  for (const p of [null, undefined, {}, { days: 'x' }, { days: 5, rows: 'no' }, { days: 2, from: 'bad', rows: [[0, 0, 0, 0, 1, 1, 1]] }]) {
    const g = buildHeat(p, {});
    assert.ok(Number.isFinite(g.total) && Number.isFinite(g.max));
  }
  assert.equal(buildHeat({ days: 500, from: '2025-01-01', rows: [] }).days.length, 90);
});

test('cellLines: header with weekday, hour span, numbers; empty cell says so', () => {
  const g = buildHeat(PAYLOAD);
  const fmt = { fmtTokens: (n) => `${n}t`, fmtUsd: (n) => `$${n}` };
  assert.deepEqual(cellLines(g, 0, 9, fmt), ['Fri 2025-06-13, 09:00-10:00', '4000t tokens', '$3 API-equiv.', '6 calls']);
  assert.equal(cellLines(g, 0, 23, fmt)[1], 'No activity');
  assert.deepEqual(cellLines(g, 99, 0, fmt), []);
  assert.match(cellLines(g, 2, 23, fmt)[0], /23:00-00:00$/);
});

// ---- view (tiny fake DOM, like web-projects.test.js) --------------------------------------------------------
class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.style = { setProperty() {} }; this._text = ''; this.className = ''; this.listeners = {}; this.hidden = false; this.attrs = {}; }
  get classList() { const self = this; return { toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); on ? set.add(c) : set.delete(c); self.className = [...set].join(' '); }, add(c) { this.toggle(c, true); } }; }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, f) { this.listeners[t] = f; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600, bottom: 20 }; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(' '); }
  all(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) c.all?.(pred, out); return out; }
}
globalThis.document = { createElement: (t) => new Node_(t), createElementNS: (_, t) => new Node_(t), createTextNode: (t) => Object.assign(new Node_('#text'), { _text: t }) };
const { createHeatmapView } = await import('../web/views/heatmap.js');
const tick = () => new Promise((r) => setImmediate(r));

test('view: fetches on show only, renders 24 cells per day with aria labels, text via textContent, filters redraw without refetch', async () => {
  const root = new Node_('section');
  const urls = [];
  const v = createHeatmapView(root, { fetchJson: async (u) => { urls.push(u); return PAYLOAD; } });
  v.update(); assert.equal(urls.length, 0);
  v.show(); await tick(); await tick();
  assert.deepEqual(urls, ['/api/activity?days=28']);
  const cells = root.all((n) => n.className.includes('hm-cell') && n.attrs.role === 'gridcell');
  assert.equal(cells.length, 3 * 24);
  const hot = cells.filter((c) => c.className.includes('hm-l5'));
  assert.equal(hot.length, 1);
  assert.match(hot[0].attrs['aria-label'], /2025-06-13, 09:00-10:00/);
  hot[0].listeners.mouseenter();
  const tip = root.all((n) => n.className.includes('hm-tip'))[0];
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /4(\.0)?k? ?tokens|tokens/);
  const sel = root.all((n) => n.tag === 'select')[0];
  sel.value = 'ghost'; sel.listeners.change();
  assert.equal(urls.length, 1);
  assert.match(root.textContent, /No activity for this selection/);
});

test('view: failed fetch shows a message, never throws', async () => {
  const root = new Node_('section');
  const v = createHeatmapView(root, { fetchJson: async () => null });
  v.show(); await tick(); await tick();
  assert.match(root.textContent, /not available/);
  v.hide();
});

test('R15-03 view: breakdown shares stay within 100% when a project is selected', async () => {
  const root = new Node_('section');
  const v = createHeatmapView(root, { fetchJson: async () => PAYLOAD });
  v.show(); await tick(); await tick();
  const sel = root.all((n) => n.tag === 'select')[0];
  sel.value = 'alpha'; sel.listeners.change();
  const pcts = root.all((n) => n.className === 'hm-pct').map((n) => n.textContent.trim()).filter(Boolean);
  assert.ok(pcts.length >= 2, String(pcts));
  for (const p of pcts) assert.ok(/^(<1|>99|\d+)%$/.test(p) && (parseInt(p.replace(/\D/g, ''), 10) <= 100), p);
  v.hide();
});

test('R74-01: the cost metric on unpriced-only usage still draws the grid (total "unpriced"), not "No activity"', async () => {
  const root = new Node_('section');
  const P = { days: 3, from: '2025-06-13', tz: 0, projects: ['alpha'], models: ['m-x'], rows: [[1, 5, 0, 0, 1000, 0, 2]] };
  const v = createHeatmapView(root, { fetchJson: async () => P });
  v.show(); await tick(); await tick();
  const seg = root.all((n) => n.tag === 'button' && /Cost/.test(n.textContent))[0];
  seg.listeners.click();
  assert.doesNotMatch(root.textContent, /No activity for this selection/);
  assert.match(root.textContent, /unpriced/);
  assert.equal(root.all((n) => n.className.includes('hm-cell') && n.attrs.role === 'gridcell').length, 3 * 24);
  v.hide();
});

test('R75-04: unpriced-only cost view shows no busiest hour or $0 max instead of a fake 00:00', async () => {
  const root = new Node_('section');
  const P = { days: 3, from: '2025-06-13', tz: 0, projects: ['alpha'], models: ['m-x'], rows: [[1, 14, 0, 0, 1000, 0, 2]] };
  const v = createHeatmapView(root, { fetchJson: async () => P });
  v.show(); await tick(); await tick();
  root.all((n) => n.tag === 'button' && /Cost/.test(n.textContent))[0].listeners.click();
  assert.doesNotMatch(root.textContent, /Busiest hour of day\s*00:00/);
  assert.doesNotMatch(root.textContent, /max \$0/);
  v.hide();
});
