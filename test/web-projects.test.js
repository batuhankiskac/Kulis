// Projects view: display model (null cost reads 'unpriced', never $0), active-time format, range fetching.
import { test } from 'node:test';
import assert from 'node:assert/strict';

class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.style = { setProperty() {} }; this._text = ''; this.className = ''; this.listeners = {}; }
  get classList() { const self = this; return { toggle(c, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); on ? set.add(c) : set.delete(c); self.className = [...set].join(' '); }, add(c) { this.toggle(c, true); } }; }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new Node_('#text'), { _text: x }) : x); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  setAttribute() {}
  addEventListener(t, f) { this.listeners[t] = f; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(' '); }
}
globalThis.document = { createElement: (t) => new Node_(t), createElementNS: (_, t) => new Node_(t), createTextNode: (t) => Object.assign(new Node_('#text'), { _text: t }) };
const { projectRows, fmtActive, createProjectsView } = await import('../web/views/projects.js');
const { costText } = await import('../web/lib/session.js');

const PAYLOAD = {
  range: '7d',
  projects: [
    { key: 'kulis#a1b2c3', name: 'kulis', usd: 12.5, partial: true, tokens: 2_500_000, sessions: 7, activeMs: 3 * 3600_000 + 5 * 60_000, lastTs: Date.now() - 60_000,
      branches: [{ branch: 'main', usd: 10, partial: false, tokens: 2_000_000, sessions: 5, activeMs: 2 * 3600_000, lastTs: Date.now() }, { branch: 'feat/x', usd: null, partial: false, tokens: 500_000, sessions: 2, activeMs: 65 * 60_000, lastTs: Date.now() }] },
    { key: 'scratch#ffffff', name: 'scratch', usd: null, partial: false, tokens: 900, sessions: 1, activeMs: 20_000, lastTs: null, branches: [] },
  ],
};

test('projectRows: null usd is "unpriced", partial totals are marked as lower bounds', () => {
  const rows = projectRows(PAYLOAD);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].usd, '$12.50+');
  assert.equal(rows[0].partial, true);
  assert.equal(rows[0].branches[1].usd, 'unpriced');
  assert.equal(rows[0].branches[1].unpriced, true);
  assert.equal(rows[1].usd, 'unpriced');
  assert.doesNotMatch(JSON.stringify(rows), /\$0\.00/);
  assert.equal(rows[0].branches[0].name, 'main');
  assert.equal(costText(0, false), '$0.00', 'a real zero stays a zero; only null is unpriced');
});

test('projectRows tolerates garbage', () => {
  assert.deepEqual(projectRows(null), []);
  assert.deepEqual(projectRows({ projects: 'x' }), []);
  const rows = projectRows({ projects: [null, { name: 'a' }, { key: 'k', branches: [null, { branch: 'b', usd: NaN }] }] });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].branches[0].usd, 'unpriced');
  assert.doesNotMatch(JSON.stringify(rows), /NaN|undefined/);
});

test('fmtActive is compact and total', () => {
  assert.equal(fmtActive(0), '0m');
  assert.equal(fmtActive(20_000), '<1m');
  assert.equal(fmtActive(42 * 60_000), '42m');
  assert.equal(fmtActive(3 * 3600_000 + 5 * 60_000), '3h 5m');
  assert.equal(fmtActive(12 * 3600_000 + 59 * 60_000), '12h');
  for (const bad of [null, undefined, NaN, -5, 'x']) assert.equal(fmtActive(bad), '—');
});

test('Projects view fetches on show and on range change, shows unpriced and nested branches', async () => {
  const calls = [];
  const root = new Node_('section');
  const v = createProjectsView(root, { fetchJson: async (p) => { calls.push(p); return PAYLOAD; } });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls[0], '/api/projects?range=7d');
  const t = root.textContent;
  assert.match(t, /kulis/);
  assert.match(t, /feat\/x/);
  assert.match(t, /unpriced/);
  assert.match(t, /\$12\.50\+/);
  assert.doesNotMatch(t, /NaN|undefined|null/);
  assert.equal(v.update, undefined);
  assert.equal(calls.length, 1, 'no timer-driven refetch');
  const seg = root.children[0].children.find((c) => c.className === 'seg');
  assert.deepEqual(seg.children.map((b) => b.textContent), ['Today', 'Last 7 days', 'Last 30 days', 'All history']);
  seg.children[3].listeners.click();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.at(-1), '/api/projects?range=all');
  v.hide();
});

test('Projects view: empty payload and failed fetch degrade to a note', async () => {
  const root = new Node_('section');
  const v = createProjectsView(root, { fetchJson: async () => ({ range: '7d', projects: [] }) });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  assert.match(root.textContent, /No usage attributed/);
  const root2 = new Node_('section');
  const v2 = createProjectsView(root2, { fetchJson: async () => { throw new Error('x'); } });
  assert.doesNotThrow(() => v2.show());
  await new Promise((r) => setTimeout(r, 5));
  assert.match(root2.textContent, /Could not load/); // R27-02: a failed load says so
});

test('R27-02 a failed fetch after a range switch does not leave "Loading…" up for good', async () => {
  const root = new Node_('section');
  let fail = false;
  const v = createProjectsView(root, { fetchJson: async () => { if (fail) throw new Error('down'); return PAYLOAD; } });
  v.show();
  await new Promise((r) => setTimeout(r, 5));
  fail = true;
  const seg = root.children[0].children.find((c) => c.className === 'seg');
  seg.children[2].listeners.click();
  await new Promise((r) => setTimeout(r, 5));
  assert.doesNotMatch(root.textContent, /Loading/);
  assert.match(root.textContent, /Could not load/);
});
