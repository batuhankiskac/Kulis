// Price watch: change detection, state reload, pruning and malformed-input safety.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPriceWatch } from '../src/core/price-watch.js';

const T0 = 1_770_000_000_000;
const row = (model, inputPerM, outputPerM, o = {}) => ({ model, provider: 'anthropic', inputPerM, outputPerM, cacheReadPerM: 0.1, ...o });

test('first observation populates state without alerts; changed rates emit one change per model', () => {
  const w = createPriceWatch();
  const first = w.observe([row('m1', 3, 15), row('m2', 1, 2, { provider: 'nim' })], T0);
  assert.deepEqual(first, { changes: [], first: true });
  const state = w.exportState();
  assert.deepEqual(Object.keys(state.models).sort(), ['anthropic|m1', 'nim|m2']);
  assert.deepEqual(state.models['anthropic|m1'], { m: 'm1', p: 'anthropic', i: 3, o: 15, c: 0.1, ts: T0 });
  // unchanged rates: no alerts, ts updates
  const same = w.observe([row('m1', 3, 15)], T0 + 1000);
  assert.deepEqual(same, { changes: [], first: false });
  assert.equal(w.exportState().models['anthropic|m1'].ts, T0 + 1000);
  // input changed
  const changed = w.observe([row('m1', 4, 15)], T0 + 2000);
  assert.equal(changed.first, false);
  assert.equal(changed.changes.length, 1);
  assert.deepEqual(changed.changes[0], {
    key: 'anthropic|m1', model: 'm1', provider: 'anthropic',
    from: { inputPerM: 3, outputPerM: 15 }, to: { inputPerM: 4, outputPerM: 15 },
  });
  // output changed; cacheRead change alone does not alert
  const out = w.observe([row('m1', 4, 16, { cacheReadPerM: 9 })], T0 + 3000);
  assert.equal(out.changes.length, 1);
  assert.deepEqual(out.changes[0].from, { inputPerM: 4, outputPerM: 15 });
  assert.deepEqual(out.changes[0].to, { inputPerM: 4, outputPerM: 16 });
  assert.equal(w.observe([row('m1', 4, 16, { cacheReadPerM: 0.2 })], T0 + 4000).changes.length, 0);
  // tiny diff under epsilon does not alert
  assert.equal(w.observe([row('m1', 4 + 1e-13, 16)], T0 + 5000).changes.length, 0);
});

test('unseen models after startup add no alert; missing provider uses an empty key prefix', () => {
  const w = createPriceWatch();
  w.observe([row('m1', 1, 2)], T0);
  const r = w.observe([row('m1', 1, 2), { model: 'local', inputPerM: 0, outputPerM: 0 }], T0 + 1000);
  assert.equal(r.changes.length, 0);
  assert.equal(r.first, false);
  assert.ok(w.exportState().models['|local']);
  const change = w.observe([{ model: 'local', inputPerM: 0.5, outputPerM: 0 }], T0 + 2000);
  assert.equal(change.changes.length, 1);
  assert.equal(change.changes[0].provider, null);
  assert.equal(change.changes[0].key, '|local');
});

test('state round-trip reloads snapshots so changes are detected across restarts', () => {
  const a = createPriceWatch();
  a.observe([row('m1', 3, 15)], T0);
  const exported = JSON.parse(JSON.stringify(a.exportState()));
  const b = createPriceWatch({ state: exported });
  assert.deepEqual(b.exportState(), exported);
  const r = b.observe([row('m1', 2, 10)], T0 + 1000);
  assert.equal(r.changes.length, 1);
  assert.deepEqual(r.changes[0].to, { inputPerM: 2, outputPerM: 10 });
});

test('invalid rows are ignored and malformed state is sanitised without throwing', () => {
  const w = createPriceWatch();
  for (const bad of [null, undefined, 5, 'x', {}, { models: 'x' }, { models: { k: null, j: { m: '', i: 1, o: 1 }, z: { m: 'm', i: -1, o: 1 }, y: { m: 'm', i: 1, o: NaN } } }]) {
    assert.doesNotThrow(() => createPriceWatch({ state: bad }));
  }
  const w2 = createPriceWatch({ state: { models: { 'p|m': { m: 'm', p: 'p', i: 1, o: 2, c: null, ts: 5 }, bad: { m: 'x', i: -1, o: 1 } } } });
  assert.deepEqual(Object.keys(w2.exportState().models), ['p|m']);
  const rows = [null, 42, 'x', { model: '', inputPerM: 1, outputPerM: 1 }, { model: 'm', inputPerM: null, outputPerM: 1 }, { model: 'm', inputPerM: 1, outputPerM: -1 }, { model: 'm', inputPerM: Infinity, outputPerM: 1 }];
  assert.doesNotThrow(() => w.observe(rows, T0));
  assert.deepEqual(w.observe(rows, T0), { changes: [], first: true });
  assert.equal(w.exportState(), null);
  assert.doesNotThrow(() => w.observe(null, T0));
  assert.doesNotThrow(() => w.observe([row('m', 1, 1)], Number.NaN));
  // long model/provider clipped
  const long = createPriceWatch();
  long.observe([{ model: 'm'.repeat(300), provider: 'p'.repeat(200), inputPerM: 1, outputPerM: 2 }], T0);
  const only = Object.values(long.exportState().models)[0];
  assert.equal(only.m.length, 120);
  assert.equal(only.p.length, 80);
});

test('maxModels keeps the most recently observed snapshots', () => {
  const w = createPriceWatch({ maxModels: 3 });
  const rows = [row('a', 1, 1), row('b', 1, 1), row('c', 1, 1), row('d', 1, 1), row('e', 1, 1)];
  // Observe with increasing timestamps so newest are clearly newest; prune runs after every row.
  for (let n = 0; n < rows.length; n++) w.observe([rows[n]], T0 + n * 1000);
  assert.deepEqual(Object.keys(w.exportState().models).sort(), ['anthropic|c', 'anthropic|d', 'anthropic|e']);
  // touching an older key makes it recent again
  const next = w.observe([row('c', 1, 1)], T0 + 10_000);
  assert.equal(next.changes.length, 0);
  assert.deepEqual(Object.keys(w.exportState().models).sort(), ['anthropic|c', 'anthropic|d', 'anthropic|e']);
});
