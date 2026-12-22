// AC2 + AC3 (walk caps, cache) + AC5 (hidePrivate): path guard and index walk over real temp vaults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createVault, VaultError } from '../src/core/vault.js';

function mk(files = {}) {
  const base = mkdtempSync(join(tmpdir(), 'kulis-vg-'));
  const root = join(base, 'vault');
  mkdirSync(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return { base, root: realpathSync(root), done: () => rmSync(base, { recursive: true, force: true }) };
}
const bad = (v, rel, code = 'bad_path') => assert.rejects(() => v.safeResolve(rel), (e) => e instanceof VaultError && e.code === code, JSON.stringify(rel));

test('AC2: safeResolve accepts plain notes and images and reports kind and size', async () => {
  const t = mk({ 'a.md': 'hello', 'sub/b.markdown': 'x', 'img/p.png': Buffer.from([1, 2, 3]) });
  const v = createVault({ root: t.root });
  const a = await v.safeResolve('a.md');
  assert.equal(a.kind, 'note');
  assert.equal(a.rel, 'a.md');
  assert.equal(a.size, 5);
  assert.equal((await v.safeResolve('sub/b.markdown')).kind, 'note');
  assert.equal((await v.safeResolve('img/p.png')).kind, 'image');
  t.done();
});

test('AC2: syntactic rejections', async () => {
  const t = mk({ 'a.md': 'x', 'a.svg': '<svg/>', '.hid/n.md': 'x', 'd/n.md': 'x' });
  const v = createVault({ root: t.root });
  for (const rel of ['a\0.md', 'd\\n.md', '/etc/passwd.md', '../a.md', 'd/../a.md', '%2e%2e/a.md', 'd/%2E%2E/a.md', '..%2fa.md',
    'd//n.md', '', '/', '.hid/n.md', 'd/.secret.md', '.env.md', 'a.svg', 'a.txt', 'a', 'a.pdf', 'a.js']) {
    await bad(v, rel);
  }
  await assert.rejects(() => v.safeResolve(42), VaultError);
  t.done();
});

test('AC2: all allowed image extensions resolve, svg does not', async () => {
  const t = mk({ 'a.png': 'x', 'b.jpg': 'x', 'c.jpeg': 'x', 'd.gif': 'x', 'e.webp': 'x', 'f.svg': 'x' });
  const v = createVault({ root: t.root });
  for (const n of ['a.png', 'b.jpg', 'c.jpeg', 'd.gif', 'e.webp']) assert.equal((await v.safeResolve(n)).kind, 'image');
  await bad(v, 'f.svg');
  t.done();
});

test('AC2: a missing file is not_found; a directory named like a note is not a regular file', async () => {
  const t = mk({ 'a.md': 'x' });
  mkdirSync(join(t.root, 'dir.md'));
  const v = createVault({ root: t.root });
  await bad(v, 'nope.md', 'not_found');
  await assert.rejects(() => v.safeResolve('dir.md'), (e) => e instanceof VaultError && ['bad_path', 'not_found'].includes(e.code));
  t.done();
});

test('AC2: file and directory symlinks that leave the root are rejected, inside ones are fine', async () => {
  const t = mk({ 'real.md': 'in', 'sub/in.md': 'in' });
  const outside = join(t.base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.md'), 'TOPSECRET');
  symlinkSync(join(outside, 'secret.md'), join(t.root, 'leak.md'));
  symlinkSync(outside, join(t.root, 'leakdir'));
  symlinkSync(join(t.root, 'real.md'), join(t.root, 'alias.md'));
  const v = createVault({ root: t.root });
  await assert.rejects(() => v.safeResolve('leak.md'), VaultError);
  await assert.rejects(() => v.safeResolve('leakdir/secret.md'), VaultError);
  const ok = await v.safeResolve('alias.md');
  assert.equal(ok.kind, 'note');
  t.done();
});

test('AC2: notes over 1 MB are too_large; images over 8 MB are too_large; just under passes', async () => {
  const t = mk({
    'big.md': Buffer.alloc(1024 * 1024 + 1, 97),
    'ok.md': Buffer.alloc(1024 * 1024, 97),
    'big.png': Buffer.alloc(8 * 1024 * 1024 + 1, 1),
    'ok.png': Buffer.alloc(8 * 1024 * 1024, 1),
  });
  const v = createVault({ root: t.root });
  await bad(v, 'big.md', 'too_large');
  await bad(v, 'big.png', 'too_large');
  assert.equal((await v.safeResolve('ok.md')).kind, 'note');
  assert.equal((await v.safeResolve('ok.png')).kind, 'image');
  t.done();
});

test('AC2: NFC non-ASCII and emoji names resolve (including an NFD request for an NFC file)', async () => {
  const folder = 'Çalışma Notları'.normalize('NFC');
  const t = mk({ [`${folder}/Güncel Ünite.md`.normalize('NFC')]: 'x', '📚 Books/Ideas 💡.md': 'y' });
  const v = createVault({ root: t.root });
  assert.equal((await v.safeResolve(`${folder}/Güncel Ünite.md`.normalize('NFC'))).kind, 'note');
  assert.equal((await v.safeResolve('📚 Books/Ideas 💡.md')).kind, 'note');
  t.done();
});

test('AC3: index skips dot entries and does not follow directory symlinks', async () => {
  const t = mk({ 'a.md': 'x', '.obsidian/c.md': 'x', 'sub/b.md': 'x', 'sub/.h.md': 'x' });
  const outside = join(t.base, 'out');
  mkdirSync(outside);
  writeFileSync(join(outside, 'o.md'), 'x');
  symlinkSync(outside, join(t.root, 'linked'));
  const v = createVault({ root: t.root });
  const idx = await v.index();
  const ids = idx.nodes.map((n) => n.id).sort();
  assert.deepEqual(ids, ['a.md', 'sub/b.md']);
  assert.equal(idx.truncated, false);
  t.done();
});

test('AC3: maxFiles caps the walk and sets truncated', async () => {
  const files = {};
  for (let i = 0; i < 12; i++) files[`n${i}.md`] = 'x';
  const t = mk(files);
  const v = createVault({ root: t.root, maxFiles: 5 });
  const idx = await v.index();
  assert.equal(idx.truncated, true);
  assert.ok(idx.nodes.length <= 5);
  assert.equal((await v.status()).truncated, true);
  t.done();
});

test('AC3: maxDepth caps the walk and sets truncated', async () => {
  const t = mk({ 'top.md': 'x', 'a/b/c/d/deep.md': 'x' });
  const v = createVault({ root: t.root, maxDepth: 2 });
  const idx = await v.index();
  assert.equal(idx.truncated, true);
  assert.ok(!idx.nodes.some((n) => n.id === 'a/b/c/d/deep.md'));
  assert.ok(idx.nodes.some((n) => n.id === 'top.md'));
  t.done();
});

test('AC3: no truncation when within caps', async () => {
  const t = mk({ 'a/b.md': 'x', 'c.md': 'x' });
  const v = createVault({ root: t.root });
  assert.equal((await v.index()).truncated, false);
  t.done();
});

test('AC3: notes are cached by mtime+size; only a changed note is re-read', async () => {
  const t = mk({ 'a.md': 'alpha', 'b.md': 'beta', 'c.md': 'gamma' });
  let reads = 0;
  const fs = { ...fsp, readFile: (...a) => { reads++; return fsp.readFile(...a); }, open: (...a) => { reads++; return fsp.open(...a); } };
  const v = createVault({ root: t.root, fs });
  await v.index();
  const first = reads;
  assert.ok(first >= 3);
  await v.index();
  assert.equal(reads, first, 'second index re-reads nothing');
  writeFileSync(join(t.root, 'b.md'), '# New Title\nbeta changed and longer');
  v.invalidate([join(t.root, 'b.md')]);
  const idx = await v.index();
  assert.ok(reads - first <= 1, `re-read at most the changed note, got ${reads - first}`);
  assert.equal(idx.nodes.find((n) => n.id === 'b.md').t, 'New Title');
  t.done();
});

test('AC3: unparseable frontmatter yields no metadata and never throws', async () => {
  const t = mk({
    'bad1.md': '---\ntitle: [unclosed\n  - : :\n\t\tbroken: {\n---\nbody',
    'bad2.md': '---\n{"a": \n---\nbody',
    'bad3.md': '---\nnever closed\nbody',
    'ok.md': 'plain',
  });
  const v = createVault({ root: t.root });
  const idx = await v.index();
  assert.equal(idx.nodes.length, 4);
  for (const rel of ['bad1.md', 'bad2.md', 'bad3.md']) {
    const n = await v.note(rel);
    assert.equal(typeof n.body, 'string');
    assert.equal(typeof n.frontmatter, 'object');
  }
  t.done();
});

test('AC3: invalidate returns the new rev and rev is a getter that increases', async () => {
  const t = mk({ 'a.md': 'x' });
  const v = createVault({ root: t.root });
  const r0 = v.rev;
  const r1 = v.invalidate([join(t.root, 'a.md')]);
  assert.ok(r1 > r0);
  assert.equal(v.rev, r1);
  const r2 = v.invalidate('rescan');
  assert.ok(r2 > r1);
  assert.equal((await v.status()).rev, r2);
  t.done();
});

test('AC5: by default private notes are in the tree, graph, and readable', async () => {
  const t = mk({
    'pub.md': 'see [[priv]]',
    'priv.md': '---\nvisibility: private\n---\nsecret body',
  });
  const v = createVault({ root: t.root });
  const idx = await v.index();
  assert.equal(idx.nodes.length, 2);
  assert.equal(idx.edges.length, 1);
  assert.deepEqual(idx.tree.notes.sort(), ['priv.md', 'pub.md']);
  assert.equal((await v.status()).hidden, 0);
  assert.match((await v.note('priv.md')).body, /secret body/);
  t.done();
});

test('AC5: hidePrivate hides every private marker from tree, nodes, edges, backlinks and reads', async () => {
  const t = mk({
    'pub.md': 'links [[a]] [[b]] [[c]] [[d]] [[e]]',
    'a.md': '---\nvisibility: private\n---\nA',
    'b.md': '---\nprivate: true\n---\nB',
    'c.md': '---\nkulis: private\n---\nC',
    'd.md': '---\ntags: [x, private]\n---\nD',
    'e.md': '---\ntags:\n  - private\n---\nE',
    'f.md': '---\nvisibility: public\n---\nlinks [[pub]]',
  });
  const v = createVault({ root: t.root, hidePrivate: true });
  const idx = await v.index();
  assert.deepEqual(idx.nodes.map((n) => n.id).sort(), ['f.md', 'pub.md']);
  assert.deepEqual(idx.tree.notes.sort(), ['f.md', 'pub.md']);
  assert.equal(idx.edges.length, 1);
  const st = await v.status();
  assert.equal(st.hidden, 5);
  assert.equal(typeof st.hidden, 'number');
  assert.equal(st.counts.notes, 2);
  for (const rel of ['a.md', 'b.md', 'c.md', 'd.md', 'e.md']) {
    await assert.rejects(() => v.note(rel), (e) => e instanceof VaultError && e.code === 'not_found', rel);
  }
  const pub = await v.note('pub.md');
  assert.deepEqual(pub.links, []);
  assert.deepEqual(pub.backlinks, ['f.md']);
  assert.ok(!JSON.stringify(idx).includes('private'));
  t.done();
});

test('R17-02 a note made private is not found by search while the rebuild that hides it runs', async () => {
  const { createVault } = await import('../src/core/vault.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-v17-'));
  try {
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(3, '0')}.md`), `# n${i}\nfiller\n`);
    fs.writeFileSync(path.join(root, 'd.md'), '# Diary\npublic text\n');
    const v = createVault({ root, hidePrivate: true });
    assert.deepEqual((await v.search('diary')).results.map((r) => r.id), ['d.md']);
    fs.writeFileSync(path.join(root, 'd.md'), '---\nprivate: true\n---\n# Diary\nbank pin hunter2 secretword\n');
    v.invalidate([path.join(root, 'd.md')]);
    let done = false;
    const building = v.index().then(() => { done = true; });
    while (!done) {
      assert.equal((await v.search('secretword')).results.length, 0, 'private text leaked during the rebuild');
      await new Promise((ok) => setImmediate(ok));
    }
    await building;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R17-03 a note swapped for a symlink out of the vault after the path check is not read', async () => {
  const { createVault, realFsSubset } = await import('../src/core/vault.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-v17t-'));
  const root = path.join(base, 'vault'); fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(base, 'secret.md'), 'OUTSIDE SECRET');
  fs.writeFileSync(path.join(root, 'sub', 'a.md'), '# a\n');
  // Stand-in for another process winning the race: swap right after the guard's lstat.
  const wrapped = { ...realFsSubset, async lstat(p) {
    const st = await realFsSubset.lstat(p);
    if (p.endsWith(path.join('sub', 'a.md'))) {
      fs.renameSync(path.join(root, 'sub'), path.join(root, 'sub-old'));
      fs.mkdirSync(path.join(root, 'sub'));
      fs.symlinkSync(path.join(base, 'secret.md'), path.join(root, 'sub', 'a.md'));
    }
    return st;
  } };
  try {
    const v = createVault({ root, fs: wrapped });
    await assert.rejects(v.note('sub/a.md'), (e) => e.code === 'not_found');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('R18-02 locate during the rebuild of a note made private is not_found (no parsed entry = hidden)', async () => {
  const { createVault } = await import('../src/core/vault.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-v18-'));
  try {
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(3, '0')}.md`), `# n${i}\n`);
    fs.writeFileSync(path.join(root, 'd.md'), '# Diary\npublic\n');
    const v = createVault({ root, hidePrivate: true });
    await v.index();
    fs.writeFileSync(path.join(root, 'd.md'), '---\nprivate: true\n---\n# Diary\nsecret\n');
    v.invalidate([path.join(root, 'd.md')]);
    let done = false;
    const b = v.index().then(() => { done = true; });
    let leaks = 0;
    while (!done) {
      try { await v.locate('d.md'); leaks++; } catch { /* expected */ }
      await new Promise((r) => setImmediate(r));
    }
    await b;
    assert.equal(leaks, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R18-03 a note swapped for a FIFO after the path check does not block the read', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const { createVault, realFsSubset } = await import('../src/core/vault.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-v18f-'));
  const p = path.join(root, 'a.md');
  fs.writeFileSync(p, '# a\n');
  const wrapped = { ...realFsSubset, async lstat(q) { const st = await realFsSubset.lstat(q); if (q.endsWith('a.md')) { fs.rmSync(q); execFileSync('mkfifo', [q]); } return st; } };
  try {
    const v = createVault({ root, fs: wrapped });
    await assert.rejects(v.note('a.md'), (e) => e.code === 'not_found');
  } finally {
    try { fs.closeSync(fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* no blocked reader */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a private marker given as a list (Obsidian list property) hides the note', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kulis-vault-list-'));
  try {
    const notes = ['private:\n  - true', 'visibility: [team, Private]', 'kulis:\n- private', '{"private": [[1]]}'];
    notes.forEach((fm, i) => writeFileSync(join(root, `l${i}.md`), `---\n${fm}\n---\nSECRET`));
    writeFileSync(join(root, 'open.md'), '---\nprivate: [false]\nvisibility: [team]\n---\nhello');
    const v = createVault({ root, hidePrivate: true });
    assert.deepEqual((await v.index()).nodes.map((n) => n.id), ['open.md']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
