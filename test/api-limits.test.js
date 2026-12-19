// New API surface: /api/limits, /api/summary, /api/session?id=, the SSE `limits` frame, and the demo
// payloads the web and macOS lanes build against. Synthetic only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createServer } from '../src/server.js';
import { startApp } from '../src/app.js';

const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});

function sse(port) {
  const frames = [];
  let buf = '';
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const l of block.split('\n')) if (l.startsWith('data: ')) frames.push(JSON.parse(l.slice(6)));
      }
    });
  });
  req.on('error', () => {});
  const until = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timeout: ${JSON.stringify(frames.map((f) => f.type))}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { frames, until, close: () => req.destroy() };
}

test('server: limits/summary/session routes, 404 for unknown session ids, limits frame after hello and on the bus', async () => {
  const bus = new EventEmitter();
  const limits = { generatedAt: 1, providers: [] };
  const api = {
    snapshot: () => ({ sessions: [] }), stats: () => ({}), health: () => ({}), pricing: () => ({}),
    limits: () => limits,
    summary: () => ({ running: 1, waiting: 0, attention: [], today: { apiEquivalentUsd: 0, billedUsd: 0, tokens: 0 }, limits: [] }),
    session: (id) => (id === 'known' ? { id, timeline: [], pendingTool: null, exited: false } : null),
  };
  const srv = await createServer({ port: 0, api, bus, patchCoalesceMs: 10 });
  try {
    assert.deepEqual(JSON.parse((await get(srv.port, '/api/limits')).body), limits);
    assert.equal(JSON.parse((await get(srv.port, '/api/summary')).body).running, 1);
    assert.equal(JSON.parse((await get(srv.port, '/api/session?id=known')).body).id, 'known');
    for (const p of ['/api/session?id=nope', '/api/session', '/api/session?id=']) assert.equal((await get(srv.port, p)).status, 404, p);
    const c = sse(srv.port);
    await c.until(() => c.frames.length >= 2);
    assert.deepEqual(c.frames.slice(0, 2).map((f) => f.type), ['hello', 'limits']);
    bus.emit('limits', { generatedAt: 2, providers: [{ id: 'x' }] });
    await c.until(() => c.frames.some((f) => f.type === 'limits' && f.data.generatedAt === 2));
    c.close();
  } finally {
    await srv.close();
  }
  // a server built without the optional api members keeps the old route set
  const bare = await createServer({ port: 0, api: { snapshot: () => ({}), stats: () => ({}), health: () => ({}), pricing: () => ({}) }, bus: new EventEmitter() });
  try {
    assert.equal((await get(bare.port, '/api/limits')).status, 404);
  } finally {
    await bare.close();
  }
});

test('demo: limits, summary with every attention kind, session detail and stats history', { timeout: 30_000 }, async () => {
  const home = path.join(os.tmpdir(), `kulis-api-demo-missing-${process.pid}`);
  const app = await startApp({ home, port: 0, demo: true, notify: false });
  try {
    const lim = JSON.parse((await get(app.port, '/api/limits')).body);
    const ids = lim.providers.map((p) => p.id);
    for (const id of ['claude', 'codex', 'nvidia-nim', 'agy']) assert.ok(ids.includes(id), id);
    const claude = lim.providers.find((p) => p.id === 'claude');
    assert.ok(claude.windows.every((w) => typeof w.usedPct === 'number' && w.usedPct >= 0 && w.usedPct <= 100));
    assert.ok(lim.providers.find((p) => p.id === 'nvidia-nim').rates[0].cap === 40);

    const sum = JSON.parse((await get(app.port, '/api/summary')).body);
    assert.deepEqual(Object.keys(sum).sort(), ['active', 'attention', 'limits', 'running', 'today', 'waiting']);
    assert.ok(Array.isArray(sum.active));
    const kinds = new Set(sum.attention.map((a) => a.kind));
    for (const k of ['permission', 'stalled']) assert.ok(kinds.has(k), `demo shows ${k}`);
    assert.ok(!kinds.has('tool-quiet'), 'the soft tool-quiet hint is never listed under "needs you"');
    for (const a of sum.attention) assert.deepEqual(Object.keys(a).sort(), ['id', 'kind', 'label']);
    assert.ok(sum.waiting >= 2, 'permission + stalled count as waiting; tool-quiet does not');
    assert.ok(sum.limits.length >= 2);
    assert.ok(Number.isFinite(sum.today.tokens));

    const snap = JSON.parse((await get(app.port, '/api/snapshot')).body);
    assert.ok(snap.sessions.some((s) => s.attention?.kind === 'tool-quiet'), 'demo still shows tool-quiet on the session itself');
    const perm = snap.sessions.find((s) => s.attention && s.attention.kind === 'permission');
    assert.equal(typeof perm.attention.since, 'number');
    assert.equal(perm.attention.tool, 'bash');
    const det = JSON.parse((await get(app.port, `/api/session?id=${encodeURIComponent(perm.id)}`)).body);
    assert.equal(det.id, perm.id);
    assert.deepEqual(det.pendingTool && det.pendingTool.name, 'bash');
    assert.ok(det.timeline.length >= 1);
    for (const e of det.timeline) assert.ok(['tool', 'message', 'user'].includes(e.type));

    const stats = JSON.parse((await get(app.port, '/api/stats')).body);
    assert.match(stats.history.firstDay, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(stats.history.days > 10);
    assert.ok(!fs.existsSync(home), 'demo touched no home dir');
  } finally {
    await app.close();
  }
});

test('A22/A24 demo limits carry source, ageMs and planning; health carries live and network without tokens', { timeout: 30_000 }, async () => {
  const home = path.join(os.tmpdir(), `kulis-api-demo-feat-${process.pid}`);
  const app = await startApp({ home, port: 0, demo: true, notify: false });
  try {
    const lim = JSON.parse((await get(app.port, '/api/limits')).body);
    const wins = lim.providers.flatMap((p) => p.windows ?? []);
    assert.ok(wins.length >= 3);
    for (const w of wins) {
      assert.ok(['live', 'cached', 'estimated'].includes(w.source), `source ${w.source}`);
      assert.ok(w.ageMs === null || typeof w.ageMs === 'number');
      assert.equal(typeof w.planning, 'object');
      assert.ok('remainingPct' in w.planning && 'projectedFullAt' in w.planning && 'exhaustsBeforeReset' in w.planning);
      assert.ok('usedPct' in w && 'resetsAt' in w, 'existing window fields keep their names');
      if (w.estimated) assert.equal(w.source, 'estimated');
    }
    const sum = JSON.parse((await get(app.port, '/api/summary')).body);
    assert.deepEqual(Object.keys(sum).sort(), ['active', 'attention', 'limits', 'running', 'today', 'waiting'], 'summary keeps its top-level fields');
    for (const l of sum.limits) assert.ok(!('source' in l) || typeof l.source === 'string');
    const h = JSON.parse((await get(app.port, '/api/health')).body);
    assert.deepEqual(h.network, { live: false, prices: false, status: false });
    assert.ok(h.live && typeof h.live === 'object');
    for (const p of ['claude', 'codex']) {
      assert.ok(h.live[p] && typeof h.live[p].state === 'string', `live.${p}.state`);
      assert.ok(!/token|bearer|authorization/i.test(JSON.stringify(h.live[p])));
    }
  } finally {
    await app.close();
  }
});
