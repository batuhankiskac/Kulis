// A22 server routes: /api/projects, /api/search, /api/replay, /api/provider-status. Spec-only, black-box over HTTP.
// Routes exist only when the matching api member exists; parameters are clamped before reaching the api.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createServer } from '../src/server.js';

const get = (port, p, { method = 'GET', host } = {}) => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: host ?? `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  }).on('error', reject).end();
});
const base = { snapshot: () => ({ sessions: [] }), stats: () => ({}), health: () => ({}), pricing: () => ({}) };

async function withServer(extra, fn) {
  const calls = { projects: [], search: [], replay: [], status: 0 };
  const api = { ...base };
  if (extra.projects) api.projects = (r) => { calls.projects.push(r); return { range: r, projects: [{ key: 'p#abc123', name: 'p', usd: null, partial: true, tokens: 1, sessions: 1, activeMs: 0, lastTs: 1, branches: [] }] }; };
  if (extra.search) api.search = (q, limit) => { calls.search.push([q, limit]); return extra.searchResult ? extra.searchResult(q, limit) : { results: [{ sid: 's1', harness: 'claude', project: 'p', ts: 1, kind: 'message', snippet: 'x', ranges: [] }], truncated: false }; };
  if (extra.replay) api.replay = (from, to, step) => { calls.replay.push([from, to, step]); return { from, to, step, frames: [] }; };
  if (extra.status) api.providerStatus = () => { calls.status++; return { anthropic: { indicator: 'minor', description: 'x', incidents: [], fetchedAt: 1 } }; };
  const srv = await createServer({ port: 0, api, bus: new EventEmitter() });
  try { await fn(srv.port, calls); } finally { await srv.close(); }
}

test('A22 the four routes 404 when their api member is absent (old route set preserved)', async () => {
  await withServer({}, async (port) => {
    for (const p of ['/api/projects?range=7d', '/api/search?q=hello', '/api/replay?from=1&to=2&step=5000', '/api/provider-status']) {
      assert.equal((await get(port, p)).status, 404, p);
    }
    assert.equal((await get(port, '/api/snapshot')).status, 200);
  });
});

test('A22 routes map independently, each only when its own api member exists', async () => {
  await withServer({ projects: true }, async (port) => {
    assert.equal((await get(port, '/api/projects?range=7d')).status, 200);
    assert.equal((await get(port, '/api/search?q=hello')).status, 404);
    assert.equal((await get(port, '/api/provider-status')).status, 404);
  });
  await withServer({ status: true }, async (port, calls) => {
    const r = await get(port, '/api/provider-status');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /application\/json/);
    assert.match(r.headers['cache-control'], /no-store/);
    assert.equal(JSON.parse(r.body).anthropic.indicator, 'minor');
    assert.equal(calls.status, 1);
    assert.equal((await get(port, '/api/projects')).status, 404);
  });
});

test('A22 /api/projects passes only today|7d|30d|all to the api and returns its payload', async () => {
  await withServer({ projects: true }, async (port, calls) => {
    for (const range of ['today', '7d', '30d', 'all']) {
      const r = await get(port, `/api/projects?range=${range}`);
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).range, range);
    }
    for (const bad of ['/api/projects?range=bogus', '/api/projects', '/api/projects?range=%00', '/api/projects?range=' + 'x'.repeat(500)]) {
      const r = await get(port, bad);
      assert.ok([200, 400].includes(r.status), `${bad} -> ${r.status}`);
    }
    for (const range of calls.projects) assert.ok(['today', '7d', '30d', 'all'].includes(range), `api saw ${range}`);
  });
});

test('A22 /api/search accepts q of 2..200 chars only, clamps limit to 1..50, maps bad_query to 400', async () => {
  await withServer({ search: true }, async (port, calls) => {
    assert.equal((await get(port, '/api/search?q=ab')).status, 200);
    assert.equal(calls.search.at(-1)[0], 'ab');
    assert.equal((await get(port, '/api/search?q=' + 'a'.repeat(200))).status, 200);
    for (const bad of ['/api/search', '/api/search?q=', '/api/search?q=a', '/api/search?q=' + 'a'.repeat(201)]) {
      const r = await get(port, bad);
      const body = r.status === 200 ? JSON.parse(r.body) : null;
      assert.ok(r.status === 400 || (body && (body.results ?? []).length === 0), `${bad} -> ${r.status} ${r.body.slice(0, 80)}`);
    }
    for (const [lim, lo, hi] of [['999', 1, 50], ['0', 1, 50], ['-5', 1, 50], ['abc', 1, 50], ['7', 7, 7]]) {
      calls.search.length = 0;
      await get(port, `/api/search?q=hello&limit=${lim}`);
      if (calls.search.length) {
        const l = calls.search[0][1];
        assert.ok(l === undefined || (Number.isFinite(l) && l >= lo && l <= hi), `limit=${lim} -> ${l}`);
      }
    }
  });
  await withServer({ search: true, searchResult: () => ({ error: 'bad_query' }) }, async (port) => {
    assert.equal((await get(port, '/api/search?q=hello')).status, 400);
  });
});

test('A22 /api/replay clamps span to 24 h and step to >= 5000 and tolerates garbage', async () => {
  await withServer({ replay: true }, async (port, calls) => {
    const now = Date.now();
    const r = await get(port, `/api/replay?from=0&to=${now}&step=1`);
    assert.equal(r.status, 200);
    const [from, to, step] = calls.replay.at(-1);
    if ([from, to, step].every(Number.isFinite)) {
      assert.ok(to - from <= 24 * 3_600_000, `span ${to - from}`);
      assert.ok(step >= 5000, `step ${step}`);
    }
    for (const bad of ['/api/replay', '/api/replay?from=abc&to=def&step=xyz', '/api/replay?from=-1&to=-2&step=-3', `/api/replay?from=${now}&to=${now - 1000}&step=60000`]) {
      const res = await get(port, bad);
      assert.ok([200, 400].includes(res.status), `${bad} -> ${res.status}`);
    }
    for (const [f, t, s] of calls.replay) {
      if ([f, t, s].every(Number.isFinite)) { assert.ok(t - f <= 24 * 3_600_000); assert.ok(s >= 5000); }
    }
  });
});

test('A22 the new routes keep GET-only and the Host check', async () => {
  await withServer({ projects: true, search: true, replay: true, status: true }, async (port) => {
    for (const p of ['/api/projects', '/api/search?q=hello', '/api/replay?from=1&to=2&step=5000', '/api/provider-status']) {
      assert.equal((await get(port, p, { method: 'POST' })).status, 405, p);
      assert.equal((await get(port, p, { host: 'evil.example' })).status, 403, p);
    }
  });
});

test('A22 /api/search limit: missing or empty -> 50, limit=5 -> 5, limit=abc -> 50', async () => {
  await withServer({ search: true }, async (port, calls) => {
    for (const [qs, want] of [['', 50], ['&limit=', 50], ['&limit=5', 5], ['&limit=abc', 50], ['&limit=999', 50]]) {
      calls.search.length = 0;
      await get(port, `/api/search?q=hello${qs}`);
      assert.equal(calls.search[0][1], want, `query "${qs}"`);
    }
  });
});
