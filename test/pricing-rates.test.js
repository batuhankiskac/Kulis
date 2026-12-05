// AC9: pricer.rates, compileMatcher, globToRegExp. Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPricing, createPricer, priceUsage, compileMatcher, globToRegExp } from '../src/core/pricing.js';

const bundledPath = fileURLToPath(new URL('../pricing/pricing.json', import.meta.url));

function tableFrom(models, providers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-rates-'));
  const p = path.join(dir, 'pricing.json');
  fs.writeFileSync(p, JSON.stringify({ updated: '2026-01-01', providers, models }));
  return loadPricing({ bundledPath: p });
}

test('AC9 rates returns input/cacheRead per M and basis for a matched model', () => {
  const table = tableFrom([
    { match: 'rated-model*', inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  ]);
  const r = createPricer(table).rates('rated-model-1', 'someprov');
  assert.ok(r);
  assert.equal(r.inputPerM, 3);
  assert.equal(r.cacheReadPerM, 0.3);
  assert.ok('basis' in r);
});

test('AC9 rates fields are null when absent in the entry', () => {
  const table = tableFrom([{ match: 'bare-model', inputPerM: 2, outputPerM: 9 }]);
  const r = createPricer(table).rates('bare-model', 'x');
  assert.ok(r);
  // Existing validation requires inputPerM/outputPerM, so only the cache rate can be absent.
  assert.equal(r.inputPerM, 2);
  assert.equal(r.cacheReadPerM, null);
});

test('AC9 rates is null for an unmatched model', () => {
  const pricer = createPricer(loadPricing({ bundledPath }));
  assert.equal(pricer.rates('totally-unknown-model-zzz-9000', 'mystery-provider'), null);
});

test('AC9 rates uses first-match and provider restriction like priceUsage', () => {
  const table = tableFrom([
    { match: 'dup-model', provider: 'a', inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1 },
    { match: 'dup-model', inputPerM: 5, outputPerM: 6, cacheReadPerM: 0.5 },
  ]);
  const pricer = createPricer(table);
  assert.equal(pricer.rates('dup-model', 'a').inputPerM, 1);
  assert.equal(pricer.rates('dup-model', 'b').inputPerM, 5);
  // consistency with priceUsage: 1M input tokens costs inputPerM
  for (const prov of ['a', 'b']) {
    const usd = priceUsage(table, { model: 'dup-model', provider: prov, tokens: { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } }).apiEquivalentUsd;
    assert.ok(Math.abs(usd - pricer.rates('dup-model', prov).inputPerM) < 1e-9);
  }
});

test('AC9 rates agrees with priceUsage on the bundled table (property)', () => {
  const table = loadPricing({ bundledPath });
  const pricer = createPricer(table);
  const probes = [['claude-sonnet-4-5', 'anthropic'], ['gpt-5', 'openai'], ['meta/llama-3.3-70b-instruct', 'nvidia-nim'], ['nope-xyz', 'nope']];
  for (const [model, provider] of probes) {
    const rates = pricer.rates(model, provider);
    const priced = priceUsage(table, { model, provider, tokens: { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } });
    if (priced.basis === 'unpriced') { assert.equal(rates, null, model); continue; }
    assert.ok(rates, model);
    if (rates.inputPerM !== null) assert.ok(Math.abs(rates.inputPerM - priced.apiEquivalentUsd) < 1e-9, model);
  }
});

test('AC9 globToRegExp and compileMatcher exported and behave', () => {
  assert.equal(typeof globToRegExp, 'function');
  assert.equal(typeof compileMatcher, 'function');
  const g = globToRegExp('claude-*-4?');
  assert.ok(g instanceof RegExp);
  assert.ok(g.test('claude-opus-45') || g.test('claude-sonnet-4x'));
  const m = compileMatcher('claude-opus*');
  assert.ok(m);
  const test1 = typeof m === 'function' ? m('CLAUDE-OPUS-4') : m.test('CLAUDE-OPUS-4');
  assert.equal(test1, true);
  const re = compileMatcher('/qwen\\d/i');
  const hit = typeof re === 'function' ? re('xx-Qwen4') : re.test('xx-Qwen4');
  assert.equal(hit, true);
});
