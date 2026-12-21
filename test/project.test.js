// Acceptance tests for A15 (project resolver). Spec only; the filesystem is a fake injected via readFile/stat.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createProjectResolver } from '../src/core/project.js';

// Fixture paths are written POSIX-style; R() gives the host spelling the resolver produces (on Windows /work/repo is
// <drive>:\work\repo), so the same cases run on every OS.
const R = (p) => path.resolve(p);

function fakeFs({ dirs = [], files = {} } = {}) {
  const f = { dirs: new Set(dirs), files: { ...files }, stats: 0, reads: 0, guards: [] };
  f.stat = (p) => {
    f.stats++;
    if (f.dirs.has(p)) return { isDirectory: () => true, isFile: () => false };
    if (p in f.files) return { isDirectory: () => false, isFile: () => true };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  f.readFile = (p) => { f.reads++; if (p in f.files) return f.files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  f.guard = (id, p) => { f.guards.push(id); return p; };
  return f;
}
const mk = (fs, extra = {}) => createProjectResolver({ guard: fs.guard, readFile: fs.readFile, stat: fs.stat, now: extra.now ?? (() => 0), ...extra });

test('A15 resolveProject walks up to the first .git directory', () => {
  const fs = fakeFs({ dirs: [R('/work/repo/.git'), R('/work/repo'), R('/work/repo/src')] });
  const r = mk(fs).resolveProject(R('/work/repo/src/deep/er'));
  assert.ok(r);
  assert.equal(r.root, R('/work/repo'));
  assert.equal(r.name, 'repo');
  assert.match(r.key, /^repo#[0-9a-f]{6}$/);
});

test('A15 same root gives the same key; different roots with one basename differ', () => {
  const fs = fakeFs({ dirs: [R('/a/app/.git'), R('/b/app/.git')] });
  const res = mk(fs);
  const k1 = res.resolveProject(R('/a/app/x')).key;
  assert.equal(res.resolveProject(R('/a/app/y/z')).key, k1);
  const k2 = res.resolveProject(R('/b/app')).key;
  assert.notEqual(k1, k2);
  assert.ok(k1.startsWith('app#') && k2.startsWith('app#'));
});

test('A15 a .git file (worktree) marks the root', () => {
  const fs = fakeFs({ dirs: [R('/work/wt/src')], files: { [R('/work/wt/.git')]: 'gitdir: /work/repo/.git/worktrees/wt\n' } });
  const r = mk(fs).resolveProject(R('/work/wt/src'));
  assert.equal(r.root, R('/work/wt'));
  assert.equal(r.name, 'wt');
});

test('A15 falls back to the cwd itself without a git root', () => {
  const fs = fakeFs({ dirs: [R('/scratch/thing')] });
  const r = mk(fs).resolveProject(R('/scratch/thing'));
  assert.ok(r);
  assert.equal(r.root, R('/scratch/thing'));
  assert.equal(r.name, 'thing');
  assert.match(r.key, /^thing#[0-9a-f]{6}$/);
});

test('A15 resolveBranch returns the hint without reading', () => {
  const fs = fakeFs({});
  assert.equal(mk(fs).resolveBranch(R('/work/repo'), 'hinted/branch'), 'hinted/branch');
  assert.equal(fs.reads, 0);
});

test('A15 resolveBranch reads HEAD: ref and detached sha', () => {
  const fs = fakeFs({ dirs: [R('/work/repo/.git')], files: { [R('/work/repo/.git/HEAD')]: 'ref: refs/heads/feature/x\n' } });
  const res = mk(fs);
  assert.equal(res.resolveBranch(R('/work/repo')), 'feature/x');
  const fs2 = fakeFs({ dirs: [R('/work/d/.git')], files: { [R('/work/d/.git/HEAD')]: '01234567' + '89abcdef01234567' + '89abcdef01234567\n' } });
  assert.equal(mk(fs2).resolveBranch(R('/work/d')), '@0123456');
});

test('A15 resolveBranch follows a worktree gitdir file', () => {
  const fs = fakeFs({
    dirs: [R('/work/repo/.git/worktrees/wt')],
    files: { [R('/work/wt/.git')]: 'gitdir: /work/repo/.git/worktrees/wt\n', [R('/work/repo/.git/worktrees/wt/HEAD')]: 'ref: refs/heads/wt-branch\n' },
  });
  assert.equal(mk(fs).resolveBranch(R('/work/wt')), 'wt-branch');
});

test('A15 resolveBranch caches for 30 s', () => {
  let t = 1000;
  const fs = fakeFs({ dirs: [R('/work/repo/.git')], files: { [R('/work/repo/.git/HEAD')]: 'ref: refs/heads/one\n' } });
  const res = mk(fs, { now: () => t });
  assert.equal(res.resolveBranch(R('/work/repo')), 'one');
  fs.files[R('/work/repo/.git/HEAD')] = 'ref: refs/heads/two\n';
  t += 29_000;
  assert.equal(res.resolveBranch(R('/work/repo')), 'one');
  t += 2_000;
  assert.equal(res.resolveBranch(R('/work/repo')), 'two');
});

test('A15 every read goes through guard("project-git", ...)', () => {
  const fs = fakeFs({ dirs: [R('/work/repo/.git')], files: { [R('/work/repo/.git/HEAD')]: 'ref: refs/heads/m\n' } });
  const res = mk(fs);
  res.resolveProject(R('/work/repo/a'));
  res.resolveBranch(R('/work/repo'));
  assert.ok(fs.guards.length > 0);
  assert.ok(fs.guards.every((id) => id === 'project-git'), fs.guards.join());
});

test('A15 a denying guard or failing reads give null and never throw', () => {
  const fs = fakeFs({ dirs: [R('/work/repo/.git')], files: { [R('/work/repo/.git/HEAD')]: 'ref: refs/heads/m\n' } });
  const denied = createProjectResolver({ guard: () => { throw new Error('denied'); }, readFile: fs.readFile, stat: fs.stat, now: () => 0 });
  assert.doesNotThrow(() => denied.resolveBranch(R('/work/repo')));
  assert.equal(denied.resolveBranch(R('/work/repo')), null);
  assert.doesNotThrow(() => denied.resolveProject(R('/work/repo')));
  const empty = mk(fakeFs({}));
  assert.equal(empty.resolveBranch(R('/nowhere')), null);
  for (const bad of [null, undefined, '', 42, {}]) {
    assert.doesNotThrow(() => empty.resolveProject(bad));
    assert.doesNotThrow(() => empty.resolveBranch(bad));
  }
  const garbage = fakeFs({ dirs: [R('/g/.git')], files: { [R('/g/.git/HEAD')]: '\u0000\u0001 nonsense' } });
  assert.doesNotThrow(() => mk(garbage).resolveBranch(R('/g')));
});

test('A15 fsAccess:false reads nothing and derives the key from cwd', () => {
  const fs = fakeFs({ dirs: [R('/work/repo/.git')], files: { [R('/work/repo/.git/HEAD')]: 'ref: refs/heads/m\n' } });
  const res = mk(fs, { fsAccess: false });
  const r = res.resolveProject(R('/work/repo/src'));
  assert.ok(r);
  assert.equal(r.name, 'src');
  assert.match(r.key, /^src#[0-9a-f]{6}$/);
  assert.equal(res.resolveProject(R('/work/repo/src')).key, r.key);
  assert.equal(res.resolveBranch(R('/work/repo/src'), 'h'), 'h');
  assert.equal(res.resolveBranch(R('/work/repo/src')), null);
  assert.equal(fs.stats + fs.reads + fs.guards.length, 0);
});

test('A15 results are cached in an LRU of 500 entries', () => {
  const dirs = [];
  for (let i = 0; i < 600; i++) dirs.push(R(`/w/p${i}/.git`));
  const fs = fakeFs({ dirs });
  const res = mk(fs);
  res.resolveProject(R('/w/p0'));
  const afterFirst = fs.stats;
  res.resolveProject(R('/w/p0'));
  assert.equal(fs.stats, afterFirst, 'repeat lookup must be served from cache');
  for (let i = 1; i < 600; i++) res.resolveProject(R(`/w/p${i}`));
  const before = fs.stats;
  const again = res.resolveProject(R('/w/p0'));
  assert.ok(fs.stats > before, 'oldest entry must have been evicted');
  assert.equal(again.root, R('/w/p0'));
  const recentBefore = fs.stats;
  res.resolveProject(R('/w/p599'));
  assert.equal(fs.stats, recentBefore, 'recent entries stay cached');
});
