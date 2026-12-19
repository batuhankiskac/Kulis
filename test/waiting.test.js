import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWaitTracker } from '../src/core/waiting.js';

const MIN = 60_000;
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const AT = new Date(2026, 2, 10, 12, 0, 0).getTime();

const s = (id, att, extra = {}) => ({
  id, harness: 'claude', project: 'proj', title: `title ${id}`, model: 'opus', status: 'running',
  lastActivityAt: AT - 10 * MIN, ...extra, attention: att,
});

test('queue filters attention kinds, sorts by waitedMs desc then id, and copies fields', () => {
  const t = createWaitTracker({ now: () => AT });
  const input = [
    s('b', { kind: 'input', since: AT - 5 * MIN, tool: 'bash' }),
    s('a', { kind: 'permission', since: AT - 5 * MIN }),
    s('c', { kind: 'stalled', lastActivityAt: AT - 20 * MIN }, { lastActivityAt: AT - 20 * MIN }),
    s('d', { kind: 'tool-quiet', since: AT - 50 * MIN }),
    s('e', null),
    s('f', { kind: 'other', since: AT - 50 * MIN }),
    s('g', { kind: 'input' }, { lastActivityAt: AT - 30 * MIN }),
    null,
    'junk',
    { id: 42, harness: 'omp', attention: { kind: 'input', since: AT - 1 * MIN } },
  ];
  const queue = t.observe(input, AT);
  assert.deepEqual(queue.map((r) => r.id), ['g', 'c', 'a', 'b', '42']);
  assert.equal(queue[0].kind, 'input');
  assert.equal(queue[0].since, AT - 30 * MIN, 'since falls back to lastActivityAt');
  assert.equal(queue[0].waitedMs, 30 * MIN);
  assert.equal(queue[2].waitedMs, 5 * MIN);
  assert.equal(queue[3].tool, 'bash');
  assert.equal(queue[4].harness, 'omp');
  // Future since clamps to 0
  const q2 = t.observe([s('x', { kind: 'input', since: AT + 5 * MIN })], AT);
  assert.equal(q2[0].waitedMs, 0);
  // Copies, not raw refs, and string caps.
  const raw = s('long', { kind: 'input', since: AT - MIN, tool: 't'.repeat(500) }, { title: 'T'.repeat(500), project: 'P'.repeat(500), model: 'M'.repeat(500), status: 'S'.repeat(500) });
  const q3 = t.observe([raw], AT);
  raw.title = 'mutated';
  assert.equal(q3[0].title.length, 160);
  assert.ok(q3[0].title.startsWith('TTT'));
  assert.notEqual(q3[0].title, 'mutated');
  assert.equal(q3[0].project.length, 160);
  assert.equal(q3[0].model.length, 160);
  assert.equal(q3[0].tool.length, 160);
  assert.equal(q3[0].status.length, 40);
  assert.deepEqual(Object.keys(q3[0]).sort(), ['harness', 'id', 'kind', 'model', 'project', 'since', 'status', 'title', 'tool', 'waitedMs']);
});

test('missing malformed fields are tolerated', () => {
  const t = createWaitTracker({ now: () => AT });
  assert.deepEqual(t.observe(null, AT), []);
  assert.deepEqual(t.observe([{ id: 'x', attention: { kind: 'input' } }], AT), [], 'no since anywhere is skipped');
  const q = t.observe([{ id: 'x', attention: { kind: 'input', since: AT - MIN } }], AT);
  assert.equal(q[0].harness, null);
  assert.equal(q[0].title, null);
  assert.equal(q[0].project, null);
  assert.equal(q[0].model, null);
  assert.equal(q[0].tool, null);
  assert.equal(q[0].status, null);
  assert.doesNotThrow(() => t.snapshot([{ id: 'y', attention: { kind: 'input', since: 'nope' } }], AT));
});

test('episodes resolve once when attention clears, session disappears, or kind/since changes', () => {
  let now = AT;
  const t = createWaitTracker({ now: () => now });
  const since = AT - 10 * MIN;
  t.observe([s('a', { kind: 'input', since })], AT);
  // same session, kind changes -> old resolved, new active
  now = AT + 5 * MIN;
  t.observe([s('a', { kind: 'permission', since: now - MIN })], now);
  let snap = t.snapshot([s('a', { kind: 'permission', since: now - MIN })], now);
  assert.equal(snap.totals.resolvedToday, 1);
  assert.equal(snap.recent.length, 1);
  assert.equal(snap.recent[0].kind, 'input');
  assert.equal(snap.recent[0].resolvedAt, now);
  assert.equal(snap.recent[0].waitedMs, 15 * MIN);
  // repeat snapshot is idempotent: no duplicate resolve
  const snap2 = t.snapshot([s('a', { kind: 'permission', since: now - MIN })], now);
  assert.equal(snap2.recent.length, 1);
  assert.equal(snap2.totals.resolvedToday, 1);
  // session disappears -> resolves current
  now += 2 * MIN;
  const empty = t.snapshot([], now);
  assert.equal(empty.queue.length, 0);
  assert.equal(empty.recent.length, 2);
  assert.equal(empty.recent[1].kind, 'permission');
  assert.equal(empty.recent[1].waitedMs, 3 * MIN);
  // nothing left to resolve
  now += MIN;
  assert.equal(t.snapshot([], now).recent.length, 2);
});

test('same session changing since counts as a new episode', () => {
  const t = createWaitTracker();
  t.observe([s('a', { kind: 'stalled', since: AT - 30 * MIN })], AT);
  t.observe([s('a', { kind: 'stalled', since: AT - 5 * MIN })], AT);
  const snap = t.snapshot([s('a', { kind: 'stalled', since: AT - 5 * MIN })], AT);
  assert.equal(snap.recent.length, 1);
  assert.equal(snap.recent[0].waitedMs, 30 * MIN);
  assert.equal(snap.totals.waiting, 1);
});

test('totals, median, byHarness and recent aggregation', () => {
  let now = AT;
  const t = createWaitTracker({ now: () => now, maxRecent: 2 });
  // resolve two waits at AT+1m: 11m (claude) and 5m (omp)
  t.observe([
    s('a', { kind: 'input', since: AT - 10 * MIN }, { harness: 'claude' }),
    s('b', { kind: 'input', since: AT - 4 * MIN }, { harness: 'omp' }),
  ], AT);
  now = AT + MIN;
  t.observe([], now);
  // current queue: claude 3m, omp 8m, codex 2m
  t.observe([
    s('c', { kind: 'permission', since: now - 3 * MIN }, { harness: 'claude' }),
    s('d', { kind: 'stalled', since: now - 8 * MIN }, { harness: 'omp' }),
    s('e', { kind: 'input', since: now - 2 * MIN }, { harness: 'codex' }),
  ], now);
  now += MIN;
  // d stays active with the same since; c and e resolve (4m and 3m waits)
  const dRow = s('d', { kind: 'stalled', since: AT + MIN - 8 * MIN }, { harness: 'omp' });
  t.observe([dRow], now);
  const snap = t.snapshot([dRow], now);
  // resolved waits: 11, 5, 4, 3 minutes (median of even = (4+5)/2 = 4.5m)
  assert.equal(snap.now, now);
  assert.equal(snap.queue.length, 1);
  assert.equal(snap.totals.waiting, 1);
  assert.equal(snap.totals.longestMs, 9 * MIN);
  assert.equal(snap.totals.resolvedToday, 4);
  assert.equal(snap.totals.totalWaitedTodayMs, (11 + 5 + 4 + 3) * MIN);
  assert.equal(snap.totals.medianWaitTodayMs, 4.5 * MIN);
  assert.equal(snap.totals.longestWaitTodayMs, 11 * MIN);
  // recent capped to maxRecent=2 (newest at end)
  assert.deepEqual(snap.recent.map((r) => r.id), ['c', 'e']);
  // byHarness: omp waiting 1, claude resolved 2, codex resolved 1
  assert.equal(snap.byHarness[0].harness, 'omp');
  assert.equal(snap.byHarness[0].waiting, 1);
  assert.equal(snap.byHarness[0].resolvedToday, 1);
  assert.equal(snap.byHarness[0].totalWaitedTodayMs, 5 * MIN);
  assert.equal(snap.byHarness[0].longestMs, 9 * MIN);
  const claude = snap.byHarness.find((b) => b.harness === 'claude');
  assert.equal(claude.waiting, 0);
  assert.equal(claude.resolvedToday, 2);
  assert.equal(claude.totalWaitedTodayMs, 15 * MIN);
  assert.equal(snap.byHarness[1].harness, 'claude');
  assert.equal(snap.byHarness[2].harness, 'codex');
});

test('resolved list caps at maxResolved and yesterday resolutions are excluded from today', () => {
  const t = createWaitTracker({ now: () => AT, maxResolved: 3 });
  t.observe([s('a', { kind: 'input', since: AT - 10 * MIN })], AT);
  t.observe([s('b', { kind: 'input', since: AT - 5 * MIN })], AT);
  t.observe([s('c', { kind: 'input', since: AT - 4 * MIN })], AT);
  t.observe([s('d', { kind: 'input', since: AT - 3 * MIN })], AT);
  const snap = t.snapshot([], AT + MIN);
  assert.equal(snap.recent.length, 3, 'capped to maxResolved');
  assert.deepEqual(snap.recent.map((r) => r.id), ['b', 'c', 'd']);
  assert.equal(snap.totals.resolvedToday, 3);

  // Yesterday's resolution is kept in recent but not counted in today's aggregates.
  const y = new Date(2026, 2, 9, 12, 0, 0).getTime();
  const t2 = createWaitTracker({ now: () => AT });
  t2.observe([s('old', { kind: 'input', since: y - MIN })], y);
  t2.observe([], y); // resolved yesterday
  t2.observe([s('new', { kind: 'input', since: AT - 2 * MIN })], AT);
  const state = t2.snapshot([], AT);
  assert.equal(state.recent.length, 2);
  assert.equal(dayKey(state.recent[0].resolvedAt), dayKey(y));
  assert.equal(state.totals.resolvedToday, 1);
  assert.equal(state.totals.totalWaitedTodayMs, 2 * MIN);
  assert.equal(state.totals.medianWaitTodayMs, 2 * MIN);
  assert.equal(state.totals.longestWaitTodayMs, 2 * MIN);
  assert.equal(state.byHarness.length, 1);
  assert.equal(state.byHarness[0].resolvedToday, 1);

  // Moving to the next day: no resolved today, aggregate zeros.
  const tomorrow = AT + 24 * 3600_000;
  const next = t2.snapshot([], tomorrow);
  assert.equal(next.totals.resolvedToday, 0);
  assert.equal(next.totals.medianWaitTodayMs, 0);
  assert.equal(next.totals.longestWaitTodayMs, 0);
  assert.equal(next.totals.totalWaitedTodayMs, 0);
  assert.equal(next.byHarness.length, 0);
});

test('snapshot calls observe and default time/clock wiring works', () => {
  const t = createWaitTracker({ now: () => AT });
  const snap = t.snapshot([s('a', { kind: 'input', since: AT - 2 * MIN })]);
  assert.equal(snap.now, AT);
  assert.equal(snap.queue.length, 1);
  // another snapshot with same sessions resolves nothing
  const snap2 = t.snapshot([s('a', { kind: 'input', since: AT - 2 * MIN })]);
  assert.equal(snap2.totals.resolvedToday, 0);
  assert.equal(snap2.recent.length, 0);

  // observe(sessions, at) returns the queue and matches snapshot's queue.
  const obs = t.observe([s('a', { kind: 'input', since: AT - 2 * MIN })], AT);
  assert.equal(obs.length, 1);
  assert.equal(t.snapshot([], AT).queue.length, 0);
  assert.equal(t.snapshot([], AT).recent.length, 1, 'resolved once after disappear');
  assert.equal(t.snapshot([], AT).recent.length, 1, 'snapshot idempotent after disappear');

  const maxResolvedZero = createWaitTracker({ maxResolved: 0, maxRecent: 0 });
  maxResolvedZero.observe([s('a', { kind: 'input', since: AT - MIN })], AT);
  const z = maxResolvedZero.snapshot([], AT);
  assert.deepEqual(z.recent, []);
  assert.equal(z.totals.resolvedToday, 0);
});
