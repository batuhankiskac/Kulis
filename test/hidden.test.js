import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeHiddenConfig,
  loadHiddenConfig,
  createHiddenFilter,
  filterArchivedStats,
  filterSessionArchive,
} from '../src/core/hidden.js';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-hidden-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('normalizeHiddenConfig handles object, array, JSON string, duplicates and warnings without paths', () => {
  const raw = {
    projects: ['  SecretRepo  ', 'secretrepo', 42, '', 'Other'],
    paths: [
      '/work/me/Private/',
      '/work/me/Private',
      'relative/path',
      '',
      '/tmp/bad\0path',
      'C:\\Work\\Repo\\',
    ],
  };
  const { config, warnings } = normalizeHiddenConfig(raw);
  assert.deepEqual(config.projects, ['SecretRepo', 'Other']);
  assert.deepEqual(config.paths, ['/work/me/Private', 'C:/Work/Repo']);
  assert.ok(warnings.length >= 3);
  const joined = warnings.join(' | ');
  assert.ok(!joined.includes('/work/me'));
  assert.ok(!joined.includes('relative'));
  assert.ok(!joined.includes('C:\\'));

  assert.deepEqual(normalizeHiddenConfig(['A', 'a', 'B']).config.projects, ['A', 'B']);
  assert.deepEqual(normalizeHiddenConfig({ projects: null, paths: null }).config, { projects: [], paths: [] });
  assert.deepEqual(normalizeHiddenConfig(null).config, { projects: [], paths: [] });

  const fromJson = normalizeHiddenConfig('\uFEFF{"projects":["JsonRepo"],"paths":["/x/y/../z/"]}');
  assert.deepEqual(fromJson.config, { projects: ['JsonRepo'], paths: ['/x/z'] });

  const bad = normalizeHiddenConfig('{nope');
  assert.deepEqual(bad.config, { projects: [], paths: [] });
  assert.ok(bad.warnings[0].includes('not valid JSON'));

  const scalar = normalizeHiddenConfig({ projects: 'x', paths: 'y' });
  assert.deepEqual(scalar.config, { projects: [], paths: [] });
  assert.equal(scalar.warnings.length, 2);

  const arrObj = normalizeHiddenConfig({ projects: { a: 1 } });
  assert.deepEqual(arrObj.config.projects, []);
  assert.ok(arrObj.warnings.some((w) => w.includes('projects must be an array')));
});

test('normalizeHiddenConfig caps and clips entries', () => {
  const projects = Array.from({ length: 105 }, (_, i) => `proj${i}`);
  const paths = Array.from({ length: 55 }, (_, i) => `/abs/path/${i}`);
  const { config, warnings } = normalizeHiddenConfig({ projects, paths });
  assert.equal(config.projects.length, 100);
  assert.equal(config.paths.length, 50);
  assert.ok(warnings.some((w) => w.includes('capped at 100')));
  assert.ok(warnings.some((w) => w.includes('capped at 50')));

  const longProject = 'p'.repeat(500);
  const longPath = `/a/${'b'.repeat(500)}`;
  const clipped = normalizeHiddenConfig({ projects: [longProject], paths: [longPath] }).config;
  assert.equal(clipped.projects[0].length, 120);
  assert.equal(clipped.paths[0].length, 300);

  const root = normalizeHiddenConfig({ paths: ['/', '/'] }).config;
  assert.deepEqual(root.paths, ['/']);
});

test('loadHiddenConfig missing file is silent and valid file loads', (t) => {
  const dir = tmpDir(t);
  const missing = loadHiddenConfig({ overridePath: path.join(dir, 'missing.json') });
  assert.deepEqual(missing.config, { projects: [], paths: [] });
  assert.deepEqual(missing.warnings, []);
  assert.equal(missing.error, null);

  const file = path.join(dir, 'hidden.json');
  fs.writeFileSync(file, JSON.stringify({ projects: ['Repo'], paths: ['/abs/secret'] }));
  const loaded = loadHiddenConfig({ overridePath: file });
  assert.equal(loaded.error, null);
  assert.deepEqual(loaded.config, { projects: ['Repo'], paths: ['/abs/secret'] });

  fs.writeFileSync(file, '\uFEFF["TopArray"]');
  const array = loadHiddenConfig({ overridePath: file });
  assert.deepEqual(array.config.projects, ['TopArray']);

  const fromHome = path.join(dir, '.config', 'kulis');
  fs.mkdirSync(fromHome, { recursive: true });
  fs.writeFileSync(path.join(fromHome, 'hidden.json'), JSON.stringify({ projects: ['HomeRepo'] }));
  const viaHome = loadHiddenConfig({ home: dir });
  assert.deepEqual(viaHome.config.projects, ['HomeRepo']);
});

test('loadHiddenConfig rejects symlink, directory, oversize and bad JSON without leaking paths', (t) => {
  const dir = tmpDir(t);
  const real = path.join(dir, 'real.json');
  fs.writeFileSync(real, JSON.stringify({ projects: ['Real'] }));
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(real, link);
  const sym = loadHiddenConfig({ overridePath: link });
  assert.notEqual(sym.error, null);
  assert.deepEqual(sym.config, { projects: [], paths: [] });
  assert.ok(!sym.warnings.join(' ').includes(dir));

  const asDir = loadHiddenConfig({ overridePath: dir });
  assert.notEqual(asDir.error, null);
  assert.deepEqual(asDir.config, { projects: [], paths: [] });

  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, `{"projects":["${'a'.repeat(70 * 1024)}"]}`);
  const over = loadHiddenConfig({ overridePath: big });
  assert.ok(over.error.includes('exceeds'));
  assert.deepEqual(over.config, { projects: [], paths: [] });

  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{oops');
  const bad = loadHiddenConfig({ overridePath: badJson });
  assert.ok(bad.error.includes('not valid JSON'));
  assert.ok(!bad.warnings.join(' ').includes(dir));

  const scalar = path.join(dir, 'scalar.json');
  fs.writeFileSync(scalar, '"text"');
  const sc = loadHiddenConfig({ overridePath: scalar });
  assert.ok(sc.error.includes('JSON object or array'));

  const withBadEntries = path.join(dir, 'entries.json');
  fs.writeFileSync(withBadEntries, JSON.stringify({ projects: [5, 'Good'], paths: ['rel'] }));
  const entries = loadHiddenConfig({ overridePath: withBadEntries });
  assert.equal(entries.error, null);
  assert.deepEqual(entries.config.projects, ['Good']);
  assert.ok(entries.warnings.length >= 2);
});

test('createHiddenFilter matches projects case-insensitively and paths at directory boundaries', () => {
  const filter = createHiddenFilter({
    projects: ['SecretRepo'],
    paths: ['/work/me/Private', 'C:\\Work\\Private'],
  });
  assert.equal(filter.hiddenCount, 3);
  assert.equal(filter.isHiddenProject('secretrepo'), true);
  assert.equal(filter.isHiddenProject('  SECRETREPO  '), true);
  assert.equal(filter.isHiddenProject('SecretRepo#abcdef'), true);
  assert.equal(filter.isHiddenProject('nested/SecretRepo'), true);
  assert.equal(filter.isHiddenProject('Visible'), false);
  assert.equal(filter.isHiddenProject(null), false);
  assert.equal(filter.isHiddenProject(42), false);

  assert.equal(filter.isHiddenCwd('/work/me/Private'), true);
  assert.equal(filter.isHiddenCwd('/work/me/private/sub/dir'), true);
  assert.equal(filter.isHiddenCwd('/work/me/Private/'), true);
  assert.equal(filter.isHiddenCwd('/work/me/Private2'), false);
  assert.equal(filter.isHiddenCwd('/work/me/Publication'), false);
  assert.equal(filter.isHiddenCwd('C:/Work/Private/sub'), true);
  assert.equal(filter.isHiddenCwd('c:\\work\\private'), true);
  assert.equal(filter.isHiddenCwd('C:/Work/Privateish'), false);
  assert.equal(filter.isHiddenCwd('/somewhere/SecretRepo'), true);
  assert.equal(filter.isHiddenCwd('relative/SecretRepo'), false);
  assert.equal(filter.isHiddenCwd(null), false);

  const root = createHiddenFilter({ paths: ['/'] });
  assert.equal(root.isHiddenCwd('/anything/here'), true);
  assert.equal(root.isHiddenCwd('relative'), false);

  const none = createHiddenFilter(null);
  assert.equal(none.hiddenCount, 0);
  assert.equal(none.isHiddenProject('anything'), false);
  assert.equal(none.isHiddenCwd('/anything'), false);
  assert.doesNotThrow(() => createHiddenFilter({ projects: ['x'] }).isHiddenProject(Symbol('nope')));
});

test('filterArchivedStats scrubs hidden buckets, cells, projects, model days and records without mutating input', () => {
  const archive = {
    tz: -180,
    days: {
      '2026-05-10': {
        claude: {
          calls: 5,
          tokens: 650,
          roots: 2,
          agents: 3,
          buckets: [
            [9, 'anthropic', 'm1', 'Visible', 100, 10, 20, 5, 0.1, 0.2, 2],
            [10, 'anthropic', 'm2', 'SecretRepo', 300, 40, 10, 0, 0.5, 0.6, 3],
          ],
          bp: [2, 2],
        },
        omp: {
          calls: 1,
          tokens: 50,
          roots: 1,
          agents: 1,
          buckets: [[11, 'openai', 'm3', 'secretrepo', 50, 0, 0, 0, 0, 0, 1]],
        },
      },
      '2026-05-11': {
        claude: {
          calls: 2,
          tokens: 80,
          roots: 1,
          agents: 2,
          buckets: [[8, 'anthropic', 'm1', 'Visible', 60, 20, 0, 0, 0.2, 0.2, 2]],
          bp: [2],
        },
      },
      '2026-05-12': {
        claude: { buckets: 'not-an-array', calls: 0, tokens: 0, roots: 0, agents: 0 },
      },
    },
    models: {
      '2026-05-10': {
        'claude|anthropic|m1': { n: 2, i: 100, o: 10, cr: 20, cw: 5 },
        'claude|anthropic|m2': { n: 3, i: 300, o: 40, cr: 10 },
      },
      '2026-05-11': { 'claude|anthropic|m1': { n: 2, i: 60, o: 20 } },
    },
    projects: {
      '2026-05-10': {
        'claude|Visible#123456|main': {
          pk: 'Visible#123456', br: 'main', nm: 'Visible', t: 135, u: 0.1, pc: 2, uc: 0, s: 1, a: 10, lt: 100,
        },
        'claude|SecretRepo#abcdef|main': {
          pk: 'SecretRepo#abcdef', br: 'main', nm: 'SecretRepo', t: 350, u: 0.5, pc: 3, uc: 0, s: 1, a: 10, lt: 120,
        },
      },
      '2026-05-11': {
        'claude|Visible#123456|main': {
          pk: 'Visible#123456', br: 'main', nm: 'Visible', t: 80, u: 0.2, pc: 2, uc: 0, s: 1, a: 5, lt: 110,
        },
      },
    },
    records: {
      longestSession: { id: 's1', harness: 'claude', project: 'Visible', durationMs: 1000 },
      bestCacheHit: { key: 'k', model: 'm', harness: 'claude', project: 'SecretRepo', rate: 0.9 },
      mostTokensDay: { day: '2026-05-10', tokens: 999 },
      streakBest: 4,
    },
  };
  const original = JSON.stringify(archive);
  const filter = createHiddenFilter({ projects: ['SecretRepo'] });
  const out = filterArchivedStats(archive, filter);

  assert.equal(JSON.stringify(archive), original, 'input must not be mutated');
  assert.equal(out.tz, -180);

  const day10 = out.days['2026-05-10'];
  assert.deepEqual(Object.keys(day10), ['claude']);
  const cell = day10.claude;
  assert.equal(cell.buckets.length, 1);
  assert.equal(cell.buckets[0][3], 'Visible');
  assert.equal(cell.calls, 2);
  assert.equal(cell.tokens, 135);
  assert.deepEqual(cell.bp, [2]);
  assert.equal(cell.roots, 2);
  assert.equal(day10.omp, undefined);

  const day11 = out.days['2026-05-11'];
  assert.equal(day11.claude.calls, 2);
  assert.equal(day11.claude.tokens, 80);
  assert.deepEqual(day11.claude.buckets[0], [8, 'anthropic', 'm1', 'Visible', 60, 20, 0, 0, 0.2, 0.2, 2]);
  assert.equal(out.days['2026-05-12'], undefined);

  assert.equal(out.models['2026-05-10'], undefined);
  assert.deepEqual(out.models['2026-05-11'], { 'claude|anthropic|m1': { n: 2, i: 60, o: 20 } });

  assert.deepEqual(Object.keys(out.projects['2026-05-10']), ['claude|Visible#123456|main']);
  assert.deepEqual(Object.keys(out.projects['2026-05-11']), ['claude|Visible#123456|main']);

  assert.deepEqual(out.records.longestSession, archive.records.longestSession);
  assert.equal(out.records.bestCacheHit, undefined);
  assert.deepEqual(out.records.mostTokensDay, archive.records.mostTokensDay);
  assert.equal(out.records.streakBest, 4);

  out.models['2026-05-11']['claude|anthropic|m1'].n = 999;
  out.days['2026-05-11'].claude.buckets[0][0] = 99;
  assert.equal(archive.models['2026-05-11']['claude|anthropic|m1'].n, 2);
  assert.equal(archive.days['2026-05-11'].claude.buckets[0][0], 8);
});

test('filterArchivedStats fails closed on malformed input and handles missing sections', () => {
  const filter = createHiddenFilter({ projects: ['Hidden'] });
  assert.doesNotThrow(() => filterArchivedStats(null, filter));
  assert.doesNotThrow(() => filterArchivedStats('nope', filter));
  const empty = filterArchivedStats(null, filter);
  assert.deepEqual(empty.days, {});
  assert.deepEqual(empty.models, {});
  assert.deepEqual(empty.projects, {});
  assert.deepEqual(empty.records, {});

  const malformed = {
    days: {
      bad: 5,
      '2026-01-01': {
        claude: { buckets: [null, 'x', [1, 2], [2, 'p', 'm', 'Hidden', 1, 1, 1, 1, 0, 0, 1]], bp: [1, 'z', 0, 0] },
      },
    },
    models: [],
    projects: 'nope',
    records: 7,
  };
  const out = filterArchivedStats(malformed, filter);
  assert.deepEqual(out.days, {});
  assert.deepEqual(out.models, {});
  assert.deepEqual(out.projects, {});
  assert.deepEqual(out.records, {});

  // A day/harness cell whose only buckets are hidden is dropped even with session counts.
  const onlyHidden = {
    days: {
      '2026-01-02': {
        claude: {
          calls: 1, tokens: 10, roots: 1, agents: 1,
          buckets: [[3, 'p', 'm', 'Hidden', 10, 0, 0, 0, 0, 0, 1]],
        },
      },
    },
  };
  assert.deepEqual(filterArchivedStats(onlyHidden, filter).days, {});

  // A project cell matched by key pk when nm is missing.
  const byPk = {
    projects: {
      '2026-01-03': {
        'claude|Hidden#123456|main': { pk: 'Hidden#123456' },
        'claude|Shown#123456|main': { pk: 'Shown#123456', nm: 'Shown' },
      },
    },
    models: { '2026-01-03': { 'claude|p|m': { n: 1 } } },
  };
  const pkOut = filterArchivedStats(byPk, filter);
  assert.deepEqual(Object.keys(pkOut.projects['2026-01-03']), ['claude|Shown#123456|main']);
  assert.equal(pkOut.models['2026-01-03'], undefined);

  // A throwing custom filter must not throw out of the scrubber.
  assert.doesNotThrow(() => filterArchivedStats({ days: {} }, { isHiddenProject() { throw new Error('x'); } }));
});

test('filterSessionArchive removes hidden project records and copies the rest', () => {
  const list = [
    { h: 'aaaaaaaaaaaa', ts: 1, end: 2, harness: 'claude', model: 'm1', project: 'SecretRepo', tokens: 10 },
    { h: 'bbbbbbbbbbbb', ts: 3, end: 4, harness: 'claude', model: 'm1', project: 'Visible', tokens: 20 },
    { h: 'cccccccccccc', ts: 5, end: 6, harness: 'omp', model: 'm2', project: 'SECRETREPO', tokens: 30 },
    { h: 'dddddddddddd', ts: 7, end: 8, harness: 'omp', model: 'm2', project: 'secretrepo', cwd: '/x', tokens: 40 },
    null,
    42,
  ];
  const original = JSON.stringify(list);
  const filter = createHiddenFilter({ projects: ['SecretRepo'] });
  const out = filterSessionArchive(list, filter);
  assert.equal(JSON.stringify(list), original);
  assert.equal(out.length, 1);
  assert.equal(out[0].h, 'bbbbbbbbbbbb');
  assert.notEqual(out[0], list[1]);
  out[0].tokens = 999;
  assert.equal(list[1].tokens, 20);

  const pathFilter = createHiddenFilter({ paths: ['/work/me/Private'] });
  const byPath = filterSessionArchive(
    [
      { h: 'aaaaaaaaaaaa', ts: 1, project: 'Visible', cwd: '/work/me/Private/repo' },
      { h: 'bbbbbbbbbbbb', ts: 2, project: 'Visible', cwd: '/work/me/Public/repo' },
    ],
    pathFilter,
  );
  assert.deepEqual(byPath.map((r) => r.h), ['bbbbbbbbbbbb']);

  assert.deepEqual(filterSessionArchive(null, filter), []);
  assert.deepEqual(filterSessionArchive({}, filter), []);
  assert.doesNotThrow(() => filterSessionArchive(list, { isHiddenProject() { throw new Error('x'); } }));
});

test('path filters scrub pathless archive rows and session records by final path component / projectKey', () => {
  const filter = createHiddenFilter({ paths: ['/work/me/Private', 'C:\\Work\\Secret'] });
  assert.equal(filter.isHiddenArchiveName('Private'), true);
  assert.equal(filter.isHiddenArchiveName('Private#123456'), true);
  assert.equal(filter.isHiddenArchiveName('secret#abcdef'), true);
  assert.equal(filter.isHiddenArchiveName('Visible'), false);

  const archive = {
    days: {
      '2026-05-10': {
        claude: {
          calls: 2,
          tokens: 20,
          roots: 2,
          agents: 2,
          buckets: [
            [9, 'p', 'm', 'Visible', 10, 0, 0, 0, 0.1, 0, 1],
            [10, 'p', 'm', 'Private', 10, 0, 0, 0, 0.2, 0, 1],
          ],
        },
      },
    },
    models: { '2026-05-10': { 'claude|p|m': { n: 2, i: 20 } } },
    projects: {
      '2026-05-10': {
        'claude|Private#123456|main': { pk: 'Private#123456', nm: 'Visible' },
        'claude|Visible#123456|main': { pk: 'Visible#123456', nm: 'Visible' },
      },
    },
    records: {
      longestSession: { project: 'Private', ms: 1 },
      bestCacheHit: { project: 'Visible', rate: 0.9 },
    },
  };
  const out = filterArchivedStats(archive, filter);
  assert.equal(out.days['2026-05-10'].claude.buckets.length, 1);
  assert.equal(out.days['2026-05-10'].claude.buckets[0][3], 'Visible');
  assert.equal(out.models['2026-05-10'], undefined);
  assert.deepEqual(Object.keys(out.projects['2026-05-10']), ['claude|Visible#123456|main']);
  assert.equal(out.records.longestSession, undefined);
  assert.equal(out.records.bestCacheHit.project, 'Visible');

  const sessions = filterSessionArchive(
    [
      { h: 'aaaaaaaaaaaa', ts: 1, project: 'Private', tokens: 1 },
      { h: 'bbbbbbbbbbbb', ts: 2, project: 'Visible', projectKey: 'Private#123456', tokens: 2 },
      { h: 'cccccccccccc', ts: 3, project: 'Visible', projectKey: 'Visible#123456', tokens: 3 },
    ],
    filter,
  );
  assert.deepEqual(sessions.map((r) => r.h), ['cccccccccccc']);
});

test('hidden matching folds Unicode spellings: decomposed macOS names, final sigma, dotted capital I', () => {
  for (const [conf, dir] of [['caf\u00e9', 'cafe\u0301'], ['cafe\u0301', 'caf\u00e9'], ['\u03bf\u03b4\u03bf\u03c2', '\u039f\u0394\u039f\u03a3'], ['\u0130zmir', 'izmir']]) {
    assert.equal(createHiddenFilter({ projects: [conf] }).isHiddenCwd(`/w/${dir}`), true, conf);
    assert.equal(createHiddenFilter({ paths: [`/w/${conf}`] }).isHiddenCwd(`/w/${dir}/src`), true, conf);
  }
});
