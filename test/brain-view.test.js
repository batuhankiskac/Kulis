// Brain view: empty state, tree/note/graph panes, lazy rendering, truncation notice, live refetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('AC11 no vault: instructions name --vault and a vault.json example, nothing else is fetched', async () => {
  const s = setup({ vault: { connected: false, reason: 'no vault configured' } });
  try {
    await s.view.show(); await flush();
    assert.equal(s.root.hidden, false);
    assert.match(s.root.textContent, /--vault/);
    assert.match(s.root.textContent, /vault\.json/);
    assert.match(s.root.textContent, /"path"/);
    assert.deepEqual(s.calls, ['/api/vault']);
  } finally { s.restore(); }
});

test('AC11 connected: fetches the index and shows a collapsible tree of top-level folders', async () => {
  const s = setup();
  try {
    await s.view.show(); await flush();
    assert.ok(s.calls.includes('/api/vault'));
    assert.ok(s.calls.includes('/api/vault/index'));
    for (const f of FOLDERS) assert.ok(s.root.textContent.includes(f), f);
    assert.ok(byTag(s.root, 'canvas').length >= 1, 'graph pane has a canvas');
    assert.ok(byTag(s.root, 'input').length >= 1, 'filter input');
    assert.doesNotMatch(s.root.textContent, /--vault/);
  } finally { s.restore(); }
});

test('AC11 show(rel) opens that note, including non-ASCII and emoji paths', async () => {
  for (const rel of ['Projects/Alpha note.md', 'Çalışma/Deep note.md', '🔥 Hot/Spark.md']) {
    const s = setup();
    try {
      await s.view.show(rel); await flush();
      assert.ok(s.calls.includes('/api/vault/note?path=' + encodeURIComponent(rel)), rel + ' -> ' + s.calls.join(','));
      assert.match(s.root.textContent, /UNIQUE-BODY-MARKER/);
      assert.ok(byTag(s.root, 'h1').some((h) => /heading/.test(h.textContent)), 'markdown rendered as DOM');
    } finally { s.restore(); }
  }
});

test('AC11 note pane lists backlinks and keeps note HTML inert', async () => {
  const s = setup();
  try {
    await s.view.show('Çalışma/Deep note.md'); await flush();
    assert.match(s.root.textContent, /Backlink Source Title/);
    assert.equal(byTag(s.root, 'script').length, 0);
    assert.match(s.root.textContent, /<script>alert\(1\)<\/script>/);
  } finally { s.restore(); }
});

test('AC11 large folders render lazily', async () => {
  const s = setup({ index: makeIndex({ extra: 3000 }) });
  try {
    await s.view.show(); await flush();
    const total = walkEls(s.root).length;
    assert.ok(total < 3000, `rendered ${total} elements for 3000 notes`);
  } finally { s.restore(); }
});

test('AC11 filter narrows the tree', async () => {
  const s = setup();
  try {
    await s.view.show(); await flush();
    const input = byTag(s.root, 'input').find((i) => !attr(i, 'type') || /text|search/.test(attr(i, 'type')));
    assert.ok(input, 'filter input exists');
    input.value = 'alpha';
    input.dispatch('input', { target: input });
    await new Promise((r) => setTimeout(r, 450)); await flush();
    assert.match(s.root.textContent, /Alpha note/);
    assert.doesNotMatch(s.root.textContent, /Zulu note/);
  } finally { s.restore(); }
});

test('AC11 truncated index shows a notice; a complete one does not', async () => {
  const a = setup({ index: makeIndex({ truncated: true }) });
  try { await a.view.show(); await flush(); assert.match(a.root.textContent, /truncat|partial|capped|not all|limit/i); } finally { a.restore(); }
  const b = setup({ index: makeIndex({ truncated: false }) });
  try { await b.view.show(); await flush(); assert.doesNotMatch(b.root.textContent, /truncat/i); } finally { b.restore(); }
});

test('AC8 onVaultEvent refetches the index and the open note, and ignores a seen rev', async () => {
  const s = setup();
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    const n = (re) => s.calls.filter((u) => re.test(u)).length;
    const idx0 = n(/^\/api\/vault\/index$/); const note0 = n(/^\/api\/vault\/note\?/);
    s.state.index = makeIndex({ rev: 5 });
    await s.view.onVaultEvent({ rev: 5 }); await flush();
    assert.equal(n(/^\/api\/vault\/index$/), idx0 + 1, 'index refetched');
    assert.equal(n(/^\/api\/vault\/note\?/), note0 + 1, 'open note re-rendered from a fresh fetch');
    await s.view.onVaultEvent({ rev: 5 }); await flush();
    assert.equal(n(/^\/api\/vault\/index$/), idx0 + 1, 'same rev ignored');
    assert.equal(n(/^\/api\/vault\/note\?/), note0 + 1);
    await s.view.onVaultEvent({ rev: 6 }); await flush();
    assert.equal(n(/^\/api\/vault\/index$/), idx0 + 2, 'new rev refetched');
  } finally { s.restore(); }
});

test('AC11 hide() hides the section; show() reveals it; no HTML-injection API is touched', async () => {
  const s = setup();
  try {
    await s.view.show(); await flush();
    assert.equal(s.root.hidden, false);
    s.view.hide();
    assert.equal(s.root.hidden, true);
    await s.view.show('Home.md'); await flush(); // fake DOM throws if innerHTML etc. were used
    assert.equal(s.root.hidden, false);
  } finally { s.restore(); }
});

// Review fix: the client resolver mirrors the server (case-insensitive basename, frontmatter aliases, partial paths).
const homeLinkOf = (s) => walkEls(s.root).find((e) => e.localName === 'a' && /Home/i.test(e.textContent) && (e.className || '').includes('wikilink'))
  ?? walkEls(s.root).find((e) => (e.className || '').includes('wikilink'));
function indexWith(nodes) {
  const idx = makeIndex();
  idx.nodes = [...idx.nodes.filter((n) => n.id !== 'Home.md'), ...nodes];
  return idx;
}
test('review: wikilink basename match is case-insensitive like the server', async () => {
  const s = setup({ index: indexWith([{ id: 'projects/home.md', t: 'home', g: 0, d: 1 }]) });
  try {
    await s.view.show('Çalışma/Deep note.md'); await flush();
    const a = homeLinkOf(s);
    assert.ok(a, 'wikilink rendered');
    assert.doesNotMatch(a.className, /missing/);
    assert.equal(attr(a, 'href'), '#brain/' + encodeURIComponent('projects/home.md'));
  } finally { s.restore(); }
});
test('review: wikilink resolves through a frontmatter alias from the index', async () => {
  const s = setup({ index: indexWith([{ id: 'Projects/Other.md', t: 'Other', g: 0, d: 1, a: ['Home'] }]) });
  try {
    await s.view.show('Çalışma/Deep note.md'); await flush();
    const a = homeLinkOf(s);
    assert.ok(a, 'wikilink rendered');
    assert.doesNotMatch(a.className, /missing/);
    assert.equal(attr(a, 'href'), '#brain/' + encodeURIComponent('Projects/Other.md'));
  } finally { s.restore(); }
});

test('review-4: a vault event during an in-flight index load is coalesced into one more load, never parallel', async () => {
  const s = setup();
  try {
    await s.view.show(); await flush();
    const n = () => s.calls.filter((u) => u === '/api/vault/index').length;
    const idx0 = n();
    let release;
    s.state.index = new Promise((r) => { release = r; });
    s.view.onVaultEvent({ rev: 5 }); await flush();
    assert.equal(n(), idx0 + 1, 'first reload started');
    s.state.index = makeIndex({ rev: 6 });
    s.view.onVaultEvent({ rev: 6 }); s.view.onVaultEvent({ rev: 7 }); await flush();
    assert.equal(n(), idx0 + 1, 'no parallel load while one is in flight');
    release(makeIndex({ rev: 5 }));
    await flush(); await flush();
    assert.equal(n(), idx0 + 2, 'exactly one coalesced follow-up load');
  } finally { s.restore(); }
});

// ---- graph controls ----
const memStore = (init = {}) => { const m = { ...init }; return { m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); } }; };
const byClass = (n, c) => walkEls(n).filter((e) => e.classList.contains(c));

test('a note that starts with its own title as a heading shows the title once', async () => {
  const note = (rel) => ({ ...makeNote(rel), title: 'Same Title', body: '# Same Title\n\nBODY-TEXT\n\n# Another heading\n' });
  const s = setup({ note });
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    assert.match(s.root.textContent, /BODY-TEXT/);
    assert.deepEqual(byTag(s.root, 'h1').map((h) => h.textContent), ['Another heading']);
    assert.equal(byTag(s.root, 'h2').filter((h) => h.textContent === 'Same Title').length, 1);
  } finally { s.restore(); }
});

test('legend lists every folder with its count; a click hides the folder and the choice is remembered', async () => {
  const store = memStore();
  const s = setup({ storage: store });
  try {
    await s.view.show(); await flush();
    const rows = byClass(s.root, 'brain-leg');
    assert.equal(rows.length, 4);
    const proj = rows.find((r) => /Projects/.test(r.textContent));
    assert.match(proj.textContent, /2$/);
    assert.equal(attr(proj, 'aria-pressed'), 'true');
    proj.dispatch('click');
    const after = byClass(s.root, 'brain-leg').find((r) => /Projects/.test(r.textContent));
    assert.equal(attr(after, 'aria-pressed'), 'false');
    assert.deepEqual(JSON.parse(store.m['kulis.brain.graph']).off, ['Projects']);
  } finally { s.restore(); }
  const s2 = setup({ storage: store });
  try {
    await s2.view.show(); await flush();
    const row = byClass(s2.root, 'brain-leg').find((r) => /Projects/.test(r.textContent));
    assert.equal(attr(row, 'aria-pressed'), 'false', 'restored from storage');
  } finally { s2.restore(); }
});

test('stored preferences that are garbage, or a storage that throws, do not break the view', async () => {
  for (const storage of [memStore({ 'kulis.brain.graph': '{not json' }), memStore({ 'kulis.brain.graph': '{"off":"x","rep":"big","split":99}' }), { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } }]) {
    const s = setup({ storage });
    try {
      await s.view.show(); await flush();
      assert.equal(byClass(s.root, 'brain-leg').length, 4);
      assert.doesNotThrow(() => byClass(s.root, 'brain-leg')[0].dispatch('click'));
    } finally { s.restore(); }
  }
});

test('forces panel, timeline and expand open and close without touching the note pane', async () => {
  const idx = makeIndex();
  idx.nodes.forEach((n, i) => { n.m = 1000 + i * 1000; n.c = 1000 + i * 1000; });
  const s = setup({ index: idx, storage: memStore() });
  try {
    await s.view.show(); await flush();
    const button = (t) => byTag(s.root, 'button').find((b) => b.textContent === t);
    button('Forces').dispatch('click');
    const ranges = byClass(s.root, 'brain-range');
    assert.ok(ranges.length >= 5, 'four sliders plus the timeline');
    const knob = byClass(s.root, 'brain-knob')[0];
    const inp = byTag(knob, 'input')[0];
    inp.value = '44'; inp.dispatch('input');
    assert.match(knob.textContent, /44/);
    inp.value = 'nonsense'; assert.doesNotThrow(() => inp.dispatch('input'));
    button('Timeline').dispatch('click');
    const time = byClass(s.root, 'brain-time')[0];
    assert.equal(time.hidden, false);
    const tin = byTag(time, 'input')[0];
    tin.value = '500'; tin.dispatch('input');
    assert.match(time.textContent, /1970-01-01 · 3 notes/);
    tin.value = '1000'; tin.dispatch('input');
    assert.match(time.textContent, /all 5 notes/);
    button('Timeline').dispatch('click');
    assert.equal(time.hidden, true);
    button('Expand').dispatch('click');
    assert.ok(byClass(s.root, 'wide').length === 1 && button('Collapse'));
    button('Collapse').dispatch('click');
    assert.equal(byClass(s.root, 'wide').length, 0);
  } finally { s.restore(); }
});

test('the page routes vault frames from the unnamed SSE stream (the server never sends named events)', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /['"`]event: /, 'frames carry their type in the JSON body');
  assert.match(app, /case 'vault':\s*views\.brain\.onVaultEvent\(d\)/);
  assert.doesNotMatch(app, /addEventListener\('vault'/);
});

// ---- content search and "edited by agents"
const typeQuery = async (s, q) => {
  const input = byTag(s.root, 'input').find((i) => attr(i, 'type') === 'search');
  input.value = q;
  input.dispatch('input', { target: input });
  await new Promise((r) => setTimeout(r, 400)); await flush();
};

test('content search lists text matches with escaped, highlighted snippets; clearing restores the tree', async () => {
  const searches = [];
  const api = (url) => {
    if (url.startsWith('/api/vault/search?')) {
      searches.push(url);
      const snippet = 'before <script>alert(1)</script> NEEDLE after';
      return { q: 'needle', total: 2, truncated: false, partial: 0, results: [
        { id: 'Çalışma/Deep note.md', t: 'Deep note', snippet, ranges: [[33, 39], [-5, 2], [999, 1000]], n: 1 },
        { id: 'Projects/Zulu note.md', t: 'Zulu note', snippet: 'zulu NEEDLE', ranges: [[5, 11]], n: 1 },
      ] };
    }
    return undefined;
  };
  const s = setup({ api });
  try {
    await s.view.show(); await flush();
    await typeQuery(s, 'needle');
    assert.equal(searches.length, 1, 'one debounced request');
    assert.match(searches[0], /q=needle&limit=50$/);
    const hits = byClass(s.root, 'brain-hit');
    assert.equal(hits.length, 2);
    assert.equal(attr(hits[0], 'href'), '#brain/' + encodeURIComponent('Çalışma/Deep note.md'));
    assert.equal(byTag(s.root, 'script').length, 0, 'snippet markup stays text');
    assert.match(s.root.textContent, /<script>alert\(1\)<\/script>/);
    const marks = byTag(hits[0], 'mark');
    assert.deepEqual(marks.map((m) => m.textContent), ['be', 'NEEDLE'], 'bad ranges are clamped or dropped');
    assert.match(s.root.textContent, /In note text: 2/);
    hits[1].dispatch('click');
    assert.equal(s.navs.at(-1), '#brain/' + encodeURIComponent('Projects/Zulu note.md'));
    await typeQuery(s, '');
    assert.equal(byClass(s.root, 'brain-hit').length, 0);
    assert.doesNotMatch(s.root.textContent, /In note text/);
    for (const f of FOLDERS) assert.ok(s.root.textContent.includes(f), 'tree is back: ' + f);
    await typeQuery(s, 'n');
    assert.equal(searches.length, 1, 'one-character queries do not hit the server');
  } finally { s.restore(); }
});

test('a stale content-search answer is dropped when the query changed meanwhile', async () => {
  let release;
  const api = (url) => {
    if (url.includes('q=first')) return new Promise((r) => { release = () => r({ q: 'first', total: 1, results: [{ id: 'Home.md', t: 'x', snippet: 'STALE-SNIPPET', ranges: [] }] }); });
    if (url.includes('q=second')) return { q: 'second', total: 0, results: [] };
    return undefined;
  };
  const s = setup({ api });
  try {
    await s.view.show(); await flush();
    await typeQuery(s, 'first');
    await typeQuery(s, 'second');
    release(); await flush();
    assert.doesNotMatch(s.root.textContent, /STALE-SNIPPET/);
  } finally { s.restore(); }
});

test('an open note lists the sessions that edited it; a click opens that session', async () => {
  const opened = [];
  const api = (url) => {
    if (url.startsWith('/api/vault/sessions?path=')) {
      return { path: 'Projects/Alpha note.md', sessions: [
        { id: 'sess-1', harness: 'claude', title: 'Refactor <b>notes</b>', ts: Date.now() - 120000, n: 2 },
        { id: 'sess-2', harness: 'codex', title: null, project: 'kulis', ts: Date.now() - 3600000, n: 1 },
      ] };
    }
    return undefined;
  };
  const s = setup({ api, onSession: (id) => opened.push(id) });
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    assert.ok(s.calls.includes('/api/vault/sessions?path=' + encodeURIComponent('Projects/Alpha note.md')));
    assert.match(s.root.textContent, /Edited by agents \(2\)/);
    assert.match(s.root.textContent, /Refactor <b>notes<\/b>/);
    assert.equal(byTag(s.root, 'b').filter((b) => b.textContent === 'notes').length, 0, 'titles are text');
    const rows = byClass(s.root, 'brain-writer');
    assert.equal(rows.length, 2);
    assert.match(rows[1].textContent, /kulis/);
    rows[0].dispatch('click');
    assert.deepEqual(opened, ['sess-1']);
  } finally { s.restore(); }
});

test('without a sessions answer the note still renders and shows no writers section', async () => {
  const s = setup();
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    assert.match(s.root.textContent, /UNIQUE-BODY-MARKER/);
    assert.doesNotMatch(s.root.textContent, /Edited by agents/);
  } finally { s.restore(); }
});

test('the page wires the Brain view to the session drawer', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /brain: createBrainView\(.*onSession: select/);
});

test('R9-01 after a server restart (SSE hello -> resync) vault events with a restarted rev are not dropped', async () => {
  const s = setup();
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    const n = (re) => s.calls.filter((u) => re.test(u)).length;
    s.state.index = makeIndex({ rev: 40 });
    await s.view.onVaultEvent({ rev: 40 }); await flush();
    // the server restarts: its rev counter starts again at 0
    s.state.index = makeIndex({ rev: 0 });
    s.view.resync(); await flush();
    const idx0 = n(/^\/api\/vault\/index$/);
    s.state.index = makeIndex({ rev: 2 });
    await s.view.onVaultEvent({ rev: 2 }); await flush();
    assert.equal(n(/^\/api\/vault\/index$/), idx0 + 1, 'event after the restart is applied');
  } finally { s.restore(); }
});

test('R14-04 resync with no index (vault unconfigured or server down at load) loads again while visible', async () => {
  const s = setup({ vault: { connected: false, reason: 'none' } });
  try {
    await s.view.show(); await flush();
    assert.ok(!s.calls.includes('/api/vault/index'));
    s.state.vault = { connected: true, name: 'v', root: 'v', hidePrivate: false };
    s.view.resync(); await flush();
    assert.ok(s.calls.includes('/api/vault/index'), 'the restarted server is asked for its index');
  } finally { s.restore(); }
});

test('R14-05 a live refresh keeps the note scroll position; a failed refetch keeps the note shown', async () => {
  let fail = false;
  const s = setup({ api: async () => undefined, note: (rel) => { if (fail) throw new Error('503'); return makeNote(rel); } });
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    const main = walkEls(s.root).find((e) => /brain-note/.test(e.className));
    main.scrollTop = 500;
    await s.view.onVaultEvent({ rev: 9 }); await flush();
    assert.equal(main.scrollTop, 500, 'scroll kept on a live refresh');
    fail = true;
    await s.view.onVaultEvent({ rev: 10 }); await flush();
    assert.match(s.root.textContent, /UNIQUE-BODY-MARKER/, 'note body kept after a blip');
    assert.doesNotMatch(s.root.textContent, /not available/);
    fail = false;
    await s.view.show('Projects/Zulu note.md'); await flush();
    assert.equal(main.scrollTop, 0, 'navigation still starts at the top');
  } finally { s.restore(); }
});

test('R14-06 a hidden folder is un-hidden when the legend disappears (single group left)', async () => {
  const store = {};
  const storage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
  const s = setup({ storage });
  try {
    await s.view.show(); await flush();
    const legBtns = () => walkEls(s.root).filter((e) => /brain-leg\b/.test(e.className));
    legBtns()[1].dispatch('click');
    assert.deepEqual(JSON.parse(store['kulis.brain.graph']).off, ['Projects']);
    const ix = makeIndex();
    const keep = ix.nodes.filter((n) => n.g === 1);
    ix.nodes = keep.map((n) => ({ ...n, g: 0 })); ix.groups = ['Projects']; ix.edges = [];
    ix.tree = { name: 'demo-vault', path: '', dirs: [{ name: 'Projects', path: 'Projects', dirs: [], notes: keep.map((n) => n.id), images: [] }], notes: [], images: [] };
    s.state.index = ix;
    await s.view.onVaultEvent({ rev: 3 }); await flush();
    assert.equal(legBtns().length, 0);
    assert.deepEqual(JSON.parse(store['kulis.brain.graph']).off, [], 'nothing left hidden with no control to undo it');
  } finally { s.restore(); }
});

test('R15-05 a live refresh after the open note was deleted says it is not available', async () => {
  let gone = false;
  const s = setup({ api: async () => undefined, note: (rel) => { if (gone) throw new Error('404'); return makeNote(rel); } });
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    gone = true;
    const ix = makeIndex(); ix.nodes = ix.nodes.filter((n) => n.id !== 'Projects/Alpha note.md'); s.state.index = ix;
    await s.view.onVaultEvent({ rev: 9 }); await flush();
    assert.doesNotMatch(s.root.textContent, /UNIQUE-BODY-MARKER/, 'deleted note body still displayed');
  } finally { s.restore(); }
});

test('R62-04: a live vault refresh keeps a folder the user collapsed collapsed', async () => {
  const s = setup();
  try {
    await s.view.show('Projects/Alpha note.md'); await flush();
    const head = () => walkEls(s.root).filter((e) => e.className.includes('brain-fhead')).find((e) => e.textContent.includes('Projects'));
    assert.equal(head().getAttribute('aria-expanded'), 'true');
    head().listeners.click[0]({});
    assert.equal(head().getAttribute('aria-expanded'), 'false');
    await s.view.onVaultEvent({ rev: 99 }); await flush();
    assert.equal(head().getAttribute('aria-expanded'), 'false');
  } finally { s.restore(); }
});
