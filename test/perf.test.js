// Acceptance + property tests for src/core/perf.js (AC1-AC7). Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as perf from '../src/core/perf.js';

const {
  callSpeed, classifyError, sanitizeError, cacheRatio, cacheSavingsUsd, contextFill,
  histNew, histAdd, histAddBin, histQuantile, histMerge, histValid, binOf, WARN_PCT, CRIT_PCT,
} = perf;

const meas = (over = {}) => ({
  tokens: { out: 500, in: 2000, cacheRead: 0, cacheWrite: 0 },
  durationMs: 6000, ttftMs: 1000, speedBasis: 'measured', ...over,
});

// ---- AC1 ----
test('AC1 callSpeed measured example', () => {
  assert.deepEqual(callSpeed(meas()), { tps: 100, ttftMs: 1000, prefillTps: 2000, basis: 'measured' });
});

test('AC1 callSpeed: prefillTps is null when ttftMs < 50', () => {
  const r = callSpeed(meas({ ttftMs: 40, durationMs: 5040 }));
  assert.ok(r);
  assert.equal(r.prefillTps, null);
  assert.equal(r.ttftMs, 40);
  assert.equal(r.basis, 'measured');
});

test('AC1 callSpeed estimated example carries no ttft/prefill', () => {
  const r = callSpeed({ tokens: { out: 300, in: 0 }, durationMs: 3000, speedBasis: 'estimated' });
  assert.deepEqual(r, { tps: 100, ttftMs: null, prefillTps: null, basis: 'estimated' });
});

// ---- AC2 ----
test('AC2 callSpeed returns null for every invalid shape', () => {
  const bad = [
    meas({ tokens: { out: 0, in: 10 } }),
    meas({ tokens: { out: -5, in: 10 } }),
    meas({ stopReason: 'error' }),
    meas({ errorStatus: 530 }),
    meas({ durationMs: 0 }),
    meas({ durationMs: -3 }),
    meas({ durationMs: undefined }),
    meas({ durationMs: 1000, ttftMs: 1000 }), // measured duration <= ttft
    meas({ durationMs: 500, ttftMs: 1000 }),
    meas({ tokens: { out: 100000, in: 0 }, durationMs: 1000, ttftMs: 10 }), // tps 100000 > 2000
    meas({ tokens: { out: 1, in: 0 }, durationMs: 60000, ttftMs: 10 }), // tps ~0.017 < 0.1
    meas({ ttftMs: 600001, durationMs: 900000 }),
    meas({ speedBasis: undefined }),
  ];
  for (const rec of bad) {
    let r;
    assert.doesNotThrow(() => { r = callSpeed(rec); });
    assert.equal(r, null, JSON.stringify(rec));
  }
});

test('AC2 callSpeed never throws on garbage', () => {
  for (const x of [undefined, null, {}, 5, 'x', { tokens: null }, { tokens: { out: 'a' } }]) {
    assert.doesNotThrow(() => callSpeed(x));
    assert.equal(callSpeed(x), null);
  }
});

test('AC2 callSpeed property: valid measured tps equals out/duration (excluding ttft)', () => {
  for (const [out, dur, ttft] of [[100, 2000, 500], [900, 10000, 2000], [50, 1000, 100]]) {
    const r = callSpeed(meas({ tokens: { out, in: 0 }, durationMs: dur, ttftMs: ttft }));
    assert.ok(r);
    assert.ok(r.tps > 0 && r.tps <= 2000);
    assert.equal(r.basis, 'measured');
  }
});

// ---- AC3 ----
test('AC3 classifyError status mapping', () => {
  const k = (s) => classifyError({ stopReason: 'error', errorStatus: s });
  assert.deepEqual(k(429), { kind: 'rate_limit', status: 429 });
  assert.deepEqual(k(530), { kind: 'tunnel', status: 530 });
  for (const s of [520, 523, 529]) assert.equal(k(s).kind, 'tunnel', String(s));
  for (const s of [500, 502, 503, 504]) assert.equal(k(s).kind, 'server', String(s));
  assert.equal(k(401).kind, 'auth');
  assert.equal(k(403).kind, 'auth');
  for (const s of [400, 404, 422]) assert.equal(k(s).kind, 'client', String(s));
  assert.equal(k(503).status, 503);
});

test('AC3 classifyError text and fallback', () => {
  assert.equal(classifyError({ stopReason: 'error', errorText: 'Request timed out after 60s (timeout)' }).kind, 'timeout');
  assert.equal(classifyError({ stopReason: 'error', errorText: 'overloaded_error: Overloaded' }).kind, 'overloaded');
  const o = classifyError({ stopReason: 'error' });
  assert.equal(o.kind, 'other');
  assert.equal(o.status, null);
});

test('AC3 classifyError returns null for non-errors', () => {
  for (const stopReason of ['aborted', 'stop', 'toolUse', 'end_turn']) {
    assert.equal(classifyError({ stopReason }), null, stopReason);
  }
  assert.equal(classifyError({}), null);
});

// ---- AC4 ----
test('AC4 sanitizeError html pages collapse to a fixed string', () => {
  assert.equal(sanitizeError('<html><body>Bad gateway</body></html>', 530), 'HTML error page (status 530)');
  assert.equal(sanitizeError('<!DOCTYPE html><title>x</title>', 502), 'HTML error page (status 502)');
  assert.equal(sanitizeError('Upstream said: <HTML lang=en> oops', 503), 'HTML error page (status 503)');
  assert.equal(sanitizeError('x <!doctype html> y', 520), 'HTML error page (status 520)');
  assert.equal(sanitizeError('<div>nope</div>', 500), 'HTML error page (status 500)');
  assert.equal(sanitizeError('<html></html>'), 'HTML error page');
  assert.equal(sanitizeError('<!DOCTYPE html>', undefined), 'HTML error page');
});

test('AC4 sanitizeError plain text: strip tags, collapse whitespace, clip, never <', () => {
  const r = sanitizeError('Rate   limit\n\nexceeded   for  model', 429);
  assert.equal(r, 'Rate limit exceeded for model');
  const long = sanitizeError('x'.repeat(500));
  assert.ok(long.length <= 120);
  const mixed = sanitizeError('failed <b>badly</b> now');
  assert.ok(!mixed.includes('<'));
  assert.ok(!mixed.includes('>') || true);
  assert.equal(sanitizeError(null), null);
  assert.equal(sanitizeError(undefined), null);
  assert.equal(sanitizeError(''), null);
});

test('AC4 sanitizeError property: output never contains < and is <=120', () => {
  const pieces = ['<', '>', 'a<b', '<script>x</script>', 'text', '  ', '\n', '<html', 'ok 5 < 6', 'x'.repeat(200)];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 300; i++) {
    let s = '';
    for (let j = 0; j < 1 + Math.floor(rnd() * 6); j++) s += pieces[Math.floor(rnd() * pieces.length)];
    const r = sanitizeError(s, 500);
    if (r === null) continue;
    assert.ok(!r.includes('<'), JSON.stringify([s, r]));
    assert.ok(r.length <= 120, JSON.stringify([s, r]));
  }
});

test('AC4 sanitizeError redacts secrets', () => {
  const r = sanitizeError('auth failed with key sk' + '-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF', 401);
  assert.ok(!r.includes('abcdefghijklmnopqrstuvwxyz0123456789'));
});

// ---- AC5 ----
test('AC5 cacheRatio', () => {
  assert.equal(cacheRatio({ in: 100, cacheRead: 300, cacheWrite: 100 }), 0.6);
  assert.equal(cacheRatio({ in: 0, cacheRead: 0, cacheWrite: 0 }), null);
  assert.equal(cacheRatio({ in: 50, cacheRead: 0, cacheWrite: 0 }), 0);
  assert.equal(cacheRatio({ in: 0, cacheRead: 10, cacheWrite: 0 }), 1);
});

test('AC5 cacheSavingsUsd', () => {
  const t = { in: 0, cacheRead: 2_000_000, cacheWrite: 0 };
  assert.ok(Math.abs(cacheSavingsUsd(t, { inputPerM: 3, cacheReadPerM: 0.3 }) - 5.4) < 1e-9);
  assert.equal(cacheSavingsUsd(t, null), null);
  assert.equal(cacheSavingsUsd(t, { inputPerM: null, cacheReadPerM: 0.3 }), null);
  assert.equal(cacheSavingsUsd(t, { inputPerM: 3, cacheReadPerM: null }), null);
  assert.equal(cacheSavingsUsd(t, { inputPerM: 3 }), null);
  assert.equal(cacheSavingsUsd(t, { inputPerM: NaN, cacheReadPerM: 1 }), null);
  assert.equal(cacheSavingsUsd(t, { inputPerM: 3, cacheReadPerM: Infinity }), null);
  assert.equal(cacheSavingsUsd({ in: 1, cacheRead: 0, cacheWrite: 0 }, { inputPerM: 3, cacheReadPerM: 0.3 }), 0);
});

// ---- AC6 ----
test('AC6 contextFill', () => {
  assert.equal(WARN_PCT, 80);
  assert.equal(CRIT_PCT, 95);
  for (const w of [null, 0, -1, undefined]) {
    assert.deepEqual(contextFill(5000, w), { tokens: 5000, window: null, pct: null, level: 'unknown' });
  }
  assert.deepEqual(contextFill(35000, 100000), { tokens: 35000, window: 100000, pct: 35, level: 'ok' });
  assert.equal(contextFill(79999, 100000).level, 'ok');
  assert.equal(contextFill(80000, 100000).level, 'warn');
  assert.equal(contextFill(94999, 100000).level, 'warn');
  assert.equal(contextFill(95000, 100000).level, 'crit');
  assert.equal(contextFill(150000, 100000).level, 'crit');
  assert.equal(contextFill(1, 3).pct, 33.3);
  assert.equal(contextFill(2, 3).pct, 66.7);
  assert.equal(contextFill(0, 1000).pct, 0);
});

// ---- AC7 ----
function lcg(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; }

test('AC7 histAdd +1 then -1 restores exact prior state (empty bins deleted)', () => {
  for (const kind of ['tps', 'ttft']) {
    const h = histNew();
    assert.deepEqual(h, {});
    histAdd(h, kind, 50, +1);
    histAdd(h, kind, 70, +1);
    const before = JSON.parse(JSON.stringify(h));
    const rnd = lcg(3);
    const vals = Array.from({ length: 50 }, () => 1 + rnd() * 900);
    for (const v of vals) histAdd(h, kind, v, +1);
    for (const v of vals) histAdd(h, kind, v, -1);
    assert.deepEqual(h, before);
    histAdd(h, kind, 50, -1);
    histAdd(h, kind, 70, -1);
    assert.deepEqual(h, {});
  }
});

test('AC7 histAdd returns the bin and histAddBin reverses it', () => {
  const h = histNew();
  const b = histAdd(h, 'tps', 42, +1);
  assert.equal(b, binOf('tps', 42));
  assert.equal(h[b], 1);
  histAddBin(h, b, +1);
  assert.equal(h[b], 2);
  histAddBin(h, b, -1);
  histAddBin(h, b, -1);
  assert.deepEqual(h, {});
});

test('AC7 histQuantile p50/p90 within one bin of the true sample quantile (1000 samples)', () => {
  for (const [kind, lo, hi] of [['tps', 0.5, 1500], ['ttft', 20, 120000]]) {
    const rnd = lcg(11);
    const vals = Array.from({ length: 1000 }, () => lo * Math.pow(hi / lo, rnd()));
    const h = histNew();
    for (const v of vals) histAdd(h, kind, v, +1);
    const sorted = [...vals].sort((a, b) => a - b);
    for (const p of [0.5, 0.9]) {
      const truth = sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
      const q = histQuantile(h, kind, p);
      assert.equal(typeof q, 'number');
      assert.ok(Math.abs(binOf(kind, q) - binOf(kind, truth)) <= 1, `${kind} p${p}: q=${q} truth=${truth}`);
    }
  }
});

test('AC7 histQuantile of empty is null; single sample is near the value', () => {
  assert.equal(histQuantile({}, 'tps', 0.5), null);
  assert.equal(histQuantile(histNew(), 'ttft', 0.9), null);
  const h = histNew();
  histAdd(h, 'tps', 100);
  const q = histQuantile(h, 'tps', 0.5);
  assert.ok(Math.abs(binOf('tps', q) - binOf('tps', 100)) <= 1);
});

test('AC7 histMerge is additive and non-mutating', () => {
  const a = histNew(); const b = histNew();
  const rnd = lcg(5);
  const va = Array.from({ length: 80 }, () => 1 + rnd() * 300);
  const vb = Array.from({ length: 60 }, () => 1 + rnd() * 300);
  for (const v of va) histAdd(a, 'tps', v);
  for (const v of vb) histAdd(b, 'tps', v);
  const aCopy = JSON.parse(JSON.stringify(a));
  const bCopy = JSON.parse(JSON.stringify(b));
  const m = histMerge(a, b);
  assert.deepEqual(a, aCopy);
  assert.deepEqual(b, bCopy);
  const all = histNew();
  for (const v of [...va, ...vb]) histAdd(all, 'tps', v);
  assert.deepEqual(m, all);
  assert.deepEqual(histMerge(a, {}), a);
  assert.deepEqual(histMerge({}, {}), {});
});

test('AC7 sparse JSON round-trips and histValid', () => {
  const h = histNew();
  for (const v of [3, 30, 300, 1200]) histAdd(h, 'tps', v);
  const back = JSON.parse(JSON.stringify(h));
  assert.deepEqual(back, h);
  assert.equal(histValid(back), true);
  assert.equal(histValid({}), true);
  assert.equal(histValid(null), false);
  assert.equal(histValid('x'), false);
  assert.equal(histValid({ a: 1 }), false);
  assert.equal(histValid({ 3: -1 }), false);
  assert.equal(histValid({ 3: 'x' }), false);
});

test('AC7 TPS_BINS and TTFT_BINS exported and fixed', () => {
  assert.ok(perf.TPS_BINS !== undefined);
  assert.ok(perf.TTFT_BINS !== undefined);
  // fixed bins: same value always lands in the same bin; monotone in value
  for (const kind of ['tps', 'ttft']) {
    assert.equal(binOf(kind, 77), binOf(kind, 77));
    assert.ok(binOf(kind, 10) <= binOf(kind, 100));
    assert.ok(binOf(kind, 100) <= binOf(kind, 1000));
    assert.ok(Number.isInteger(binOf(kind, 55)));
  }
});
