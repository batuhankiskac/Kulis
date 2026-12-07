// Regression tests for bug-hunt round 1 (web/ findings W1-W9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../web/lib/md.js';
import { storyEvents, shortTitle } from '../web/lib/story.js';
import { buildHeat, cellLines } from '../web/lib/heatmap.js';
import { fmtTokens, fmtMs, fmtUsd, clip, shortModel } from '../web/lib/format.js';
import { createBrainView } from '../web/views/brain.js';

// Minimal fake DOM. Any HTML-injection API throws so the tests catch it.
function makeDoc() {
  const bad = (n) => () => { throw new Error('forbidden DOM API: ' + n); };
  class Txt { constructor(t) { this.nodeType = 3; this.data = String(t); this.parentNode = null; } get textContent() { return this.data; } set textContent(v) { this.data = String(v); } }
  class Parent {
    constructor() { this.childNodes = []; this.parentNode = null; }
    _adopt(c) {
      if (typeof c === 'string' || typeof c === 'number') c = new Txt(c);
      if (c.nodeType === 11) { const k = [...c.childNodes]; c.childNodes = []; k.forEach((x) => this._adopt(x)); return; }
      if (c.parentNode) c.parentNode.childNodes = c.parentNode.childNodes.filter((x) => x !== c);
      c.parentNode = this; this.childNodes.push(c);
    }
    append(...c) { c.forEach((x) => x != null && this._adopt(x)); }
    appendChild(c) { this._adopt(c); return c; }
    prepend(...c) { const old = this.childNodes; this.childNodes = []; this.append(...c); old.forEach((x) => { x.parentNode = null; this._adopt(x); }); }
    insertBefore(c, ref) { this._adopt(c); const i = this.childNodes.indexOf(ref); if (i >= 0) { this.childNodes.pop(); this.childNodes.splice(i, 0, c); } return c; }
    removeChild(c) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; }
    replaceChildren(...c) { this.childNodes.forEach((x) => { x.parentNode = null; }); this.childNodes = []; this.append(...c); }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.replaceChildren(); if (v !== '' && v != null) this._adopt(String(v)); }
    querySelectorAll(sel) { const parts = sel.trim().split(/\s+/); const out = []; const walk = (n, depth) => { for (const c of n.childNodes) { if (c.nodeType !== 1) continue; if (matches(c, parts[parts.length - 1]) && (parts.length === 1 || ancestorsMatch(c, parts.slice(0, -1)))) out.push(c); walk(c); } }; walk(this); return out; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }
  const ancestorsMatch = (el, parts) => { let p = el.parentNode; let i = parts.length - 1; while (p && i >= 0) { if (p.nodeType === 1 && matches(p, parts[i])) i--; p = p.parentNode; } return i < 0; };
  const matches = (el, s) => {
    const re = /([#.][\w-]+|\[[^\]]+\]|^[\w-]+)/g; let m;
    while ((m = re.exec(s))) {
      const t = m[1];
      if (t[0] === '#') { if (el.id !== t.slice(1)) return false; }
      else if (t[0] === '.') { if (!el.classList.contains(t.slice(1))) return false; }
      else if (t[0] === '[') { const [k, v] = t.slice(1, -1).split('='); const a = el.getAttribute(k); if (a == null) return false; if (v != null && a !== v.replace(/["']/g, '')) return false; }
      else if (t.toLowerCase() !== el.localName) return false;
    }
    return true;
  };
  class El extends Parent {
    constructor(tag) {
      super(); this.nodeType = 1; this.localName = String(tag).toLowerCase(); this.tagName = this.localName.toUpperCase();
      this.attrs = {}; this.style = {}; this.dataset = {}; this.listeners = {}; this.hidden = false; this.className = ''; this.id = ''; this.value = '';
      const self = this;
      this.classList = {
        contains: (c) => self.className.split(/\s+/).includes(c),
        add: (...c) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); c.forEach((x) => s.add(x)); self.className = [...s].join(' '); },
        remove: (...c) => { self.className = self.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(' '); },
        toggle: (c, f) => { const has = self.classList.contains(c); const want = f ?? !has; self.classList[want ? 'add' : 'remove'](c); return want; },
      };
      if (this.localName === 'canvas') {
        this.width = 400; this.height = 300; this.clientWidth = 400; this.clientHeight = 300;
        this.getContext = () => doc.__ctx;
      }
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v); }
    getAttribute(k) { if (k === 'id') return this.id || (this.attrs.id ?? null); if (k === 'class') return this.className || null; return k in this.attrs ? this.attrs[k] : (this[k] != null && typeof this[k] === 'string' ? this[k] : null); }
    hasAttribute(k) { return this.getAttribute(k) != null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
    removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f); }
    dispatch(t, ev = {}) { const e = { type: t, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev }; for (const f of [...(this.listeners[t] || [])]) f(e); let p = this.parentNode; while (p && p.nodeType === 1 && ev.bubbles !== false) { for (const f of [...(p.listeners[t] || [])]) f({ ...e, currentTarget: p }); p = p.parentNode; } }
    remove() { this.parentNode?.removeChild(this); }
    closest(s) { let n = this; while (n && n.nodeType === 1) { if (matches(n, s)) return n; n = n.parentNode; } return null; }
    contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
    focus() {} blur() {} scrollIntoView() {} setPointerCapture() {} releasePointerCapture() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0 }; }
    set innerHTML(v) { bad('innerHTML')(); } get innerHTML() { return ''; }
    set outerHTML(v) { bad('outerHTML')(); } get outerHTML() { return ''; }
    insertAdjacentHTML() { bad('insertAdjacentHTML')(); }
  }
  class Frag extends Parent { constructor() { super(); this.nodeType = 11; } }
  const store = {};
  const ctx = new Proxy(store, {
    get: (t, k) => (k in t ? t[k] : k === 'measureText' ? () => ({ width: 10 }) : k === 'createLinearGradient' || k === 'createRadialGradient' ? () => ({ addColorStop() {} }) : () => undefined),
    set: (t, k, v) => { t[k] = v; ctx.__log.push([k, v]); return true; },
  });
  ctx.__log = [];
  const doc = {
    __ctx: ctx, nodeType: 9,
    createElement: (t) => new El(t), createElementNS: (_, t) => new El(t),
    createTextNode: (t) => new Txt(t), createDocumentFragment: () => new Frag(),
    write: bad('document.write'), writeln: bad('document.write'),
    getElementById: () => null, addEventListener() {}, removeEventListener() {},
  };
  return doc;
}
const walkEls = (n, out = []) => { for (const c of n.childNodes || []) { if (c.nodeType === 1) { out.push(c); walkEls(c, out); } } return out; };
const byTag = (n, t) => walkEls(n).filter((e) => e.localName === t);
const attr = (e, k) => e.getAttribute(k);
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const edge = (a, b) => Object.assign([a, b], { from: a, to: b, source: a, target: b });
const FOLDERS = ['Projects', 'Çalışma', '🔥 Hot'];

function makeIndex({ extra = 0, truncated = false, rev = 1 } = {}) {
  const paths = ['Home.md', 'Projects/Alpha note.md', 'Projects/Zulu note.md', 'Çalışma/Deep note.md', '🔥 Hot/Spark.md'];
  for (let i = 0; i < extra; i++) paths.push(`Bulk/file${i}.md`);
  const groups = [];
  const nodes = paths.map((p) => {
    const t = p === 'Home.md' ? 'Backlink Source Title' : p.split('/').pop().replace(/\.md$/, '');
    const top = p.includes('/') ? p.split('/')[0] : '';
    if (!groups.includes(top)) groups.push(top);
    return { id: p, t, g: groups.indexOf(top), d: 1 };
  });
  const edges = [[0, 3], [1, 3]];
  // Server tree shape: {name, path, dirs, notes, images}.
  const root = { name: 'demo-vault', path: '', dirs: [], notes: [], images: [] };
  const dirs = new Map();
  for (const p of paths) {
    const parts = p.split('/');
    if (parts.length === 1) { root.notes.push(p); continue; }
    if (!dirs.has(parts[0])) { const d = { name: parts[0], path: parts[0], dirs: [], notes: [], images: [] }; dirs.set(parts[0], d); root.dirs.push(d); }
    dirs.get(parts[0]).notes.push(p);
  }
  return { rev, truncated, hidden: 0, nodes, groups, edges, tree: root };
}
function makeNote(rel) {
  const title = rel.split('/').pop().replace(/\.md$/, '');
  const body = `# ${title} heading\n\nUNIQUE-BODY-MARKER paragraph with [[Home]].\n\n<script>alert(1)</script>\n`;
  return { path: rel, rel, title, body, text: body, content: body, markdown: body, frontmatter: {}, tags: [], links: [], backlinks: ['Home.md'] };
}

function setup({ vault = { connected: true, name: 'demo-vault', root: 'demo-vault', hidePrivate: false }, index = makeIndex(), storage = null, note = makeNote, api = null, onSession } = {}) {
  const saved = {};
  for (const k of ['document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia', 'ResizeObserver', 'devicePixelRatio']) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  const doc = makeDoc();
  const set = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  set('document', doc);
  set('requestAnimationFrame', () => 1);
  set('cancelAnimationFrame', () => {});
  set('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  set('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  set('devicePixelRatio', 1);
  set('window', { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, matchMedia: globalThis.matchMedia, innerWidth: 1280, innerHeight: 800 });
  const calls = [];
  const state = { index, vault };
  const fetchJson = async (url) => {
    calls.push(url);
    if (url === '/api/vault') return state.vault;
    if (url === '/api/vault/index') return state.index;
    if (url.startsWith('/api/vault/note?path=')) return note(decodeURIComponent(url.slice('/api/vault/note?path='.length)));
    if (api) { const r = await api(url); if (r !== undefined) return r; }
    throw new Error('unexpected url ' + url);
  };
  const navs = [];
  const root = doc.createElement('section'); root.setAttribute('id', 'view-brain'); root.className = 'view'; root.hidden = true;
  const view = createBrainView(root, { fetchJson, navigate: (h) => navs.push(h), storage, onSession });
  const restore = () => { for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } };
  return { root, view, calls, navs, state, restore, doc };
}

test('W1 index fetch fails once; re-entering the view retries', async () => {
  let fail = true; let idxCalls = 0;
  const s = setup();
  const orig = s.state.index;
  Object.defineProperty(s.state, 'index', { get() { idxCalls++; if (fail) throw new Error('500'); return orig; } });
  try {
    await s.view.show(); await flush();
    assert.match(s.root.textContent, /index could not be loaded/);
    fail = false; s.view.hide(); await s.view.show(); await flush();
    assert.ok(!/index could not be loaded/.test(s.root.textContent));
  } finally { s.restore(); }
});

test('W2 note click during a vault-event reload discards the new index', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const s = setup();
  const idx1 = makeIndex({ rev: 1 });
  s.state.index = idx1;
  try {
    await s.view.show(); await flush();
    assert.ok(!s.root.textContent.includes('NewNote'));
    // vault event: index now has a new note, but the index fetch is slow
    const idx2 = makeIndex({ rev: 2 }); idx2.nodes.push({ id: 'Home2/NewNote.md', t: 'NewNote', g: 0, d: 1 }); idx2.tree.notes.push('Home2/NewNote.md');
    const origGet = Object.getOwnPropertyDescriptor(s.state, 'index');
    Object.defineProperty(s.state, 'index', { get() { return gate.then(() => idx2); }, configurable: true });
    s.view.onVaultEvent({ rev: 2 });
    await flush(3);
    await s.view.show('Projects/Alpha note.md'); // user clicks a note meanwhile (showNote bumps the shared token)
    release(); await flush();
    assert.ok(s.root.textContent.includes('NewNote'));
  } finally { s.restore(); }
});

test('W3 inline triple-backtick span at line start must not open a fence', () => {
  const t = parse('```inline``` then text\n\nNext paragraph\n\n# Heading');
  assert.ok(t.some((b) => b.type === 'heading'));
  assert.equal(parse('```js\ncode\n```')[0].type, 'code');
});
test('W4 parse of 1 MiB of [ is bounded', () => {
  const t0 = Date.now(); parse('['.repeat(1024 * 1024)); const ms = Date.now() - t0;
  assert.ok(ms < 1500, 'took ' + ms + ' ms');
  const u = parse('[[[[ ' + 'x'.repeat(10) + ' ]](a)');
  assert.ok(u.length > 0);
});
test('W4 links still parse after the bracket cache', () => {
  const p = parse('[a](http://x) and [b [c]](http://y) and [d')[0];
  assert.equal(p.inline.filter((n) => n.t === 'link').length, 2);
});
test('W5 one-space-indented bullet is a sibling, two-space is a child', () => {
  assert.equal(parse('- a\n - b')[0].items.length, 2);
  const n = parse('- a\n  - b')[0];
  assert.equal(n.items.length, 1);
  assert.equal(n.items[0].children[0].type, 'list');
});
test('W6 subagent first seen as waiting does not later emit a finish', () => {
  const parent = { id: 'p', status: 'running', harness: 'claude', activity: [] };
  const child = { id: 'c', parentId: 'p', status: 'waiting', harness: 'claude', startedAt: 1, lastActivityAt: 5, activity: [] };
  const a = storyEvents(undefined, child, { now: 1e9, parentOf: () => parent });
  const b = storyEvents(a.next, { ...child, title: 'renamed' }, { now: 1e9 + 1000, parentOf: () => parent });
  assert.deepEqual(b.events.map((e) => e.kind), []);
});
test('W7 fmtTokens / fmtMs rollover', () => {
  assert.equal(fmtTokens(999_999), '1M');
  assert.equal(fmtTokens(999_999_999), '1B');
  assert.equal(fmtTokens(999_500), '1M');
  assert.equal(fmtTokens(999_400), '999k');
  assert.equal(fmtMs(9999.9), '10 s');
  assert.equal(fmtMs(999.6), '1.0 s');
  assert.equal(fmtMs(1500), '1.5 s');
});
test('W8 clip / shortModel / shortTitle never leave a lone surrogate', () => {
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  assert.ok(!lone.test(clip('a😀b😀', 3)));
  assert.ok(!lone.test(clip('😀'.repeat(10), 5)));
  assert.equal(clip('abcdef', 0), '');
  assert.ok(!lone.test(shortModel('a'.repeat(18) + '😀😀😀')));
  assert.ok(!lone.test(shortTitle('a'.repeat(30) + '😀😀😀', 32)));
});
test('W9 usd-only heatmap cell is not "No activity"', () => {
  const g = buildHeat({ days: 1, from: '2026-12-07', projects: ['p'], models: ['m'], rows: [[0, 3, 0, 0, 0, 2.5, 0]] }, { metric: 'usd' });
  const l = cellLines(g, 0, 3, { fmtTokens, fmtUsd });
  assert.ok(!l.includes('No activity'), JSON.stringify(l));
});
