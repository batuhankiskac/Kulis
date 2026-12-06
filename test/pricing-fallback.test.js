// Acceptance tests for A12 (pricer fallback hook). Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPricing, createPricer } from '../src/core/pricing.js';

const bundledPath = fileURLToPath(new URL('../pricing/pricing.json', import.meta.url));
const M = 1e6;
const T = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
let seq = 0;
const rec = (model, provider, tokens = T(M, M)) => ({ key: `fk${++seq}`, model, provider, tokens });

function tableFrom(models, overrideModels = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-fb-'));
  const p = path.join(dir, 'pricing.json');
  fs.writeFileSync(p, JSON.stringify({ updated: '2026-01-01', providers: {}, models }));
  if (!overrideModels) return loadPricing({ bundledPath: p });
  const o = path.join(dir, 'override.json');
  fs.writeFileSync(o, JSON.stringify({ updated: '2026-02-01', providers: {}, models: overrideModels }));
  return loadPricing({ bundledPath: p, overridePath: o });
}

test('A12 fallback prices a model neither bundled nor override match, source openrouter', () => {
  const calls = [];
  const pricer = createPricer(tableFrom([{ match: 'known-model', inputPerM: 1, outputPerM: 2 }]), {
    fallback: (model, provider) => { calls.push([model, provider]); return { in: 2, out: 10 }; },
  });
  const r = pricer.price(rec('mystery-model-q', 'acme'));
  assert.equal(r.source, 'openrouter');
  assert.ok(Math.abs(r.apiEquivalentUsd - 12) < 1e-9);
  assert.deepEqual(calls[0], ['mystery-model-q', 'acme']);
});

test('A12 a bundled-priced model never consults or takes a fallback price', () => {
  let n = 0;
  const pricer = createPricer(tableFrom([{ match: 'known-model', inputPerM: 1, outputPerM: 2 }]), {
    fallback: () => { n++; return { in: 999, out: 999 }; },
  });
  const r = pricer.price(rec('known-model', 'acme'));
  assert.equal(n, 0);
  assert.notEqual(r.source, 'openrouter');
  assert.ok(Math.abs(r.apiEquivalentUsd - 3) < 1e-9);
});

test('A12 an override-priced model never consults the fallback', () => {
  let n = 0;
  const table = tableFrom([{ match: 'a-model', inputPerM: 1, outputPerM: 2 }], [{ match: 'ovr-model', inputPerM: 4, outputPerM: 6 }]);
  const pricer = createPricer(table, { fallback: () => { n++; return { in: 999, out: 999 }; } });
  const r = pricer.price(rec('ovr-model', 'acme'));
  assert.equal(n, 0);
  assert.ok(Math.abs(r.apiEquivalentUsd - 10) < 1e-9);
  assert.notEqual(r.source, 'openrouter');
});

test('A12 fallback returning null keeps apiEquivalentUsd null (never 0) and the model unpriced', () => {
  const pricer = createPricer(tableFrom([{ match: 'known-model', inputPerM: 1, outputPerM: 2 }]), { fallback: () => null });
  const r = pricer.price(rec('nobody-prices-this', 'acme'));
  assert.equal(r.apiEquivalentUsd, null);
  assert.notEqual(r.source, 'openrouter');
  const list = pricer.unpricedModels();
  assert.equal(list.length, 1);
  assert.equal(list[0].model, 'nobody-prices-this');
});

test('A12 unpricedModels lists only models no source prices', () => {
  const pricer = createPricer(tableFrom([{ match: 'known-model', inputPerM: 1, outputPerM: 2 }]), {
    fallback: (model) => (model === 'or-model' ? { in: 1, out: 1 } : null),
  });
  pricer.price(rec('known-model', 'acme'));
  pricer.price(rec('or-model', 'acme'));
  pricer.price(rec('none-model', 'acme'));
  const names = pricer.unpricedModels().map((l) => l.model);
  assert.deepEqual(names, ['none-model']);
});

test('A12 pricer without a fallback behaves as before (unpriced stays null)', () => {
  const pricer = createPricer(loadPricing({ bundledPath }));
  const r = pricer.price(rec('brand-new-model-x1', 'mystery-provider'));
  assert.equal(r.basis, 'unpriced');
  assert.equal(r.apiEquivalentUsd, null);
  const r2 = createPricer(loadPricing({ bundledPath }), {}).price(rec('brand-new-model-x1', 'mystery-provider'));
  assert.equal(r2.apiEquivalentUsd, null);
});
