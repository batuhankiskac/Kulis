// Acceptance tests for A13 (OpenRouter price cache) and A14 (provider status). Spec only; fetchJson is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OPENROUTER_MODELS_URL, STATUS_URLS, createOpenRouterPrices, createProviderStatus } from '../src/core/extras.js';

const H = 3600_000;
const MIN = 60_000;
function clock(t = 1_700_000_000_000) { const c = { t, now: () => c.t, adv(ms) { c.t += ms; } }; return c; }
const ok = (json) => ({ ok: true, status: 200, json });
const orBody = (rows) => ok({ data: rows });
const row = (id, prompt, completion, extra = {}) => ({ id, pricing: { prompt, completion, ...extra } });

test('A13 constants point at the documented hosts', () => {
  assert.equal(OPENROUTER_MODELS_URL, 'https://openrouter.ai/api/v1/models');
  assert.equal(STATUS_URLS.anthropic, 'https://status.anthropic.com/api/v2/summary.json');
  assert.equal(STATUS_URLS.openai, 'https://status.openai.com/api/v2/summary.json');
});

test('A13 converts per-token strings to USD per 1M and looks up by exact id', async () => {
  const c = clock();
  const urls = [];
  const p = createOpenRouterPrices({ fetchJson: async (u) => { urls.push(u); return orBody([row('acme/foo-model', '0.000003', '0.000015', { input_cache_read: '0.0000003' })]); }, now: c.now });
  await p.refresh();
  assert.equal(urls[0], OPENROUTER_MODELS_URL);
  const r = p.lookup('acme/foo-model', null);
  assert.ok(r);
  assert.ok(Math.abs(r.in - 3) < 1e-9);
  assert.ok(Math.abs(r.out - 15) < 1e-9);
  if (r.cacheRead !== undefined) assert.ok(Math.abs(r.cacheRead - 0.3) < 1e-9);
});

test('A13 lookup matches provider/name but nothing fuzzy', async () => {
  const p = createOpenRouterPrices({ fetchJson: async () => orBody([row('acme/foo-model', '0.000001', '0.000002')]), now: clock().now });
  await p.refresh();
  assert.ok(p.lookup('foo-model', 'acme'));
  assert.equal(p.lookup('foo-model', 'other'), null);
  assert.equal(p.lookup('foo-mod', 'acme'), null);
  assert.equal(p.lookup('foo-model-2', 'acme'), null);
  assert.equal(p.lookup('acme/foo', null), null);
  assert.equal(p.lookup('unknown', null), null);
});

test('A13 ignores non-finite and negative prices', async () => {
  const p = createOpenRouterPrices({
    fetchJson: async () => orBody([
      row('x/neg', '-0.000001', '0.000002'), row('x/nan', 'abc', '0.000002'), row('x/inf', '0.000001', 'Infinity'),
      row('x/good', '0.000001', '0.000002'),
    ]),
    now: clock().now,
  });
  await p.refresh();
  assert.equal(p.lookup('x/neg', null), null);
  assert.equal(p.lookup('x/nan', null), null);
  assert.equal(p.lookup('x/inf', null), null);
  assert.ok(p.lookup('x/good', null));
});

test('A13 fetches at most once per 24h', async () => {
  const c = clock();
  let n = 0;
  const p = createOpenRouterPrices({ fetchJson: async () => { n++; return orBody([row('a/b', '0.000001', '0.000001')]); }, now: c.now });
  await p.refresh(); await p.refresh();
  assert.equal(n, 1);
  c.adv(23 * H); await p.refresh();
  assert.equal(n, 1);
  c.adv(2 * H); await p.refresh();
  assert.equal(n, 2);
});

test('A13 a cached entry younger than 24h prevents a fetch and serves lookups', async () => {
  const c = clock();
  let n = 0;
  const cached = { fetchedAt: c.t - 2 * H, prices: { 'a/cached': { inPerM: 1.5, outPerM: 7 } } };
  const p = createOpenRouterPrices({ fetchJson: async () => { n++; return orBody([]); }, now: c.now, cached });
  await p.refresh();
  assert.equal(n, 0);
  const r = p.lookup('a/cached', null);
  assert.ok(r);
  assert.equal(r.in, 1.5);
  assert.equal(r.out, 7);
});

test('A13 a stale cache (older than 24h) is refetched', async () => {
  const c = clock();
  let n = 0;
  const cached = { fetchedAt: c.t - 25 * H, prices: { 'a/cached': { inPerM: 1, outPerM: 2 } } };
  const p = createOpenRouterPrices({ fetchJson: async () => { n++; return orBody([row('a/new', '0.000001', '0.000001')]); }, now: c.now, cached });
  await p.refresh();
  assert.equal(n, 1);
});

test('A13 failures back off exponentially, capped at 24h, and never reject', async () => {
  const c = clock();
  let n = 0;
  const p = createOpenRouterPrices({ fetchJson: async () => { n++; return { ok: false, kind: 'network' }; }, now: c.now });
  await assert.doesNotReject(p.refresh());
  assert.equal(n, 1);
  await p.refresh(); // immediately again: backed off
  assert.equal(n, 1);
  // however many failures accumulate, 24h + 1s after the last attempt a fetch is always allowed
  for (let i = 0; i < 12; i++) { c.adv(25 * H); await p.refresh(); }
  assert.equal(n, 13);
  assert.equal(p.lookup('anything', null), null);
});

test('A13 a throwing fetchJson or malformed body never rejects', async () => {
  const p1 = createOpenRouterPrices({ fetchJson: async () => { throw new Error('boom'); }, now: clock().now });
  await assert.doesNotReject(p1.refresh());
  for (const body of [ok(null), ok({}), ok({ data: 'x' }), ok({ data: [null, 1, {}] })]) {
    const p = createOpenRouterPrices({ fetchJson: async () => body, now: clock().now });
    await assert.doesNotReject(p.refresh());
    assert.equal(p.lookup('a/b', null), null);
  }
});

test('A13 exportCache is limited to seen unpriced models and 200 entries', async () => {
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push(row(`v/m${i}`, '0.000001', '0.000002'));
  const c = clock();
  const p = createOpenRouterPrices({ fetchJson: async () => orBody(rows), now: c.now });
  await p.refresh();
  const some = p.exportCache(['v/m1', 'v/m2', 'not/there']);
  assert.equal(typeof some.fetchedAt, 'number');
  assert.deepEqual(Object.keys(some.prices).sort(), ['v/m1', 'v/m2']);
  assert.equal(some.prices['v/m1'].inPerM, 1);
  assert.equal(some.prices['v/m1'].outPerM, 2);
  const all = p.exportCache(rows.map((r) => r.id));
  assert.ok(Object.keys(all.prices).length <= 200);
  assert.deepEqual(Object.keys(p.exportCache([]).prices), []);
});

test('A13 status() reports a state and fetchedAt', async () => {
  const c = clock();
  const p = createOpenRouterPrices({ fetchJson: async () => orBody([row('a/b', '0.000001', '0.000001')]), now: c.now });
  await p.refresh();
  const s = p.status();
  assert.equal(typeof s.state, 'string');
  assert.equal(s.fetchedAt, c.t);
});

// ---- A14 provider status
const summary = (indicator = 'minor', incidents = []) => ok({ status: { indicator, description: 'Partially Degraded Service' }, incidents });
const inc = (over = {}) => ({ name: 'Elevated errors', status: 'investigating', impact: 'minor', updated_at: '2026-01-01T00:00:00Z', ...over });

test('A14 fetches only when recentErrorCount >= 3', async () => {
  const urls = [];
  const s = createProviderStatus({ fetchJson: async (u) => { urls.push(u); return summary(); }, now: clock().now });
  await s.maybeFetch('anthropic', 0);
  await s.maybeFetch('anthropic', 2);
  assert.equal(urls.length, 0);
  assert.deepEqual(s.get().anthropic, undefined);
  await s.maybeFetch('anthropic', 3);
  assert.deepEqual(urls, [STATUS_URLS.anthropic]);
  await s.maybeFetch('openai', 10);
  assert.equal(urls[1], STATUS_URLS.openai);
});

test('A14 at most once per 5 min per provider (failures) and 15 min cache (successes)', async () => {
  const c = clock();
  let n = 0;
  let ok = false;
  const s = createProviderStatus({ fetchJson: async () => { n++; return ok ? summary() : { ok: false, kind: 'http' }; }, now: c.now });
  await s.maybeFetch('anthropic', 5);
  c.adv(4 * MIN); await s.maybeFetch('anthropic', 5);
  assert.equal(n, 1);
  c.adv(2 * MIN); ok = true; await s.maybeFetch('anthropic', 5);
  assert.equal(n, 2);
  c.adv(6 * MIN); await s.maybeFetch('anthropic', 5); // fresh success is served from the 15 min cache
  assert.equal(n, 2);
  c.adv(10 * MIN); await s.maybeFetch('anthropic', 5);
  assert.equal(n, 3);
  await s.maybeFetch('openai', 5); // independent per provider
  assert.equal(n, 4);
});

test('A14 get() shape, clipping to 200 chars and redaction', async () => {
  const c = clock();
  const long = 'x'.repeat(500);
  const s = createProviderStatus({
    fetchJson: async () => summary('major', [inc({ name: long }), inc({ name: 'has SECRETWORD inside' })]),
    now: c.now,
    redact: (t) => String(t).replaceAll('SECRETWORD', '[redacted]'),
  });
  await s.maybeFetch('anthropic', 4);
  const a = s.get().anthropic;
  assert.equal(a.indicator, 'major');
  assert.equal(typeof a.description, 'string');
  assert.equal(a.fetchedAt, c.t);
  assert.equal(a.incidents.length, 2);
  for (const k of ['name', 'status', 'impact', 'updatedAt']) assert.ok(k in a.incidents[0], k);
  assert.ok(a.incidents[0].name.length <= 200);
  assert.ok(!JSON.stringify(s.get()).includes('SECRETWORD'));
  assert.ok(a.incidents[1].name.includes('[redacted]'));
});

test('A14 a failure keeps the previous value and never throws', async () => {
  const c = clock();
  let mode = 'ok';
  const s = createProviderStatus({
    fetchJson: async () => { if (mode === 'ok') return summary('minor', [inc()]); if (mode === 'throw') throw new Error('x'); return { ok: false, kind: 'timeout' }; },
    now: c.now,
  });
  await s.maybeFetch('anthropic', 3);
  const before = JSON.stringify(s.get().anthropic);
  mode = 'fail'; c.adv(6 * MIN);
  await assert.doesNotReject(s.maybeFetch('anthropic', 3));
  assert.equal(JSON.stringify(s.get().anthropic), before);
  mode = 'throw'; c.adv(6 * MIN);
  await assert.doesNotReject(s.maybeFetch('anthropic', 3));
  assert.equal(JSON.stringify(s.get().anthropic), before);
});

test('A14 malformed bodies and unknown providers never throw', async () => {
  for (const body of [ok(null), ok({}), ok({ status: 5 }), ok({ status: {}, incidents: 'x' })]) {
    const s = createProviderStatus({ fetchJson: async () => body, now: clock().now });
    await assert.doesNotReject(s.maybeFetch('anthropic', 9));
    assert.doesNotThrow(() => s.get());
  }
  const s = createProviderStatus({ fetchJson: async () => summary(), now: clock().now });
  await assert.doesNotReject(s.maybeFetch('nope', 9));
});

test('A13 partial cache: a miss for a model not in the cache allows one early refresh per 6 h, respecting failure backoff', async () => {
  const c = clock();
  const cached = { fetchedAt: c.t - 2 * H, prices: { 'acme/old-model': { inPerM: 1, outPerM: 2 } } };
  let calls = 0;
  let fail = false;
  const fetchJson = async () => { calls++; return fail ? { ok: false } : orBody([row('acme/old-model', '0.000001', '0.000002'), row('acme/new-model', '0.000003', '0.000004')]); };
  const p = createOpenRouterPrices({ fetchJson, now: c.now, cached });
  await p.refresh();
  assert.equal(calls, 0, 'young cache and no miss: no fetch');
  assert.ok(p.lookup('old-model', 'acme'));
  assert.equal(p.lookup('new-model', 'acme'), null, 'not in the partial cache');
  fail = true;
  await p.refresh();
  assert.equal(calls, 1, 'the miss triggers an early refresh');
  assert.equal(p.lookup('new-model', 'acme'), null);
  c.adv(10 * MIN);
  fail = false;
  p.lookup('new-model', 'acme');
  await p.refresh();
  assert.equal(calls, 1, 'failure backoff still holds');
  c.adv(7 * H);
  p.lookup('new-model', 'acme');
  await p.refresh();
  assert.equal(calls, 2);
  assert.ok(p.lookup('new-model', 'acme'), 'priced after the early refresh');
  // full catalog now: further misses never trigger another early refresh
  c.adv(7 * H);
  p.lookup('never-seen', 'acme');
  await p.refresh();
  assert.equal(calls, 2);
});

test('R47-01 status text clipped at 200 units never ends in half a surrogate pair', async () => {
  const s = createProviderStatus({ fetchJson: async () => ok({ status: { indicator: 'minor', description: 'a'.repeat(199) + '\u{1F600}tail' }, incidents: [inc({ name: 'b'.repeat(199) + '\u{1F600}' })] }), now: clock().now });
  await s.maybeFetch('anthropic', 5);
  const a = s.get().anthropic;
  for (const t of [a.description, ...a.incidents.map((i) => i.name)]) {
    assert.ok(!/[\uD800-\uDBFF]$/.test(t), 'no lone high surrogate at the end');
    assert.ok(t.length <= 200);
  }
});

test('R47-02 a model priced 0/0 without a :free suffix stays unpriced (never $0)', async () => {
  const p = createOpenRouterPrices({ fetchJson: async () => orBody([row('acme/stealth', '0', '0'), row('acme/real', '0.000001', '0.000002')]), now: clock().now });
  await p.refresh();
  assert.equal(p.lookup('acme/stealth', null), null);
  assert.ok(p.lookup('acme/real', null));
});

test('R48-01 a persisted 0/0 price from an older cache stays unpriced after restart', async () => {
  const c = clock();
  const p = createOpenRouterPrices({ fetchJson: async () => orBody([]), now: c.now, cached: { fetchedAt: c.t - H, prices: { 'x/y': { inPerM: 0, outPerM: 0 }, 'x/z': { inPerM: 1, outPerM: 2 } } } });
  assert.equal(p.lookup('x/y', null), null);
  assert.ok(p.lookup('x/z', null));
});
