// Tests for src/core/liveness.js (AC7: computeStatus, pidAlive). Pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStatus, pidAlive } from '../src/core/liveness.js';

const cfg = { idleMs: 90_000, finishMs: 300_000 };
const NOW = 1_700_000_000_000;
const S = (age, extra = {}) => computeStatus({ lastActivityAt: NOW - age, ...extra }, NOW, cfg);

test('AC7 recent activity is running', () => {
  assert.equal(S(0), 'running');
  assert.equal(S(10_000), 'running');
});

test('AC7 quiet past idleMs is idle, past finishMs is finished', () => {
  assert.equal(S(91_000), 'idle');
  assert.equal(S(200_000), 'idle');
  assert.equal(S(301_000), 'finished');
  assert.equal(S(3_600_000), 'finished');
});

test('AC7 defaults (90s idle, 5min finish) apply when cfg omitted', () => {
  assert.equal(computeStatus({ lastActivityAt: NOW - 10_000 }, NOW), 'running');
  assert.equal(computeStatus({ lastActivityAt: NOW - 120_000 }, NOW), 'idle');
  assert.equal(computeStatus({ lastActivityAt: NOW - 400_000 }, NOW), 'finished');
});

test('AC7 waiting status is reachable (registry says waiting, process alive)', () => {
  const r = S(30_000, { pidAlive: true, registryStatus: 'waiting' });
  assert.equal(r, 'waiting');
});

test('AC7 waiting when the last stop reason is a turn end and the file is quiet', () => {
  const r = S(120_000, { pidAlive: true, lastStopReason: 'end_turn' });
  assert.ok(['waiting', 'idle'].includes(r));
  assert.notEqual(r, 'running');
  assert.notEqual(r, 'finished');
});

test('AC7 dead pid plus quiet file finishes sooner than finishMs', () => {
  const quiet = cfg.idleMs + 5_000; // well below finishMs
  assert.equal(S(quiet, { pidAlive: false }), 'finished');
  assert.notEqual(S(quiet, { pidAlive: true }), 'finished');
  assert.notEqual(S(quiet, { pidAlive: null }), 'finished');
});

test('AC7 live pid never finishes a recently active session', () => {
  assert.equal(S(1_000, { pidAlive: true }), 'running');
});

test('AC7 registryStatus does not resurrect an ancient session when pid is dead', () => {
  assert.equal(S(3_600_000, { pidAlive: false, registryStatus: 'busy' }), 'finished');
});

test('AC7 result is always one of the four statuses; age is monotonic with pid unknown', () => {
  const order = { running: 0, idle: 1, finished: 2 };
  let prev = -1;
  for (let age = 0; age < 700_000; age += 7_000) {
    const s = S(age);
    assert.ok(s in order, s);
    assert.ok(order[s] >= prev);
    prev = order[s];
  }
});

test('AC7 custom cfg thresholds are honoured', () => {
  const c = { idleMs: 1000, finishMs: 2000 };
  assert.equal(computeStatus({ lastActivityAt: NOW - 500 }, NOW, c), 'running');
  assert.equal(computeStatus({ lastActivityAt: NOW - 1500 }, NOW, c), 'idle');
  assert.equal(computeStatus({ lastActivityAt: NOW - 2500 }, NOW, c), 'finished');
});

test('AC7 computeStatus is pure (does not mutate input)', () => {
  const input = Object.freeze({ lastActivityAt: NOW - 10, pidAlive: true });
  assert.doesNotThrow(() => computeStatus(input, NOW, cfg));
});

test('pidAlive: own pid is alive, absurd pid is dead, EPERM counts as alive', (t) => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(2 ** 22 + 12345), false);
  t.mock.method(process, 'kill', () => {
    const e = new Error('perm');
    e.code = 'EPERM';
    throw e;
  });
  assert.equal(pidAlive(1), true);
  t.mock.method(process, 'kill', () => {
    const e = new Error('srch');
    e.code = 'ESRCH';
    throw e;
  });
  assert.equal(pidAlive(1), false);
});

test('pidAlive: invalid pids are not alive and never throw', () => {
  for (const p of [0, -1, NaN, undefined, null, 'abc']) {
    assert.doesNotThrow(() => pidAlive(p));
    assert.equal(pidAlive(p), false);
  }
});

test('R50-01: several registry entries for one session: a live pid wins regardless of order', async () => {
  const { mergeHints } = await import('../src/core/liveness.js');
  const alive = (pid) => pid === 2;
  const dead = { sessionId: 's', pid: 1, registryStatus: 'idle', updatedAt: 200 };
  const live = { sessionId: 's', pid: 2, registryStatus: 'waiting', updatedAt: 100 };
  for (const list of [[dead, live], [live, dead]]) {
    assert.deepEqual(mergeHints(list, alive).get('s'), { pidAlive: true, registryStatus: 'waiting' });
  }
  const a = { sessionId: 't', pid: 2, registryStatus: 'idle', updatedAt: 100 };
  const b = { sessionId: 't', pid: 2, registryStatus: 'busy', updatedAt: 300 };
  assert.equal(mergeHints([b, a], alive).get('t').registryStatus, 'busy', 'newest of equals wins');
});
