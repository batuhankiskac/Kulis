// Bug hunt round 15: app-level regressions (cost bookkeeping follows the store's usage owner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApp } from '../src/app.js';
import { makeFakeHome } from './fixtures/make.js';

const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(b)); }).on('error', rej));
const ORIG = 'aaaaaaaa-1111-2222-3333-444444444444', FORK = 'bbbbbbbb-1111-2222-3333-444444444444';
const now = Date.now();
const iso = (o) => new Date(now - 3600_000 + o).toISOString();
const mk = (sid, id, t, out) => JSON.stringify({ type: 'assistant', sessionId: sid, uuid: 'u' + id + sid, timestamp: iso(t), cwd: '/work/demo', message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });

test('R15-06 a fork appearing live does not take the original session cost (cost follows the store owner)', async () => {
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-work-demo/${ORIG}.jsonl`]: [] } } });
  const dir = join(home, '.claude/projects/-work-demo');
  writeFileSync(join(dir, `${ORIG}.jsonl`), [mk(ORIG, 'm1', 0, 50000), mk(ORIG, 'm2', 60000, 60000)].join('\n') + '\n');
  const app = await startApp({ home, port: 0, notify: false });
  try {
    await new Promise((r) => setTimeout(r, 2500));
    writeFileSync(join(dir, `${FORK}.jsonl`), [mk(ORIG, 'm1', 0, 50000), mk(ORIG, 'm2', 60000, 60000), mk(FORK, 'm4', 120000, 5)].join('\n') + '\n');
    let snap;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 300));
      snap = JSON.parse(await get(app.port, '/api/snapshot'));
      if (snap.sessions.some((s) => s.id === FORK)) break;
    }
    const by = Object.fromEntries(snap.sessions.map((s) => [s.id, { out: s.tokens?.out, usd: s.cost?.apiEquivalentUsd }]));
    assert.ok(by[FORK].usd < by[ORIG].usd, 'fork should not hold original cost');
  } finally { await app.close(); await cleanup(); }
});
