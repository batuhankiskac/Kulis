// AC4: frontmatter and link parsing, Obsidian-style link resolution, edges and backlinks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createVault, parseFrontmatter, extractLinks } from '../src/core/vault.js';

function mk(files) {
  const base = mkdtempSync(join(tmpdir(), 'kulis-vp-'));
  const root = join(base, 'v');
  mkdirSync(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return { root: realpathSync(root), done: () => rmSync(base, { recursive: true, force: true }) };
}

test('AC4: parseFrontmatter handles scalars, inline lists and block lists', () => {
  const fm = parseFrontmatter('---\ntitle: My Note\ncount: 3\ndraft: true\ntags: [alpha, beta]\naliases:\n  - First Alias\n  - Second\n---\nbody');
  assert.equal(fm.title, 'My Note');
  assert.deepEqual(fm.tags, ['alpha', 'beta']);
  assert.deepEqual(fm.aliases, ['First Alias', 'Second']);
  assert.ok(fm.count == 3);
});

test('AC4: parseFrontmatter handles quoted scalars and a single-value tag/alias', () => {
  const fm = parseFrontmatter('---\ntitle: "Quoted: Title"\nalias: Solo\ntags: one\n---\n');
  assert.equal(fm.title, 'Quoted: Title');
  const tags = fm.tags;
  assert.ok(tags === 'one' || (Array.isArray(tags) && tags[0] === 'one'));
});

test('AC4: parseFrontmatter handles JSON frontmatter', () => {
  const fm = parseFrontmatter('---\n{"title":"Json Note","tags":["x","y"],"aliases":["JN"]}\n---\nbody');
  assert.equal(fm.title, 'Json Note');
  assert.deepEqual(fm.tags, ['x', 'y']);
  assert.deepEqual(fm.aliases, ['JN']);
});

test('AC4: parseFrontmatter returns null without frontmatter or when unparseable, never throws', () => {
  assert.equal(parseFrontmatter('no frontmatter here'), null);
  assert.equal(parseFrontmatter(''), null);
  for (const t of ['---\n{"a": \n---\n', '---\ntitle: [unclosed\n---\n', '---\nnever closed', '---\n\u0000\u0001\n---\n']) {
    assert.doesNotThrow(() => parseFrontmatter(t));
    const r = parseFrontmatter(t);
    assert.ok(r === null || typeof r === 'object');
  }
});

test('AC4: extractLinks finds wiki, embed and relative markdown links', () => {
  const links = extractLinks('A [[plain]] and [[target#Heading|Alias]] and ![[pic.png]] and [x](rel/y.md) end');
  const by = (k) => links.filter((l) => l.kind === k).map((l) => l.target);
  assert.deepEqual(by('wiki').sort(), ['plain', 'target']);
  assert.deepEqual(by('embed'), ['pic.png']);
  assert.deepEqual(by('md'), ['rel/y.md']);
});

test('AC4: extractLinks ignores fenced code, inline code and external URLs', () => {
  const body = [
    'real [[kept]]',
    '```',
    'fenced [[nope1]] [x](nope2.md)',
    '```',
    '~~~js',
    '[[nope3]]',
    '~~~',
    'inline `[[nope4]]` and ``[[nope5]]`` here',
    '[web](https://example.com/page.md) [mail](mailto:a@b.c) [proto](//cdn.example/x.md)',
    'after [[also-kept]]',
  ].join('\n');
  const targets = extractLinks(body).map((l) => l.target).sort();
  assert.deepEqual(targets, ['also-kept', 'kept']);
});

test('AC4: wikilink resolution order: exact path, then case-insensitive basename (shortest, then alphabetical), then alias', async () => {
  const t = mk({
    'src.md': [
      '[[docs/Guide]] [[guide]] [[Dup]] [[nick]] [[ghost]] [[Ünï]] [[folder/note.md]]',
    ].join(' '),
    'docs/Guide.md': 'x',
    'a/b/Guide.md': 'x',
    'a/Dup.md': 'x',
    'b/Dup.md': 'x',
    'Dup.md.bak.txt': 'ignored non-note',
    'people/Alice.md': '---\naliases: [nick]\n---\nx',
    ['unicode/Ünï.md'.normalize('NFD')]: 'x',
    'folder/note.md': 'x',
  });
  const v = createVault({ root: t.root });
  const links = (await v.note('src.md')).links;
  assert.ok(links.includes('docs/Guide.md'), 'exact path without extension');
  assert.ok(links.includes('folder/note.md'), 'exact path with extension');
  assert.ok(links.includes('people/Alice.md'), 'alias');
  assert.ok(links.includes('a/Dup.md'), 'tie: same length -> alphabetical');
  assert.ok(!links.includes('b/Dup.md'));
  assert.ok(links.some((l) => l.normalize('NFC') === 'unicode/Ünï.md'.normalize('NFC')), 'NFC basename match');
  assert.equal(links.length, new Set(links).size, 'deduplicated');
  assert.ok(!links.some((l) => /ghost/.test(l)), 'unresolved dropped');
  t.done();
});

test('AC4: basename tie prefers the shortest path', async () => {
  const t = mk({ 'src.md': '[[Topic]]', 'deep/er/Topic.md': 'x', 'one/Topic.md': 'x' });
  const v = createVault({ root: t.root });
  assert.deepEqual((await v.note('src.md')).links, ['one/Topic.md']);
  t.done();
});

test('AC4: case-insensitive basename match and heading/alias suffix are ignored when resolving', async () => {
  const t = mk({ 'src.md': '[[READme#Install|see this]]', 'docs/readme.md': 'x' });
  const v = createVault({ root: t.root });
  assert.deepEqual((await v.note('src.md')).links, ['docs/readme.md']);
  t.done();
});

test('AC4: relative markdown links resolve against the source note; embeds of images resolve', async () => {
  const t = mk({ 'dir/src.md': '[a](other.md) [b](../top.md) ![[pic.png]] [c](https://x.example/y.md)', 'dir/other.md': 'x', 'top.md': 'x', 'assets/pic.png': 'x' });
  const v = createVault({ root: t.root });
  const n = await v.note('dir/src.md');
  assert.ok(n.links.includes('dir/other.md'));
  assert.ok(n.links.includes('top.md'));
});

test('AC4: edges are deduplicated and backlinks mirror forward links', async () => {
  const t = mk({
    'a.md': '[[b]] [[b]] [[b#h]] [b](b.md) [[c]]',
    'b.md': '[[a]]',
    'c.md': 'none',
  });
  const v = createVault({ root: t.root });
  const idx = await v.index();
  const ids = idx.nodes.map((n) => n.id);
  const pairs = idx.edges.map(([i, j]) => `${ids[i]}>${ids[j]}`).sort();
  assert.deepEqual(pairs, ['a.md>b.md', 'a.md>c.md', 'b.md>a.md']);
  const a = await v.note('a.md');
  assert.deepEqual([...a.links].sort(), ['b.md', 'c.md']);
  assert.deepEqual(a.backlinks, ['b.md']);
  assert.deepEqual((await v.note('b.md')).backlinks, ['a.md']);
  assert.deepEqual((await v.note('c.md')).backlinks, ['a.md']);
  const degree = Object.fromEntries(idx.nodes.map((n) => [n.id, n.d]));
  assert.ok(degree['a.md'] >= 2);
  assert.ok(Number.isInteger(idx.nodes[0].g));
  for (const n of idx.nodes) assert.ok(Number.isInteger(n.m) && Number.isInteger(n.c) && n.c > 0 && n.c <= n.m, 'change and first-seen times');
  t.done();
});

test('AC4: index nodes carry title, group index per top folder, and groups list', async () => {
  const t = mk({ 'root.md': 'x', 'Alpha/one.md': '---\ntitle: Custom Title\n---\nx', 'Beta/two.md': 'x' });
  const v = createVault({ root: t.root });
  const idx = await v.index();
  assert.ok(Array.isArray(idx.groups));
  assert.ok(idx.groups.includes('Alpha') && idx.groups.includes('Beta'));
  const one = idx.nodes.find((n) => n.id === 'Alpha/one.md');
  assert.equal(one.t, 'Custom Title');
  assert.equal(idx.groups[one.g], 'Alpha');
  assert.equal(idx.tree.dirs.length, 2);
  t.done();
});

test('AC4: note() returns the whole body and scalar-only clipped frontmatter', async () => {
  const body = 'line\n'.repeat(1000);
  const t = mk({ 'n.md': `---\ntitle: T\nlist: [a, b]\nlong: ${'z'.repeat(2000)}\n---\n${body}` });
  const v = createVault({ root: t.root });
  const n = await v.note('n.md');
  assert.equal(n.path, 'n.md');
  assert.ok(n.body.includes(body));
  for (const val of Object.values(n.frontmatter)) assert.notEqual(typeof val, 'object', 'scalars only');
  assert.ok(String(n.frontmatter.long ?? '').length < 2000, 'long values are clipped');
  t.done();
});

test('AC4: file() returns bytes with a fixed content type', async () => {
  const t = mk({ 'a.png': Buffer.from([137, 80, 78, 71]), 'b.jpg': Buffer.from([1]), 'c.webp': Buffer.from([2]), 'd.gif': Buffer.from([3]) });
  const v = createVault({ root: t.root });
  const png = await v.file('a.png');
  assert.equal(png.type, 'image/png');
  assert.ok(Buffer.isBuffer(png.bytes));
  assert.equal((await v.file('c.webp')).type, 'image/webp');
  assert.equal((await v.file('d.gif')).type, 'image/gif');
  t.done();
});
