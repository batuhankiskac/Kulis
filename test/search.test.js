/** search: bounded in-memory transcript index. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearch } from '../src/core/search.js';

const msg = (sid, ts, text, role = 'user', key) => ({ key: key ?? `${sid}:${ts}:${text}`, harness: 'claude', sessionId: sid, ts, type: 'message', role, text });

test('AND of tokens, case-insensitive, newest first, with ranges', () => {
  const s = createSearch();
  s.index(msg('a', 100, 'Fix the Login bug'), { harness: 'claude', project: 'acme' });
  s.index(msg('b', 300, 'login page styling', 'assistant'), { harness: 'omp', project: 'web' });
  s.index(msg('c', 200, 'unrelated'), { harness: 'claude', project: 'acme' });
  const r = s.query('LOGIN fix');
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].sid, 'a');
  assert.equal(r.results[0].project, 'acme');
  assert.equal(r.results[0].kind, 'user');
  assert.deepEqual(r.results[0].ranges, [[0, 3], [8, 13]]);
  const r2 = s.query('login');
  assert.deepEqual(r2.results.map((x) => x.sid), ['b', 'a']);
  assert.equal(r2.results[0].kind, 'assistant');
});

test('indexes tool names, summaries and file paths', () => {
  const s = createSearch();
  s.index({ key: 't', harness: 'claude', sessionId: 'a', ts: 1, type: 'tool', tool: { name: 'Edit', summary: '/w/p/app.js', files: ['/w/p/app.js'] } }, { harness: 'claude', project: 'p' });
  const kinds = s.query('app.js').results.map((r) => r.kind).sort();
  assert.deepEqual(kinds, ['file', 'tool']);
});

test('redacts before storing and in results', () => {
  const s = createSearch({ redact: (t) => t.replace(/sk-[A-Za-z0-9]+/g, '[redacted]') });
  s.index(msg('a', 1, 'my key is sk-SECRET12345 ok'), {});
  assert.equal(s.query('sk-secret').results.length, 0);
  const r = s.query('key is');
  assert.equal(JSON.stringify(r).includes('SECRET12345'), false);
  assert.match(r.results[0].snippet, /\[redacted\]/);
});

test('indexes the first 400 chars and returns a 160-char window around the hit (R25-05)', () => {
  const s = createSearch();
  s.index(msg('a', 1, 'x'.repeat(1000)), {});
  assert.equal(s.query('xx').results[0].snippet.length, 160);
  s.index(msg('a', 2, `${'x'.repeat(390)}hit${'x'.repeat(600)}`), {});
  assert.equal(s.query('hit').results.length, 1);
  s.index(msg('a', 3, `${'x'.repeat(400)}late`), {});
  assert.equal(s.query('late').results.length, 0);
});

test('per-session and global caps evict the oldest first', () => {
  const s = createSearch({ perSession: 3, global: 5 });
  for (let i = 0; i < 6; i++) s.index(msg('a', i, `alpha ${i}`), {});
  assert.equal(s.size(), 3);
  assert.deepEqual(s.query('alpha').results.map((r) => r.ts), [5, 4, 3]);
  for (let i = 0; i < 3; i++) s.index(msg('b', 10 + i, `beta ${i}`), {});
  for (let i = 0; i < 3; i++) s.index(msg('c', 20 + i, `gamma ${i}`), {});
  assert.equal(s.size(), 5);
  assert.equal(s.query('alpha').results.length, 0);
});

test('duplicate event keys are indexed once', () => {
  const s = createSearch();
  s.index(msg('a', 1, 'same', 'user', 'k1'), {});
  s.index(msg('a', 1, 'same', 'user', 'k1'), {});
  assert.equal(s.size(), 1);
});

test('limit is clamped to 1..50 and truncated flags extra matches', () => {
  const s = createSearch();
  for (let i = 0; i < 80; i++) s.index(msg(`s${i}`, i, `needle ${i}`), {});
  const r = s.query('needle', { limit: 500 });
  assert.equal(r.results.length, 50);
  assert.equal(r.truncated, true);
  assert.equal(s.query('needle', { limit: 0 }).results.length, 1);
  assert.equal(s.query('needle 7', { limit: 50 }).truncated, false);
});

test('budget deadline stops the scan and reports truncated', () => {
  let t = 0;
  const s = createSearch({ now: () => t });
  for (let i = 0; i < 1000; i++) s.index(msg(`s${i}`, i, `hay ${i}`), {});
  const full = s.query('hay', { limit: 50, budgetMs: 1000 });
  assert.equal(full.results.length, 50);
  const cut = s.query('hay', { limit: 50, budgetMs: 0 });
  assert.equal(cut.truncated, true);
  assert.ok(cut.results.length <= 50);
});

test('empty/garbage queries and events never throw', () => {
  const s = createSearch();
  assert.deepEqual(s.query(''), { results: [], truncated: false });
  assert.deepEqual(s.query(null), { results: [], truncated: false });
  for (const j of [null, 5, {}, { sessionId: 'a', type: 'message' }]) assert.doesNotThrow(() => s.index(j, null));
});

test('per-session eviction does not leave dead entries retained in the global queue', () => {
  const s = createSearch({ perSession: 5, global: 1000 });
  for (let i = 0; i < 20000; i++) s.index(msg('a', i, `needle ${i}`, 'user', `k${i}`), {});
  assert.equal(s.size(), 5);
  // query must not walk thousands of dead entries: count deadline checks (one per 256 scanned items)
  let calls = 0;
  const s2 = createSearch({ perSession: 5, global: 1000, now: () => ++calls });
  for (let i = 0; i < 20000; i++) s2.index(msg('a', i, `needle ${i}`, 'user', `k${i}`), {});
  calls = 0;
  const r = s2.query('needle', { budgetMs: 1e9 });
  assert.equal(r.results.length, 5);
  assert.ok(calls <= 10, `deadline checks=${calls}`);
});

test('global eviction does not grow a session list of dead entries', () => {
  const s = createSearch({ perSession: 500, global: 100 });
  for (let i = 0; i < 20000; i++) s.index(msg('a', i, `needle ${i}`, 'user', `k${i}`), {});
  assert.equal(s.size(), 100);
  assert.ok(s._debug === undefined); // no test hooks in the public surface
  assert.equal(s.query('needle', { limit: 50 }).results.length, 50);
});
