// Acceptance tests for A16 (per-project and per-branch stats). Spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStats } from '../src/core/stats.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const MIN = 60_000;
const D = 24 * 3600_000;
const T = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const mk = () => createStats({ now: () => NOW, tzOffsetMin: 0 });
const rt = (o) => JSON.parse(JSON.stringify(o));
let seq = 0;
function usage(over = {}) {
  seq++;
  return {
    key: `pk${seq}`, ts: NOW - 3600_000, harness: 'claude', provider: 'anthropic', model: 'm-a', project: 'legacy',
    tokens: T(100, 50), apiEquivalentUsd: 1, billedUsd: 0, sessionId: 's1', session: 's1',
    projectKey: 'alpha#aaaaaa', projectName: 'alpha', branch: 'main', ...over,
  };
}
const find = (list, key) => list.find((p) => p.key === key);

test('A16 projects() groups by project with nested branches and totals', () => {
  const s = mk();
  s.addUsage(usage({ apiEquivalentUsd: 1, sessionId: 's1', session: 's1', ts: NOW - 3 * 3600_000 }));
  s.addUsage(usage({ apiEquivalentUsd: 2, branch: 'feat', sessionId: 's2', session: 's2', ts: NOW - 2 * 3600_000 }));
  s.addUsage(usage({ apiEquivalentUsd: 4, projectKey: 'beta#bbbbbb', projectName: 'beta', branch: 'main', sessionId: 's3', session: 's3' }));
  const list = s.projects('all', NOW);
  assert.ok(Array.isArray(list));
  const a = find(list, 'alpha#aaaaaa');
  assert.ok(a);
  assert.equal(a.name, 'alpha');
  assert.ok(Math.abs(a.usd - 3) < 1e-9);
  assert.equal(a.partial, false);
  assert.equal(a.tokens, 300);
  assert.equal(a.sessions, 2);
  assert.equal(a.lastTs, NOW - 2 * 3600_000);
  assert.equal(a.branches.length, 2);
  const feat = a.branches.find((b) => b.branch === 'feat');
  assert.ok(Math.abs(feat.usd - 2) < 1e-9);
  assert.equal(feat.tokens, 150);
  assert.equal(feat.sessions, 1);
  assert.equal(feat.lastTs, NOW - 2 * 3600_000);
  for (const k of ['branch', 'usd', 'partial', 'tokens', 'sessions', 'activeMs', 'lastTs']) assert.ok(k in feat, k);
  const b = find(list, 'beta#bbbbbb');
  assert.ok(Math.abs(b.usd - 4) < 1e-9);
});

test('A16 usd is null when no call is priced, and never 0', () => {
  const s = mk();
  s.addUsage(usage({ apiEquivalentUsd: null, billedUsd: null }));
  s.addUsage(usage({ apiEquivalentUsd: null, billedUsd: null }));
  const p = find(s.projects('all', NOW), 'alpha#aaaaaa');
  assert.equal(p.usd, null);
  assert.equal(p.branches[0].usd, null);
  assert.equal(p.tokens, 300);
});

test('A16 mixed priced and unpriced calls are partial with the priced sum', () => {
  const s = mk();
  s.addUsage(usage({ apiEquivalentUsd: 2 }));
  s.addUsage(usage({ apiEquivalentUsd: null, billedUsd: null }));
  const p = find(s.projects('all', NOW), 'alpha#aaaaaa');
  assert.ok(Math.abs(p.usd - 2) < 1e-9);
  assert.equal(p.partial, true);
});

test('A16 ranges today, 7d, 30d, all select by event time', () => {
  const s = mk();
  s.addUsage(usage({ projectKey: 'today#000001', projectName: 'today', ts: NOW - 3600_000 }));
  s.addUsage(usage({ projectKey: 'wk#000002', projectName: 'wk', ts: NOW - 3 * D }));
  s.addUsage(usage({ projectKey: 'mo#000003', projectName: 'mo', ts: NOW - 20 * D }));
  s.addUsage(usage({ projectKey: 'old#000004', projectName: 'old', ts: NOW - 60 * D }));
  const keys = (r) => s.projects(r, NOW).map((p) => p.name).sort();
  assert.deepEqual(keys('today'), ['today']);
  assert.deepEqual(keys('7d'), ['today', 'wk']);
  assert.deepEqual(keys('30d'), ['mo', 'today', 'wk']);
  assert.deepEqual(keys('all'), ['mo', 'old', 'today', 'wk']);
});

test('A16 activeMs sums only gaps of 5 min or less within one session', () => {
  const s = mk();
  const t0 = NOW - 5 * 3600_000;
  // session A: gaps 3m, 1m, 26m (ignored), 5m (kept, boundary) => 9 min
  for (const m of [0, 3, 4, 30, 35]) s.addUsage(usage({ sessionId: 'A', session: 'A', ts: t0 + m * MIN }));
  // session B interleaves but must not bridge A's gaps; its own gap is 19m => 0
  for (const m of [1, 20]) s.addUsage(usage({ sessionId: 'B', session: 'B', ts: t0 + m * MIN }));
  const p = find(s.projects('all', NOW), 'alpha#aaaaaa');
  assert.equal(p.activeMs, 9 * MIN);
  assert.equal(p.sessions, 2);
  assert.equal(p.branches[0].activeMs, 9 * MIN);
});

test('A16 addUsage without project fields still works and does not break compute', () => {
  const s = mk();
  assert.doesNotThrow(() => s.addUsage({ key: 'legacy1', ts: NOW - 1000, harness: 'claude', provider: 'anthropic', model: 'm', project: 'p', tokens: T(1, 1), apiEquivalentUsd: 1, billedUsd: 0 }));
  assert.doesNotThrow(() => s.projects('all', NOW));
  assert.doesNotThrow(() => s.compute(NOW));
  assert.deepEqual(s.projects('all', NOW).filter((p) => p.key === undefined), []);
});

test('A16 repeated key is not double counted', () => {
  const s = mk();
  const u = usage({ apiEquivalentUsd: 2 });
  s.addUsage(u); s.addUsage({ ...u });
  const p = find(s.projects('all', NOW), 'alpha#aaaaaa');
  assert.ok(Math.abs(p.usd - 2) < 1e-9);
  assert.equal(p.tokens, 150);
});

test('A16 exportArchive carries projects and round-trips through JSON', () => {
  const a = mk();
  a.addUsage(usage({ apiEquivalentUsd: 1 }));
  a.addUsage(usage({ apiEquivalentUsd: 2, branch: 'feat' }));
  a.addUsage(usage({ apiEquivalentUsd: null, billedUsd: null, projectKey: 'beta#bbbbbb', projectName: 'beta' }));
  const arch = rt(a.exportArchive(NOW));
  assert.ok(arch.projects !== undefined);
  const b = mk();
  b.loadArchive(arch);
  const pa = find(a.projects('all', NOW), 'alpha#aaaaaa');
  const pb = find(b.projects('all', NOW), 'alpha#aaaaaa');
  assert.ok(pb);
  assert.ok(Math.abs(pb.usd - pa.usd) < 1e-9);
  assert.equal(pb.tokens, pa.tokens);
  assert.deepEqual(pb.branches.map((x) => x.branch).sort(), ['feat', 'main']);
  assert.equal(find(b.projects('all', NOW), 'beta#bbbbbb').usd, null);
});

test('A16 loading the same archive twice does not double count', () => {
  const a = mk();
  a.addUsage(usage({ apiEquivalentUsd: 5 }));
  const arch = rt(a.exportArchive(NOW));
  const b = mk();
  b.loadArchive(arch); b.loadArchive(rt(arch));
  const p = find(b.projects('all', NOW), 'alpha#aaaaaa');
  assert.ok(Math.abs(p.usd - 5) < 1e-9);
  assert.equal(p.tokens, 150);
});

test('A16 archive replay over the live events of the same key does not double count', () => {
  const a = mk();
  a.addUsage(usage({ apiEquivalentUsd: 5 }));
  const arch = rt(a.exportArchive(NOW));
  a.loadArchive(arch);
  const p = find(a.projects('all', NOW), 'alpha#aaaaaa');
  assert.ok(Math.abs(p.usd - 5) < 1e-9);
});

test('A16 loadArchive accepts archives without projects', () => {
  const a = mk();
  a.addUsage(usage());
  const arch = rt(a.exportArchive(NOW));
  delete arch.projects;
  const b = mk();
  assert.doesNotThrow(() => b.loadArchive(arch));
  assert.deepEqual(b.projects('all', NOW), []);
  assert.doesNotThrow(() => b.compute(NOW));
  assert.doesNotThrow(() => b.exportArchive(NOW));
});

test('A16 archive caps cells per day at 64 and folds the overflow into "other" without losing totals', () => {
  const a = mk();
  for (let i = 0; i < 100; i++) {
    a.addUsage(usage({ projectKey: `p${i}#${String(i).padStart(6, '0')}`, projectName: `p${i}`, sessionId: `s${i}`, session: `s${i}`, apiEquivalentUsd: 1 }));
  }
  const arch = rt(a.exportArchive(NOW));
  const b = mk();
  b.loadArchive(arch);
  const list = b.projects('all', NOW);
  assert.ok(list.length <= 65, `got ${list.length}`);
  assert.ok(list.some((p) => p.key === 'other' || p.name === 'other'));
  assert.equal(list.reduce((n, p) => n + p.tokens, 0), 100 * 150);
  assert.ok(Math.abs(list.reduce((n, p) => n + (p.usd ?? 0), 0) - 100) < 1e-9);
});
