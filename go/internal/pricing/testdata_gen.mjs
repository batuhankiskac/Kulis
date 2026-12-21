// Generates testdata/parity.json: pricing.js and context.js verdicts over the bundled tables, replayed by the Go
// tests. Usage (from the repo root): node go/internal/pricing/testdata_gen.mjs
import { writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadPricing, matchModel, priceUsage, billingOf } from '../../../src/core/pricing.js';
import { loadContext, createContextTable } from '../../../src/core/context.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const table = loadPricing({ bundledPath: root + 'pricing/pricing.json' });
const ctx = createContextTable(loadContext({ bundledPath: root + 'pricing/context.json' }));
const models = new Set(['claude-opus-4-6[1m]', 'claude-sonnet-4-5', 'anthropic/claude-opus-4-8', 'us.anthropic.claude-sonnet-4-5-v1:0',
  'vertex_ai/claude-3-5-sonnet@20240620', 'gpt-5', 'openai/gpt-5.1-codex', 'o3-2025-04-16', 'o3-mini', 'qwen4-35b-a3b', 'unknown-zzz', 'GPT-5',
  'claude-haiku-4-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-mythos-5', 'deepseek-r1', 'deepseek-r1-distill-qwen', 'deepseek-r1:671b', 'deepseek-r1:7b',
  'deepseek-v3.2-exp', 'deepseek-v4-flash', 'gemini-3.6-flash', 'gemini-3.6-flash-lite', 'gemini-3.8-flash-tts', 'glm-4.6v-flash', 'glm4.7-flashx', 'glm-4.7-flash',
  'gpt-5-2025-08-07', 'gpt-5.1-chat-latest', 'x/gpt-5', 'devstral-2', 'codestral-latest', 'o3-pro', 'o3', 'o3.x', 'qwen-max', 'gemma-4-31b-it', 'inkling', 'a/inkling']);
for (const f of ['pricing/pricing.json', 'pricing/context.json']) {
  for (const m of JSON.parse(readFileSync(root + f, 'utf8')).models) {
    if (m.match.startsWith('/')) continue;
    models.add(m.match.replace(/\*/g, 'x').replace(/\?/g, 'y'));
    models.add(m.match.replace(/\*/g, '').replace(/\?/g, '1').toUpperCase());
  }
}
const providers = ['', 'anthropic', 'openai', 'nvidia-nim', 'openrouter', 'google', 'mystery'];
const tok = { in: 1234567, out: 76543, cacheRead: 3456789, cacheWrite: 98765, cacheWrite1h: 4321 };
const rows = [];
for (const model of models) for (const provider of providers) {
  const e = matchModel(table, model, provider || undefined);
  const p = priceUsage(table, { model, provider: provider || undefined, tokens: tok, reportedCost: 0.5 });
  rows.push({ model, provider, entry: e ? table.models.indexOf(e) : -1, billing: billingOf(table, provider), api: p.apiEquivalentUsd,
    billed: p.billedUsd, basis: p.basis, window: ctx.lookup(model, provider || undefined) });
}
const out = fileURLToPath(new URL('./testdata/parity.json', import.meta.url));
writeFileSync(out, JSON.stringify({ tokens: tok, reportedCost: 0.5, models: table.models, providers: table.providers, rows }) + '\n');
console.log(`${rows.length} rows -> ${out}`);
