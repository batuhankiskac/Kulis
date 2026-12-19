// core/test-health.js: classification patterns, project snapshots, red intervals, expiry,
// error fallback without double counting, caps, malformed input and privacy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTestTool, createTestHealth } from '../src/core/test-health.js';

const T0 = 1_000_000;
const iso = (ms) => new Date(ms).toISOString();
const tool = (key, ts, callId, summary, extra = {}) => ({
  type: 'tool', key, harness: 'claude', sessionId: 's1', ts, callId,
  tool: { name: 'Bash', summary }, ...extra,
});
const result = (key, ts, callId, ok, extra = {}) => ({
  type: 'tool_result', key, harness: 'claude', sessionId: 's1', ts, callId, ok, ...extra,
});
const errorEv = (key, ts, callId, extra = {}) => ({
  type: 'tool_error', key, harness: 'claude', sessionId: 's1', ts, callId, ...extra,
});
const meta = (project) => ({ project, harness: 'claude' });

test('red state follows run start time when results arrive out of order', () => {
  const t = createTestHealth({ now: () => T0 + 10_000 });
  const proj = meta('p');
  t.observe(tool('a1', T0 + 1000, 'c1', 'npm test', { sessionId: 's1' }), proj);
  t.observe(tool('a2', T0 + 3000, 'c2', 'npm test', { sessionId: 's2' }), proj);
  t.observe(result('ra1', T0 + 3600, 'c1', false, { sessionId: 's1' }), proj);
  t.observe(result('ra2', T0 + 3500, 'c2', true, { sessionId: 's2' }), proj);
  const first = t.snapshot(T0 + 5000).projects[0];
  assert.equal(first.lastTest.ok, true);
  assert.equal(first.redSince, null);
  assert.equal(first.redMs, 2000);

  const t2 = createTestHealth({ now: () => T0 + 10_000 });
  t2.observe(tool('b1', T0 + 1000, 'c1', 'npm test', { sessionId: 's1' }), proj);
  t2.observe(tool('b2', T0 + 5000, 'c2', 'npm test', { sessionId: 's2' }), proj);
  t2.observe(result('rb2', T0 + 5100, 'c2', false, { sessionId: 's2' }), proj);
  t2.observe(result('rb1', T0 + 5200, 'c1', true, { sessionId: 's1' }), proj);
  const second = t2.snapshot(T0 + 7000).projects[0];
  assert.equal(second.lastTest.ok, false);
  assert.equal(second.redSince, T0 + 5000);
  assert.equal(second.redMs, 2000, 'redMs includes the still-open red interval since start');
  assert.equal(t2.snapshot(T0 + 8000).projects[0].redMs, 3000);
});
const json = (v) => JSON.stringify(v);

test('classifyTestTool recognises common test/build commands and rejects unrelated ones', () => {
  const cases = [
    [{ name: 'Bash', summary: 'npm test' }, 'test'],
    [{ name: 'Bash', summary: 'npm run test -- --watch' }, 'test'],
    [{ name: 'Bash', summary: 'pnpm test' }, 'test'],
    [{ name: 'Bash', summary: 'yarn test:unit' }, 'test'],
    [{ name: 'Bash', summary: 'bun test' }, 'test'],
    [{ name: 'Bash', summary: 'npx vitest run' }, 'test'],
    [{ name: 'Bash', summary: 'jest --coverage' }, 'test'],
    [{ name: 'Bash', summary: 'pytest -q' }, 'test'],
    [{ name: 'Bash', summary: 'python3 -m pytest tests' }, 'test'],
    [{ name: 'Bash', summary: 'cargo test -- --nocapture' }, 'test'],
    [{ name: 'Bash', summary: 'cargo build --release' }, 'build'],
    [{ name: 'Bash', summary: 'go test ./...' }, 'test'],
    [{ name: 'Bash', summary: 'go build ./cmd/app' }, 'build'],
    [{ name: 'Bash', summary: 'make test' }, 'test'],
    [{ name: 'Bash', summary: 'make -j4 build' }, 'build'],
    [{ name: 'Bash', summary: 'npm run build' }, 'build'],
    [{ name: 'Bash', summary: 'pnpm run build' }, 'build'],
    [{ name: 'Bash', summary: 'tsc --noEmit' }, 'build'],
    [{ name: 'Bash', summary: 'swift test' }, 'test'],
    [{ name: 'Bash', summary: 'swift build' }, 'build'],
    [{ name: 'Bash', summary: 'dotnet test' }, 'test'],
    [{ name: 'Bash', summary: 'dotnet build' }, 'build'],
    [{ name: 'Bash', summary: 'xcodebuild test -scheme App' }, 'test'],
    [{ name: 'Bash', summary: 'xcodebuild -scheme App build' }, 'build'],
    [{ name: 'Bash', summary: 'docker build -t app .' }, 'build'],
    [{ name: 'Bash', summary: 'cd api && npm test' }, 'test'],
    [{ name: 'Bash', summary: 'FOO=1 timeout 60 pytest' }, 'test'],
    [{ name: 'Bash', summary: 'bash -lc "npm test"' }, 'test'],
    [{ name: 'Bash', summary: 'npx pytest' }, 'test'],
    [{ name: 'Bash', summary: 'node --test' }, 'test'],
    [{ name: 'Bash', summary: './gradlew test' }, 'test'],
    [{ name: 'Bash', summary: 'mvn package' }, 'build'],
    [{ name: 'pytest', summary: '' }, 'test'],
    [{ name: 'npm test', summary: '' }, 'test'],
  ];
  for (const [tool, kind] of cases) {
    const r = classifyTestTool(tool);
    assert.ok(r, `expected match for ${tool.name}/${tool.summary}`);
    assert.equal(r.kind, kind, `${tool.name}/${tool.summary}`);
    assert.equal(typeof r.command, 'string');
    assert.ok(r.command.length <= 120);
  }
  const negatives = [
    { name: 'Bash', summary: 'npm install' },
    { name: 'Bash', summary: 'npm run lint' },
    { name: 'Bash', summary: 'ls -la' },
    { name: 'Bash', summary: 'echo "npm test"' },
    { name: 'Bash', summary: 'git commit -m "fix pytest"' },
    { name: 'Bash', summary: 'python -m pip install x' },
    { name: 'Bash', summary: 'cargo run' },
    { name: 'Bash', summary: 'go run .' },
    { name: 'Bash', summary: 'docker ps' },
    { name: 'Bash', summary: 'xcodebuild -version' },
    { name: 'Bash', summary: 'npm start' },
    { name: 'Read', summary: 'src/test/file.js' },
    { name: 'Bash', summary: '' },
    { name: 'Bash', summary: 42 },
    null,
    undefined,
    'npm test',
    [],
  ];
  for (const t of negatives) assert.equal(classifyTestTool(t), null, `unexpected match for ${json(t)}`);
  const long = classifyTestTool({ name: 'Bash', summary: 'npm test ' + 'x'.repeat(300) });
  assert.equal(long.kind, 'test');
  assert.equal(long.command.length, 120);
  assert.ok(long.command.startsWith('npm test'));
});

test('project snapshots track last test/build, counts, timeline and run fields', () => {
  const h = createTestHealth({ now: () => T0 + 5000 });
  h.observe(tool('a1', T0 + 1000, 'c1', 'npm test'), meta('proj-a'));
  h.observe(result('a2', T0 + 1500, 'c1', true), meta('proj-a'));
  h.observe(tool('b1', T0 + 2000, 'c2', 'npm run build'), meta('proj-a'));
  h.observe(result('b2', T0 + 4000, 'c2', false), meta('proj-a'));
  const s = h.snapshot(T0 + 5000);
  assert.equal(s.generatedAt, T0 + 5000);
  assert.equal(s.projects.length, 1);
  const p = s.projects[0];
  assert.equal(p.project, 'proj-a');
  assert.deepEqual(p.lastTest, {
    ts: T0 + 1000, kind: 'test', command: 'npm test', ok: true, durationMs: 500, harness: 'claude',
  });
  assert.deepEqual(p.lastBuild, {
    ts: T0 + 2000, kind: 'build', command: 'npm run build', ok: false, durationMs: 2000, harness: 'claude',
  });
  assert.equal(p.pass, 1);
  assert.equal(p.fail, 1);
  assert.equal(p.unknown, 0);
  assert.equal(p.redSince, T0 + 2000);
  assert.equal(p.redMs, 3000);
  assert.deepEqual(p.timeline, [
    { ts: T0 + 1000, kind: 'test', ok: true, command: 'npm test', durationMs: 500 },
    { ts: T0 + 2000, kind: 'build', ok: false, command: 'npm run build', durationMs: 2000 },
  ]);
  assert.deepEqual(s.totals, { runs: 2, pass: 1, fail: 1, projects: 1 });
});

test('key dedupe is idempotent and results need a matching classified pending call', () => {
  const h = createTestHealth();
  h.observe(tool('k1', T0, 'c1', 'npm test'), meta('a'));
  h.observe(tool('k1', T0, 'c1', 'npm test'), meta('a'));
  h.observe(result('k2', T0 + 100, 'c1', true), meta('a'));
  h.observe(result('k2', T0 + 100, 'c1', true), meta('a'));
  // Unmatched result, unclassified call, and call without callId cannot enter history.
  h.observe(result('k3', T0 + 200, 'missing', true), meta('a'));
  h.observe(tool('k4', T0 + 300, 'c4', 'npm run lint'), meta('a'));
  h.observe(result('k5', T0 + 400, 'c4', true), meta('a'));
  h.observe(tool('k6', T0 + 500, null, 'npm test'), meta('a'));
  const s = h.snapshot(T0 + 1000);
  assert.equal(s.projects.length, 1);
  assert.equal(s.projects[0].pass, 1);
  assert.equal(s.projects[0].timeline.length, 1);
  assert.equal(s.totals.runs, 1);
});

test('redSince/redMs bounds: failed->pass accumulation, repeated failures and current red', () => {
  const h = createTestHealth();
  const run = (id, start, end, ok, cmd = 'npm test') => {
    h.observe(tool(`${id}t`, start, id, cmd), meta('p'));
    h.observe(result(`${id}r`, end, id, ok), meta('p'));
  };
  run('r1', T0, T0 + 100, false);
  run('r2', T0 + 500, T0 + 600, false); // repeated failure keeps the first redSince
  let s = h.snapshot(T0 + 800);
  assert.equal(s.projects[0].redSince, T0);
  assert.equal(s.projects[0].redMs, 800);
  // Snapshot before redSince never yields a negative duration.
  s = h.snapshot(T0 - 100);
  assert.equal(s.projects[0].redSince, T0);
  assert.equal(s.projects[0].redMs, 0);
  // A later pass resolves the red interval at its run timestamp.
  run('r3', T0 + 2000, T0 + 2100, true);
  s = h.snapshot(T0 + 5000);
  assert.equal(s.projects[0].redSince, null);
  assert.equal(s.projects[0].redMs, 2000);
  // A new failure opens a fresh interval; snapshot adds current red.
  run('r4', T0 + 6000, T0 + 6100, false);
  s = h.snapshot(T0 + 6500);
  assert.equal(s.projects[0].redSince, T0 + 6000);
  assert.equal(s.projects[0].redMs, 2000 + 500);
  s = h.snapshot(T0 + 9000);
  assert.equal(s.projects[0].redMs, 2000 + 3000);
  assert.equal(s.projects[0].pass, 1);
  assert.equal(s.projects[0].fail, 3);
});

test('pending runs expire after two hours and never enter history', () => {
  const h = createTestHealth();
  h.observe(tool('e1', T0, 'c1', 'npm test'), meta('p'));
  // Snapshot past TTL drops the pending run; a late result has nothing to match.
  h.snapshot(T0 + 2 * 60 * 60 * 1000 + 1);
  h.observe(result('e2', T0 + 2 * 60 * 60 * 1000 + 2, 'c1', true), meta('p'));
  const s = h.snapshot(T0 + 3 * 60 * 60 * 1000);
  assert.equal(s.projects.length, 0);
  assert.equal(s.totals.runs, 0);
  // A result past TTL observed before any snapshot is also dropped.
  h.observe(tool('f1', T0, 'c2', 'npm test'), meta('p'));
  h.observe(result('f2', T0 + 2 * 60 * 60 * 1000 + 1, 'c2', true), meta('p'));
  assert.equal(h.snapshot(T0 + 3 * 60 * 60 * 1000).totals.runs, 0);
  // Exactly at the boundary still completes.
  h.observe(tool('g1', T0, 'c3', 'npm test'), meta('p'));
  h.observe(result('g2', T0 + 2 * 60 * 60 * 1000, 'c3', true), meta('p'));
  assert.equal(h.snapshot(T0 + 3 * 60 * 60 * 1000).totals.runs, 1);
});

test('tool_error marks pending failure without double counting when a result arrives', () => {
  const h = createTestHealth();
  h.observe(tool('a1', T0, 'c1', 'npm test'), meta('p'));
  h.observe(errorEv('a2', T0 + 100, 'c1'), meta('p'));
  // Still pending: only completed runs enter history.
  let s = h.snapshot(T0 + 200);
  assert.equal(s.totals.runs, 0);
  assert.equal(s.projects.length, 0);
  // Result completes one failed run.
  h.observe(result('a3', T0 + 300, 'c1', false), meta('p'));
  s = h.snapshot(T0 + 400);
  assert.equal(s.totals.runs, 1);
  assert.equal(s.projects[0].fail, 1);
  assert.equal(s.projects[0].pass, 0);
  assert.equal(s.projects[0].timeline.length, 1);
  assert.equal(s.projects[0].timeline[0].ok, false);
  // tool_error after a successful result is ignored (result authoritative, one run).
  h.observe(tool('b1', T0 + 1000, 'c2', 'npm test'), meta('p'));
  h.observe(result('b2', T0 + 1100, 'c2', true), meta('p'));
  h.observe(errorEv('b3', T0 + 1200, 'c2'), meta('p'));
  s = h.snapshot(T0 + 1300);
  assert.equal(s.totals.runs, 2);
  assert.equal(s.projects[0].pass, 1);
  assert.equal(s.projects[0].fail, 1);
  // tool_error before a passing result keeps the failure mark but records only one failed run.
  h.observe(tool('c1', T0 + 2000, 'c3', 'npm test'), meta('p'));
  h.observe(errorEv('c2', T0 + 2100, 'c3'), meta('p'));
  h.observe(result('c3', T0 + 2200, 'c3', true), meta('p'));
  s = h.snapshot(T0 + 2300);
  assert.equal(s.totals.runs, 3);
  assert.equal(s.projects[0].fail, 2);
  assert.equal(s.projects[0].pass, 1);
});

test('projects sort by latest run desc then name; unknown and malformed input degrade safely', () => {
  const h = createTestHealth({ now: () => T0 + 10000 });
  // beta latest T0+100, alpha and gamma both latest T0+500.
  const add = (project, start, end, ok = true, cmd = 'npm test') => {
    h.observe(tool(`${project}-${start}-t`, start, `${project}-${start}`, cmd), meta(project));
    h.observe(result(`${project}-${start}-r`, end, `${project}-${start}`, ok), meta(project));
  };
  add('beta', T0 + 100, T0 + 150);
  add('gamma', T0 + 500, T0 + 550);
  add('alpha', T0 + 500, T0 + 600);
  let s = h.snapshot(T0 + 1000);
  assert.deepEqual(s.projects.map((p) => p.project), ['alpha', 'gamma', 'beta']);

  // Non-boolean outcome counts as unknown, not as a pass/fail timeline entry.
  h.observe(tool('u1', T0 + 700, 'uc', 'npm test'), meta('unknown-proj'));
  h.observe(result('u2', T0 + 750, 'uc', 'nope'), meta('unknown-proj'));
  s = h.snapshot(T0 + 800);
  const up = s.projects.find((p) => p.project === 'unknown-proj');
  assert.equal(up.unknown, 1);
  assert.equal(up.pass, 0);
  assert.equal(up.fail, 0);
  assert.equal(up.timeline.length, 0);

  // Malformed inputs never throw.
  const bad = [
    null, undefined, 1, 'x', [], {},
    { type: 'usage', key: 'z1' },
    { type: 'tool', key: 'z2', tool: null },
    { type: 'tool_result', key: 'z3', callId: 5 },
    { type: 'tool_error', key: 'z4' },
  ];
  for (const ev of bad) assert.doesNotThrow(() => h.observe(ev, { project: [] }));
  assert.doesNotThrow(() => h.observe(tool('m1', T0 + 900, 'mc', 'npm test'), { project: 42 }));
  // Missing project meta cannot enter history.
  assert.doesNotThrow(() => h.observe(result('m2', T0 + 950, 'mc', true), {}));
  assert.equal(h.snapshot(T0 + 1000).totals.runs, 4);
  assert.equal(h.snapshot('bad').generatedAt, T0 + 10000);
  assert.doesNotThrow(() => json(h.snapshot()));
});

test('caps bound projects, per-project timeline, pending calls and clip strings', () => {
  const h = createTestHealth({ maxProjects: 2, maxRunsPerProject: 3, maxPending: 1 });
  const addProject = (name, start) => {
    h.observe(tool(`${name}-t`, start, `${name}-c`, 'npm test'), meta(name));
    h.observe(result(`${name}-r`, start + 100, `${name}-c`, true), meta(name));
  };
  addProject('p1', T0 + 100);
  addProject('p2', T0 + 200);
  addProject('p3', T0 + 300); // evicts p1 (oldest latest)
  const s = h.snapshot(T0 + 1000);
  assert.equal(s.projects.length, 2);
  assert.deepEqual(s.projects.map((p) => p.project), ['p3', 'p2']);

  // Timeline keeps the newest 3 runs while counts include all runs.
  const h2 = createTestHealth({ maxRunsPerProject: 3 });
  for (let i = 0; i < 5; i++) {
    const t = T0 + i * 1000;
    h2.observe(tool(`t${i}`, t, `c${i}`, 'npm test'), meta('p'));
    h2.observe(result(`r${i}`, t + 100, `c${i}`, i % 2 === 0), meta('p'));
  }
  const p = h2.snapshot(T0 + 6000).projects[0];
  assert.equal(p.pass + p.fail, 5);
  assert.equal(p.timeline.length, 3);
  assert.deepEqual(p.timeline.map((r) => r.ts), [T0 + 2000, T0 + 3000, T0 + 4000]);

  // maxPending 1 keeps only the newest pending call.
  const h3 = createTestHealth({ maxPending: 1 });
  h3.observe(tool('p1', T0, 'c1', 'npm test'), meta('p'));
  h3.observe(tool('p2', T0 + 10, 'c2', 'npm test'), meta('p'));
  h3.observe(result('p3', T0 + 20, 'c1', true), meta('p'));
  h3.observe(result('p4', T0 + 30, 'c2', true), meta('p'));
  assert.equal(h3.snapshot(T0 + 100).totals.runs, 1);

  // Long strings are clipped: project 120, command 120, harness 60.
  const h4 = createTestHealth();
  const project = 'P'.repeat(300);
  const harness = 'H'.repeat(300);
  const cmd = 'npm test ' + 'x'.repeat(300);
  h4.observe(tool('l1', T0, 'c', cmd, { harness }), { project, harness });
  h4.observe(result('l2', T0 + 50, 'c', true, { harness }), { project, harness });
  const row = h4.snapshot(T0 + 100).projects[0];
  assert.equal(row.project.length, 120);
  assert.equal(row.lastTest.command.length, 120);
  assert.equal(row.lastTest.harness.length, 60);
});

test('snapshots omit raw summaries, arguments, paths and extra event/meta fields', () => {
  const h = createTestHealth();
  h.observe({
    type: 'tool', key: 'p1', harness: 'claude', sessionId: 's1', ts: T0, callId: 'c1',
    cwd: '/private/project',
    tool: {
      name: 'Bash',
      summary: 'npm test',
      files: ['/private/secret-file.js'],
      input: { command: 'npm test --token=hunter2' },
    },
  }, { project: 'proj-a', harness: 'claude', cwd: '/private/project' });
  h.observe({
    type: 'tool_result', key: 'p2', harness: 'claude', sessionId: 's1', ts: T0 + 100, callId: 'c1', ok: true,
    raw: 'raw-output-should-not-copy',
  }, { project: 'proj-a', harness: 'claude' });
  const s = h.snapshot(T0 + 200);
  const text = json(s);
  for (const secret of ['/private/project', 'secret-file', 'hunter2', 'raw-output-should-not-copy']) {
    assert.equal(text.includes(secret), false, `snapshot leaked ${secret}`);
  }
  assert.equal(s.projects[0].lastTest.command, 'npm test');
  assert.deepEqual(Object.keys(s).sort(), ['generatedAt', 'projects', 'totals']);
  assert.deepEqual(Object.keys(s.projects[0]).sort(), [
    'fail', 'lastBuild', 'lastTest', 'pass', 'project', 'redMs', 'redSince', 'timeline', 'unknown',
  ]);
});
