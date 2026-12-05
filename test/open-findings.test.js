// Regression tests for the findings left open by review. Fake secrets / home paths are assembled at
// runtime so no literal sample is tracked (repo-guard scans every file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import claude from '../src/adapters/claude.js';
import codex from '../src/adapters/codex.js';
import omp from '../src/adapters/omp.js';
import vibe from '../src/adapters/vibe.js';
import * as safe from '../src/adapters/safe.js';
import { createStore } from '../src/core/store.js';
import { createRegistry } from '../src/core/registry.js';
import { createTailer } from '../src/core/tailer.js';
import { matchModel, createPricer, loadPricing } from '../src/core/pricing.js';
import { createNotifier } from '../src/core/notifier.js';
import { createStats } from '../src/core/stats.js';
import { createDemo } from '../src/demo.js';
import { createRedactor } from '../src/core/redact.js';

const recs = (...objs) => objs.map((obj, i) => ({ obj, offset: i * 100 }));
const tokenOk = (t) => {
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) {
    assert.ok(Number.isFinite(t[k]) && t[k] >= 0 && Number.isInteger(t[k]), `${k}=${t[k]}`);
  }
};

// ---------------------------------------------------------------- 1. token sanitiser
test('F1 safeCount/safeCost reject Infinity, negatives, NaN and cap huge values', () => {
  assert.equal(safe.safeCount(Infinity), 0);
  for (const v of [-1, NaN, undefined, null, {}, 'abc', -Infinity]) assert.equal(safe.safeCount(v), 0);
  assert.equal(safe.safeCount(12.9), 12);
  assert.equal(safe.safeCount('7'), 7);
  assert.ok(safe.safeCount(1e300) <= safe.MAX_TOKENS && safe.safeCount(1e300) > 0);
  assert.equal(safe.safeCost(-0.5), undefined);
  assert.equal(safe.safeCost(Infinity), undefined);
  assert.equal(safe.safeCost(0.25), 0.25);
  assert.ok(safe.safeCost(1e300) <= safe.MAX_COST_USD);
});

test('F1 every adapter sanitises hostile token counters (JSON 1e999 -> Infinity)', () => {
  const u = JSON.parse('{"input_tokens":1e999,"output_tokens":-5,"cache_read_input_tokens":2.7,"cache_creation_input_tokens":"x"}');
  const cl = claude.parse({ adapterId: 'claude', path: '/x/s1.jsonl', kind: 'jsonl', sessionHint: 's1' },
    recs({ type: 'assistant', timestamp: 1_700_000_000_000, message: { id: 'm1', model: 'claude-x', usage: u } }), { now: 1_700_000_000_000, fileState: {} });
  const cu = cl.find((e) => e.type === 'usage');
  assert.ok(cu, 'claude usage event');
  tokenOk(cu.tokens);
  assert.equal(cu.tokens.cacheRead, 2);

  const cx = codex.parse({ adapterId: 'codex', path: '/x/r.jsonl', kind: 'jsonl', sessionHint: 'c1' },
    recs({ type: 'event_msg', timestamp: '2026-01-01T00:00:00Z', payload: { type: 'token_count', info: { last_token_usage: JSON.parse('{"input_tokens":1e999,"cached_input_tokens":-3,"output_tokens":1e999,"cache_write_input_tokens":-1}') } } }), { now: 1, fileState: {} });
  tokenOk(cx.find((e) => e.type === 'usage').tokens);

  const vb = vibe.parse({ adapterId: 'vibe', path: '/x/v.jsonl', kind: 'jsonl', sessionHint: 'v1' },
    recs({ role: 'assistant', usage: JSON.parse('{"input_tokens":1e999,"output_tokens":-9,"cached_tokens":5}') }), { now: 1, fileState: {} });
  tokenOk(vb.find((e) => e.type === 'usage').tokens);

  const op = omp.parse({ adapterId: 'omp', path: '/x/omp.jsonl', kind: 'jsonl', sessionHint: 'o1' },
    recs({ type: 'message', timestamp: 1_700_000_000_000, message: { role: 'assistant', model: 'm', usage: JSON.parse('{"input":1e999,"output":-1,"cacheRead":3,"cacheWrite":1e999,"cost":{"total":1e999}}') } }), { now: 1, fileState: {} });
  const ou = op.find((e) => e.type === 'usage');
  tokenOk(ou.tokens);
  assert.equal(ou.reportedCost, undefined, 'non-finite reported cost is dropped');
});

test('F1 the store sanitises tokens and cost from a third-party adapter', () => {
  const store = createStore({ now: () => 1000 });
  store.apply([
    { key: 'a', sessionId: 's', harness: 'x', ts: 1, type: 'usage', tokens: { in: Infinity, out: -4, cacheRead: 2.9, cacheWrite: NaN }, reportedCost: Infinity },
    { key: 'b', sessionId: 's', harness: 'x', ts: 2, type: 'usage', tokens: { in: 5, out: 5 }, reportedCost: -3 },
  ]);
  const s = store.get('s');
  tokenOk(s.tokens);
  assert.ok(s.tokens.in <= safe.MAX_TOKENS + 5);
  assert.equal(s.reportedCost, 0);
  const snap = store.snapshot();
  assert.ok(Number.isFinite(snap.totals.reportedCost) && Number.isFinite(snap.totals.tokens.in));
});

// ---------------------------------------------------------------- 2. root symlink
test('F2 an agent root that is itself a symlink stays readable; escapes inside it do not', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-rootlink-')));
  try {
    const home = path.join(base, 'home');
    const dots = path.join(base, 'dotfiles', 'claude');
    fs.mkdirSync(path.join(dots, 'projects', 'p'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(dots, path.join(home, '.claude'));
    const f = path.join(home, '.claude', 'projects', 'p', 'a.jsonl');
    fs.writeFileSync(f, '{}\n');
    const env = { home, platform: 'darwin', now: 0 };
    assert.equal(safe.isAllowedPath('claude', f, env), true);
    safe.assertReadable('claude', f, env);
    // a link INSIDE the allowed root that leaves it is still denied
    const outside = path.join(base, 'outside.jsonl');
    fs.writeFileSync(outside, '{}\n');
    const evil = path.join(home, '.claude', 'projects', 'p', 'evil.jsonl');
    fs.symlinkSync(outside, evil);
    assert.equal(safe.isAllowedPath('claude', evil, env), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 3 + 4. registry
function sqliteAdapter(dbPath, read) {
  return {
    id: 'sq', label: 'SQ', color: '#000',
    detect: () => ({ state: 'ok' }),
    discover: () => [],
    parse: () => [],
    sqlite: { path: () => dbPath, read },
  };
}
const ev = (n) => ({ key: `sq:${n}`, harness: 'sq', sessionId: '@omp-db', ts: n, type: 'usage', tokens: { in: 1 } });

test('F3 busy/locked sqlite errors are retried with backoff; corrupt db stays off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-busy-'));
  try {
    const db = path.join(dir, 'a.db');
    fs.writeFileSync(db, 'x');
    let t = 1_000_000;
    let opens = 0;
    let mode = 'locked';
    const open = () => {
      opens++;
      if (mode === 'locked') throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      if (mode === 'corrupt') throw Object.assign(new Error('file is not a database'), { code: 'ERR_SQLITE_ERROR', errcode: 26 });
      return { close() {} };
    };
    const ad = sqliteAdapter(db, () => ({ events: [ev(1)], cursor: { rowid: 1 } }));
    const reg = createRegistry([ad], { env: { home: dir }, tailer: createTailer({}), openSqlite: open, now: () => t, backoffMs: 1000 });
    assert.deepEqual(await reg.scan(), []);
    assert.equal(opens, 1);
    assert.deepEqual(await reg.scan(), [], 'within backoff: no retry');
    assert.equal(opens, 1);
    t += 1500;
    mode = 'ok';
    const got = await reg.scan();
    assert.equal(opens, 2, 'retried after backoff');
    assert.equal(got.length, 1);

    // corrupt: sticky
    const reg2 = createRegistry([sqliteAdapter(db, () => ({ events: [ev(1)] }))], { env: { home: dir }, tailer: createTailer({}), openSqlite: open, now: () => t, backoffMs: 1000 });
    mode = 'corrupt';
    opens = 0;
    await reg2.scan();
    t += 10_000_000;
    mode = 'ok';
    assert.deepEqual(await reg2.scan(), []);
    assert.equal(opens, 1, 'corrupt db is never retried');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F4 adapter failure counter resets after a successful scan', async () => {
  let t = 5_000_000;
  let fail = true;
  let discovers = 0;
  const ad = {
    id: 'fl', label: 'FL', color: '#111',
    detect: () => ({ state: 'ok' }),
    discover() { discovers++; if (fail) throw new Error('boom'); return []; },
    parse: () => [],
  };
  const reg = createRegistry([ad], { env: { home: '/nonexistent-home' }, tailer: createTailer({}), now: () => t, backoffMs: 1000 });
  await reg.scan(); // failure 1 -> backoff 1s
  t += 1100;
  await reg.scan(); // failure 2 -> backoff 2s
  t += 2100;
  fail = false;
  await reg.scan(); // success: counter must reset
  assert.equal(reg.health()[0].state, 'ok');
  fail = true;
  t += 10;
  await reg.scan(); // failure 1 again -> backoff 1s (not 4s)
  const before = discovers;
  t += 1100;
  await reg.scan();
  assert.equal(discovers, before + 1, 'backoff started over after recovery');
});

// ---------------------------------------------------------------- 5. store replay exactness
test('F5 reportedCost after replace/replay equals a clean build exactly', () => {
  const costs = [0.1, 0.2, 0.3, 0.7, 0.000001, 1.1, 2.3];
  const mk = (i, c) => ({ key: `k${i}`, sessionId: 's', harness: 'x', ts: i + 1, type: 'usage', tokens: { in: 1 }, reportedCost: c });
  const clean = createStore({ now: () => 0 });
  clean.apply(costs.map((c, i) => mk(i, c)));
  const churn = createStore({ now: () => 0 });
  for (let round = 0; round < 20; round++) {
    churn.apply(costs.map((c, i) => ({ ...mk(i, c + (round % 2 ? 0.37 : 0.11)), ts: i + 1 })));
  }
  churn.apply(costs.map((c, i) => mk(i, c)));
  assert.equal(churn.get('s').reportedCost, clean.get('s').reportedCost);
  assert.equal(churn.snapshot().totals.reportedCost, clean.snapshot().totals.reportedCost);
});

// ---------------------------------------------------------------- 6/7. pricing
test('F6 user regex flags g/y never make matchModel stateful', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-pr-'));
  try {
    const p = path.join(dir, 'o.json');
    fs.writeFileSync(p, JSON.stringify({ models: [{ match: '/^abc-model$/gi', inputPerM: 1, outputPerM: 2 }] }));
    const table = loadPricing({ overridePath: p });
    for (let i = 0; i < 5; i++) assert.ok(matchModel(table, 'abc-model'), `call ${i}`);
    assert.ok(!table.models[0]._re.global && !table.models[0]._re.sticky);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F7 pricer forgets keys that later price, and aggregates keyless calls per model', () => {
  const table = { providers: {}, models: [], warnings: [] };
  const pr = createPricer(table);
  for (let i = 0; i < 1000; i++) pr.price({ model: 'mystery', provider: 'p', tokens: { in: 3 } });
  let list = pr.unpricedModels();
  assert.equal(list.length, 1);
  assert.equal(list[0].tokens, 3000);
  // a keyed record that becomes priced must disappear from the registry
  const table2 = { providers: {}, models: [], warnings: [] };
  const pr2 = createPricer(table2);
  pr2.price({ key: 'k1', model: 'm', provider: 'p', tokens: { in: 10 } });
  assert.equal(pr2.unpricedModels().length, 1);
  table2.models.push(...loadPricing({}).models, Object.defineProperties({ inputPerM: 1, outputPerM: 1 }, { _re: { value: /^m$/i }, _providers: { value: null } }));
  pr2.price({ key: 'k1', model: 'm', provider: 'p', tokens: { in: 10 } });
  assert.deepEqual(pr2.unpricedModels(), []);
});

// ---------------------------------------------------------------- 8. demo
test('F8 demo start/stop are idempotent: restart does not spawn a second scene', () => {
  const batches = [];
  const d = createDemo({ seed: 9, now: () => 1_800_000_000_000, emit: (e) => batches.push(e), intervalMs: 1_000_000 });
  d.start();
  d.start();
  const starts = batches.flat().filter((e) => e.type === 'session').length;
  assert.ok(starts > 0);
  d.stop();
  d.stop();
  d.start();
  d.stop();
  assert.equal(batches.flat().filter((e) => e.type === 'session').length, starts);
});

// ---------------------------------------------------------------- 9. notifier
test('F9 notifier dedupe survives a missing lastActivityAt and the seen set is bounded', () => {
  const n = createNotifier({ now: () => 1, platform: 'linux', maxSeen: 3 });
  n.markReady();
  const fin = (id, extra) => ({ id, from: 'running', to: 'finished', isRoot: true, ...extra });
  assert.equal(n.observe([fin('a', { ts: 100 })]).length, 1);
  assert.equal(n.observe([fin('a', { ts: 100 })]).length, 0, 'same finish is deduped');
  assert.equal(n.observe([fin('a', { ts: 200 })]).length, 1, 'a later finish of the same session is not swallowed');
  // LRU: fill beyond maxSeen, the oldest key is evicted
  for (const id of ['b', 'c', 'd', 'e']) n.observe([fin(id, { lastActivityAt: 1 })]);
  assert.equal(n.observe([fin('e', { lastActivityAt: 1 })]).length, 0, 'recent key still remembered');
  assert.equal(n.observe([fin('a', { ts: 100 })]).length, 1, 'oldest key was evicted');
});

// ---------------------------------------------------------------- 10. stats
test('F10 future-dated usage cannot make by/byWindow disagree with windows', () => {
  const NOW = Date.UTC(2025, 5, 15, 12);
  const st = createStats({ now: () => NOW, tzOffsetMin: 0 });
  const base = { harness: 'claude', provider: 'anthropic', model: 'm', project: 'p', tokens: { input: 10, output: 0 }, apiEquivalentUsd: 1, billedUsd: 0 };
  st.addUsage({ ...base, key: 'now', ts: NOW - 3600_000 });
  st.addUsage({ ...base, key: 'future', ts: NOW + 3 * 86_400_000 });
  const r = st.compute();
  assert.equal(r.windows.d30.calls, 1);
  const sum = (arr) => arr.reduce((a, e) => a + e.calls, 0);
  assert.equal(sum(r.by.model), 1);
  assert.equal(sum(r.byWindow.d30.model), 1);
  assert.equal(sum(r.byWindow.today.harness), 1);
});

// ---------------------------------------------------------------- 11. omp nested ids
test('F11 nested omp subagent transcripts get ids unique per parent', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-omp-')));
  try {
    const root = path.join(home, '.omp', 'agent', 'sessions', 'slug');
    for (const parent of ['2026-01-01T00-00-00Z_parent-one', '2026-01-02T00-00-00Z_parent-two']) {
      fs.mkdirSync(path.join(root, parent), { recursive: true });
      fs.writeFileSync(path.join(root, parent, 'Explore.jsonl'), '{"type":"session","id":"x"}\n');
      fs.writeFileSync(path.join(root, parent + '.jsonl'), '{"type":"session","id":"x"}\n');
    }
    const refs = omp.discover({ home, platform: 'darwin', now: Date.now() }, {});
    const nested = refs.filter((r) => r.parentHint);
    assert.equal(nested.length, 2);
    assert.equal(new Set(nested.map((r) => r.sessionHint)).size, 2, 'same-named agents of two parents do not merge');
    assert.deepEqual(nested.map((r) => r.parentHint).sort(), ['parent-one', 'parent-two']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 12. redact
test('F12 ordinary paths survive the base64 rule; real long tokens are still redacted', () => {
  const home = '/Use' + 'rs/zelda';
  const r = createRedactor({ home, username: 'zelda' });
  assert.equal(r.str(home + '/Desktop/MyProject2024'), '~/Desktop/MyProject2024');
  const deep = home + '/Documents/Projects/ClientWork/MyProject2024Final/src/components/Widget7';
  assert.equal(r.str(deep), '~/Documents/Projects/ClientWork/MyProject2024Final/src/components/Widget7');
  const token = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5YWJjZGVm';
  assert.ok(!r.str('t ' + token + ' end').includes(token));
  assert.ok(!r.str(home + '/x/' + token).includes(token), 'a token segment inside a path is still caught');
});
