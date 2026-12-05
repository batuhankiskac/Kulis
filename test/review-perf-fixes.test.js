// Review fixes: claude interleaved tool_results between snapshots; context fill above the matched window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import claude from '../src/adapters/claude.js';
import { startApp } from '../src/app.js';
import { claudeAssistant, claudeUser, T0 } from './fixtures/make.js';

const SID = 'dddddddd-1111-2222-3333-444444444444';
const ref = { adapterId: 'claude', path: `/x/${SID}.jsonl`, kind: 'jsonl' };
const iso = (ms) => new Date(ms).toISOString();
const usage = (out) => ({ input_tokens: 50, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
const res = (ts, n = 1) => ({
  type: 'user', uuid: `r_${ts}`, sessionId: SID, cwd: '/home/demo/p', timestamp: iso(ts),
  message: { role: 'user', content: Array.from({ length: n }, (_, i) => ({ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' })) },
});
const parse = (objs) => { let off = 0; const recs = objs.map((obj) => { const r = { obj, offset: off }; off += 10; return r; }); return claude.parse(ref, recs, { now: T0 + 3_600_000, fileState: {} }).filter((e) => e.type === 'usage'); };
const A = (id, ts, out) => claudeAssistant({ sid: SID, id, ts, usage: usage(out) });

test('claude: tool_result between snapshots of one message does not shorten its duration', () => {
  const ev = parse([claudeUser({ sid: SID, ts: T0 }), A('X', T0 + 4000, 100), res(T0 + 4500), A('X', T0 + 5000, 400)]);
  const last = ev.filter((e) => e.key.includes('X')).at(-1);
  assert.equal(last.durationMs, 5000, 'gap stays measured from the prompt, not from the interleaved result');
});

test('claude: interleaved results then next message still detects parallel results (no estimate)', () => {
  const ev = parse([claudeUser({ sid: SID, ts: T0 }), A('X', T0 + 4000, 100), res(T0 + 4500), A('X', T0 + 5000, 400), res(T0 + 5500), A('Y', T0 + 9000, 200)]);
  const y = ev.find((e) => e.key.includes('Y'));
  assert.equal(y.durationMs, undefined, 'two results since the last message count as parallel');
});

test('claude: a single result after a complete message still yields the estimate', () => {
  const ev = parse([claudeUser({ sid: SID, ts: T0 }), A('X', T0 + 4000, 100), res(T0 + 5000), A('Y', T0 + 9000, 200)]);
  assert.equal(ev.find((e) => e.key.includes('Y')).durationMs, 4000);
});

const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => {
    let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => resolve(JSON.parse(b)));
  }).on('error', reject);
});

test('ctx: prompt tokens above the matched window give an unknown window, not pct>100', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-ctx-'));
  try {
    const dir = path.join(home, '.claude', 'projects', '-home-demo-p');
    fs.mkdirSync(dir, { recursive: true });
    const t = Date.now() - 60_000;
    const lines = [
      claudeUser({ sid: SID, ts: t }),
      claudeAssistant({ sid: SID, id: 'X', ts: t + 4000, model: 'claude-opus-5-5', usage: { ...usage(100), cache_read_input_tokens: 859559 } }),
    ];
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const app = await startApp({ home, port: 0, notify: false });
    try {
      const snap = await get(app.port, '/api/snapshot');
      const s = snap.sessions.find((x) => x.harness === 'claude');
      assert.ok(s, 'claude session present');
      assert.equal(s.ctx.window, null);
      assert.equal(s.ctx.pct, null);
      assert.equal(s.ctx.level, 'unknown');
      assert.ok(s.ctx.tokens > 859000);
    } finally { await app.close(); }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
