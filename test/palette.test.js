// Command palette: pure command/session/pin/note result helpers and DOM overlay interaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPinStore } from '../web/lib/pins.js';
import {
  createPalette, viewCommands, staticCommands, filterCommands, buildResults,
  firstWaitingSession, searchSessions, pinResults, noteResults, PALETTE_VIEWS, RESULT_LIMIT,
} from '../web/views/palette.js';

const NOW = 1_800_000_000_000;

class Node_ {
  constructor(tag, doc) {
    this.tag = tag; this.doc = doc; this.children = []; this.attrs = {}; this.style = { setProperty() {} };
    this._text = ''; this.className = ''; this.listeners = {}; this.hidden = false; this.value = ''; this.id = '';
  }
  get classList() {
    const self = this;
    return {
      add(c) { this.toggle(c, true); },
      remove(c) { this.toggle(c, false); },
      toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); const flag = on === undefined ? !set.has(c) : !!on; flag ? set.add(c) : set.delete(c); self.className = [...set].join(' '); return flag; },
      contains(c) { return self.className.split(/\s+/).includes(c); },
    };
  }
  append(...items) {
    for (const x of items) {
      const n = typeof x === 'object' ? x : Object.assign(new Node_('#text', this.doc), { _text: String(x) });
      if (n.parentNode && n.parentNode !== this) n.parentNode.children = n.parentNode.children.filter((c) => c !== n);
      n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  removeEventListener() {}
  contains(o) { for (let p = o; p; p = p.parentNode) if (p === this) return true; return false; }
  focus(opts) { this.doc.activeElement = this; this.doc.focusOpts = opts; }
  scrollIntoView() { this.scrolled = true; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent ?? '').join(' '); }
}

function setupDom() {
  const saved = ['document', 'setTimeout', 'clearTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const doc = { activeElement: null, listeners: {} };
  doc.createElement = (t) => new Node_(t, doc);
  doc.createElementNS = (_, t) => new Node_(t, doc);
  doc.createTextNode = (t) => Object.assign(new Node_('#text', doc), { _text: String(t) });
  doc.addEventListener = (t, f) => { (doc.listeners[t] ??= []).push(f); };
  doc.removeEventListener = () => {};
  globalThis.document = doc;
  return {
    doc,
    root: new Node_('div', doc),
    walk(node, out = []) { out.push(node); for (const c of node.children ?? []) if (c && typeof c === 'object') this.walk(c, out); return out; },
    restore() { for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } },
  };
}

const sessions = () => new Map([
  ['s1', { id: 's1', title: 'Fix deploy pipeline', project: 'alpha', harness: 'claude', model: 'claude-sonnet-4-5-20250929', lastActivityAt: NOW, status: 'running' }],
  ['s2', { id: 's2', title: 'Waiting on approval', project: 'beta', harness: 'omp', model: 'gpt-5', lastActivityAt: NOW - 1000, status: 'waiting', attention: { kind: 'permission', since: NOW - 5000, tool: 'bash' } }],
  ['s3', { id: 's3', title: 'Older waiting', project: 'gamma', harness: 'codex', lastActivityAt: NOW - 2000, status: 'waiting', attention: { kind: 'input', since: NOW - 9000 } }],
  ['s4', { id: 's4', title: 'Finished quiet', project: 'alpha', harness: 'claude', lastActivityAt: NOW - 3000, status: 'finished' }],
]);

test('palette catalog: all views, labels, hashes and command filtering', () => {
  const cmds = viewCommands();
  assert.equal(cmds.length, PALETTE_VIEWS.length);
  const labels = cmds.map((c) => c.label);
  for (const expected of ['Go to Live', 'Go to Sessions', 'Go to Waiting', 'Go to Projects', 'Go to Brain', 'Go to Today', 'Go to Limits', 'Go to Budget', 'Go to Workflows', 'Go to Models', 'Go to Activity', 'Go to Health', 'Go to Tools', 'Go to Tests', 'Go to Waste', 'Go to Trends', 'Go to Commits']) {
    assert.ok(labels.includes(expected), `missing ${expected}`);
  }
  const byView = Object.fromEntries(cmds.map((c) => [c.view, c.hash]));
  assert.equal(byView.runs, '#runs');
  assert.equal(byView.heatmap, '#heatmap');
  assert.equal(byView.today, '#today');
  const all = staticCommands();
  assert.ok(all.some((c) => c.action === 'curtain'));
  assert.ok(all.some((c) => c.action === 'sound'));
  assert.deepEqual(filterCommands(all, 'curtain').map((c) => c.action), ['curtain']);
  assert.deepEqual(filterCommands(all, 'workflow').map((c) => c.action), ['navigate']);
  assert.equal(filterCommands(all, 'zzz-nothing').length, 0);
  assert.match(staticCommands({ isMac: true }).find((c) => c.action === 'sound').keywords, /cmd/);
});

test('palette helpers: waiting order, session search, pin notes, note hits and Curtain hiding', () => {
  const map = sessions();
  assert.equal(firstWaitingSession(map).id, 's3', 'oldest attention.since first');
  assert.equal(firstWaitingSession(new Map([['x', { id: 'x', status: 'finished', attention: { kind: 'input', since: 1 } }]])), null);

  assert.deepEqual(searchSessions(map, 'alpha').map((s) => s.id), ['s1', 's4']);
  assert.deepEqual(searchSessions(map, 'deploy').map((s) => s.id), ['s1']);
  assert.deepEqual(searchSessions(map, 'omp').map((s) => s.id), ['s2']);
  assert.deepEqual(searchSessions(map, 'sonnet-4-5').map((s) => s.id), ['s1']);
  assert.deepEqual(searchSessions(map, ''), [], 'empty query lists no sessions');

  const pins = createPinStore(null, { now: () => NOW });
  pins.setNote('s1', 'remember alpha note');
  const pinned = pinResults(pins, map, 'alpha');
  assert.equal(pinned.length, 1);
  assert.equal(pinned[0].sessionId, 's1');
  assert.match(pinned[0].sub, /remember alpha note/);
  assert.deepEqual(pinResults(pins, map, 'alpha', { curtain: true }), []);

  const results = buildResults({ query: 'alpha', sessions: map, pins });
  assert.equal(results.notice, '');
  assert.ok(results.items.some((i) => i.kind === 'pin' && i.sessionId === 's1'));
  assert.ok(!results.items.some((i) => i.kind === 'session' && i.sessionId === 's1'), 'pinned session is not listed twice');
  assert.ok(results.items.some((i) => i.kind === 'session' && i.sessionId === 's4'));

  const hidden = buildResults({ query: 'alpha', sessions: map, pins, curtain: true });
  assert.match(hidden.notice, /hidden while Curtain is on/);
  assert.ok(!hidden.items.some((i) => i.kind === 'pin'));
  assert.ok(JSON.stringify(hidden).indexOf('remember alpha note') === -1);
  assert.ok(hidden.items.some((i) => i.kind === 'session' && i.sessionId === 's1'));

  const waiting = buildResults({ query: 'waiting', sessions: map });
  assert.ok(waiting.items.some((i) => i.action === 'waiting' && i.sessionId === 's3'));
  assert.ok(buildResults({ query: '' }).items.length <= RESULT_LIMIT, 'bounded result list');
  const defaults = buildResults({ query: '' }).items;
  for (const cmd of staticCommands()) assert.ok(defaults.some((i) => i.id === cmd.id), `default palette drops ${cmd.label}`);

  const vault = noteResults({ results: [{ id: 'Ideas/Zebra Plan.md', t: 'Zebra Plan', snippet: 'zebra crossing' }, null, { id: '' }] });
  assert.equal(vault.length, 1);
  assert.equal(vault[0].action, 'note');
  assert.equal(vault[0].path, 'Ideas/Zebra Plan.md');
  const withNotes = buildResults({ query: 'zebra', sessions: map, noteHits: [{ id: 'N.md', t: 'Zebra', snippet: 'zebra' }] });
  assert.ok(withNotes.items.some((i) => i.kind === 'note'));
  const partShown = buildResults({ query: 'istanbul ferry', sessions: map, noteHits: [{ id: 'N.md', t: 'İstanbul', snippet: 'the first lines' }] });
  assert.ok(partShown.items.some((i) => i.kind === 'note'), 'a hit whose snippet does not show every term is kept');
  const notesHidden = buildResults({ query: 'zebra', sessions: map, noteHits: [{ id: 'N.md', t: 'Zebra', snippet: 'zebra' }], curtain: true });
  assert.ok(!notesHidden.items.some((i) => i.kind === 'note'));
  assert.deepEqual(noteResults(null), []);
});

test('palette DOM: open/close, a11y attributes, arrows, Enter, Escape stopPropagation, backdrop and focus restore', () => {
  const dom = setupDom();
  try {
    const navigate = [], opened = [];
    const palette = createPalette({
      root: dom.root,
      getSessions: sessions,
      fetchJson: null,
      navigate: (h) => navigate.push(h),
      openSession: (id) => opened.push(id),
      toggleCurtain: () => { palette.__curtain = true; },
      toggleSound: () => { palette.__sound = true; },
      doc: dom.doc,
    });
    const { overlay, dialog, input, list } = palette._el;
    assert.equal(overlay.hidden, true);
    assert.equal(dialog.getAttribute('role'), 'dialog');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.equal(input.getAttribute('role'), 'combobox');
    assert.equal(input.getAttribute('aria-controls'), 'palette-list');
    assert.equal(list.getAttribute('role'), 'listbox');

    const trigger = new Node_('button', dom.doc);
    trigger.focus();
    assert.equal(dom.doc.activeElement, trigger);
    palette.open();
    assert.equal(palette.isOpen(), true);
    assert.equal(overlay.hidden, false);
    assert.equal(dom.doc.activeElement, input);
    assert.equal(input.getAttribute('aria-expanded'), 'true');
    const rows = () => list.children.filter((c) => c.getAttribute('role') === 'option');
    let rs = rows();
    assert.ok(rs.length > 1 && rs.length <= RESULT_LIMIT);
    assert.equal(rs[0].getAttribute('aria-selected'), 'true');
    assert.equal(input.getAttribute('aria-activedescendant'), 'palette-opt-0');

    // Arrow down moves the active option without rebuilding the list.
    const ev = (key) => ({ key, prevented: 0, stopped: 0, preventDefault() { this.prevented++; }, stopPropagation() { this.stopped++; } });
    const down = ev('ArrowDown');
    input.listeners.keydown[0](down);
    assert.equal(down.prevented, 1);
    assert.equal(down.stopped, 1);
    assert.equal(rows()[1].getAttribute('aria-selected'), 'true');
    assert.equal(rows()[0].getAttribute('aria-selected'), 'false');
    assert.equal(input.getAttribute('aria-activedescendant'), 'palette-opt-1');

    // Escape stops propagation (so the drawer behind does not close) and restores focus.
    const esc = ev('Escape');
    input.listeners.keydown[0](esc);
    assert.equal(esc.prevented, 1);
    assert.equal(esc.stopped, 1);
    assert.equal(palette.isOpen(), false);
    assert.equal(overlay.hidden, true);
    assert.equal(dom.doc.activeElement, trigger);

    // Query -> filtered command -> Enter runs it and closes.
    palette.open();
    input.value = 'budget';
    input.listeners.input[0]();
    rs = rows();
    assert.equal(rs.length, 1);
    assert.match(rs[0].textContent, /Go to Budget/);
    const enter = ev('Enter');
    input.listeners.keydown[0](enter);
    assert.equal(enter.stopped, 1);
    assert.deepEqual(navigate, ['#budget']);
    assert.equal(palette.isOpen(), false);

    // Tab is trapped on the combobox.
    palette.open();
    const tab = ev('Tab');
    input.listeners.keydown[0](tab);
    assert.equal(tab.prevented, 1);
    assert.equal(tab.stopped, 1);
    assert.equal(dom.doc.activeElement, input);

    // Escape through the document fallback also closes when focus escaped.
    const docEsc = ev('Escape');
    dom.doc.listeners.keydown[0](docEsc);
    assert.equal(docEsc.stopped, 1);
    assert.equal(palette.isOpen(), false);

    // Backdrop click closes; a click inside the dialog does not.
    palette.open();
    overlay.listeners.click[0]({ target: dialog });
    assert.equal(palette.isOpen(), true);
    overlay.listeners.click[0]({ target: overlay });
    assert.equal(palette.isOpen(), false);

    // toggle()
    palette.toggle();
    assert.equal(palette.isOpen(), true);
    palette.toggle();
    assert.equal(palette.isOpen(), false);

    // Session and pin results open the session and close.
    palette.open();
    input.value = 'deploy';
    input.listeners.input[0]();
    rs = rows();
    assert.equal(rs.length, 1);
    rs[0].listeners.click[0]();
    assert.deepEqual(opened, ['s1']);
    assert.equal(palette.isOpen(), false);

    // Toggle actions run their callbacks.
    palette.open();
    input.value = 'curtain';
    input.listeners.input[0]();
    rows()[0].listeners.click[0]();
    assert.equal(palette.__curtain, true);
    palette.open();
    input.value = 'chime';
    input.listeners.input[0]();
    rows()[0].listeners.click[0]();
    assert.equal(palette.__sound, true);
  } finally { dom.restore(); }
});

test('palette DOM: restores focus to a live drawer control when the previous element was replaced', () => {
  const dom = setupDom();
  try {
    const fallback = new Node_('button', dom.doc);
    const stale = new Node_('button', dom.doc);
    stale.isConnected = false;
    dom.doc.querySelector = (sel) => (String(sel).startsWith('#drawer') ? { querySelector: () => fallback } : null);
    const palette = createPalette({ root: dom.root, getSessions: sessions, doc: dom.doc });
    stale.focus();
    palette.open();
    palette.close();
    assert.equal(dom.doc.activeElement, fallback);
  } finally { dom.restore(); }
});

test('palette DOM: Curtain hides pin notes and vault search; note search and note navigation work', async () => {
  const dom = setupDom();
  const realSet = globalThis.setTimeout;
  try {
    let curtain = false;
    const fetches = [], navigate = [], opened = [];
    const pins = createPinStore(null, { now: () => NOW });
    pins.setNote('s1', 'private note about alpha');
    const nextTimer = globalThis.setTimeout;
    const palette = createPalette({
      root: dom.root,
      getSessions: sessions,
      pins,
      fetchJson: async (url) => {
        fetches.push(url);
        return { results: [{ id: 'Ideas/Zebra.md', t: 'Zebra Plan', snippet: 'zebra crossing' }],
          total: 1, truncated: false };
      },
      navigate: (h) => navigate.push(h),
      openSession: (id) => opened.push(id),
      isCurtainActive: () => curtain,
      noteDebounceMs: 1,
      doc: dom.doc,
    });
    const { input, list, notice } = palette._el;
    const rows = () => list.children.filter((c) => c.getAttribute('role') === 'option');

    // Normal mode: pin note visible, vault note search fires at >= 2 chars.
    palette.open();
    input.value = 'alpha';
    input.listeners.input[0]();
    assert.match(input.textContent + rows().map((r) => r.textContent).join(' '), /private note about alpha/);
    palette.close();

    palette.open();
    input.value = 'zebra';
    input.listeners.input[0]();
    await new Promise((r) => nextTimer(r, 20));
    assert.ok(fetches.some((u) => u === '/api/vault/search?q=zebra&limit=5'), fetches.join(','));
    assert.ok(rows().some((r) => /Zebra Plan/.test(r.textContent)));
    input.value = 'zebra x';
    input.listeners.input[0]();
    assert.ok(!rows().some((r) => /Zebra Plan/.test(r.textContent)), 'the notes of the previous query are gone at once');
    await new Promise((r) => nextTimer(r, 20));
    const noteRow = rows().find((r) => /Zebra Plan/.test(r.textContent));
    noteRow.listeners.click[0]();
    assert.deepEqual(navigate, ['#brain/Ideas%2FZebra.md']);
    assert.equal(palette.isOpen(), false);

    // Curtain mode: no pin note, no vault search, notice shown, session search still works.
    curtain = true;
    fetches.length = 0;
    palette.open();
    assert.equal(notice.hidden, false);
    assert.match(notice.textContent, /hidden while Curtain is on/);
    input.value = 'alpha';
    input.listeners.input[0]();
    assert.ok(!rows().some((r) => /private note about alpha/.test(r.textContent)));
    assert.equal(rows().some((r) => r.getAttribute('role') === 'option' && /Fix deploy pipeline/.test(r.textContent)), true);
    input.value = 'zebra';
    input.listeners.input[0]();
    await new Promise((r) => nextTimer(r, 20));
    assert.equal(fetches.length, 0, 'vault search is never requested under Curtain');
    assert.ok(!rows().some((r) => /Zebra Plan/.test(r.textContent)));
    palette.close();
  } finally { globalThis.setTimeout = realSet; dom.restore(); }
});
