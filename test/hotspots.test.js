/** hotspots: raw-path aggregation, conflict counts, shortening fallback, sorting, cap and rawConflicts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHotspots } from '../src/core/hotspots.js';
import { createInsights, CONFLICT_WINDOW_MS } from '../src/core/insights.js';

const T0 = Date.parse('2026-03-01T10:00:00Z');
const MIN = 60000;

test('aggregates raw paths across sessions with arrays and {files} results', () => {
  const sessions = [{ id: 's1', harness: 'claude' }, { id: 's2', harness: 'codex' }, { id: 's3' }];
  const data = {
    s1: [{ path: '/proj/a.js', edits: 2, firstTs: T0 + 10, lastTs: T0 + 30 }, { path: '/proj/b.js', edits: 1, firstTs: T0, lastTs: T0 }],
    s2: { files: [{ path: '/proj/a.js', edits: 3, firstTs: T0, lastTs: T0 + 50 }, { path: '/proj/c.js', edits: NaN, firstTs: 'x', lastTs: Infinity }] },
    s3: null,
  };
  const out = buildHotspots({ sessions, filesOf: (sid) => data[sid] });
  assert.equal(out.totalFiles, 3);
  assert.equal(out.truncated, false);
  const a = out.files.find((f) => f.path === '/proj/a.js');
  assert.deepEqual(a, {
    path: '/proj/a.js',
    edits: 5,
    sessions: 2,
    conflicts: 0,
    firstTs: T0,
    lastTs: T0 + 50,
    harnesses: ['claude', 'codex'],
  });
  const c = out.files.find((f) => f.path === '/proj/c.js');
  assert.deepEqual(c, {
    path: '/proj/c.js',
    edits: 0,
    sessions: 1,
    conflicts: 0,
    firstTs: null,
    lastTs: null,
    harnesses: ['codex'],
  });
  const b = out.files.find((f) => f.path === '/proj/b.js');
  assert.deepEqual(b.harnesses, ['claude']);
  // Sorted edits desc, lastTs desc, path asc.
  assert.deepEqual(out.files.map((f) => f.path), ['/proj/a.js', '/proj/b.js', '/proj/c.js']);
  // Invalid entries are skipped.
  const skipped = buildHotspots({ sessions, filesOf: () => [{ path: '' }, { edits: 5 }, null, { path: '/proj/z.js' }] });
  assert.equal(skipped.totalFiles, 1);
});

test('tolerates throwing or missing filesOf and skips duplicate session ids', () => {
  const calls = [];
  const out = buildHotspots({
    sessions: [{ id: 's1' }, { id: 's1' }, { id: 's2' }, null, { id: '' }],
    filesOf: (sid) => {
      calls.push(sid);
      if (sid === 's2') throw new Error('boom');
      return [{ path: '/proj/f.js', edits: 2, lastTs: T0 }];
    },
  });
  assert.deepEqual(calls, ['s1', 's2']);
  assert.equal(out.totalFiles, 1);
  assert.equal(out.files[0].sessions, 1);
  const none = buildHotspots({ sessions: [{ id: 's1' }] });
  assert.deepEqual(none, { files: [], totalFiles: 0, truncated: false });
  assert.deepEqual(buildHotspots(), { files: [], totalFiles: 0, truncated: false });
});

test('conflicts count once per matching row and path', () => {
  const sessions = [{ id: 's1', harness: 'claude' }, { id: 's2', harness: 'claude' }];
  const filesOf = () => [{ path: '/proj/a.js', edits: 1, lastTs: T0 }];
  const conflicts = [
    { a: 's1', b: 's2', path: '/proj/a.js', lastTs: T0 },
    { a: 's2', b: 's1', path: '/proj/a.js', lastTs: T0 + 1 },
    { a: 's1', b: 'other', path: '/proj/a.js', lastTs: T0 + 2 },
    { a: 'x', b: 'y', path: '/proj/a.js', lastTs: T0 + 3 },
    { a: 's1', b: 's2', path: '/proj/other.js', lastTs: T0 },
    { a: 's1', b: 's2', path: '', lastTs: T0 },
    null,
  ];
  const snapshot = JSON.stringify(conflicts);
  const out = buildHotspots({ sessions, filesOf, conflicts });
  assert.equal(out.files[0].conflicts, 3);
  assert.equal(JSON.stringify(conflicts), snapshot);
  // Conflicts involving none of the given sessions are ignored.
  const none = buildHotspots({ sessions, filesOf, conflicts: [{ a: 'x', b: 'y', path: '/proj/a.js', lastTs: T0 }] });
  assert.equal(none.files[0].conflicts, 0);
});

test('shortens output paths, falls back on throw and clips raw paths at 2000 chars', () => {
  const raw = `/proj/${'a'.repeat(50)}/file.js`;
  const out = buildHotspots({
    sessions: [{ id: 's1' }],
    filesOf: () => [{ path: raw, edits: 1, lastTs: T0 }, { path: '/proj/boom.js', edits: 2, lastTs: T0 }],
    shorten: (p) => {
      if (p === '/proj/boom.js') throw new Error('nope');
      return p.split('/').pop();
    },
  });
  const byRaw = Object.fromEntries(out.files.map((f) => [f.path, f]));
  assert.ok(byRaw['file.js']);
  assert.ok(byRaw['/proj/boom.js']);
  const long = `/proj/${'b'.repeat(2100)}`;
  const clipped = buildHotspots({ sessions: [{ id: 's1' }], filesOf: () => [{ path: long, edits: 1 }] });
  assert.equal(clipped.files[0].path.length, 2000);
  // shorten returning a non-string also falls back to the raw path.
  const fallback = buildHotspots({ sessions: [{ id: 's1' }], filesOf: () => [{ path: raw, edits: 1 }], shorten: () => 7 });
  assert.equal(fallback.files[0].path, raw);
});

test('sorting breaks ties by edits, lastTs then path and caps maxFiles', () => {
  const sessions = [{ id: 's1' }];
  const list = [
    { path: '/b.js', edits: 2, lastTs: T0 + 5 },
    { path: '/a.js', edits: 2, lastTs: T0 + 5 },
    { path: '/c.js', edits: 2, lastTs: T0 + 9 },
    { path: '/d.js', edits: 2, lastTs: null },
    { path: '/e.js', edits: 5, lastTs: T0 },
  ];
  const out = buildHotspots({ sessions, filesOf: () => list, maxFiles: 3 });
  assert.equal(out.totalFiles, 5);
  assert.equal(out.truncated, true);
  assert.deepEqual(out.files.map((f) => f.path), ['/e.js', '/c.js', '/a.js']);
  const zero = buildHotspots({ sessions, filesOf: () => list, maxFiles: 0 });
  assert.deepEqual(zero.files, []);
  assert.equal(zero.totalFiles, 5);
  assert.equal(zero.truncated, true);
  // Input list is not mutated.
  assert.deepEqual(list.map((f) => f.path), ['/b.js', '/a.js', '/c.js', '/d.js', '/e.js']);
});

test('rawConflicts returns raw active conflict paths newest first, conflicts() stays shortened', () => {
  let now = T0 + 2 * MIN;
  const ins = createInsights({ now: () => now, shorten: (p) => p.split('/').pop() });
  const edit = (sid, ts, file) => ({
    key: `${sid}:${ts}`,
    harness: 'claude',
    sessionId: sid,
    ts,
    type: 'tool',
    tool: { name: 'Edit', files: [file], sig: `e${ts}` },
  });
  ins.observe(edit('a', T0, '/proj/one.js'));
  ins.observe(edit('b', T0 + MIN, '/proj/one.js'));
  ins.observe(edit('c', T0 + 30 * 1000, '/proj/two.js'));
  ins.observe(edit('d', T0 + 2 * MIN, '/proj/two.js'));
  const raw = ins.rawConflicts();
  assert.deepEqual(raw.map((c) => [c.a, c.b, c.path]), [
    ['c', 'd', '/proj/two.js'],
    ['a', 'b', '/proj/one.js'],
  ]);
  assert.equal(raw[0].lastTs, T0 + 2 * MIN);
  assert.deepEqual(ins.conflicts().map((c) => c.path), ['two.js', 'one.js']);
  // Raw paths are copies the caller may mutate.
  raw[0].path = 'mutated';
  assert.equal(ins.rawConflicts()[0].path, '/proj/two.js');
  // Same window as conflicts().
  assert.deepEqual(ins.rawConflicts(T0 + CONFLICT_WINDOW_MS + 5 * MIN), []);
});
