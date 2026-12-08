// AC13: the Health view renders health.setup.rows as a "Setup" section from DOM nodes; /api/setup, api.health and demo mode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- lenient fake DOM ------------------------------------------------------------------------------------
class Node_ {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = {}; this.style = { setProperty() {} }; this._text = ''; this.className = ''; this.dataset = {}; this.title = '';
    this.classList = {
      add: (...c) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); c.forEach((x) => s.add(x)); this.className = [...s].join(' '); },
      remove: (...c) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); c.forEach((x) => s.delete(x)); this.className = [...s].join(' '); },
      toggle: (c, on) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); (on ?? !s.has(c)) ? s.add(c) : s.delete(c); this.className = [...s].join(' '); },
      contains: (c) => this.className.split(/\s+/).includes(c),
    };
  }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  appendChild(c) { this.append(c); return c; }
  replaceChildren(...c) { this.children = []; this._text = ''; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener() {}
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  get firstChild() { return this.children[0] ?? null; }
  get childElementCount() { return this.children.length; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
}
const mk = (tag) => new Proxy(new Node_(tag), {
  get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? () => mk('x') : undefined),
  set: (t, k, v) => ((t[k] = v), true),
});

globalThis.document = { hidden: false, createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => Object.assign(new Node_('#text'), { _text: String(t) }), addEventListener() {} };
const { createHealthView } = await import('../web/views/health.js');

const baseHealth = { adapters: [], uptimeMs: 1000, progress: null };
function render(setup) {
  const root = new Node_('section');
  const view = createHealthView(root);
  const health = setup === undefined ? { ...baseHealth } : { ...baseHealth, setup };
  view.update({ health, pricing: null, providers: null, status: null });
  const all = root.all();
  const strings = [root.textContent, ...all.flatMap((n) => [n.title, n.className, ...Object.values(n.attrs ?? {})])].filter((s) => typeof s === 'string');
  return { root, all, text: root.textContent, blob: strings.join('\n') };
}

const ROWS = [
  { id: 'skills', label: 'Fixture Label Skills', state: 'ok', detail: 'fixture-detail-1', hint: '' },
  { id: 'agy', label: 'Fixture Label Agy', state: 'optional-missing', detail: 'fixture-detail-2', hint: 'Run install.sh in a terminal' },
  { id: 'team', label: 'Fixture Label Team', state: 'missing', detail: 'fixture-detail-3', hint: 'Run doctor.sh in a terminal' },
];

test('AC13 health view: rows render as a Setup section with a lamp class per state', () => {
  const off = render(undefined);
  const on = render({ rows: ROWS });
  for (const r of ROWS) assert.ok(on.blob.includes(r.label), r.label);
  const count = (s) => (s.match(/Setup/g) ?? []).length;
  assert.ok(count(on.text) > count(off.text), 'a Setup heading is added');
  const lamps = on.all.filter((n) => /\blamp\b|lamp-/.test(n.className));
  assert.ok(lamps.length >= ROWS.length, 'one lamp per row');
  assert.ok(new Set(lamps.map((n) => n.className)).size >= 3, 'ok, missing and optional-missing look different');
  for (const state of ['ok', 'missing', 'optional-missing']) assert.ok(lamps.some((n) => n.className.includes(state)), `lamp for ${state}`);
});

test('AC13 health view: nothing extra when setup is absent or has no rows', () => {
  const off = render(undefined);
  for (const setup of [null, {}, { rows: [] }, { rows: 'x' }]) {
    const r = render(setup);
    assert.equal(r.all.length, off.all.length, JSON.stringify(setup));
    assert.equal(r.text, off.text, JSON.stringify(setup));
  }
  for (const r of ROWS) assert.ok(!off.blob.includes(r.label));
});

test('AC13 health view: row text is plain text, never markup', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const r = render({ rows: [{ id: 'skills', label: evil, state: 'ok', detail: evil, hint: evil }] });
  assert.ok(r.text.includes(evil), 'shown literally');
  assert.ok(!r.all.some((n) => n.tag === 'img'), 'no img element created');
});

// ---- integration -----------------------------------------------------------------------------------------
const { startApp } = await import('../src/app.js');
const { demoSetup } = await import('../src/core/setup-status.js');

const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  }).on('error', reject);
});

test('AC13 demo mode: /api/setup and api.health serve demoSetup()', { timeout: 60_000 }, async () => {
  const home = join(tmpdir(), `kulis-hsetup-demo-${process.pid}`);
  const app = await startApp({ home, port: 0, demo: true, notify: false });
  try {
    const r = await getJson(app.port, '/api/setup');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /application\/json/);
    assert.match(r.headers['cache-control'], /no-store/);
    assert.deepEqual(JSON.parse(r.body), demoSetup());
    const h = await getJson(app.port, '/api/health');
    assert.deepEqual(JSON.parse(h.body).setup, demoSetup());
  } finally { await app.close(); }
});

test('AC13 real mode over an empty fake home: /api/setup returns the seven rows and health includes setup', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'kulis-hsetup-'));
  const saved = process.env.KULIS_NET;
  process.env.KULIS_NET = '0';
  let app;
  try {
    app = await startApp({ home, port: 0, notify: false });
    const r = await getJson(app.port, '/api/setup');
    assert.equal(r.status, 200);
    assert.match(r.headers['cache-control'], /no-store/);
    const body = JSON.parse(r.body);
    assert.deepEqual(body.rows.map((x) => x.id).sort(), ['agy', 'ffmpeg', 'node', 'omp', 'skills', 'team', 'vault']);
    assert.equal(body.rows.find((x) => x.id === 'skills').state, 'missing');
    assert.equal(body.rows.find((x) => x.id === 'team').state, 'missing');
    assert.notEqual(body.rows.find((x) => x.id === 'vault').state, 'ok', 'no vault configured');
    const h = JSON.parse((await getJson(app.port, '/api/health')).body);
    assert.ok(Array.isArray(h.setup?.rows), 'health.setup.rows');
    assert.equal((await getJson(app.port, '/api/setup')).status, 200);
  } finally {
    await app?.close();
    if (saved === undefined) delete process.env.KULIS_NET; else process.env.KULIS_NET = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test('R34-01 uptime advances between health frames (uptimeMs is as of when the frame arrived)', () => {
  const root = new Node_('section');
  const view = createHealthView(root);
  view.update({ health: { adapters: [], uptimeMs: 2000, progress: 1, receivedAt: Date.now() - 3 * 3600_000 }, pricing: null, providers: null, status: null });
  assert.match(root.textContent, /up for 3h/);
});

test('R66-03: indexing progress never reads 100% while still indexing', () => {
  const root = new Node_('section');
  createHealthView(root).update({ health: { ...baseHealth, progress: 0.996 }, pricing: null, providers: null, status: null });
  assert.match(root.textContent, /Indexing history… 99%/);
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.ok(!/indexing \$\{Math\.round\(/.test(app), 'the live badge floors too');
});
