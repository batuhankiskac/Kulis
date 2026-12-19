// Projects view: hot-files drilldown (on-demand fetch, cache per range, stale-response guard, collapse safety).
import { test } from 'node:test';
import assert from 'node:assert/strict';

class Node_ {
  constructor(tag) {
    this.tag = tag; this.children = []; this.style = { setProperty() {} }; this._text = '';
    this.className = ''; this.listeners = {}; this.attrs = {}; this.title = ''; this.type = '';
  }
  get classList() {
    const self = this;
    return {
      toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); on ? set.add(c) : set.delete(c); self.className = [...set].join(' '); },
      add(c) { this.toggle(c, true); },
      contains(c) { return self.className.split(/\s+/).includes(c); },
    };
  }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, f) { this.listeners[t] = f; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(' '); }
}
globalThis.document = {
  createElement: (t) => new Node_(t),
  createElementNS: (_, t) => new Node_(t),
  createTextNode: (t) => Object.assign(new Node_('#text'), { _text: t }),
};
const { createProjectsView, hotspotRows } = await import('../web/views/projects.js');

const NOW = Date.now();
const PROJECTS = {
  range: '7d',
  projects: [
    { key: 'proj#abc', name: 'proj', usd: 1, tokens: 1200, sessions: 2, activeMs: 60_000, lastTs: NOW, branches: [{ branch: 'main', usd: 1, tokens: 1200, sessions: 2, activeMs: 60_000, lastTs: NOW }] },
    { key: 'solo#def', name: 'solo', usd: null, tokens: 10, sessions: 1, activeMs: 1000, lastTs: null, branches: [] },
  ],
};
const HOT_A = {
  key: 'proj#abc',
  files: [
    { path: 'src/a.js', edits: 5, sessions: 2, conflicts: 1, firstTs: NOW - 600_000, lastTs: NOW - 60_000, harnesses: ['claude'] },
    { path: 'web/b.js', edits: 3, sessions: 1, conflicts: 0, firstTs: NOW - 900_000, lastTs: null, harnesses: [] },
  ],
  totalFiles: 2,
  truncated: false,
};

const walk = (node, fn) => { if (!node) return; fn(node); for (const c of node.children ?? []) walk(c, fn); };
const all = (root, pred) => { const out = []; walk(root, (n) => { if (pred(n)) out.push(n); }); return out; };
const hotButtons = (root) => all(root, (n) => n.tag === 'button' && /proj-hot/.test(n.className));
const panel = (root) => all(root, (n) => /card hotspots/.test(n.className))[0];
const tick = () => new Promise((r) => setTimeout(r, 5));

async function mount(fetchJson) {
  const root = new Node_('section');
  const view = createProjectsView(root, { fetchJson });
  view.show();
  await tick();
  return { root, view };
}

test('hotspotRows: server order, cap, and tolerant formatting', () => {
  const rows = hotspotRows({ files: [{ path: 'a', edits: 2, sessions: 1, conflicts: 0, lastTs: NOW }, null, { path: 7, edits: 'x' }] });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.path), ['a', '—']);
  assert.deepEqual(rows[0].edits, '2');
  assert.equal(rows[1].edits, '—');
  assert.doesNotMatch(JSON.stringify(rows), /NaN|undefined|null/);
  const many = { files: Array.from({ length: 60 }, (_, i) => ({ path: `f${i}`, edits: i })) };
  const capped = hotspotRows(many, 50);
  assert.equal(capped.length, 50);
  assert.equal(capped[0].path, 'f0');
  assert.equal(capped[49].path, 'f49');
});

test('Hot files click fetches once on demand, renders rows, and toggles closed', async () => {
  const calls = [];
  const { root } = await mount(async (p) => {
    calls.push(p);
    if (p.startsWith('/api/hotspots')) return p === '/api/hotspots?key=proj%23abc' ? HOT_A : { key: 'solo#def', files: [], totalFiles: 0, truncated: false };
    return PROJECTS;
  });
  assert.deepEqual(calls, ['/api/projects?range=7d'], 'no hotspot fetch before a click');
  assert.equal(panel(root), undefined);

  const btn = hotButtons(root)[0];
  assert.equal(btn.textContent, 'Hot files');
  assert.equal(btn.type, 'button');
  assert.equal(btn.attrs['aria-label'], 'Hot files for proj');
  let stopped = false;
  btn.listeners.click({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true, 'button does not trigger the row collapse');
  assert.match(root.textContent, /Hot files — proj/);
  assert.match(root.textContent, /Loading/);
  await tick();

  assert.deepEqual(calls, ['/api/projects?range=7d', '/api/hotspots?key=proj%23abc']);
  const p = panel(root);
  assert.ok(p);
  const rows = all(p, (n) => n.tag === 'tr').slice(1);
  assert.equal(rows.length, 2);
  const cells = rows.map((tr) => all(tr, (n) => n.tag === 'td').map((td) => td.textContent.trim()));
  assert.deepEqual(cells[0].slice(0, 4), ['src/a.js', '5', '2', '1']);
  assert.notEqual(cells[0][4], '—');
  assert.deepEqual(cells[1].slice(0, 4), ['web/b.js', '3', '1', '0']);
  assert.equal(cells[1][4], '—');
  assert.match(p.textContent, /Based on scanned sessions; edits come from file-edit tools\./);
  assert.doesNotMatch(root.textContent, /NaN|undefined|null/);

  btn.listeners.click({ stopPropagation() {} });
  assert.equal(panel(root), undefined, 'clicking the selected repo button toggles the panel closed');
  assert.equal(calls.length, 2, 'closing does not fetch');
});

test('panels for empty, truncated, failed and null payloads', async () => {
  const payloads = new Map([
    ['/api/hotspots?key=empty%23x', { key: 'empty#x', files: [], totalFiles: 0, truncated: false }],
    ['/api/hotspots?key=trunc%23x', { key: 'trunc#x', files: Array.from({ length: 60 }, (_, i) => ({ path: `f${i}`, edits: i, sessions: 1, conflicts: 0, lastTs: null })), totalFiles: 123, truncated: true }],
    ['/api/hotspots?key=bad%23x', null],
  ]);
  const projects = {
    range: '7d',
    projects: [
      { key: 'empty#x', name: 'empty', usd: 0, tokens: 1, sessions: 1, activeMs: 0, lastTs: NOW, branches: [] },
      { key: 'trunc#x', name: 'trunc', usd: 0, tokens: 1, sessions: 1, activeMs: 0, lastTs: NOW, branches: [] },
      { key: 'boom#x', name: 'boom', usd: 0, tokens: 1, sessions: 1, activeMs: 0, lastTs: NOW, branches: [] },
      { key: 'bad#x', name: 'bad', usd: 0, tokens: 1, sessions: 1, activeMs: 0, lastTs: NOW, branches: [] },
    ],
  };
  const { root } = await mount(async (p) => {
    if (!p.startsWith('/api/hotspots')) return projects;
    if (p.includes('boom')) throw new Error('down');
    return payloads.get(p);
  });
  const btns = hotButtons(root);
  assert.equal(btns.length, 4);

  btns[0].listeners.click(); await tick();
  assert.match(panel(root).textContent, /No file edits found/);

  btns[1].listeners.click(); await tick();
  const trunc = panel(root);
  assert.equal(all(trunc, (n) => n.tag === 'tr').length - 1, 50);
  assert.match(trunc.textContent, /Truncated/);
  assert.match(trunc.textContent, /123/);
  assert.doesNotMatch(root.textContent, /NaN|undefined|null/);

  btns[2].listeners.click(); await tick();
  assert.match(panel(root).textContent, /Could not load hot files/);

  btns[3].listeners.click(); await tick();
  assert.match(panel(root).textContent, /Could not load hot files/);
});

test('cache is per key and cleared on range change', async () => {
  const calls = [];
  const { root } = await mount(async (p) => {
    calls.push(p);
    if (p.startsWith('/api/hotspots')) return p.includes('proj') ? HOT_A : { key: 'solo#def', files: [{ path: 'solo.js', edits: 1, sessions: 1, conflicts: 0, lastTs: null }], totalFiles: 1, truncated: false };
    return PROJECTS;
  });
  hotButtons(root)[0].listeners.click(); await tick();
  hotButtons(root)[1].listeners.click(); await tick();
  assert.equal(calls.filter((c) => c.startsWith('/api/hotspots')).length, 2);

  hotButtons(root)[0].listeners.click(); await tick();
  assert.equal(calls.filter((c) => c.startsWith('/api/hotspots')).length, 2, 'cached for the current range');
  assert.match(panel(root).textContent, /src\/a\.js/);

  const seg = root.children[0].children.find((c) => c.className === 'seg');
  seg.children[2].listeners.click(); await tick();
  assert.equal(panel(root), undefined, 'range change closes the drilldown');
  assert.ok(calls.includes('/api/projects?range=30d'));
  hotButtons(root)[0].listeners.click(); await tick();
  assert.equal(calls.filter((c) => c.startsWith('/api/hotspots')).length, 3, 'cache cleared on range change');
});

test('stale hotspot responses are dropped', async () => {
  const pending = new Map();
  const { root } = await mount((p) => {
    if (!p.startsWith('/api/hotspots')) return Promise.resolve(PROJECTS);
    return new Promise((resolve) => { pending.set(p, resolve); });
  });
  const btns = hotButtons(root);
  btns[0].listeners.click();
  btns[1].listeners.click();
  const pA = '/api/hotspots?key=proj%23abc';
  const pB = '/api/hotspots?key=solo%23def';
  assert.ok(pending.has(pA) && pending.has(pB));
  pending.get(pB)({ key: 'solo#def', files: [{ path: 'solo.js', edits: 7, sessions: 1, conflicts: 0, lastTs: null }], totalFiles: 1, truncated: false });
  await tick();
  assert.match(panel(root).textContent, /solo\.js/);
  pending.get(pA)(HOT_A);
  await tick();
  const txt = panel(root).textContent;
  assert.match(txt, /Hot files — solo/);
  assert.match(txt, /solo\.js/);
  assert.doesNotMatch(txt, /src\/a\.js/, 'stale response for the previous project is ignored');
});

test('hide() clears the drilldown so a late response cannot resurrect it', async () => {
  let resolveHot;
  const root = new Node_('section');
  const view = createProjectsView(root, {
    fetchJson: (p) => (p.startsWith('/api/hotspots') ? new Promise((r) => { resolveHot = r; }) : Promise.resolve(PROJECTS)),
  });
  view.show(); await tick();
  hotButtons(root)[0].listeners.click();
  assert.match(root.textContent, /Hot files — proj/);
  view.hide();
  resolveHot(HOT_A);
  await tick();
  view.show(); await tick();
  assert.equal(panel(root), undefined);
  assert.doesNotMatch(root.textContent, /Hot files —/);
});

test('normal repo collapse still works alongside the hotspot button', async () => {
  const { root } = await mount(async (p) => (p.startsWith('/api/hotspots') ? HOT_A : PROJECTS));
  assert.match(root.textContent, /main/);
  const repoRow = all(root, (n) => n.tag === 'tr' && /proj-repo/.test(n.className))[0];
  repoRow.listeners.click();
  assert.doesNotMatch(root.textContent, /main/, 'clicking the repo row collapses its branches');
  repoRow.listeners.click();
  assert.match(root.textContent, /main/, 'clicking again expands');
});
