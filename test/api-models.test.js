// API: /api/models, /api/context, additive session fields, /api/health providerHealth, /api/session errors.
// Real-mode app against a synthetic omp transcript in a temp HOME (no real data touched).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startApp } from '../src/app.js';

const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(b), body: b }));
  }).on('error', reject);
});
const iso = (t) => new Date(t).toISOString();

test('api: models/context/session/health payloads and additive session fields', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-api-models-'));
  try {
    const t0 = Date.now() - 60_000;
    const dir = path.join(home, '.omp', 'agent', 'sessions', '-home-demo-p');
    fs.mkdirSync(dir, { recursive: true });
    const asst = (id, ts, o) => ({ type: 'message', id, parentId: null, timestamp: iso(ts), message: { role: 'assistant', provider: 'demo-local', model: 'qwen4-35b-a3b', content: [{ type: 'text', text: 'ok' }], ...o } });
    const lines = [
      { type: 'session', version: 3, id: 'sid-1', timestamp: iso(t0), cwd: '/home/demo/p' },
      { type: 'message', id: 'u1', parentId: null, timestamp: iso(t0 + 10), message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
      asst('a1', t0 + 5000, { stopReason: 'stop', duration: 5000, ttft: 1000, usage: { input: 6000, output: 400, cacheRead: 60000, cacheWrite: 0, cost: { total: 0 } } }),
      asst('a2', t0 + 9000, { stopReason: 'error', errorStatus: 530, errorMessage: '<html><body>tunnel</body></html>', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    ];
    fs.writeFileSync(path.join(dir, `2026-01-01T00-00-00-000Z_sid-1.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const app = await startApp({ home, port: 0, notify: false });
    try {
      const m = (await get(app.port, '/api/models?window=today')).json();
      assert.equal(m.window, 'today');
      assert.ok(Array.isArray(m.rows) && Array.isArray(m.providers));
      const row = m.rows.find((r) => r.model === 'qwen4-35b-a3b');
      assert.equal(row.calls, 2);
      assert.equal(row.errors, 1);
      assert.equal(row.speedBasis, 'measured');
      const p = m.providers.find((x) => x.provider === 'demo-local');
      assert.deepEqual(p.byStatus, { 530: 1 });
      assert.equal(p.lastErrorText, 'HTML error page (status 530)');
      assert.ok(!JSON.stringify(m).includes('<html'));
      assert.equal((await get(app.port, '/api/models?window=nonsense')).json().window, '7d');
      assert.equal((await get(app.port, '/api/models')).json().window, '7d');
      assert.equal((await get(app.port, '/api/models?window=30d')).json().window, '30d');

      const c = (await get(app.port, '/api/context')).json();
      assert.ok(Array.isArray(c.entries) && Array.isArray(c.warnings));
      assert.ok(c.entries.every((e) => e.source === 'bundled' || e.source === 'user'));
      assert.ok(c.entries.some((e) => e.window === 131072));

      const snap = (await get(app.port, '/api/snapshot')).json();
      const s = snap.sessions.find((x) => x.harness === 'omp');
      assert.ok(s, 'omp session present');
      assert.equal(s.speed.basis, 'measured');
      assert.ok(Math.abs(s.speed.tps - 100) < 1e-6);
      assert.equal(s.speed.ttftMs, 1000);
      assert.deepEqual(s.speed.spark, [100]);
      assert.equal(s.cache.ratio, 60000 / 66000);
      assert.equal(s.ctx.tokens, 66000);
      assert.equal(s.ctx.window, 131072);
      assert.equal(s.ctx.level, 'ok');
      assert.equal(s.errors.count, 1);
      assert.equal(s.errors.recent[0].status, 530);
      assert.equal(s.errors.recent[0].text, 'HTML error page (status 530)');
      for (const k of ['id', 'harness', 'tokens', 'cost', 'status']) assert.ok(k in s, `existing field ${k} kept`);

      const h = (await get(app.port, '/api/health')).json();
      assert.ok(Array.isArray(h.providerHealth));
      assert.equal(h.providerHealth[0].provider, 'demo-local');

      const d = (await get(app.port, `/api/session?id=${encodeURIComponent(s.id)}`)).json();
      assert.equal(d.errors.recent[0].kind, 'tunnel');
      assert.ok(Array.isArray(d.timeline));
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
