// Pins/local notes store + sessions view and drawer pin UI (fake DOM + in-memory storage).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../web/lib/api.js';
import { createCurtain } from '../web/lib/curtain.js';

const NOW = 1_800_000_000_000;
const { createPinStore, PINS_KEY, MAX_PINS, MAX_NOTE } = await import('../web/lib/pins.js');

function memStorage(initial = null, { throwWrite = false } = {}) {
  const map = new Map();
  if (initial !== null) map.set(PINS_KEY, String(initial));
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { if (throwWrite) throw new Error('QuotaExceededError'); map.set(k, String(v)); },
  };
}

test('pin store: toggle, note, list order, remove and persistence round-trip', () => {
  let t = NOW;
  const storage = memStorage();
  const store = createPinStore(storage, { now: () => t });
  assert.equal(store.isPinned('s1'), false);
  assert.equal(store.get('s1'), null);
  assert.equal(store.toggle('s1'), true);
  assert.equal(store.isPinned('s1'), true);
  t += 1000;
  assert.equal(store.toggle('s2'), true);
  assert.equal(store.setNote('s1', 'look at this later'), true);
  assert.equal(store.isPinned('s1'), true);
  assert.equal(store.get('s1').note, 'look at this later');
  assert.deepEqual(store.list().map((x) => x.id), ['s1', 's2'], 'newest pinned/updated first');
  const raw = JSON.parse(storage.getItem(PINS_KEY));
  assert.equal(raw.v, 1);
  assert.deepEqual(raw.items.s1, { note: 'look at this later', at: t });

  // A second store on the same storage reloads the record.
  const reloaded = createPinStore(storage);
  assert.equal(reloaded.isPinned('s1'), true);
  assert.equal(reloaded.get('s1').note, 'look at this later');

  assert.equal(reloaded.remove('s2'), true);
  assert.equal(reloaded.remove('s2'), false);
  assert.equal(reloaded.toggle('s1'), false);
  assert.equal(reloaded.get('s1'), null);
});

test('pin store: malformed storage, wrong version, quota errors and invalid ids never throw', () => {
  const bad = createPinStore(memStorage('{not json'));
  assert.deepEqual(bad.list(), []);
  assert.equal(bad.toggle(''), false);
  assert.equal(bad.setNote(null, 'x'), false);
  assert.equal(bad.get(42), null);

  const wrongVersion = createPinStore(memStorage(JSON.stringify({ v: 2, items: { s1: { note: 'x', at: 1 } } })));
  assert.equal(wrongVersion.isPinned('s1'), false);

  const partial = createPinStore(memStorage(JSON.stringify({
    v: 1,
    items: {
      ok: { note: 'hi', at: 5 },
      badEntry: 'nope',
      badNote: { note: 123, at: 'x' },
      '': { note: 'ignored', at: 1 },
    },
  })));
  assert.equal(partial.isPinned('ok'), true);
  assert.equal(partial.get('ok').note, 'hi');
  assert.equal(partial.isPinned('badEntry'), false);
  assert.equal(partial.get('badNote').note, '');
  assert.equal(partial.get('badNote').at, 0);

  const blocked = memStorage(null, { throwWrite: true });
  const store = createPinStore(blocked);
  assert.equal(store.toggle('s1'), true, 'in-memory state still works when storage write fails');
  assert.equal(store.setNote('s1', 'kept'), true);
  assert.equal(store.get('s1').note, 'kept');
  assert.equal(createPinStore(null).toggle('x'), true, 'missing storage is memory-only');
});

test('pin store: notes are sanitized and clipped, surrogate safe; max items evicts oldest', () => {
  const store = createPinStore(memStorage());
  const withControls = store.setNote('s1', 'a\u0000b\u0007c\r\nd\te');
  assert.equal(withControls, true);
  assert.equal(store.get('s1').note, 'abc\nd\te');
  assert.equal(MAX_NOTE, 500);
  store.setNote('s1', 'x'.repeat(900));
  assert.equal(store.get('s1').note.length, MAX_NOTE);
  // A surrogate pair straddling the limit must not leave a lone high surrogate.
  store.setNote('s2', 'a'.repeat(MAX_NOTE - 1) + '😀');
  const n = store.get('s2').note;
  assert.equal(n.length, MAX_NOTE - 1);
  assert.equal(/[\uD800-\uDBFF]$/.test(n), false);

  let t = NOW;
  const capped = createPinStore(memStorage(), { now: () => ++t });
  for (let i = 0; i < MAX_PINS + 5; i++) assert.equal(capped.toggle(`s${i}`), true);
  assert.equal(capped.list().length, MAX_PINS);
  assert.equal(capped.isPinned('s0'), false, 'oldest pin evicted at the cap');
  assert.equal(capped.isPinned(`s${MAX_PINS + 4}`), true);
});

test('pin store: subscribers are notified on changes and unsubscribe cleanly', () => {
  const store = createPinStore(null, { now: () => NOW });
  const seen = [];
  const off = store.subscribe((c) => seen.push(c.type));
  store.toggle('a');
  store.setNote('a', 'n');
  store.remove('a');
  store.remove('missing');
  off();
  store.toggle('b');
  assert.deepEqual(seen, ['pin', 'note', 'remove']);
});

// ---- fake DOM shared by sessions/drawer UI tests ------------------------------------------------
function setupDom() {
  const saved = ['document', 'fetch', 'setTimeout', 'clearTimeout', 'URL'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const doc = { activeElement: null, hidden: false };
  const created = [];
  const mk = (tag) => {
    const cls = new Set();
    const node = {
      tagName: String(tag).toUpperCase(), childNodes: [], parentNode: null, listeners: {}, attrs: {}, dataset: {},
      style: { setProperty() {}, removeProperty() {} }, _text: null, value: '', min: '', max: '', hidden: false,
      title: '', href: '', placeholder: '', colSpan: 1, offsetWidth: 0, disabled: false, type: '', rows: 0, maxLength: 0,
      selectionStart: 0, selectionEnd: 0,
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
          const n = typeof x === 'object' ? x : { nodeType: 3, textContent: String(x), parentNode: null };
          if (n.parentNode && n.parentNode !== this) n.parentNode.removeChild?.(n);
          n.parentNode = this;
          this.childNodes.push(n);
        }
      },
      appendChild(x) { this.append(x); return x; },
      insertBefore(x, ref) {
        if (x.parentNode) x.parentNode.removeChild?.(x);
        const i = ref ? this.childNodes.indexOf(ref) : -1;
        x.parentNode = this;
        if (i >= 0) this.childNodes.splice(i, 0, x); else this.childNodes.push(x);
        return x;
      },
      replaceChildren(...items) {
        for (const c of this.childNodes) if (c && typeof c === 'object') c.parentNode = null;
        this.childNodes = []; this._text = null; this.append(...items);
      },
      removeChild(x) { this.childNodes = this.childNodes.filter((c) => c !== x); if (x) x.parentNode = null; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); else if (this.isConnected) this.isConnected = false; },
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
        const matches = (x) => (typeof sel === 'string' && sel.startsWith('.')
          ? x.classList?.contains(sel.slice(1))
          : x.tagName?.toLowerCase() === String(sel).toLowerCase());
        const walk = (x) => { for (const c of x.childNodes ?? []) { if (c && c.tagName) { if (matches(c)) out.push(c); walk(c); } } };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      focus(opts) { doc.activeElement = this; doc.focusOpts = opts; },
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
      click() { this.clicked = true; },
      scrollIntoView() {},
    };
    return node;
  };
  doc.createElement = (t) => { const n = mk(t); created.push(n); return n; };
  doc.createElementNS = (_, t) => mk(t);
  doc.createTextNode = (t) => ({ nodeType: 3, textContent: String(t), parentNode: null, remove() { if (this.parentNode) this.parentNode.removeChild?.(this); } });
  doc.addEventListener = (t, f) => { (doc.listeners ??= {}); (doc.listeners[t] ??= []).push(f); };
  doc.removeEventListener = () => {};
  globalThis.document = doc;
  const timers = new Map();
  let tid = 0;
  globalThis.setTimeout = (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  globalThis.fetch = () => new Promise(() => {});
  return {
    doc, mk, created, timers,
    byText(node, text) { return node.querySelectorAll('button').find((b) => b.textContent === text) ?? null; },
    restore() {
      for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    },
  };
}

test('sessions view: pin button toggles without selecting the row, updates paint, and Pinned filter shows pinned only', async () => {
  const dom = setupDom();
  try {
    const { createSessionsView } = await import('../web/views/sessions.js');
    const pins = createPinStore(null, { now: () => NOW });
    const base = { harness: 'claude', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {} };
    const sessions = new Map([
      ['s1', { ...base, id: 's1', title: 'One', status: 'running' }],
      ['s2', { ...base, id: 's2', title: 'Two', status: 'running' }],
    ]);
    const selected = [];
    const root = dom.mk('div');
    const view = createSessionsView(root, { select: (id) => selected.push(id), getSessions: () => sessions, pins });
    view.update();
    let pinsBtns = root.querySelectorAll('.pin-btn');
    assert.equal(pinsBtns.length, 2);
    assert.equal(pinsBtns[0].getAttribute('aria-pressed'), 'false');
    let stopped = 0;
    pinsBtns[1].listeners.click[0]({ stopPropagation() { stopped++; } });
    assert.equal(stopped, 1, 'pin click must not bubble to row select');
    assert.equal(selected.length, 0);
    assert.equal(pins.isPinned('s2'), true);

    pinsBtns = root.querySelectorAll('.pin-btn');
    const s2Row = root.querySelectorAll('tr').filter((r) => r.contains(pinsBtns[1]))[0];
    assert.ok(s2Row);
    assert.equal(pinsBtns[1].getAttribute('aria-pressed'), 'true');
    assert.equal(pinsBtns[1].textContent, '★');
    assert.equal(root.querySelectorAll('tr').filter((r) => r.classList.contains('s')).length, 2, 'default Active filter still shows both running sessions');
    // Pinned filter
    dom.byText(root, 'Pinned').listeners.click[0]();
    let rows = root.querySelectorAll('tr').filter((r) => r.classList.contains('s'));
    assert.equal(rows.length, 1);
    assert.match(rows[0].textContent, /Two/);
    // External store change repaints rows
    pins.toggle('s1');
    rows = root.querySelectorAll('tr').filter((r) => r.classList.contains('s'));
    assert.equal(rows.length, 2);
    // a second view over a memory-only store
    const fallback = dom.mk('div');
    createSessionsView(fallback, { select() {}, getSessions: () => sessions, pins: createPinStore(null) }).update();
    assert.equal(fallback.querySelectorAll('.pin-btn').length, 2);
  } finally { dom.restore(); }
});

test('drawer: pin toggle, local note editor preserves draft/selection across re-render, Curtain hides notes, exports exist', async () => {
  const dom = setupDom();
  const urlSaved = globalThis.URL;
  try {
    let curtain = false;
    const { createDrawer } = await import('../web/views/sessions.js');
    const pins = createPinStore(null, { now: () => NOW });
    const s = { id: 's1', harness: 'claude', status: 'running', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {}, activity: [], title: 'Session one', project: 'secret-proj' };
    const root = dom.mk('aside');
    const drawer = createDrawer(root, {
      getSession: (id) => (id === 's1' ? s : null),
      select() {},
      pins,
      request: createApi({ curtain: createCurtain() }).request,
      isCurtainActive: () => curtain,
    });
    drawer.open('s1');
    assert.match(root.textContent, /Local note/);
    assert.ok(root.querySelectorAll('textarea').some((t) => t.classList.contains('pin-note')));

    // Pin toggle in header
    const pinBtn = root.querySelectorAll('button').find((b) => b.classList.contains('pin-toggle'));
    assert.equal(pinBtn.getAttribute('aria-pressed'), 'false');
    pinBtn.listeners.click[0]();
    assert.equal(pins.isPinned('s1'), true);
    assert.equal(root.querySelectorAll('button').find((b) => b.classList.contains('pin-toggle')).textContent, 'Unpin');

    // Typing a note pins and stores it locally; never hits the network.
    let ta = root.querySelectorAll('textarea').find((t) => t.classList.contains('pin-note'));
    ta.value = 'remember this';
    ta.selectionStart = 2;
    ta.selectionEnd = 5;
    dom.doc.activeElement = ta;
    for (const f of ta.listeners.input ?? []) f();
    assert.equal(pins.get('s1').note, 'remember this');

    // A poll/SSE repaint keeps value, focus and caret selection.
    ta.value = 'remember this!';
    for (const f of ta.listeners.input ?? []) f();
    ta.selectionStart = 3;
    ta.selectionEnd = 7;
    dom.doc.activeElement = ta;
    drawer.update();
    ta = root.querySelectorAll('textarea').find((t) => t.classList.contains('pin-note'));
    assert.ok(ta);
    assert.equal(ta.value, 'remember this!');
    assert.equal(dom.doc.activeElement, ta, 'focus stays on the rebuilt note field');
    assert.equal(dom.doc.focusOpts?.preventScroll, true);
    assert.equal(ta.selectionStart, 3);
    assert.equal(ta.selectionEnd, 7);

    // Curtain hides the editor and never renders the stored note text.
    curtain = true;
    drawer.update();
    assert.equal(root.querySelectorAll('textarea').length, 0);
    assert.match(root.textContent, /Local notes are hidden while Curtain is on/);
    assert.doesNotMatch(root.textContent, /remember this/);
    // Turning Curtain off restores the note from local state.
    curtain = false;
    drawer.update();
    ta = root.querySelectorAll('textarea').find((t) => t.classList.contains('pin-note'));
    assert.equal(ta.value, 'remember this!');

    // Export controls exist; markdown/JSON downloads run through the shared helper.
    for (const label of ['Share card', 'Export MD', 'Export JSON']) {
      assert.ok(root.querySelectorAll('button').some((b) => b.textContent === label), `missing ${label}`);
    }
    const made = [];
    globalThis.URL = class extends urlSaved {
      static createObjectURL(blob) { made.push(blob); return 'blob:test'; }
      static revokeObjectURL() {}
    };
    const mdBtn = root.querySelectorAll('button').find((b) => b.textContent === 'Export MD');
    mdBtn.listeners.click[0]();
    const jsonBtn = root.querySelectorAll('button').find((b) => b.textContent === 'Export JSON');
    jsonBtn.listeners.click[0]();
    assert.equal(made.length, 2);
    assert.match(made[0].type, /markdown/);
    assert.match(made[1].type, /json/);

    // Unpinning from the header removes the note too.
    const unpin = root.querySelectorAll('button').find((b) => b.classList.contains('pin-toggle'));
    unpin.listeners.click[0]();
    assert.equal(pins.isPinned('s1'), false);
    assert.equal(pins.get('s1'), null);
    drawer.close();
  } finally {
    globalThis.URL = urlSaved;
    dom.restore();
  }
});

test('drawer: switching sessions never copies the previous note draft into the new session', async () => {
  const dom = setupDom();
  try {
    const { createDrawer } = await import('../web/views/sessions.js');
    const pins = createPinStore(null, { now: () => NOW });
    pins.setNote('s1', 'note one');
    pins.setNote('s2', 'note two');
    const map = new Map([
      ['s1', { id: 's1', harness: 'claude', status: 'running', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {}, activity: [], title: 'One', project: 'alpha' }],
      ['s2', { id: 's2', harness: 'claude', status: 'running', startedAt: NOW - 60_000, lastActivityAt: NOW, tokens: {}, cost: {}, activity: [], title: 'Two', project: 'beta' }],
    ]);
    const root = dom.mk('aside');
    const drawer = createDrawer(root, { getSession: (id) => map.get(id) ?? null, select() {}, pins, request: createApi({ curtain: createCurtain() }).request });
    drawer.open('s1');
    let ta = root.querySelectorAll('textarea').find((t) => t.classList.contains('pin-note'));
    assert.equal(ta.value, 'note one');
    ta.value = 'edited one';
    for (const f of ta.listeners.input ?? []) f();
    dom.doc.activeElement = ta;
    drawer.open('s2');
    ta = root.querySelectorAll('textarea').find((t) => t.classList.contains('pin-note'));
    assert.equal(ta.value, 'note two');
    ta.value = 'edited two';
    for (const f of ta.listeners.input ?? []) f();
    assert.equal(pins.get('s2').note, 'edited two');
    assert.equal(pins.get('s1').note, 'edited one');
    drawer.close();
  } finally { dom.restore(); }
});
