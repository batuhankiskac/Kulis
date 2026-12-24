// Session drawer: summary card facts, subagent cost tree and vault notes the session edited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { costTree, summaryModel, stuckLine, vaultLinks, descendantCount } from '../web/lib/drawer.js';
import { lastSegment } from '../web/lib/format.js';

const NOW = 1_800_000_000_000;

const tree = {
  r: { id: 'r', title: 'Root', status: 'running', startedAt: NOW - 600000, lastActivityAt: NOW, children: ['a', 'b'], cost: { apiEquivalentUsd: 1 } },
  a: { id: 'a', model: 'claude-opus-4-5', status: 'finished', children: ['a1'], cost: { apiEquivalentUsd: 2 } },
  a1: { id: 'a1', title: 'Grandchild', status: 'finished', children: [], cost: { apiEquivalentUsd: 5 } },
  b: { id: 'b', title: 'Cheap', status: 'finished', children: ['missing'], cost: { apiEquivalentUsd: 2 } },
};
const get = (id) => tree[id];

test('drawer costTree: own cost, subtree total and share; children sorted by subtree total; depth-first order', () => {
  const t = costTree('r', get);
  assert.equal(t.total, 10);
  assert.deepEqual(t.rows.map((r) => [r.id, r.depth, r.own, r.total]), [['r', 0, 1, 10], ['a', 1, 2, 7], ['a1', 2, 5, 5], ['b', 1, 2, 2]]);
  assert.equal(t.rows[1].share, 0.7);
  assert.equal(t.rows[1].label, 'opus-4-5');
  assert.equal(costTree('b', get), null, 'unknown children only: no tree');
  assert.equal(costTree('a1', get), null);
  const zero = { z: { id: 'z', children: ['y'] }, y: { id: 'y', children: ['z'] } };
  const tz = costTree('z', (id) => zero[id]);
  assert.equal(tz.rows.length, 2, 'cycle stops');
  assert.equal(tz.rows[0].share, null, 'no share when nothing was spent');
  const wide = { w: { id: 'w', children: Array.from({ length: 300 }, (_, i) => `k${i}`) } };
  const tw = costTree('w', (id) => wide[id] ?? { id, children: [] });
  assert.equal(tw.rows.length, 200);
  assert.equal(tw.hidden, 101);
  assert.equal(descendantCount('r', get), 3);
});

test('drawer summary: running reads "so far", finished reads as totals; files short names; pending files', () => {
  const run = summaryModel(tree.r, { files: [{ path: '~/proj/src/app.js', edits: 3, sub: 1 }], filesMore: 2 }, get, NOW);
  assert.equal(run.title, 'So far');
  assert.deepEqual(run.stats.map((s) => s.value), ['10m', '$10.00', '3', '3']);
  assert.match(run.stats[0].label, /so far/);
  assert.match(run.stats[1].label, /so far.*subagents/);
  assert.deepEqual(run.files, [{ name: 'app.js', edits: 3, sub: 1 }]);
  const fin = summaryModel({ ...tree.b, startedAt: NOW - 7_200_000, lastActivityAt: NOW - 3_600_000, children: [] }, null, get, NOW);
  assert.equal(fin.title, 'Summary');
  assert.equal(fin.stats[0].value, '1h');
  assert.equal(fin.stats[0].label, 'run time');
  assert.equal(fin.stats[2].value, '…', 'files not loaded yet');
  assert.equal(fin.files, null);
  assert.equal(summaryModel(null, null, get, NOW), null);
  assert.equal(lastSegment('~/a/b/c.md'), 'c.md');
});

test('drawer stuckLine: live, past episode and never stuck', () => {
  const s = { status: 'running', stuck: { reason: 'error', since: NOW - 120000 } };
  assert.match(stuckLine(s, null, NOW), /^Stuck now: hitting the same error.*2m/);
  const past = { stuckLast: { reason: 'repeat', since: NOW - 3_600_000, until: NOW - 3_000_000, tool: 'Bash', active: false, episodes: 2 } };
  const line = stuckLine({ status: 'finished' }, past, NOW);
  assert.match(line, /^Got stuck 1h ago for 10m: repeating the same tool call \(Bash\) \(2 episodes in total\)\.$/);
  assert.equal(stuckLine({ status: 'finished' }, { stuckLast: null }, NOW), '');
  assert.match(stuckLine({ status: 'running' }, { stuckLast: { reason: 'burn', since: NOW - 60000, until: NOW, tool: null, active: true, episodes: 1 } }, NOW), /^Stuck now: burning/);
});

test('drawer vaultLinks: Brain hash format, names without extension, bad entries skipped', () => {
  const l = vaultLinks({ vaultNotes: [{ path: 'Ideas/My note #1.md', edits: 2 }, { path: '' }, null, { path: 'Top.md', edits: 1 }] });
  assert.deepEqual(l, [
    { href: '#brain/Ideas%2FMy%20note%20%231.md', name: 'My note #1', folder: 'Ideas', edits: 2 },
    { href: '#brain/Top.md', name: 'Top', folder: '', edits: 1 },
  ]);
  assert.deepEqual(vaultLinks(null), []);
});

test('nav parses the drawer vault link back to the vault-relative path', async () => {
  const { parseHash } = await import('../web/views/nav.js');
  const [l] = vaultLinks({ vaultNotes: [{ path: 'Ideas/My note #1.md', edits: 1 }] });
  assert.deepEqual(parseHash(l.href), { view: 'brain', arg: 'Ideas/My note #1.md' });
});

test('drawer cards render through textContent only, link into Brain and close the drawer on click', async () => {
  const mk = (tag) => {
    const n = { tag, children: [], style: {}, dataset: {}, textContent: '', className: '', listeners: {},
      append(...x) { this.children.push(...x); }, addEventListener(k, f) { this.listeners[k] = f; }, setAttribute() {} };
    return n;
  };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => ({ textContent: t }) };
  try {
    const { summaryCard, costTreeCard, vaultCard } = await import('../web/views/drawer-cards.js');
    const text = (n) => [n.textContent, ...(n.children ?? []).map(text)].join(' ');
    const sum = summaryCard(tree.r, { files: [{ path: '~/proj/src/app.js', edits: 3, sub: 0 }], filesMore: 0, stuckLast: null }, get, NOW);
    assert.match(text(sum), /So far.*10m.*\$10\.00.*app\.js.*×3/s);
    const picked = [];
    const ct = costTreeCard(tree.r, get, (id) => picked.push(id));
    assert.match(text(ct), /Cost by subagent.*Grandchild.*\$5\.00.*50%/s);
    const btn = ct.children.find((r) => r.children?.[0]?.tag === 'button').children[0];
    btn.listeners.click();
    assert.deepEqual(picked, ['a']);
    let closed = 0;
    const vc = vaultCard({ vaultNotes: [{ path: 'Ideas/plan.md', edits: 1 }] }, () => closed++);
    const a = vc.children[1].children[0].children[0];
    assert.equal(a.tag, 'a');
    assert.equal(a.href, '#brain/Ideas%2Fplan.md');
    assert.equal(a.textContent, 'plan');
    a.listeners.click();
    assert.equal(closed, 1);
    assert.equal(vaultCard({ vaultNotes: [] }), null);
    assert.equal(costTreeCard(tree.a1, get, () => {}), null);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
});

test('R27-01 files not listed (only a count) are not reported as "no file edits"', async () => {
  const mk = (tag) => ({ tag, children: [], style: {}, dataset: {}, textContent: '', className: '', listeners: {},
    append(...x) { this.children.push(...x); }, addEventListener(k, f) { this.listeners[k] = f; }, setAttribute() {} });
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => ({ textContent: t }) };
  try {
    const { summaryCard } = await import('../web/views/drawer-cards.js');
    const text = (n) => [n.textContent, ...(n.children ?? []).map(text)].join(' ');
    const sum = summaryCard(tree.r, { files: [], filesMore: 2, stuckLast: null }, get, NOW);
    assert.doesNotMatch(text(sum), /No file edits/);
    assert.match(text(sum), /2 files edited/);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
});
