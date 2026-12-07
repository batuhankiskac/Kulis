// Brain links: content search over note text (vault-search.js, vault.search, /api/vault/search) and
// "which agent session wrote this note" (insights.editsOf, vault.locate, /api/vault/sessions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, isAbsolute } from 'node:path';
import { foldText, parseQuery, rangesIn, makeSnippet, searchNotes, MAX_LIMIT, MAX_TERMS } from '../src/core/vault-search.js';
import { createVault } from '../src/core/vault.js';
import { vaultRoutes } from '../src/core/vault-routes.js';
import { createInsights } from '../src/core/insights.js';

function mk(files) {
  const base = mkdtempSync(join(tmpdir(), 'kulis-bl-'));
  const root = join(base, 'myvault');
  mkdirSync(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return { root: realpathSync(root), done: () => rmSync(base, { recursive: true, force: true }) };
}
const U = (p) => new URL('http://127.0.0.1:1' + p);
const body = (r) => JSON.parse(r.body.toString('utf8'));

// ---------------------------------------------------------------- pure search

test('foldText is length-preserving, also for the Turkish dotted capital I', () => {
  for (const s of ['İstanbul', 'IŞIK ışık', 'Çalışma ÖĞRENME', 'plain ASCII', 'emoji 🔥 Hot']) {
    assert.equal(foldText(s).length, s.normalize('NFC').length, s);
  }
  assert.equal(foldText('İstanbul'), 'istanbul');
});

test('parseQuery: short queries search nothing, terms are distinct, bounded and longest first', () => {
  assert.deepEqual(parseQuery(''), []);
  assert.deepEqual(parseQuery(' a '), []);
  assert.deepEqual(parseQuery('Beyin  kulis beyin'), ['beyin', 'kulis']);
  assert.equal(parseQuery(Array.from({ length: 30 }, (_, i) => 'w' + i).join(' ')).length, MAX_TERMS);
  assert.ok(parseQuery('x'.repeat(5000))[0].length <= 200);
});

test('rangesIn merges overlaps and matches case-insensitively', () => {
  assert.deepEqual(rangesIn('Alpha alpha', ['alpha']), [[0, 5], [6, 11]]);
  assert.deepEqual(rangesIn('abcd', ['abc', 'bcd']), [[0, 4]]);
  assert.deepEqual(rangesIn('İstanbul', ['istanbul']), [[0, 8]]);
});

test('makeSnippet keeps the match inside a bounded window and starts at a word boundary', () => {
  const text = 'lorem ipsum '.repeat(40) + 'NEEDLE in the haystack ' + 'dolor sit '.repeat(40);
  const at = text.indexOf('NEEDLE');
  const s = makeSnippet(text, at, ['needle']);
  assert.ok(s.snippet.length <= 170, s.snippet.length);
  assert.ok(s.snippet.startsWith('… ') && s.snippet.endsWith(' …'));
  assert.equal(s.ranges.length, 1);
  assert.equal(s.snippet.slice(s.ranges[0][0], s.ranges[0][1]), 'NEEDLE');
  assert.match(s.snippet, /^… (lorem|ipsum) /);
  // A long word before the match is never cut so far that the match disappears.
  const solid = 'x'.repeat(300) + 'needle';
  const t = makeSnippet(solid, 300, ['needle']);
  assert.ok(t.snippet.includes('needle'));
  // Whitespace collapses; the snippet is plain text.
  assert.equal(makeSnippet('a\n\n\tb  needle', 6, ['needle']).snippet, 'a b needle');
});

test('searchNotes: every term must match; title hits rank first; limit and total are reported', () => {
  const notes = [
    { id: 'a.md', title: 'Garden', text: 'tomato and basil', fold: 'tomato and basil', mtimeMs: 1 },
    { id: 'b.md', title: 'Tomato soup', text: 'basil on top', fold: 'basil on top', mtimeMs: 2 },
    { id: 'c.md', title: 'Other', text: 'tomato tomato tomato', fold: 'tomato tomato tomato', mtimeMs: 3 },
    { id: 'big.md', title: 'Big', text: null, fold: null, mtimeMs: 4 },
  ];
  const r = searchNotes(notes, 'tomato basil');
  assert.deepEqual(r.results.map((x) => x.id), ['b.md', 'a.md']);
  assert.equal(r.results[0].inTitle, false, 'basil is only in the body of b');
  const one = searchNotes(notes, 'tomato');
  assert.deepEqual(one.results.map((x) => x.id), ['b.md', 'c.md', 'a.md']);
  assert.equal(one.results[1].n, 3);
  const lim = searchNotes(notes, 'tomato', { limit: 1 });
  assert.equal(lim.results.length, 1);
  assert.equal(lim.total, 3);
  assert.equal(lim.truncated, true);
  assert.equal(searchNotes(notes, 'big').results[0].id, 'big.md', 'unindexed bodies still match by title');
  assert.equal(searchNotes(notes, 'x', { limit: 1e9 }).results.length, 0);
  const many = Array.from({ length: 500 }, (_, i) => ({ id: `n${i}.md`, title: 'n', text: 'common', fold: 'common' }));
  assert.equal(searchNotes(many, 'common', { limit: 1e9 }).results.length, MAX_LIMIT);
});

test('searchNotes stays well under 100 ms on 3000 notes of a few KB', () => {
  const words = ['alpha', 'beta', 'gamma', 'delta', 'çalışma', 'İstanbul', 'note', 'link', 'graph', 'agent'];
  const notes = [];
  for (let i = 0; i < 3000; i++) {
    let t = '';
    for (let k = 0; k < 500; k++) t += words[(i * 7 + k * 13) % words.length] + ' ';
    notes.push({ id: `f/n${i}.md`, title: `Note ${i}`, text: t, fold: foldText(t), mtimeMs: i });
  }
  searchNotes(notes, 'warm up');
  // Best of five runs: the full suite runs test files in parallel, so one run can be preempted.
  for (const q of ['gamma', 'istanbul çalışma', 'zzz-not-there', 'no']) {
    let ms = Infinity;
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      searchNotes(notes, q);
      ms = Math.min(ms, performance.now() - t0);
    }
    assert.ok(ms < 100, `${q}: ${ms.toFixed(1)} ms`);
  }
});

// ---------------------------------------------------------------- vault + routes

const FILES = {
  'Home.md': '# Home\n\nThe ZEBRA crossing note.',
  'Projects/Plan.md': '---\ntitle: Plan\n---\nWe keep a zebra in the plan, and <script>alert(1)</script>.',
  'Gizli.md': '---\nprivate: true\n---\nzebra secret text',
  'Çalışma/Ders.md': 'İstanbul ders notu',
};

test('vault.search finds body text, never frontmatter, and hides private notes under hidePrivate', async () => {
  const t = mk(FILES);
  try {
    const open = createVault({ root: t.root });
    const r = await open.search('zebra');
    assert.deepEqual(r.results.map((x) => x.id).sort(), ['Gizli.md', 'Home.md', 'Projects/Plan.md']);
    assert.equal((await open.search('title')).total, 0, 'frontmatter keys are not body text');
    assert.equal((await open.search('istanbul')).results[0].id, 'Çalışma/Ders.md');
    const hidden = createVault({ root: t.root, hidePrivate: true });
    const h = await hidden.search('zebra');
    assert.deepEqual(h.results.map((x) => x.id).sort(), ['Home.md', 'Projects/Plan.md']);
    assert.ok(!JSON.stringify(h).includes('secret'));
  } finally { t.done(); }
});

test('/api/vault/search: clipped query and limit, snippets with ranges, no absolute paths', async () => {
  const t = mk(FILES);
  try {
    const routes = vaultRoutes(createVault({ root: t.root }));
    const r = await routes['/api/vault/search'](U('/api/vault/search?q=zebra&limit=1'));
    assert.equal(r.status, 200);
    assert.equal(r.headers['Cache-Control'], 'no-store');
    const d = body(r);
    assert.equal(d.results.length, 1);
    assert.equal(d.total, 3);
    assert.equal(d.truncated, true);
    const hit = d.results[0];
    assert.ok(hit.ranges.length >= 1);
    assert.equal(hit.snippet.slice(hit.ranges[0][0], hit.ranges[0][1]).toLowerCase(), 'zebra');
    assert.ok(!r.body.toString().includes(t.root), 'no absolute path in the response');
    const long = await routes['/api/vault/search'](U('/api/vault/search?q=' + 'z'.repeat(5000)));
    assert.equal(body(long).q.length, 200);
    const none = await routes['/api/vault/search'](U('/api/vault/search'));
    assert.deepEqual(body(none).results, []);
    const off = vaultRoutes(null);
    assert.equal((await off['/api/vault/search'](U('/api/vault/search?q=zebra'))).status, 404);
    assert.equal((await off['/api/vault/sessions'](U('/api/vault/sessions?path=Home.md'))).status, 404);
  } finally { t.done(); }
});

test('/api/vault/sessions: writers get the absolute spellings server-side; the response carries only the relative path', async () => {
  const t = mk(FILES);
  try {
    const seen = [];
    const writers = (abs) => { seen.push(...abs); return [{ id: 's1', harness: 'claude', title: 'Fix plan', ts: 5, n: 2 }]; };
    const routes = vaultRoutes(createVault({ root: t.root }), { writers });
    const r = await routes['/api/vault/sessions'](U('/api/vault/sessions?path=' + encodeURIComponent('Projects/Plan.md')));
    assert.equal(r.status, 200);
    const d = body(r);
    assert.equal(d.path, 'Projects/Plan.md');
    assert.deepEqual(d.sessions, [{ id: 's1', harness: 'claude', title: 'Fix plan', ts: 5, n: 2 }]);
    assert.ok(seen.includes(join(t.root, 'Projects', 'Plan.md')));
    assert.ok(seen.every((p) => isAbsolute(p)));
    assert.ok(!r.body.toString().includes(t.root));
    for (const bad of ['../x.md', '/etc/passwd', '.obsidian/a.md', 'img.png']) {
      const b = await routes['/api/vault/sessions'](U('/api/vault/sessions?path=' + encodeURIComponent(bad)));
      assert.ok(b.status === 400 || b.status === 404, bad);
      assert.ok(!b.body.toString().includes(t.root));
    }
    assert.equal((await routes['/api/vault/sessions'](U('/api/vault/sessions'))).status, 400);
    // Private notes read as not_found under hidePrivate, so nobody learns who wrote them.
    const hidden = vaultRoutes(createVault({ root: t.root, hidePrivate: true }), { writers });
    assert.equal((await hidden['/api/vault/sessions'](U('/api/vault/sessions?path=Gizli.md'))).status, 404);
    // A throwing writers() degrades to an empty list.
    const boom = vaultRoutes(createVault({ root: t.root }), { writers: () => { throw new Error('x'); } });
    assert.deepEqual(body(await boom['/api/vault/sessions'](U('/api/vault/sessions?path=Home.md'))).sessions, []);
  } finally { t.done(); }
});

test('insights.editsOf returns copies of the per-path edits, newest first', () => {
  const ins = createInsights({ now: () => 0 });
  const edit = (sid, ts, file) => ({ key: `${sid}:${ts}`, harness: 'claude', sessionId: sid, ts, type: 'tool', tool: { name: 'Edit', sig: 'e' + ts, files: [file] } });
  ins.observe(edit('a', 1000, '/srv/vault/n.md'));
  ins.observe(edit('b', 3000, '/srv/vault/n.md'));
  ins.observe(edit('a', 2000, '/srv/vault/n.md'));
  const list = ins.editsOf('/srv/vault/n.md');
  assert.deepEqual(list, [{ sid: 'b', ts: 3000 }, { sid: 'a', ts: 2000 }, { sid: 'a', ts: 1000 }]);
  list[0].sid = 'mutated';
  assert.equal(ins.editsOf('/srv/vault/n.md')[0].sid, 'b');
  assert.deepEqual(ins.editsOf('/srv/vault/other.md'), []);
  assert.deepEqual(ins.editsOf(null), []);
});
