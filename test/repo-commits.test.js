// Repo/commit timeline + read-only reflog access (spec section 5): safe.js guard, project.js
// readReflog, core/repo-commits parseReflog/createRepoCommits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertReadable } from '../src/adapters/safe.js';
import { createProjectResolver } from '../src/core/project.js';
import { parseReflog, createRepoCommits } from '../src/core/repo-commits.js';

const BASE_S = 1700000000;
const BASE_MS = BASE_S * 1000;
const deniedErr = (e) => e instanceof Error && e.code === 'KULIS_DENIED';
const sha = (ch) => ch.repeat(40);

function line({ old = sha('0'), neu, name = 'Alice Example', email = 'alice@example.test', sec, tz = '+0000', msg = '' }) {
  return `${old} ${neu} ${name} <${email}> ${sec} ${tz}\t${msg}`;
}

function reflogText(entries) {
  return [...entries].sort((a, b) => a.sec - b.sec).map(line).join('\n') + '\n';
}

function fakeFs({ dirs = [], files = {} } = {}) {
  const f = { dirs: new Set(dirs), files: { ...files }, reads: [], guards: [] };
  f.stat = (p) => {
    if (f.dirs.has(p)) return { isDirectory: () => true, isFile: () => false };
    if (p in f.files) return { isDirectory: () => false, isFile: () => true };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  f.readFile = (p, max) => {
    f.reads.push([p, max]);
    if (p in f.files) return f.files[p];
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  f.guard = (id, p) => {
    f.guards.push([id, p]);
    return p;
  };
  return f;
}

// Fixture paths are written POSIX-style; R() gives the host spelling the resolver produces (on Windows /work is
// <drive>:\work), so the resolver cases run on every OS.
const R = (p) => path.resolve(p);

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-reflog-'));

// ---------------------------------------------------------------- parseReflog

test('parseReflog parses kinds, newest first, clips messages, and never leaks identity', () => {
  const now = BASE_MS + 3600 * 1000;
  const text = [
    line({ neu: sha('a'), sec: BASE_S, name: 'Alice One', email: 'alice1@example.test', msg: 'commit (initial): first' }),
    line({ neu: sha('b'), sec: BASE_S + 600, name: 'Bob Two', email: 'bob2@example.test', msg: 'checkout: moving from main to feature/x' }),
    line({ neu: sha('c'), sec: BASE_S + 1200, name: 'Carol Three', email: 'carol3@example.test', msg: 'commit: second' }),
    line({ neu: sha('d'), sec: BASE_S + 1800, msg: 'merge feature/x: Fast-forward' }),
    line({ neu: sha('e'), sec: BASE_S + 2400, msg: 'reset: moving to HEAD~1' }),
    line({ neu: sha('f'), sec: BASE_S + 3000, msg: 'pull origin main: Fast-forward' }),
  ].join('\n') + '\n';
  const out = parseReflog(text, { now });
  assert.equal(out.length, 6);
  assert.deepEqual(out.map((e) => e.kind), ['other', 'reset', 'merge', 'commit', 'checkout', 'commit']);
  assert.deepEqual(Object.keys(out[5]).sort(), ['kind', 'message', 'sha', 'short', 'ts']);
  assert.deepEqual(out[5], {
    sha: sha('a'),
    short: 'aaaaaaa',
    ts: BASE_S * 1000,
    message: 'commit (initial): first',
    kind: 'commit',
  });
  assert.equal(out[0].sha, sha('f'));
  assert.equal(out[0].short, 'ffffff' + 'f');
  assert.equal(out[0].ts, (BASE_S + 3000) * 1000);
  assert.equal(out[0].message, 'pull origin main: Fast-forward');

  const blob = JSON.stringify(out);
  for (const secret of ['Alice', 'Bob', 'Carol', 'example.test']) {
    assert.equal(blob.includes(secret), false, `identity leaked: ${secret}`);
  }
});

test('parseReflog classifies commit (merge), accepts CRLF, and sorts out-of-order timestamps newest first', () => {
  const text = [
    line({ neu: sha('1'), sec: BASE_S + 300, msg: 'commit (merge): merge branch' }),
    line({ neu: sha('2'), sec: BASE_S + 100, msg: 'commit: oldest' }),
    line({ neu: sha('3'), sec: BASE_S + 200, msg: 'commit: middle' }),
    line({ neu: sha('4'), sec: BASE_S + 400, msg: 'reset: moving to abc' }).replace('\n', '') + '\r\n',
  ].join('\n');
  const out = parseReflog(text, { now: BASE_MS + 600000 });
  assert.deepEqual(out.map((e) => e.ts), [
    (BASE_S + 400) * 1000,
    (BASE_S + 300) * 1000,
    (BASE_S + 200) * 1000,
    (BASE_S + 100) * 1000,
  ]);
  assert.equal(out[1].kind, 'merge');
  assert.equal(out[0].kind, 'reset');
});

test('parseReflog skips malformed, absurd and future lines and never throws on garbage/giant input', () => {
  const now = BASE_MS + 1000;
  const good = line({ neu: sha('a'), sec: BASE_S, msg: 'commit: ok' });
  const bad = [
    '',
    'not a reflog line',
    line({ neu: 'abc', sec: BASE_S, msg: 'commit: bad sha' }),
    line({ neu: sha('b'), sec: BASE_S, msg: 'commit: bad identity' }).replace(' <alice@example.test>', ' alice@example.test'),
    line({ neu: sha('c'), sec: BASE_S, msg: 'commit: bad tz' }).replace(' +0000\t', ' +9999\t'),
    line({ neu: sha('d'), sec: BASE_S + 3600, msg: 'commit: future' }),
    line({ neu: sha('e'), sec: 10, msg: 'commit: absurd' }),
    good.replace('\t', ' '),
  ];
  assert.deepEqual(parseReflog(bad.join('\n'), { now }), []);
  assert.equal(parseReflog([good, ...bad].join('\n'), { now }).length, 1);

  for (const garbage of [null, undefined, 42, {}, '', 'x'.repeat(2_000_000), ('garbage\n').repeat(6000)]) {
    assert.doesNotThrow(() => parseReflog(garbage, { now }));
    assert.deepEqual(parseReflog(garbage, { now }), []);
  }
});

test('parseReflog dedupes identical entries, caps entries by limit, and clips message to 120 chars', () => {
  const now = BASE_MS + 3600 * 1000;
  const l1 = line({ neu: sha('a'), sec: BASE_S + 100, msg: 'commit: one' });
  const l2 = line({ neu: sha('b'), sec: BASE_S + 200, msg: 'commit: two' });
  const l3 = line({ neu: sha('c'), sec: BASE_S + 300, msg: 'commit: three' });
  const deduped = parseReflog([l1, l1, l2, l2, l3].join('\n'), { now });
  assert.deepEqual(deduped.map((e) => e.message), ['commit: three', 'commit: two', 'commit: one']);

  assert.deepEqual(parseReflog([l1, l2, l3].join('\n'), { now, limit: 2 }).map((e) => e.message), [
    'commit: three',
    'commit: two',
  ]);
  assert.deepEqual(parseReflog([l1, l2, l3].join('\n'), { now, limit: 0 }), []);

  const long = parseReflog(line({ neu: sha('d'), sec: BASE_S + 400, msg: 'commit: ' + 'x'.repeat(400) }), { now });
  assert.equal(long.length, 1);
  assert.ok(long[0].message.length <= 120, String(long[0].message.length));
  assert.ok(long[0].message.startsWith('commit: xxx'));
});

// ---------------------------------------------------------------- createRepoCommits snapshot

function snap({ sessions = [], lines = [], projects, at = BASE_MS + 3600 * 1000, options = {}, readReflog } = {}) {
  const reader = createRepoCommits({ now: () => BASE_MS, ...options });
  const text = reflogText(lines);
  return reader.snapshot({
    at,
    projects: projects ?? [{ key: 'p#1', name: 'p', root: '/repo/p', branch: 'main' }],
    sessions,
    readReflog: readReflog ?? (() => text),
  });
}

test('snapshot matches nearest same-project sessions +/-30 min, omits empty projects, and never leaks root/identity', () => {
  const root = '/private/demo/app-repo';
  const appKey = 'app#abc123';
  const lines = [
    { neu: sha('a'), sec: BASE_S, msg: 'commit (initial): init' },
    { neu: sha('b'), sec: BASE_S + 600, msg: 'checkout: moving from main to feature/x' },
    { neu: sha('c'), sec: BASE_S + 1200, msg: 'commit: work' },
    { neu: sha('d'), sec: BASE_S + 1800, msg: 'merge feature/x: Fast-forward' },
  ];
  const sessions = [
    { id: 'sess-1', harness: 'claude', projectKey: appKey, startedAt: BASE_MS, lastActivityAt: BASE_MS + 900_000, status: 'finished' },
    { id: 'sess-other', harness: 'omp', projectKey: 'other#111111', startedAt: BASE_MS, lastActivityAt: BASE_MS + 3600_000, status: 'finished' },
  ];
  const res = createRepoCommits({ now: () => BASE_MS + 3600_000 }).snapshot({
    at: BASE_MS + 3600_000,
    projects: [
      { key: appKey, name: 'app', root, branch: 'feature/x' },
      { key: 'empty#222222', name: 'empty', root: '/private/demo/empty', branch: null },
    ],
    sessions,
    readReflog: (r) => (r === root ? reflogText(lines) : null),
  });
  assert.equal(res.generatedAt, BASE_MS + 3600_000);
  assert.equal(res.total, 4);
  assert.equal(res.projects.length, 1);
  const p = res.projects[0];
  assert.equal(p.key, appKey);
  assert.equal(p.name, 'app');
  assert.equal(p.branch, 'feature/x');
  assert.deepEqual(p.commits.map((c) => c.kind), ['merge', 'commit', 'checkout', 'commit']);

  const [merge, commit, checkout, initial] = p.commits;
  assert.deepEqual(merge.matched, { id: 'sess-1', harness: 'claude', distanceMs: 900_000 });
  assert.deepEqual(commit.matched, { id: 'sess-1', harness: 'claude', distanceMs: 300_000 });
  assert.equal(initial.matched.distanceMs, 0);
  assert.equal(checkout.matched, null);
  assert.equal(checkout.ref, 'feature/x');
  assert.equal('ref' in commit, false);

  const blob = JSON.stringify(res);
  for (const leak of [root, '/private/demo/empty', 'Alice', 'example.test']) {
    assert.equal(blob.includes(leak), false, `leaked ${leak}`);
  }
});

test('snapshot matching respects the +/-30 min boundary (inclusive) and picks the latest start on ties', () => {
  const intervalStart = BASE_MS;
  const intervalEnd = BASE_MS + 60_000;
  const sessions = [{ id: 'A', harness: 'claude', projectKey: 'p#1', startedAt: intervalStart, lastActivityAt: intervalEnd }];

  const boundary = snap({
    sessions,
    lines: [
      { neu: sha('1'), sec: BASE_S - 1860, msg: 'commit: too early' },
      { neu: sha('2'), sec: BASE_S - 1800, msg: 'commit: exact before' },
      { neu: sha('3'), sec: BASE_S + 1860, msg: 'commit: exact after' },
      { neu: sha('4'), sec: BASE_S + 1861, msg: 'commit: too late' },
    ],
  });
  const byMsg = Object.fromEntries(boundary.projects[0].commits.map((c) => [c.message, c]));
  assert.equal(byMsg['commit: too early'].matched, null);
  assert.deepEqual(byMsg['commit: exact before'].matched, { id: 'A', harness: 'claude', distanceMs: 1_800_000 });
  assert.deepEqual(byMsg['commit: exact after'].matched, { id: 'A', harness: 'claude', distanceMs: 1_800_000 });
  assert.equal(byMsg['commit: too late'].matched, null);

  const tie = snap({
    sessions: [
      { id: 'A', harness: 'claude', projectKey: 'p#1', startedAt: BASE_MS, lastActivityAt: BASE_MS + 600_000 },
      { id: 'B', harness: 'omp', projectKey: 'p#1', startedAt: BASE_MS + 120_000, lastActivityAt: BASE_MS + 600_000 },
    ],
    lines: [{ neu: sha('5'), sec: BASE_S + 300, msg: 'commit: inside both' }],
  });
  assert.deepEqual(tie.projects[0].commits[0].matched, { id: 'B', harness: 'omp', distanceMs: 0 });
});

test('snapshot matches only commit/merge kinds and tolerates malformed sessions', () => {
  const sessions = [
    { id: 'A', projectKey: 'p#1', startedAt: BASE_MS, lastActivityAt: BASE_MS + 600_000 },
    { id: 'bad' },
    { id: 'no-key', projectKey: '', startedAt: BASE_MS, lastActivityAt: BASE_MS + 1 },
    null,
  ];
  const res = snap({
    sessions,
    lines: [
      { neu: sha('a'), sec: BASE_S + 60, msg: 'commit: subject' },
      { neu: sha('b'), sec: BASE_S + 120, msg: 'merge topic: done' },
      { neu: sha('c'), sec: BASE_S + 180, msg: 'checkout: moving from main to topic' },
      { neu: sha('d'), sec: BASE_S + 240, msg: 'reset: moving to HEAD~1' },
      { neu: sha('e'), sec: BASE_S + 300, msg: 'pull origin main: Fast-forward' },
    ],
  });
  const commits = res.projects[0].commits;
  const matched = Object.fromEntries(commits.map((c) => [c.kind, c.matched]));
  assert.ok(matched.commit && matched.commit.id === 'A' && matched.commit.harness === null);
  assert.ok(matched.merge && matched.merge.id === 'A');
  assert.equal(matched.checkout, null);
  assert.equal(matched.reset, null);
  assert.equal(matched.other, null);
  const merge = commits.find((c) => c.kind === 'merge');
  assert.equal(merge.ref, 'topic');
  const reset = commits.find((c) => c.kind === 'reset');
  assert.equal(reset.ref, 'HEAD~1');
});

test('snapshot prefers projects with newer lastTs when candidates exceed maxProjects', () => {
  const projects = Array.from({ length: 5 }, (_, i) => ({
    key: `p${i}#x`, name: `p${i}`, root: `/r/p${i}`, branch: 'main',
    lastTs: i === 4 ? BASE_MS + 60 * 60_000 : i,
  }));
  const reader = createRepoCommits({ now: () => BASE_MS, maxProjects: 1 });
  const res = reader.snapshot({
    at: BASE_MS + 3600 * 1000,
    projects,
    sessions: [],
    readReflog: (root) => reflogText([
      { neu: sha('a'), sec: root.endsWith('p4') ? BASE_S + 500 : BASE_S + 100, msg: `commit: ${root.slice(-2)}` },
    ]),
  });
  assert.equal(res.projects.length, 1);
  assert.equal(res.projects[0].key, 'p4#x');
});

test('snapshot bounds projects/commits, sorts by latest commit desc, and sums total', () => {
  const two = snap({
    projects: [
      { key: 'older#1', name: 'older', root: '/r/older', branch: 'main' },
      { key: 'newer#2', name: 'newer', root: '/r/newer', branch: 'main' },
    ],
    readReflog: (root) =>
      reflogText(
        root === '/r/older'
          ? [{ neu: sha('a'), sec: BASE_S + 100, msg: 'commit: old' }]
          : [{ neu: sha('b'), sec: BASE_S + 500, msg: 'commit: new' }],
      ),
  });
  assert.deepEqual(two.projects.map((p) => p.key), ['newer#2', 'older#1']);
  assert.equal(two.total, 2);

  const capped = snap({
    options: { maxProjects: 2, maxPerProject: 2 },
    projects: [
      { key: 'p1#1', name: 'p1', root: '/r/1', branch: 'main' },
      { key: 'p2#2', name: 'p2', root: '/r/2', branch: 'main' },
      { key: 'p3#3', name: 'p3', root: '/r/3', branch: 'main' },
    ],
    readReflog: (root) => {
      const idx = Number(root.slice(-1));
      return reflogText(
        [100, 200, 300, 400, 500].map((off, i) => ({
          neu: sha(['a', 'b', 'c', 'd', 'e'][i]),
          sec: BASE_S + idx * 1000 + off,
          msg: `commit: ${['one', 'two', 'three', 'four', 'five'][i]}`,
        })),
      );
    },
  });
  assert.equal(capped.projects.length, 2);
  assert.deepEqual(capped.projects.map((p) => p.key), ['p3#3', 'p2#2'], 'newest projects win regardless of order');
  for (const p of capped.projects) {
    assert.equal(p.commits.length, 2);
    assert.deepEqual(p.commits.map((c) => c.message), ['commit: five', 'commit: four']);
  }
  assert.equal(capped.total, 4);
});

test('snapshot caches parsed reflogs by root+branch for cacheMs and handles read errors without throwing', () => {
  let t = BASE_MS + 3600_000;
  const project = { key: 'p#1', name: 'p', root: '/r/p', branch: 'main' };
  const calls = [];
  let text = reflogText([{ neu: sha('a'), sec: BASE_S + 100, msg: 'commit: first' }]);
  const readReflog = (root) => {
    calls.push(root);
    return text;
  };
  const reader = createRepoCommits({ now: () => t, cacheMs: 15000 });
  const first = reader.snapshot({ at: t, projects: [project], readReflog });
  assert.equal(first.projects[0].commits[0].message, 'commit: first');
  assert.equal(calls.length, 1);

  text = reflogText([{ neu: sha('b'), sec: BASE_S + 200, msg: 'commit: second' }]);
  const cached = reader.snapshot({ at: t + 14999, projects: [project], readReflog });
  assert.equal(cached.projects[0].commits[0].message, 'commit: first');
  assert.equal(calls.length, 1);

  const refreshed = reader.snapshot({ at: t + 15001, projects: [project], readReflog });
  assert.equal(refreshed.projects[0].commits[0].message, 'commit: second');
  assert.equal(calls.length, 2);

  // A different branch is a different cache key.
  reader.snapshot({ at: t + 15001, projects: [{ ...project, branch: 'dev' }], readReflog });
  assert.equal(calls.length, 3);

  // cacheMs: 0 disables caching.
  const nocache = createRepoCommits({ now: () => t, cacheMs: 0 });
  nocache.snapshot({ at: t, projects: [project], readReflog });
  nocache.snapshot({ at: t, projects: [project], readReflog });
  assert.equal(calls.length, 5);

  // readReflog throwing / returning garbage degrades to an empty timeline.
  const broken = createRepoCommits({ now: () => t });
  const thrown = broken.snapshot({
    at: t,
    projects: [project],
    readReflog: () => {
      throw new Error('boom');
    },
  });
  assert.deepEqual(thrown, { generatedAt: t, total: 0, projects: [] });
  const garbage = broken.snapshot({ at: t, projects: [project], readReflog: () => 'garbage\nwithout\tformat' });
  assert.equal(garbage.total, 0);
  for (const bad of [null, undefined, 42, 'str', {}]) {
    assert.doesNotThrow(() => broken.snapshot(bad));
    assert.doesNotThrow(() => broken.snapshot({ projects: bad, sessions: bad, readReflog: bad }));
  }
});

test('snapshot keeps the reflog cache bounded', () => {
  let t = BASE_MS + 3600_000;
  const counts = new Map();
  const reader = createRepoCommits({ now: () => t, maxProjects: 1, cacheMs: 60000 });
  for (let i = 0; i < 10; i++) {
    const root = `/r/repo${i}`;
    reader.snapshot({
      at: t,
      projects: [{ key: `repo${i}#1`, name: `repo${i}`, root, branch: 'main' }],
      readReflog: (r) => {
        counts.set(r, (counts.get(r) || 0) + 1);
        return reflogText([{ neu: sha('a'), sec: BASE_S + 100, msg: 'commit: x' }]);
      },
    });
  }
  assert.equal(counts.get('/r/repo0'), 1);
  reader.snapshot({
    at: t,
    projects: [{ key: 'repo0#1', name: 'repo0', root: '/r/repo0', branch: 'main' }],
    readReflog: (r) => {
      counts.set(r, (counts.get(r) || 0) + 1);
      return reflogText([{ neu: sha('a'), sec: BASE_S + 100, msg: 'commit: x' }]);
    },
  });
  assert.equal(counts.get('/r/repo0'), 2, 'oldest root must have been evicted from the bounded cache');
});

// ---------------------------------------------------------------- safe.js project-reflog guard

test('project-reflog guard allows only plain/worktree reflog shapes and keeps project-git unchanged', () => {
  const root = tmpDir();
  try {
    const repo = path.join(root, 'repo');
    const git = path.join(repo, '.git');
    fs.mkdirSync(path.join(git, 'logs'), { recursive: true });
    const reflog = path.join(git, 'logs', 'HEAD');
    fs.writeFileSync(reflog, 'ok\n');
    const wtGit = path.join(git, 'worktrees', 'wt+x@1');
    fs.mkdirSync(path.join(wtGit, 'logs'), { recursive: true });
    const wtReflog = path.join(wtGit, 'logs', 'HEAD');
    fs.writeFileSync(wtReflog, 'ok\n');
    const env = { home: root };

    for (const p of [
      reflog,
      wtReflog,
      path.join(root, 'ghost', '.git', 'logs', 'HEAD'),
      path.join(root, 'oauth', 'repo', '.git', 'logs', 'HEAD'), // shape-only like project-git
    ]) {
      assert.doesNotThrow(() => assertReadable('project-reflog', p, env), p);
    }
    const denied = [
      path.join(git, 'HEAD'),
      path.join(git, 'config'),
      path.join(git, 'logs', 'HEAD.lock'),
      path.join(git, 'logs', 'other'),
      path.join(wtGit, 'config'),
      path.join(wtGit, 'logs', 'other'),
      path.join(root, 'repo/.git/worktrees/a/b/logs/HEAD'),
      path.join(root, '.gitconfig'),
      '/etc/passwd',
      'relative/.git/logs/HEAD',
      '.git/logs/HEAD',
      '',
      `${reflog}\0x`,
    ];
    for (const p of denied) assert.throws(() => assertReadable('project-reflog', p, env), deniedErr, p);

    assert.doesNotThrow(() => assertReadable('project-git', git, env));
    assert.doesNotThrow(() => assertReadable('project-git', path.join(git, 'HEAD'), env));
    assert.doesNotThrow(() => assertReadable('project-git', path.join(wtGit, 'HEAD'), env));
    assert.throws(() => assertReadable('project-git', reflog, env), deniedErr);
    assert.throws(() => assertReadable('project-reflog', path.join(git, 'HEAD'), env), deniedErr);
    for (const bad of [null, undefined, 42]) {
      assert.throws(() => assertReadable('project-reflog', bad, env), (e) => e instanceof Error);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project-reflog guard refuses symlink leaf, realpath shape escape, FIFO and >512 KiB', () => {
  const root = tmpDir();
  try {
    const env = { home: root };
    const repo = path.join(root, 'repo');
    const git = path.join(repo, '.git');
    fs.mkdirSync(path.join(git, 'logs'), { recursive: true });
    const reflog = path.join(git, 'logs', 'HEAD');
    fs.writeFileSync(reflog, 'x');

    // A symlinked leaf is refused even when it points at another valid reflog shape.
    const other = path.join(root, 'other');
    fs.mkdirSync(path.join(other, '.git', 'logs'), { recursive: true });
    const otherReflog = path.join(other, '.git', 'logs', 'HEAD');
    fs.writeFileSync(otherReflog, 'y');
    const linkDir = path.join(root, 'linkrepo', '.git', 'logs');
    fs.mkdirSync(linkDir, { recursive: true });
    const linkPath = path.join(linkDir, 'HEAD');
    fs.symlinkSync(otherReflog, linkPath);
    assert.throws(() => assertReadable('project-reflog', linkPath, env), deniedErr);

    // A symlinked parent that resolves to a non-reflog shape is refused by the realpath check.
    const escapeTarget = path.join(root, 'escape-target');
    fs.mkdirSync(path.join(escapeTarget, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(escapeTarget, 'logs', 'HEAD'), 'z');
    const escapeRepo = path.join(root, 'escape-repo');
    fs.mkdirSync(escapeRepo, { recursive: true });
    fs.symlinkSync(escapeTarget, path.join(escapeRepo, '.git'));
    assert.throws(() => assertReadable('project-reflog', path.join(escapeRepo, '.git', 'logs', 'HEAD'), env), deniedErr);

    // A symlinked parent that preserves the reflog shape is still allowed (/tmp, /var links).
    const parentLink = path.join(root, 'link-to-repo');
    fs.symlinkSync(repo, parentLink);
    assert.doesNotThrow(() => assertReadable('project-reflog', path.join(parentLink, '.git', 'logs', 'HEAD'), env));

    // FIFO refused without opening it.
    const fifoPath = path.join(root, 'fifo-repo', '.git', 'logs', 'HEAD');
    fs.mkdirSync(path.dirname(fifoPath), { recursive: true });
    // Windows has no FIFO at a file path (named pipes live under \\.\pipe\); Git for Windows' mkfifo writes an
    // ordinary file there, which the guard rightly accepts.
    if (process.platform !== 'win32') {
      execFileSync('mkfifo', [fifoPath]);
      assert.throws(() => assertReadable('project-reflog', fifoPath, env), deniedErr);
    }

    // 512 KiB cap (exact cap allowed, one byte over refused).
    fs.writeFileSync(reflog, 'a'.repeat(512 * 1024));
    assert.doesNotThrow(() => assertReadable('project-reflog', reflog, env));
    fs.appendFileSync(reflog, 'b');
    assert.throws(() => assertReadable('project-reflog', reflog, env), deniedErr);

    // A directory at the reflog path is not a regular file.
    const dirPath = path.join(root, 'dir-repo', '.git', 'logs', 'HEAD');
    fs.mkdirSync(dirPath, { recursive: true });
    assert.throws(() => assertReadable('project-reflog', dirPath, env), deniedErr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- project.js readReflog

test('resolver readReflog uses the remembered gitdir, project-reflog guard, 512 KiB reader cap and 15 s cache', () => {
  let t = 1000;
  const f = fakeFs({
    dirs: [R('/work/repo/.git')],
    files: {
      [R('/work/repo/.git/HEAD')]: 'ref: refs/heads/main\n',
      [R('/work/repo/.git/logs/HEAD')]: 'line1\n',
    },
  });
  const res = createProjectResolver({ guard: f.guard, readFile: f.readFile, stat: f.stat, now: () => t });
  res.resolveProject(R('/work/repo/src'));
  const before = f.guards.length;
  assert.equal(res.readReflog(R('/work/repo')), 'line1\n');
  const introduced = f.guards.slice(before);
  assert.ok(introduced.length > 0);
  assert.ok(introduced.every(([id]) => id === 'project-reflog'), JSON.stringify(introduced));
  assert.ok(introduced.some(([, p]) => p === R('/work/repo/.git/logs/HEAD')));
  assert.deepEqual(f.reads[f.reads.length - 1], [R('/work/repo/.git/logs/HEAD'), 512 * 1024]);

  f.files[R('/work/repo/.git/logs/HEAD')] = 'line2\n';
  t += 14999;
  assert.equal(res.readReflog(R('/work/repo')), 'line1\n');
  t += 2;
  assert.equal(res.readReflog(R('/work/repo')), 'line2\n');
});

test('resolver readReflog follows worktree gitdir files (remembered or freshly detected)', () => {
  const f = fakeFs({
    dirs: [R('/work/repo/.git/worktrees/wt'), R('/work/wt')],
    files: {
      [R('/work/wt/.git')]: 'gitdir: /work/repo/.git/worktrees/wt\n',
      [R('/work/repo/.git/worktrees/wt/HEAD')]: 'ref: refs/heads/wt\n',
      [R('/work/repo/.git/worktrees/wt/logs/HEAD')]: 'wt-log\n',
    },
  });
  const mk = () => createProjectResolver({ guard: f.guard, readFile: f.readFile, stat: f.stat, now: () => 1 });
  const remembered = mk();
  remembered.resolveProject(R('/work/wt'));
  assert.equal(remembered.readReflog(R('/work/wt')), 'wt-log\n');
  assert.ok(
    f.guards.some(([id, p]) => id === 'project-reflog' && p === R('/work/repo/.git/worktrees/wt/logs/HEAD')),
    JSON.stringify(f.guards),
  );

  // Without a prior resolveProject the gitdir is detected from the .git gitfile.
  const fresh = mk();
  assert.equal(fresh.readReflog(R('/work/wt')), 'wt-log\n');
});

test('resolver readReflog respects fsAccess:false, denies/errors to null, and never throws', () => {
  const f = fakeFs({
    dirs: [R('/work/repo/.git')],
    files: { [R('/work/repo/.git/logs/HEAD')]: 'x\n' },
  });
  const noFs = createProjectResolver({
    guard: f.guard,
    readFile: f.readFile,
    stat: f.stat,
    now: () => 1,
    fsAccess: false,
  });
  assert.equal(noFs.readReflog(R('/work/repo')), null);
  assert.equal(f.guards.length + f.reads.length, 0);

  const denied = createProjectResolver({
    guard: () => {
      throw new Error('denied');
    },
    readFile: f.readFile,
    stat: f.stat,
    now: () => 1,
  });
  assert.equal(denied.readReflog(R('/work/repo')), null);

  const throwing = createProjectResolver({
    guard: () => {},
    readFile: () => {
      throw new Error('boom');
    },
    stat: () => {
      throw new Error('boom');
    },
    now: () => 1,
  });
  assert.equal(throwing.readReflog(R('/work/repo')), null);

  const empty = createProjectResolver({ guard: f.guard, readFile: f.readFile, stat: f.stat, now: () => 1 });
  for (const bad of [null, undefined, '', 42, {}, 'relative/path', '/has\0nul']) {
    assert.doesNotThrow(() => empty.readReflog(bad));
    assert.equal(empty.readReflog(bad), null);
  }
});

test('resolver readReflog reads real plain/worktree reflogs and refuses symlink leaf and FIFO', () => {
  const root = tmpDir();
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, '.git', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(repo, '.git', 'logs', 'HEAD'), 'main-reflog\n');
    const res = createProjectResolver();
    assert.equal(res.resolveProject(path.join(repo, 'src')).root, repo);
    assert.equal(res.readReflog(repo), 'main-reflog\n');

    const wt = path.join(root, 'wt');
    const mainGit = path.join(root, 'main', '.git');
    const wtGit = path.join(mainGit, 'worktrees', 'wt');
    fs.mkdirSync(path.join(wtGit, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/wt\n');
    fs.writeFileSync(path.join(wtGit, 'logs', 'HEAD'), 'wt-reflog\n');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
    const res2 = createProjectResolver();
    assert.equal(res2.resolveProject(wt).root, wt);
    assert.equal(res2.readReflog(wt), 'wt-reflog\n');

    const sym = path.join(root, 'sym');
    fs.mkdirSync(path.join(sym, '.git', 'logs'), { recursive: true });
    fs.symlinkSync(path.join(repo, '.git', 'logs', 'HEAD'), path.join(sym, '.git', 'logs', 'HEAD'));
    assert.equal(createProjectResolver().readReflog(sym), null);

    const fifoRepo = path.join(root, 'fifo');
    fs.mkdirSync(path.join(fifoRepo, '.git', 'logs'), { recursive: true });
    const fifo = path.join(fifoRepo, '.git', 'logs', 'HEAD');
    execFileSync('mkfifo', [fifo]);
    assert.equal(createProjectResolver().readReflog(fifoRepo), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
