// Regression tests for review findings: global claude usage keys, omp pseudo-session filtering,
// finish notification for live-pid sessions. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import claude from '../src/adapters/claude.js';
import { createStore } from '../src/core/store.js';
import { claudeAssistant, T0 } from './fixtures/make.js';

const asRecs = (lines) => lines.map((l, i) => ({ obj: typeof l === 'string' ? JSON.parse(l) : l, offset: i * 100 }));
const usageOf = (sid, ts) => {
  const line = claudeAssistant({ sid, id: 'msg_1', ts, usage: { input_tokens: 100, output_tokens: 5 } });
  const ref = { adapterId: 'claude', path: `/x/p/${sid}.jsonl`, kind: 'jsonl' };
  return claude.parse(ref, asRecs([line]), { now: T0 + 10_000, fileState: {} }).filter((e) => e.type === 'usage');
};

test('claude usage key is global: a forked copy of the same message.id is not double counted', () => {
  const a = usageOf('sess-A', T0);
  const b = usageOf('sess-B', T0);
  assert.equal(a[0].key, b[0].key);
  const store = createStore({ now: () => T0 });
  store.apply(a);
  store.apply(b);
  assert.equal(store.snapshot().totals.tokens.in, 100);
});

test('store ignores the omp "@omp-db" pseudo-session', () => {
  const store = createStore({ now: () => T0 });
  const ch = store.apply([{ type: 'model', key: 'omp:db:model:x', harness: 'omp', sessionId: '@omp-db', ts: T0, model: 'x' }]);
  assert.equal(store.list().length, 0);
  assert.equal(ch.size, 0);
});

test('live-pid root session quiet past finishMs still reports one finish transition', () => {
  const store = createStore({ now: () => T0, cfg: { idleMs: 90_000, finishMs: 300_000, graceMs: 20_000 } });
  store.apply([{ type: 'session', key: 's', sessionId: 'a', harness: 'claude', ts: T0 }, { type: 'message', key: 'm', sessionId: 'a', harness: 'claude', ts: T0, text: 'hi' }]);
  const hints = new Map([['a', { pidAlive: true, registryStatus: 'idle' }]]);
  store.tick(T0 + 10_000, hints); // running: seen active
  const tr = [...store.tick(T0 + 310_000, hints), ...store.tick(T0 + 335_000, hints)];
  const fin = tr.filter((t) => t.id === 'a' && t.to === 'finished');
  assert.equal(fin.length, 1);
  assert.equal(fin[0].isRoot, true);
  assert.equal(store.tick(T0 + 400_000, hints).length, 0, 'reported once per lastActivityAt');
  assert.equal(store.tick(T0 + 500_000, hints).length, 0);
});

test('live-pid registry-waiting session also reports finish after finishMs of quiet', () => {
  const store = createStore({ now: () => T0, cfg: { idleMs: 90_000, finishMs: 300_000, graceMs: 20_000 } });
  store.apply([{ type: 'session', key: 's', sessionId: 'a', harness: 'claude', ts: T0 }, { type: 'message', key: 'm', sessionId: 'a', harness: 'claude', ts: T0, text: 'hi' }]);
  const hints = new Map([['a', { pidAlive: true, registryStatus: 'waiting' }]]);
  store.tick(T0 + 10_000, hints);
  const tr = [...store.tick(T0 + 310_000, hints), ...store.tick(T0 + 335_000, hints)];
  assert.equal(tr.filter((t) => t.to === 'finished').length, 1);
});
