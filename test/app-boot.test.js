// The whole page in a fake DOM: app.js boots, builds the sections and sub-tabs from the view registry, routes every
// hash to its view and takes SSE messages, with Curtain on (no raw name may reach the page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.nodeName = this.tagName; this.childNodes = []; this.parentNode = null; this.attrs = {}; this.listeners = {}; this.hidden = false; this._text = ''; this.value = ''; this.scrollTop = 0;
    this.style = { setProperty() {} };
    const has = (c) => this.className.split(/\s+/).includes(c);
    this.classList = {
      contains: has,
      add: (...c) => { for (const x of c) if (!has(x)) this.className = `${this.className} ${x}`.trim(); },
      remove: (...c) => { this.className = this.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(' '); },
      toggle: (c, on) => { (on ?? !has(c)) ? this.classList.add(c) : this.classList.remove(c); },
    };
  }
  get id() { return this.attrs.id ?? ''; } set id(v) { this.attrs.id = v; }
  get className() { return this.attrs.class ?? ''; } set className(v) { this.attrs.class = String(v); }
  get dataset() { return Object.fromEntries(Object.entries(this.attrs).filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5), v])); }
  get children() { return this.childNodes; }
  get childElementCount() { return this.childNodes.length; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastElementChild() { return this.childNodes.at(-1) ?? null; }
  get isConnected() { return true; }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(' '); }
  set textContent(v) { this._text = String(v); this.childNodes = []; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...c) { for (const x of c) { const n = typeof x === 'object' ? x : text(x); n.parentNode = this; this.childNodes.push(n); } }
  appendChild(c) { this.append(c); return c; }
  prepend(c) { c.parentNode = this; this.childNodes.unshift(c); }
  insertBefore(c, ref) { const old = this.childNodes.indexOf(c); if (old >= 0) this.childNodes.splice(old, 1); const i = ref ? this.childNodes.indexOf(ref) : -1; c.parentNode = this; i < 0 ? this.childNodes.push(c) : this.childNodes.splice(i, 0, c); }
  replaceChildren(...c) { this.childNodes = []; this._text = ''; this.append(...c); }
  remove() { const p = this.parentNode; if (p) p.childNodes = p.childNodes.filter((x) => x !== this); }
  contains(n) { return this === n || this.childNodes.some((c) => c.contains?.(n)); }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  removeEventListener() {}
  focus() {} blur() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 900, bottom: 400, width: 900, height: 400 }; }
  getContext() { return new Proxy({}, { get: (t, k) => (k in t ? t[k] : k === 'measureText' ? () => ({ width: 5 }) : () => ({ addColorStop() {} })), set: (t, k, v) => { t[k] = v; return true; } }); }
  querySelectorAll(sel) {
    const m = /^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/i.exec(sel);
    if (!m) return [];
    const ok = (n) => (!m[1] || n.tagName === m[1].toUpperCase()) && m[2].split('.').filter(Boolean).every((c) => n.classList.contains(c)) && (!m[3] || (m[3] in n.attrs && (m[4] === undefined || n.attrs[m[3]] === m[4])));
    return this.childNodes.flatMap((c) => (c instanceof El ? [...(ok(c) ? [c] : []), ...c.querySelectorAll(sel)] : []));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}
const text = (t) => ({ textContent: String(t), nodeType: 3 });

/** The elements of index.html, nested as written. */
function parsePage() {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const body = new El('body'), stack = [body];
  for (const m of html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).matchAll(/<(\/?)([a-z]+)((?:[^>"]|"[^"]*")*?)(\/?)>|([^<]+)/gi)) {
    if (m[5]) { if (m[5].trim()) stack.at(-1).append(m[5].trim()); continue; }
    if (m[1]) { stack.pop(); continue; }
    const e = new El(m[2]);
    for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) { if (a[1] === 'hidden') e.hidden = true; else e.attrs[a[1]] = a[2] ?? ''; }
    stack.at(-1).append(e);
    if (!m[4] && m[2] !== 'input') stack.push(e);
  }
  return body;
}

test('the page boots, shows exactly one section per hash, and shows no raw name under Curtain', async () => {
  const body = parsePage();
  const byId = (id, n = body) => { for (const c of n.childNodes) { if (c instanceof El) { if (c.id === id) return c; const r = byId(id, c); if (r) return r; } } return null; };
  const winL = {}, urls = [];
  let stream = null;
  const store = new Map([['kulis.curtain', '1']]);
  const S = 'secret';
  const answers = {
    '/api/budget': { configured: true, windows: {}, projects: [{ name: S }], warnings: [`project "${S}" budget must be a finite number > 0; ignored`] },
    '/api/health': { providerHealth: [{ provider: 'p', calls: 1, errors: 1, lastErrorText: S }] },
    '/api/pricing': { models: [], warnings: [S] },
    '/api/projects': { projects: [{ key: S, name: S, usd: 1, branches: [] }] },
    '/api/models': { rows: [], providers: [{ provider: 'p', lastErrorText: S }] },
    '/api/archive': { sessions: [{ project: S, tokens: 1 }] },
    '/api/session': { timeline: [{ ts: Date.now() - 1000, type: 'tool', text: S, key: 'k' }], files: [{ path: S, edits: 1 }] },
    '/api/vault': { connected: true, rootName: S }, '/api/vault/index': { nodes: [{ id: S, t: S }], edges: [], groups: [], tree: { name: S, dirs: [], notes: [] } },
  };
  const location = { hash: '', reload() {} };
  const document = {
    hidden: false, body, activeElement: body, title: '', listeners: {}, getElementById: (id) => byId(id),
    createElement: (t) => new El(t), createElementNS: (_, t) => new El(t), createTextNode: text, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
  };
  const timers = new Set();
  const fakes = {
    document, location,
    window: { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }, addEventListener: (t, f) => { (winL[t] ??= []).push(f); }, location },
    EventSource: class { constructor(u) { urls.push(u); stream = this; } close() {} },
    fetch: async (u) => { urls.push(u); const b = answers[u.split('?')[0]]; return { ok: b !== undefined, status: b ? 200 : 404, json: async () => structuredClone(b) }; },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setInterval: () => 0, clearInterval() {},
    setTimeout: (f, ms) => { if (ms <= 700) timers.add(f); return { unref() {} }; }, clearTimeout() {},
  };
  const saved = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k, v] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  const settle = async () => { for (let i = 0; i < 8; i++) { await new Promise((r) => setImmediate(r)); const run = [...timers]; timers.clear(); for (const f of run) f(); } };
  try {
    await import('../web/app.js');
    const { VIEWS } = await import('../web/views/nav.js');
    const send = (type, data) => stream.onmessage({ data: JSON.stringify({ v: 1, type, data }) });
    const s1 = { id: 's1', harness: 'claude', status: 'running', title: S, project: S, cwd: S, startedAt: Date.now() - 60_000, lastActivityAt: Date.now(), tokens: {}, cost: {}, children: [], activity: [{ ts: Date.now(), type: 'tool', text: S }] };
    send('hello', { apiVersion: 1, snapshot: { sessions: [s1], health: { adapters: [{ id: 'x', state: 'degraded', reason: S }], providerHealth: [], progress: 1 } } });
    send('patch', { sessions: [{ ...s1, id: 's2' }, { id: 's3', removed: true }] });
    send('stats', { windows: {}, by: { project: [{ name: S, tokens: { in: 1 } }] }, records: { biggestCall: { tokens: 1, project: S } } });
    send('limits', { providers: [] }); send('vault', { rev: 1 }); send('some-new-kind', { text: S });
    send('notify', { id: 's1', kind: 'permission', title: S, body: S });
    await settle();
    assert.match(byId('toasts').textContent, /waiting for approval/);

    // The fullest window is not always the closest limit: the top bar and the KPI name the same one.
    const now = Date.now(), H = 3_600_000;
    send('limits', { generatedAt: now, providers: [
      { id: 'a', label: 'Full', windows: [{ id: 'w', label: 'weekly', usedPct: 75, resetsAt: now + 48 * H }] },
      { id: 'b', label: 'Fast', windows: [{ id: 'h', label: '5-hour', usedPct: 60, resetsAt: now + 3 * H, projection: { pctPerHour: 40, fullAt: now + H } }] },
    ] });
    await settle();
    const kpiText = byId('kpis').childNodes.at(-1).textContent;
    assert.match(kpiText, /Closest limit 60% Fast 5-hour/);
    assert.equal(byId('top-limit-pct').textContent, '60%');
    assert.match(byId('top-limit').title, /^Closest limit: Fast · 5-hour at 60%/);
    assert.equal(byId('top-limit').className, 'top-limit lvl-ok', 'the top bar keeps its own colour scale');

    const sections = byId('views').childNodes;
    assert.deepEqual(sections.map((n) => n.id), ['live', 'today', 'sessions', 'waiting', 'projects', 'brain', 'limits', 'budget', 'runs', 'tools', 'tests', 'waste', 'trends', 'commits', 'models', 'heatmap', 'health'].map((v) => `view-${v}`));
    assert.deepEqual(byId('subtabs').childNodes.map((g) => [g.attrs['data-section'], ...g.childNodes.map((a) => `${a.attrs.href} ${a.textContent}`)]), [
      ['sessions', '#sessions All sessions', '#waiting Waiting', '#runs Workflows'],
      ['projects', '#projects Projects', '#commits Commits'],
      ['usage', '#limits Limits', '#budget Budget', '#waste Waste', '#models Models'],
      ['history', '#today Today', '#trends Trends', '#heatmap Activity'],
      ['health', '#health Adapters', '#tools Tools', '#tests Tests'],
    ]);
    for (const id of ['score', 'score-bar', 'score-tip', 'trends-part', 'stats-part', 'heatmap-part', 'records-part']) assert.ok(byId(id), id);

    for (const v of [...VIEWS, 'live']) {
      location.hash = `#${v}`;
      for (const f of winL.hashchange) f();
      send('health', { adapters: [], providerHealth: [], progress: 1 });
      await settle();
      assert.deepEqual(sections.filter((n) => !n.hidden).map((n) => n.id), [`view-${v}`], v);
      assert.equal(byId('kpis').hidden, v !== 'live', v);
      if (v !== 'live') assert.ok(byId(`view-${v}`).textContent.length > 0, `${v} is painted`);
    }
    window.kulisOpenSession('s1');
    await settle();
    assert.match(byId('drawer').textContent, /Agent 1/);
    assert.doesNotMatch(body.textContent, /secret/);
    assert.ok(!urls.some((u) => u.startsWith('/api/vault')), 'no note is requested under Curtain');
    for (const p of ['/api/models?window=30d', '/api/pricing', '/api/provider-status', '/api/archive?days=30', '/api/activity?days=28']) assert.ok(urls.includes(p), p);
  } finally { for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } }
});
