// A Vibe subagent (unified/child-*) never names its model: it is priced and shown at its parent's model,
// whichever of the two files is read first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp } from '../src/app.js';

const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(b)); }).on('error', rej));
const put = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };

test('vibe child-* session inherits its parent model for price and display', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-vibe-')));
  const root = path.join(home, '.vibe', 'logs', 'session', 'unified');
  const P = '745e6275-7158-4ae8-aa9e-eac0b48b7400';
  const C = 'child-0d4f05aeae6166d3ed4d2585';
  const t = Date.now() - 600_000;
  const summary = (id, par, md) => ({ entry: { session: { id, parentSessionId: par, title: id, status: { type: 'idle' }, createdAt: t, updatedAt: t + 1000, tokenUsage: { inputTokens: 2_000_000, outputTokens: 100_000, cachedInputTokens: 1_000_000 } }, metadata: md } });
  put(path.join(root, C, 'listing-summary.json'), summary(C, P, { cwd: '/work/demo' }));
  put(path.join(root, P, 'listing-summary.json'), summary(P, null, { cwd: '/work/demo', active_model: 'devstral-medium-2' }));
  const app = await startApp({ home, port: 0, notify: false });
  try {
    let child;
    for (let i = 0; i < 50; i++) {
      child = JSON.parse(await get(app.port, '/api/snapshot')).sessions.find((s) => s.id === C);
      if (child && child.cost?.basis && child.cost.basis !== 'unpriced' && child.cost.basis !== 'none') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(child.parentId, P);
    assert.equal(child.model, 'devstral-medium-2');
    assert.notEqual(child.cost.basis, 'unpriced');
    assert.ok(child.cost.apiEquivalentUsd > 0);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
