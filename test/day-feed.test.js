import test from 'node:test';
import assert from 'node:assert/strict';
import { createDayFeed } from '../src/core/day-feed.js';

const DAY = 86_400_000;
const Y = 2026;
const M = 4; // May
const D = 10;
const dayStart = new Date(Y, M, D).getTime();
const dayEnd = new Date(Y, M, D + 1).getTime();
const t0 = new Date(Y, M, D, 10, 0, 0).getTime();

function session(id, extra = {}) {
  return {
    id,
    harness: 'claude',
    project: 'projA',
    model: 'model-x',
    title: `title ${id}`,
    startedAt: t0 - 60_000,
    lastActivityAt: t0 - 60_000,
    status: 'running',
    attention: null,
    ...extra,
  };
}

function types(snap) {
  return snap.events.map((e) => e.type);
}

test('first observe seeds today started/finished without older flood or waiting events', () => {
  const feed = createDayFeed();
  const old = session('old', {
    startedAt: t0 - 3 * DAY,
    lastActivityAt: t0 - 2 * DAY,
    status: 'finished',
  });
  const running = session('run', { startedAt: t0 - 3_600_000, lastActivityAt: t0 - 1_000 });
  const finishedToday = session('fin', {
    harness: 'omp',
    project: 'projB',
    model: 'model-y',
    startedAt: t0 - 7_200_000,
    lastActivityAt: t0 - 60_000,
    status: 'finished',
    attention: { kind: 'input', since: t0 - 70_000 },
  });
  const startedYesterday = session('yday', {
    startedAt: dayStart - 100_000,
    lastActivityAt: t0 - 5_000,
    status: 'finished',
  });
  feed.observe([old, running, finishedToday, startedYesterday], t0);
  const snap = feed.snapshot(t0);
  assert.equal(snap.day, '2026-05-10');
  assert.equal(snap.generatedAt, t0);
  assert.deepEqual(snap.summary, {
    started: 2,
    finished: 2,
    waitingStarted: 0,
    waitingResolved: 0,
    alerts: 0,
    records: 0,
  });
  assert.equal(snap.events.length, 4);
  const ids = new Set(snap.events.map((e) => e.id));
  assert.equal(ids.size, 4);
  assert.deepEqual(types(snap), ['session_finished', 'session_finished', 'session_started', 'session_started']);
  // Newest first by ts.
  for (let i = 1; i < snap.events.length; i++) assert.ok(snap.events[i - 1].ts >= snap.events[i].ts);
  const ydayFinish = snap.events.find((e) => e.sessionId === 'yday');
  assert.equal(ydayFinish.type, 'session_finished');
  assert.equal(ydayFinish.ts, t0 - 5_000);
  const finEvents = snap.events.filter((e) => e.sessionId === 'fin');
  assert.equal(finEvents.length, 2);
  assert.equal(finEvents.find((e) => e.type === 'session_started').harness, 'omp');
  assert.equal(finEvents.find((e) => e.type === 'session_started').project, 'projB');
  assert.equal(finEvents.find((e) => e.type === 'session_started').model, 'model-y');
  assert.equal(finEvents.find((e) => e.type === 'session_started').title, 'title fin');
  assert.equal(snap.events.some((e) => e.sessionId === 'old'), false);
});

test('later observes emit lifecycle diffs and clamp timestamps to the local day', () => {
  const feed = createDayFeed();
  feed.observe([], t0);

  // New session whose timestamps lie outside today gets clamped into today's bounds.
  const late = session('late', {
    startedAt: dayStart - 500_000,
    lastActivityAt: dayEnd + 500_000,
    status: 'finished',
  });
  feed.observe([late], t0 + 1_000);
  let snap = feed.snapshot(t0 + 1_000);
  assert.deepEqual(types(snap), ['session_finished', 'session_started']);
  const startEv = snap.events.find((e) => e.type === 'session_started');
  const finishEv = snap.events.find((e) => e.type === 'session_finished');
  assert.equal(startEv.ts, dayStart);
  assert.equal(finishEv.ts, dayEnd - 1);
  assert.equal(snap.events[0].type, 'session_finished');
  assert.ok(snap.events[0].ts >= snap.events[1].ts);

  // Re-observing the same finished session adds nothing.
  feed.observe([late], t0 + 2_000);
  snap = feed.snapshot(t0 + 2_000);
  assert.equal(snap.events.length, 2);

  // A session seeded while running then finishes later emits one finished event.
  const run = session('run2', { startedAt: t0 - 5_000, lastActivityAt: t0 - 5_000 });
  feed.observe([late, run], t0 + 3_000);
  snap = feed.snapshot(t0 + 3_000);
  assert.equal(snap.events.filter((e) => e.sessionId === 'run2' && e.type === 'session_started').length, 1);
  const beforeFinish = snap.events.length;
  feed.observe([late, { ...run, status: 'finished', lastActivityAt: t0 + 4_000 }], t0 + 4_000);
  snap = feed.snapshot(t0 + 4_000);
  assert.equal(snap.events.length, beforeFinish + 1);
  const finEv = snap.events.find((e) => e.sessionId === 'run2' && e.type === 'session_finished');
  assert.equal(finEv.ts, t0 + 4_000);
  assert.equal(snap.summary.finished, 2);
});

test('attention changes emit waiting events only for input/permission/stalled', () => {
  const feed = createDayFeed();
  const base = session('wait', { startedAt: t0 - 10_000, lastActivityAt: t0 - 10_000 });

  // First observe baselines attention without emitting waiting_started.
  feed.observe([{ ...base, attention: { kind: 'input', since: t0 } }], t0);
  let snap = feed.snapshot(t0);
  assert.deepEqual(types(snap), ['session_started']);
  assert.equal(snap.summary.waitingStarted, 0);

  // Clears -> waiting_resolved with waitMs.
  feed.observe([{ ...base, attention: null, lastActivityAt: t0 + 5_000 }], t0 + 5_000);
  snap = feed.snapshot(t0 + 5_000);
  let resolved = snap.events.find((e) => e.type === 'waiting_resolved');
  assert.equal(resolved.waitKind, 'input');
  assert.equal(resolved.waitMs, 5_000);
  assert.equal(resolved.sessionId, 'wait');
  assert.equal(resolved.project, 'projA');
  assert.equal(snap.summary.waitingResolved, 1);

  // New waiting episode.
  feed.observe([{ ...base, attention: { kind: 'permission', since: t0 + 6_000 } }], t0 + 6_000);
  snap = feed.snapshot(t0 + 6_000);
  let started = snap.events.find((e) => e.type === 'waiting_started');
  assert.equal(started.waitKind, 'permission');
  assert.equal(started.ts, t0 + 6_000);
  assert.equal(snap.summary.waitingStarted, 1);

  // Changing kind resolves the old episode and starts a new one.
  feed.observe([{ ...base, attention: { kind: 'stalled', since: t0 + 8_000 } }], t0 + 9_000);
  snap = feed.snapshot(t0 + 9_000);
  const resolves = snap.events.filter((e) => e.type === 'waiting_resolved');
  const starts = snap.events.filter((e) => e.type === 'waiting_started');
  assert.equal(resolves.length, 2);
  assert.equal(starts.length, 2);
  const changedResolve = resolves[0]; // newest first
  assert.equal(changedResolve.waitKind, 'permission');
  assert.equal(changedResolve.waitMs, 3_000);
  const stalledStart = starts[0];
  assert.equal(stalledStart.waitKind, 'stalled');
  assert.equal(stalledStart.ts, t0 + 8_000);

  // tool-quiet is not a human wait: it clears an active waiting episode.
  feed.observe([{ ...base, attention: { kind: 'tool-quiet', since: t0 + 9_500 } }], t0 + 10_000);
  snap = feed.snapshot(t0 + 10_000);
  const lastResolved = snap.events.find((e) => e.type === 'waiting_resolved');
  assert.equal(lastResolved.waitKind, 'stalled');
  assert.equal(lastResolved.waitMs, 2_000);
  assert.equal(snap.events.filter((e) => e.type === 'waiting_started').length, 2);

  // Finishing a session with stale attention resolves the wait and finishes it.
  const other = session('fin-wait', { startedAt: t0 - 1_000, lastActivityAt: t0 - 1_000 });
  feed.observe([{ ...base, attention: null }, { ...other, attention: { kind: 'input', since: t0 + 11_000 } }], t0 + 12_000);
  feed.observe(
    [
      { ...base, attention: null },
      { ...other, status: 'finished', attention: { kind: 'input', since: t0 + 11_000 }, lastActivityAt: t0 + 13_000 },
    ],
    t0 + 13_000,
  );
  snap = feed.snapshot(t0 + 13_000);
  const finRes = snap.events.find((e) => e.sessionId === 'fin-wait' && e.type === 'waiting_resolved');
  assert.equal(finRes.waitKind, 'input');
  assert.equal(finRes.waitMs, 2_000);
  assert.ok(snap.events.some((e) => e.sessionId === 'fin-wait' && e.type === 'session_finished'));
});

test('addAlert clips fields, copies returned events and prunes other days', () => {
  const feed = createDayFeed({ now: () => t0 });
  feed.observe([], t0);
  assert.doesNotThrow(() => feed.addAlert(null));
  assert.doesNotThrow(() => feed.addAlert(42));
  assert.doesNotThrow(() => feed.addAlert());

  const returned = feed.addAlert({ kind: 'budget', level: 'warning', at: t0 + 1_000 });
  returned.kind = 'mutated';
  assert.equal(returned.type, 'alert');
  assert.equal(returned.alertKind, 'budget');

  const long = feed.addAlert({
    kind: 'k'.repeat(100),
    level: 'l'.repeat(100),
    at: t0 + 2_000,
  });
  assert.equal(long.alertKind.length, 40);
  assert.equal(long.level.length, 20);

  // Alert outside the snapshot day's local day is pruned and not counted.
  feed.addAlert({ kind: 'old', level: 'info', at: t0 - DAY });

  const snap = feed.snapshot(t0 + 3_000);
  assert.equal(snap.summary.alerts, 5); // three default 'alert' + budget + clipped
  assert.equal(snap.events.filter((e) => e.type === 'alert').length, 5);
  assert.equal(snap.events.some((e) => e.alertKind === 'old'), false);
  const budget = snap.events.find((e) => e.alertKind === 'budget');
  assert.equal(budget.level, 'warning');
  assert.equal(budget.ts, t0 + 1_000);
  const defaultAlert = snap.events.find((e) => e.alertKind === 'alert');
  assert.equal(defaultAlert.type, 'alert');
  // Returned alert copy does not alias stored events.
  returned.alertKind = 'again';
  assert.equal(feed.snapshot(t0 + 3_000).events.find((e) => e.ts === t0 + 1_000).alertKind, 'budget');
});

test('observeRecords baselines known shapes and emits improvements', () => {
  const feed = createDayFeed();
  feed.observeRecords(
    {
      longestSession: { id: 's1', durationMs: 1_000 },
      biggestCall: { key: 'k', tokens: 500 },
      mostSubagents: { id: 's1', count: 2 },
      mostTokensDay: { day: '2026-05-10', tokens: 10_000 },
      peakParallel: { count: 3 },
      bestCacheHit: { key: 'c', rate: 0.5 },
      nightOwlHour: 2,
    },
    t0,
  );
  let snap = feed.snapshot(t0);
  assert.equal(snap.summary.records, 0);
  assert.equal(snap.events.length, 0);

  // No improvement -> no events.
  feed.observeRecords(
    {
      longestSession: { durationMs: 1_000 },
      biggestCall: { tokens: 400 },
      mostSubagents: { count: 2 },
      mostTokensDay: { tokens: 9_000 },
      peakParallel: { count: 1 },
      bestCacheHit: { rate: 0.5 },
      nightOwlHour: 2,
    },
    t0 + 1_000,
  );
  assert.equal(feed.snapshot(t0 + 1_000).summary.records, 0);

  feed.observeRecords(
    {
      longestSession: { durationMs: 2_000 },
      biggestCall: { tokens: 800 },
      mostSubagents: { count: 2 },
      mostTokensDay: { tokens: 20_000 },
      peakParallel: { count: 3 },
      bestCacheHit: { rate: 0.8 },
      nightOwlHour: 3,
    },
    t0 + 2_000,
  );
  snap = feed.snapshot(t0 + 2_000);
  assert.equal(snap.summary.records, 5);
  const byName = Object.fromEntries(snap.events.filter((e) => e.type === 'record').map((e) => [e.recordName, e]));
  assert.equal(byName.longestSession.value, 2_000);
  assert.equal(byName.biggestCall.value, 800);
  assert.equal(byName.mostTokensDay.value, 20_000);
  assert.equal(byName.bestCacheHit.value, 0.8);
  assert.equal(byName.nightOwlHour.value, 3);
  assert.equal(byName.mostSubagents, undefined);
  assert.equal(byName.peakParallel, undefined);
  for (const e of snap.events) {
    assert.equal(e.ts, t0 + 2_000);
    assert.equal(typeof e.value, 'number');
  }

  // Malformed inputs are ignored without throwing.
  assert.doesNotThrow(() => feed.observeRecords(null, t0 + 3_000));
  assert.doesNotThrow(() => feed.observeRecords([], t0 + 3_000));
  assert.doesNotThrow(() =>
    feed.observeRecords(
      {
        longestSession: { durationMs: 'bad' },
        biggestCall: { tokens: NaN },
        peakParallel: { count: -5 },
        bestCacheHit: { rate: Infinity },
      },
      t0 + 3_000,
    ),
  );
  assert.doesNotThrow(() => feed.observeRecords({}, t0 + 3_000));
  assert.equal(feed.snapshot(t0 + 3_000).summary.records, 5);
});

test('observeRecords handles first-call null as not seeded and clips unknown names generically', () => {
  const feed = createDayFeed();
  feed.observeRecords(null, t0);
  feed.observeRecords({ longestSession: { durationMs: 100 } }, t0 + 1_000);
  assert.equal(feed.snapshot(t0 + 1_000).summary.records, 0);
  feed.observeRecords({ longestSession: { durationMs: 200 } }, t0 + 2_000);
  assert.equal(feed.snapshot(t0 + 2_000).summary.records, 1);

  const longName = `custom_${'n'.repeat(100)}`;
  feed.observeRecords({ [longName]: { value: 5 } }, t0 + 3_000);
  assert.equal(feed.snapshot(t0 + 3_000).summary.records, 2);
  feed.observeRecords({ [longName]: 6 }, t0 + 4_000);
  const snap = feed.snapshot(t0 + 4_000);
  const rec = snap.events.find((e) => e.type === 'record' && e.recordName.startsWith('custom_'));
  assert.equal(rec.recordName.length, 60);
  assert.equal(rec.value, 6);
  assert.equal(snap.summary.records, 3);
});

test('snapshot caps at 200 newest-first events, internal maxEvents caps total, and summary counts retained', () => {
  const feed = createDayFeed({ maxEvents: 500 });
  for (let i = 0; i < 220; i++) feed.addAlert({ kind: `k${i}`, level: 'info', at: t0 + i });
  const snap = feed.snapshot(t0 + 300);
  assert.equal(snap.events.length, 200);
  assert.equal(snap.events[0].alertKind, 'k219');
  assert.equal(snap.events[199].alertKind, 'k20');
  assert.equal(snap.summary.alerts, 220);
  for (let i = 1; i < snap.events.length; i++) assert.ok(snap.events[i - 1].ts >= snap.events[i].ts);

  const small = createDayFeed({ maxEvents: 5 });
  for (let i = 0; i < 8; i++) small.addAlert({ kind: `s${i}`, at: t0 + i });
  const smallSnap = small.snapshot(t0 + 50);
  assert.equal(smallSnap.events.length, 5);
  assert.equal(smallSnap.summary.alerts, 5);
  assert.equal(smallSnap.events[0].alertKind, 's7');
  assert.equal(smallSnap.events[4].alertKind, 's3');
});

test('snapshot returns copies and observe clips stored strings', () => {
  const feed = createDayFeed();
  const longId = 'i'.repeat(400);
  const longTitle = 't'.repeat(400);
  const longProject = 'p'.repeat(400);
  const longModel = 'm'.repeat(400);
  const longHarness = 'h'.repeat(400);
  feed.observe([
    session(longId, {
      startedAt: t0 - 1_000,
      lastActivityAt: t0 - 1_000,
      title: longTitle,
      project: longProject,
      model: longModel,
      harness: longHarness,
    }),
  ], t0);
  const snap = feed.snapshot(t0);
  assert.equal(snap.events.length, 1);
  const ev = snap.events[0];
  assert.equal(ev.sessionId.length, 200);
  assert.equal(ev.title.length, 120);
  assert.equal(ev.project.length, 120);
  assert.equal(ev.model.length, 120);
  assert.equal(ev.harness.length, 40);
  assert.equal('attention' in ev, false);

  const snap2 = feed.snapshot(t0);
  snap.events[0].type = 'mutated';
  snap.summary.started = 999;
  assert.equal(snap2.events[0].type, 'session_started');
  const snap3 = feed.snapshot(t0);
  assert.equal(snap3.events[0].type, 'session_started');
  assert.equal(snap3.summary.started, 1);
});

test('local-day rollover prunes previous day events and tracks new day sessions', () => {
  let clock = t0;
  const feed = createDayFeed({ now: () => clock });
  const s1 = session('s1', { startedAt: t0 - 1_000, lastActivityAt: t0 - 1_000 });
  feed.observe([s1]);
  assert.equal(feed.snapshot().day, '2026-05-10');
  assert.equal(feed.snapshot().summary.started, 1);

  clock = t0 + DAY;
  const nextStart = t0 + DAY - 1_000;
  const s2 = session('s2', { startedAt: nextStart, lastActivityAt: nextStart });
  feed.observe([s1, s2]);
  const snap = feed.snapshot();
  assert.equal(snap.day, '2026-05-11');
  assert.equal(snap.summary.started, 1);
  assert.equal(snap.summary.finished, 0);
  assert.deepEqual(snap.events.map((e) => e.sessionId), ['s2']);
  assert.equal(snap.events[0].type, 'session_started');
});

test('observe and snapshot tolerate malformed sessions and iterables', () => {
  const feed = createDayFeed();
  assert.doesNotThrow(() => feed.observe(null, t0));
  assert.doesNotThrow(() => feed.observe(123, t0));
  assert.doesNotThrow(() => feed.observe('not-sessions', t0));
  assert.doesNotThrow(() =>
    feed.observe(
      {
        [Symbol.iterator]() {
          throw new Error('boom');
        },
      },
      t0,
    ),
  );
  assert.doesNotThrow(() =>
    feed.observe(
      [
        null,
        42,
        {},
        { id: '' },
        { id: 'good', startedAt: 'bad', lastActivityAt: NaN, status: 'running', attention: 'nope' },
        {
          get id() {
            throw new Error('getter');
          },
        },
      ],
      t0 + 1_000,
    ),
  );
  const snap = feed.snapshot(t0 + 1_000);
  assert.equal(snap.events.length, 1);
  assert.equal(snap.events[0].sessionId, 'good');
  assert.equal(snap.events[0].ts, t0 + 1_000);

  assert.doesNotThrow(() => feed.snapshot('bad'));
  const bad = feed.snapshot('bad');
  assert.ok(Array.isArray(bad.events));
  assert.equal(typeof bad.summary.started, 'number');
});

test('session tracking is bounded by maxSessions and evicts least recently seen', () => {
  const feed = createDayFeed({ maxSessions: 2 });
  feed.observe([], t0);
  const a = session('a', { startedAt: t0, lastActivityAt: t0 });
  const b = session('b', { startedAt: t0, lastActivityAt: t0 });
  const c = session('c', { startedAt: t0, lastActivityAt: t0 });
  feed.observe([a, b, c], t0 + 1_000);
  // c and b observed most recently; a was evicted.
  feed.observe([a, b, c], t0 + 2_000);
  const snap = feed.snapshot(t0 + 2_000);
  const aStarts = snap.events.filter((e) => e.sessionId === 'a' && e.type === 'session_started');
  assert.equal(aStarts.length, 2);
  const bStarts = snap.events.filter((e) => e.sessionId === 'b' && e.type === 'session_started');
  assert.equal(bStarts.length, 1);
});
