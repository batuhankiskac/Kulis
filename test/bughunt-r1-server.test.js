import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/core/store.js';
import { createTailer } from '../src/core/tailer.js';
import { createStats } from '../src/core/stats.js';
import { createInsights } from '../src/core/insights.js';
import { priceUsage } from '../src/core/pricing.js';
import { createServer } from '../src/server.js';
import { startApp } from '../src/app.js';
import { makeFakeHome, claudeToolUse, claudeUser } from './fixtures/make.js';

const getRaw = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});
const T0 = Date.UTC(2026, 5, 10, 12, 0, 0);
const u = (o) => ({ ts: T0, harness: 'h', provider: 'p', model: 'm', project: 'x', tokens: { in: 10, out: 0 }, apiEquivalentUsd: 1, ...o });

test('S1: one finish per lastActivityAt (live quiet then pid death)', () => {
  let t = 1_000_000;
  const st = createStore({ now: () => t });
  st.apply([{ sessionId: 'a', harness: 'claude', ts: t, type: 'message', role: 'assistant', text: 'hi', key: 'k1' }]);
  const all = [];
  const live = new Map([['a', { pidAlive: true }]]);
  all.push(...st.tick(t + 1000, live));
  all.push(...st.tick(t + 400_000, live));
  const dead = new Map([['a', { pidAlive: false }]]);
  all.push(...st.tick(t + 410_000, dead));
  all.push(...st.tick(t + 440_000, dead));
  const fin = all.filter((x) => x.to === 'finished');
  assert.equal(fin.length, 1, JSON.stringify(fin));
});

test('S2: UTF-8 BOM on first line does not drop the record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kulis-bom-'));
  const p = join(dir, 'bom.jsonl');
  try {
    writeFileSync(p, '\ufeff{"a":1}\n{"a":2}\n');
    const r = await createTailer().read(p);
    assert.equal(r.records.length, 2, `records=${r.records.length} bad=${r.badLines}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('S3: private .markdown note name does not leak via /api/session files', { timeout: 30000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'kulis-r1-'));
  const vroot = join(base, 'vault'); mkdirSync(vroot, { recursive: true });
  writeFileSync(join(vroot, 'SecretDiagnosis.markdown'), '---\nprivate: true\n---\nx\n');
  writeFileSync(join(vroot, 'SecretPlan.md'), '---\nprivate: true\n---\nx\n');
  const root = realpathSync(vroot);
  const sid = 'cccccccc-1111-4222-8333-444444444444';
  const t0 = Date.now() - 120000;
  const lines = [
    claudeUser({ sid, ts: t0, cwd: '/srv/proj' }),
    claudeToolUse({ sid, toolId: 't1', id: 'm1', ts: t0 + 1000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(root, 'SecretDiagnosis.markdown'), content: 'x' } }),
    claudeToolUse({ sid, toolId: 't2', id: 'm2', ts: t0 + 2000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(root, 'SecretPlan.md'), content: 'x' } }),
  ];
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-srv-proj/${sid}.jsonl`]: lines } } });
  const cfg = join(home, 'vault.json');
  writeFileSync(cfg, JSON.stringify({ path: root, hidePrivate: true }));
  const app = await startApp({ home, port: 0, notify: false, vaultConfigPath: cfg });
  try {
    let d = null;
    for (let i = 0; i < 40; i++) {
      const r = await getRaw(app.port, `/api/session?id=${sid}`);
      if (r.status === 200) { d = JSON.parse(r.body); if (d.files?.length >= 1) break; }
      await new Promise((res) => setTimeout(res, 250));
    }
    const names = d.files.map((f) => f.path);
    assert.ok(!names.includes('SecretPlan.md'), 'md hidden (control)');
    assert.ok(!names.includes('SecretDiagnosis.markdown'), 'private .markdown note name leaked: ' + names);
    assert.ok(d.filesMore >= 2, 'hidden notes counted in filesMore: ' + d.filesMore);
  } finally { await app.close(); await cleanup(); rmSync(base, { recursive: true, force: true }); }
});

test('S4: whitespace-only numeric params mean "absent" (server replay, app replay, activity days)', async () => {
  const calls = {};
  const api = { snapshot: async () => ({}), stats: async () => ({}), health: async () => ({}), pricing: async () => ({}),
    replay: (a, b, s) => { calls.replay = [a, b, s]; return { ok: 1 }; }, activity: (d) => { calls.activity = d; return { ok: 1 }; } };
  const srv = await createServer({ port: 0, api, bus: new EventEmitter() });
  try {
    await getRaw(srv.port, '/api/replay?to=%20');
    assert.ok(calls.replay[1] > Date.now() - 60000, 'blank to= should mean now, got ' + calls.replay[1]);
  } finally { await srv.close(); }
  const s = createStats({ now: () => T0, tzOffsetMin: 0 });
  assert.equal(s.activity(' ', T0).days, 28);
  assert.equal(s.activity('Infinity', T0).days, 90);
  assert.equal(s.activity(1e999, T0).days, 90);
});

test('S5: project literally named "other" keeps activity labels unique', () => {
  const s = createStats({ now: () => T0, tzOffsetMin: 0 });
  for (let i = 0; i < 13; i++) s.addUsage(u({ key: 'k' + i, project: i === 12 ? 'other' : 'p' + i, tokens: { in: 1000 - i, out: 0 } }));
  s.addUsage(u({ key: 'z', project: 'other', tokens: { in: 1, out: 0 } }));
  const a = s.activity(7, T0);
  assert.equal(a.projects.filter((n) => n === 'other').length, 1, JSON.stringify(a.projects));
});

test('S6: invalid cache rate ignored; negative reportedCost not billed negative', () => {
  const table = { providers: {}, models: [{ match: 'm', inputPerM: 1, outputPerM: 1, cacheReadPerM: 'abc', _re: /^m$/, _providers: null }] };
  const r = priceUsage(table, { model: 'm', provider: 'p', tokens: { in: 1, cacheRead: 5 } });
  assert.ok(Number.isFinite(r.apiEquivalentUsd), String(r.apiEquivalentUsd));
  const t2 = { providers: { p: { billing: 'paid' } }, models: [] };
  const r2 = priceUsage(t2, { model: 'm', provider: 'p', reportedCost: -5 });
  assert.ok(r2.billedUsd === null || r2.billedUsd >= 0, String(r2.billedUsd));
});

test('S7: filesDropped does not double count a re-edited dropped file', () => {
  const ins = createInsights({ now: () => 1e12 });
  let ts = 1e12;
  const ed = (f) => ins.observe({ sessionId: 's', type: 'tool', ts: ts++, tool: { name: 'edit', files: [f] } });
  for (let i = 0; i < 100; i++) ed('/a/f' + i);
  ed('/a/f100');
  ed('/a/f0');
  const r = ins.files('s');
  assert.equal(r.files.length + r.dropped, 101, `${r.files.length}+${r.dropped}`);
});
