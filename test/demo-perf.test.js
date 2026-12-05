// Lane L2 acceptance tests: AC19 (demo data for speed / model comparison / errors / cache / context fill).
// Event shape is probed tolerantly; context and pricing tables are read straight from the bundled JSON files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createDemo } from '../src/demo.js';
import { loadPricing, matchModel } from '../src/core/pricing.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const D = 24 * 3600_000;
const mk = (o = {}) => createDemo({ seed: 42, now: () => NOW, emit: () => {}, ...o });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usage = (evs) => evs.filter((e) => e && e.type === 'usage');
const hist = mk().history();
const U = usage(hist);

const bundledPricing = fileURLToPath(new URL('../pricing/pricing.json', import.meta.url));
const bundledContext = fileURLToPath(new URL('../pricing/context.json', import.meta.url));
const pricing = loadPricing({ bundledPath: bundledPricing });
const norm = (s) => String(s ?? '').toLowerCase();
const toRe = (m) => {
  const r = /^\/(.*)\/([a-z]*)$/.exec(m);
  if (r) return new RegExp(r[1], r[2]);
  return new RegExp('^' + m.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
};
const ctxEntries = (() => {
  const j = JSON.parse(fs.readFileSync(bundledContext, 'utf8'));
  const list = Array.isArray(j) ? j : j.models || j.entries || [];
  return list.map((e) => ({ re: toRe(e.match), providers: e.provider == null ? null : [].concat(e.provider).map(norm), window: e.window }));
})();
const windowOf = (model, provider) => {
  for (const e of ctxEntries) {
    if (e.providers && !e.providers.includes(norm(provider))) continue;
    if (e.re.test(model)) return Number.isFinite(e.window) && e.window > 0 ? e.window : null;
  }
  return null;
};
const inputSide = (e) => (e.tokens.in || 0) + (e.tokens.cacheRead || 0) + (e.tokens.cacheWrite || 0);

test('AC19 demo history is deterministic including the new timing/error fields', () => {
  assert.deepEqual(mk().history(), mk().history());
  assert.notDeepEqual(usage(mk({ seed: 7 }).history()), U);
});

test('AC19 measured rows: omp-style usage with plausible duration, ttft and speedBasis=measured', () => {
  const m = U.filter((e) => e.speedBasis === 'measured');
  assert.ok(m.length >= 20, `measured events=${m.length}`);
  let withTtft = 0;
  for (const e of m) {
    assert.ok(e.durationMs > 0, 'duration positive');
    if (e.ttftMs !== undefined) { withTtft++; assert.ok(e.ttftMs >= 0 && e.ttftMs < e.durationMs, 'ttft within duration'); }
    if (e.stopReason !== 'error' && e.tokens.out > 0) {
      const tps = (e.tokens.out * 1000) / (e.ttftMs !== undefined ? e.durationMs - e.ttftMs : e.durationMs);
      assert.ok(tps > 0.1 && tps <= 2000, `tps ${tps} plausible`);
    }
  }
  assert.ok(withTtft >= 10, 'most measured rows carry ttft');
  assert.ok(m.some((e) => e.harness === 'omp'));
});

test('AC19 estimated rows: claude/codex-style, no ttft, labelled estimated, duration present', () => {
  const est = U.filter((e) => e.speedBasis === 'estimated');
  assert.ok(est.length >= 10, `estimated events=${est.length}`);
  for (const e of est) {
    assert.ok(e.durationMs > 300 && e.durationMs <= 600_000, `estimated gap in range: ${e.durationMs}`);
    assert.equal(e.ttftMs, undefined, 'estimates never carry ttft');
    assert.ok(e.tokens.out >= 20, 'estimate only for output >= 20');
    assert.ok(['claude', 'codex'].includes(e.harness), `estimated harness ${e.harness}`);
  }
  const harnesses = new Set(est.map((e) => e.harness));
  assert.ok(harnesses.has('claude') && harnesses.has('codex'));
  assert.ok(U.some((e) => e.harness === 'claude' && e.speedBasis === undefined), 'not every claude row is faked');
});

test('AC19 flaky fictional provider yields 429, 530 and 503 errors with sanitised text, incl. an HTML body', () => {
  const errs = U.filter((e) => e.errorStatus !== undefined);
  const statuses = new Set(errs.map((e) => e.errorStatus));
  for (const s of [429, 530, 503]) assert.ok(statuses.has(s), `status ${s}`);
  const providers = new Set(errs.map((e) => e.provider));
  assert.ok(providers.size >= 1);
  for (const e of errs) {
    assert.equal(e.stopReason, 'error');
    if (e.errorText !== undefined) {
      assert.ok(e.errorText.length <= 120);
      assert.ok(!e.errorText.includes('<'), 'no markup in demo error text');
    }
  }
  assert.ok(errs.some((e) => /^HTML error page( \(status \d+\))?$/.test(e.errorText || '')), 'an HTML-body failure is present, sanitised');
  assert.ok(errs.some((e) => e.errorStatus === 530 && e.errorText === 'HTML error page (status 530)'));
  const flaky = errs.filter((e) => e.provider === errs[0].provider);
  assert.ok(flaky.length >= 5, 'a flaky provider has several failures');
  const ok = U.filter((e) => e.provider === errs[0].provider && e.errorStatus === undefined);
  assert.ok(ok.length > flaky.length, 'the flaky provider mostly succeeds');
});

test('AC19 includes a fictional local llama provider', () => {
  assert.ok(U.some((e) => /llama/i.test(`${e.provider} ${e.model}`)), 'local llama provider/model present');
});

test('AC19 cache-heavy sessions: cacheRead dominates input side for some sessions', () => {
  const bySession = new Map();
  for (const e of U) {
    const a = bySession.get(e.sessionId) || { r: 0, t: 0 };
    a.r += e.tokens.cacheRead || 0; a.t += inputSide(e);
    bySession.set(e.sessionId, a);
  }
  const heavy = [...bySession.values()].filter((a) => a.t > 0 && a.r / a.t >= 0.6);
  assert.ok(heavy.length >= 3, `cache-heavy sessions=${heavy.length}`);
  assert.ok([...bySession.values()].some((a) => a.t > 0 && a.r / a.t < 0.2), 'and some with little cache');
});

test('AC19 context fill: models near 35%, 82% and 96% of their bundled window, plus one unknown-window model', () => {
  const maxFill = new Map(); // `${model}|${provider}` -> {fill, window}
  const unknown = new Set();
  for (const e of U) {
    if (!e.model || inputSide(e) === 0) continue;
    const w = windowOf(e.model, e.provider);
    if (w === null) { unknown.add(`${e.provider}/${e.model}`); continue; }
    const k = `${e.model}|${e.provider}`;
    const pct = (100 * inputSide(e)) / w;
    assert.ok(pct <= 100, `fill ${pct.toFixed(1)}% of ${w} for ${k} must not exceed the window`);
    maxFill.set(k, Math.max(maxFill.get(k) ?? 0, pct));
  }
  const pcts = [...maxFill.values()];
  assert.ok(pcts.some((p) => p >= 30 && p <= 42), `a ~35% model: ${pcts.map((p) => p.toFixed(0))}`);
  assert.ok(pcts.some((p) => p >= 78 && p < 90), 'a ~82% model (warn level)');
  assert.ok(pcts.some((p) => p >= 92 && p <= 100), 'a ~96% model (crit level)');
  assert.ok(unknown.size >= 1, 'one model with an unknown window');
});

test('AC19 demo model ids hit the bundled pricing table (except deliberately unpriced local/unknown ones)', () => {
  const seen = new Map();
  for (const e of U) if (e.model) seen.set(`${e.provider}|${e.model}`, [e.model, e.provider]);
  const priced = [...seen.values()].filter(([m, p]) => matchModel(pricing, m, p));
  assert.ok(priced.length >= 5, `priced demo models=${priced.length}`);
  assert.ok(priced.length < seen.size, 'some models stay unpriced');
});

test('AC19 history spans ~30 days of usage and stays free of real-looking paths, prompts and HTML', () => {
  const ts = U.map((e) => e.ts).filter(Number.isFinite);
  assert.ok(Math.max(...ts) - Math.min(...ts) >= 25 * D);
  const s = JSON.stringify(hist);
  assert.ok(!s.includes('/Use' + 'rs/'));
  assert.ok(!/<html|<!doctype|<body/i.test(s), 'raw HTML never in demo events');
  assert.ok(!s.includes(os.userInfo().username) || os.userInfo().username.length < 4);
});

test('AC19 usage event keys stay unique per distinct call (new fields never alter keys)', () => {
  const byKey = new Map();
  for (const e of U) {
    const prev = byKey.get(e.key);
    if (prev) assert.deepEqual(prev, e, 'same key implies identical event');
    byKey.set(e.key, e);
  }
  assert.ok(byKey.size >= 50);
});

test('AC19 live ticks also emit usage events carrying the new fields, all JSON-safe', async () => {
  const batches = [];
  const d = createDemo({ seed: 5, now: () => Date.now(), emit: (b) => batches.push(b), intervalMs: 10 });
  d.start();
  await sleep(400);
  d.stop();
  const live = batches.flat().filter((e) => e && e.type === 'usage');
  assert.ok(live.length >= 1, 'live usage events emitted');
  assert.doesNotThrow(() => JSON.stringify(live));
  assert.ok(live.some((e) => e.speedBasis === 'measured' || e.speedBasis === 'estimated' || e.errorStatus !== undefined), 'live ticks carry timing or error fields');
  for (const e of live) {
    if (e.speedBasis === 'estimated') assert.equal(e.ttftMs, undefined);
    if (e.errorText !== undefined) assert.ok(e.errorText.length <= 120 && !e.errorText.includes('<'));
  }
});
