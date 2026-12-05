// Acceptance tests for AC10 (pricing). Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPricing, matchModel, priceUsage, billingOf, createPricer } from '../src/core/pricing.js';

const bundledPath = fileURLToPath(new URL('../pricing/pricing.json', import.meta.url));
const T = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });

const NIM_CANDIDATES = [
  'meta/llama-3.3-70b-instruct', 'meta/llama-3.1-70b-instruct', 'nvidia/llama-3.1-nemotron-70b-instruct',
  'deepseek-ai/deepseek-r1', 'moonshotai/kimi-k2-instruct', 'qwen/qwen3-coder-480b-a35b-instruct',
];
const PAID_CANDIDATES = [
  ['claude-sonnet-4-5', 'anthropic'], ['claude-opus-4-1', 'anthropic'], ['gpt-5', 'openai'], ['claude-3-5-sonnet-20241022', 'anthropic'],
];

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-pricing-')); }

test('AC10 pricing.json carries an updated date', () => {
  const raw = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
  assert.equal(typeof raw.updated, 'string');
  assert.ok(!Number.isNaN(Date.parse(raw.updated)), 'updated must parse as a date');
});

test('AC10 loadPricing works with bundled only and exposes warnings array', () => {
  const table = loadPricing({ bundledPath });
  assert.ok(table && typeof table === 'object');
  assert.ok(table.warnings === undefined || Array.isArray(table.warnings));
});

test('AC10 bad override (invalid JSON, wrong shape, missing) is ignored and noted in warnings', () => {
  const dir = tmp();
  const base = loadPricing({ bundledPath });
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{ not json !!!');
  const t1 = loadPricing({ bundledPath, overridePath: bad });
  assert.ok(Array.isArray(t1.warnings) && t1.warnings.length > 0);
  const shape = path.join(dir, 'shape.json');
  fs.writeFileSync(shape, JSON.stringify([1, 2, 3]));
  assert.doesNotThrow(() => loadPricing({ bundledPath, overridePath: shape }));
  const t3 = loadPricing({ bundledPath, overridePath: path.join(dir, 'missing.json') });
  assert.ok(t3);
  // table still prices like the bundled one
  const rec = { model: 'meta/llama-3.3-70b-instruct', provider: 'nvidia-nim', tokens: T(1000, 1000) };
  assert.deepEqual(priceUsage(t1, rec), priceUsage(base, rec));
  assert.equal(base.warnings === undefined || base.warnings.length === 0 || Array.isArray(base.warnings), true);
});

test('AC10 matchModel returns null for unknown models and a price for at least one known model', () => {
  const table = loadPricing({ bundledPath });
  assert.equal(matchModel(table, 'totally-unknown-model-zzz-9000', 'mystery-provider'), null);
  const hits = PAID_CANDIDATES.filter(([m, p]) => matchModel(table, m, p) !== null);
  assert.ok(hits.length >= 1, 'bundled table should price at least one well-known paid model');
});

test('AC10 free provider (nvidia-nim): billedUsd 0, basis notional, non-zero apiEquivalentUsd', () => {
  const table = loadPricing({ bundledPath });
  assert.equal(billingOf(table, 'nvidia-nim'), 'free');
  let priced = 0;
  for (const model of NIM_CANDIDATES) {
    const r = priceUsage(table, { model, provider: 'nvidia-nim', tokens: T(1_000_000, 1_000_000) });
    if (r.basis === 'unpriced') continue;
    priced++;
    assert.equal(r.billedUsd, 0);
    assert.equal(r.basis, 'notional');
    assert.ok(r.apiEquivalentUsd > 0, `${model} needs a non-zero API equivalent`);
    // a reportedCost must never turn a free provider into billed spend
    const r2 = priceUsage(table, { model, provider: 'nvidia-nim', tokens: T(1_000_000, 1_000_000), reportedCost: 7 });
    assert.equal(r2.billedUsd, 0);
    assert.equal(r2.basis, 'notional');
  }
  assert.ok(priced >= 1, 'at least one NIM model should be priced in the bundled table');
});

test('AC10 paid provider with omp reportedCost gives basis billed', () => {
  const table = loadPricing({ bundledPath });
  const r = priceUsage(table, { model: 'gpt-5', provider: 'openai', tokens: T(1000, 500), reportedCost: 0.1234 });
  assert.equal(r.basis, 'billed');
  assert.equal(r.billedUsd, 0.1234);
  assert.equal(typeof r.apiEquivalentUsd, 'number');
});

test('AC10 unknown model is unpriced (never priced as 0) and shows in unpricedModels()', () => {
  const table = loadPricing({ bundledPath });
  const rec = { model: 'brand-new-model-x1', provider: 'mystery-provider', tokens: T(1234, 56) };
  const r = priceUsage(table, rec);
  assert.equal(r.basis, 'unpriced');
  assert.equal(r.billedUsd, null);
  const pricer = createPricer(table);
  assert.deepEqual(pricer.unpricedModels(), []);
  const pr = pricer.price(rec);
  assert.equal(pr.basis, 'unpriced');
  pricer.price(rec);
  const list = pricer.unpricedModels();
  assert.equal(list.length, 1);
  assert.equal(list[0].model, 'brand-new-model-x1');
  assert.equal(list[0].provider, 'mystery-provider');
  assert.ok(list[0].tokens !== undefined);
});

test('AC10 priced models do not appear in unpricedModels', () => {
  const table = loadPricing({ bundledPath });
  const pricer = createPricer(table);
  for (const model of NIM_CANDIDATES) pricer.price({ model, provider: 'nvidia-nim', tokens: T(10, 10) });
  for (const l of pricer.unpricedModels()) {
    assert.equal(matchModel(table, l.model, l.provider), null);
  }
});

test('AC10 cost scales linearly with tokens (property)', () => {
  const table = loadPricing({ bundledPath });
  const hit = PAID_CANDIDATES.find(([m, p]) => matchModel(table, m, p) !== null);
  assert.ok(hit);
  const [model, provider] = hit;
  const a = priceUsage(table, { model, provider, tokens: T(100_000, 50_000, 20_000, 10_000) }).apiEquivalentUsd;
  const b = priceUsage(table, { model, provider, tokens: T(200_000, 100_000, 40_000, 20_000) }).apiEquivalentUsd;
  assert.ok(a > 0);
  assert.ok(Math.abs(b - 2 * a) < 1e-9 * Math.max(1, b));
  assert.equal(priceUsage(table, { model, provider, tokens: T(0, 0) }).apiEquivalentUsd, 0);
});

test('AC10 billingOf returns one of the allowed classes and unknown for strangers', () => {
  const table = loadPricing({ bundledPath });
  for (const p of ['anthropic', 'openai', 'nvidia-nim', 'mistral', 'google', 'nope-provider']) {
    assert.ok(['paid', 'free', 'subscription', 'unknown'].includes(billingOf(table, p)));
  }
  assert.equal(billingOf(table, 'nope-provider'), 'unknown');
});
