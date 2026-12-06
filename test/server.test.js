// Acceptance tests for src/server.js (AC15). Spec-only: black-box over HTTP.
// Side effects: binds 127.0.0.1 on an ephemeral port; temp webRoot under os.tmpdir().
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createServer } = await import('../src/server.js');

let root, srv, bus, port;
const snapshot = { sessions: [{ id: 's1', harness: 'claude' }], at: 1 };
const api = {
  snapshot: () => snapshot,
  stats: () => ({ today: { tokens: 5 } }),
  health: () => ({ adapters: [] }),
  pricing: () => ({ updated: '2026-01-01', models: [] }),
};

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'kulis-web-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>t</title><h1>hi</h1>');
  writeFileSync(join(root, 'app.js'), 'export const x = 1;\n');
  writeFileSync(join(root, 'styles.css'), 'body{margin:0}\n');
  mkdirSync(join(root, 'lib'));
  writeFileSync(join(root, 'lib', 'format.js'), 'export {};\n');
  bus = new EventEmitter();
  srv = await createServer({ port: 0, webRoot: root, api, bus, patchCoalesceMs: 20, heartbeatMs: 60 });
  port = srv.port;
});
after(async () => {
  await srv?.close();
  rmSync(root, { recursive: true, force: true });
});

function req(path, { method = 'GET', headers = {}, host, rawPath = true } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: host ?? `127.0.0.1:${port}`, ...headers };
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: h, setHost: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });
}

function openSse(headers = {}) {
  const frames = [];
  const comments = [];
  let raw = '';
  let ended = false;
  const waiters = [];
  const check = () => { for (const w of [...waiters]) if (w.pred()) { waiters.splice(waiters.indexOf(w), 1); w.res(); } };
  const ready = new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}`, ...headers }, setHost: false }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (d) => {
        raw += d;
        let i;
        while ((i = raw.indexOf('\n\n')) >= 0) {
          const block = raw.slice(0, i); raw = raw.slice(i + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)));
            else if (line.startsWith(':')) comments.push(line);
          }
        }
        check();
      });
      res.on('end', () => { ended = true; check(); });
      res.on('close', () => { ended = true; check(); });
      resolve({ res, r });
    });
    r.on('error', reject);
  });
  const waitFor = (pred, ms = 3000) => new Promise((resolve, reject) => {
    if (pred()) return resolve();
    const t = setTimeout(() => reject(new Error('SSE wait timeout; frames=' + JSON.stringify(frames.map((f) => f.type)))), ms);
    waiters.push({ pred, res: () => { clearTimeout(t); resolve(); } });
  });
  return { frames, comments, ready, waitFor, get ended() { return ended; }, close: async () => (await ready).r.destroy() };
}

test('AC15 GET serves static index with CSP and nosniff', async () => {
  const r = await req('/');
  assert.equal(r.status, 200);
  assert.match(r.body, /<h1>hi<\/h1>/);
  assert.ok(r.headers['content-security-policy'], 'CSP header');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  const js = await req('/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);
  assert.equal((await req('/lib/format.js')).status, 200);
  assert.equal((await req('/nope.js')).status, 404);
});

test('AC15 HEAD allowed, other methods 405', async () => {
  const h = await req('/', { method: 'HEAD' });
  assert.equal(h.status, 200);
  assert.equal(h.body, '');
  for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.equal((await req('/', { method: m })).status, 405, m);
    assert.equal((await req('/api/snapshot', { method: m })).status, 405, m + ' api');
  }
});

test('AC15 foreign Host, cross-origin Origin are 403', async () => {
  assert.equal((await req('/', { host: 'evil.example' })).status, 403);
  assert.equal((await req('/api/snapshot', { host: `evil.example:${port}` })).status, 403);
  assert.equal((await req('/', { host: `127.0.0.1:${port + 1}` })).status, 403);
  assert.equal((await req('/api/snapshot', { headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await req('/api/snapshot', { headers: { Origin: 'null' } })).status, 403);
  assert.equal((await req('/api/events', { host: 'evil.example' })).status, 403);
});

test('AC15 localhost Host and same-origin Origin are accepted', async () => {
  assert.equal((await req('/api/snapshot', { host: `localhost:${port}` })).status, 200);
  assert.equal((await req('/api/snapshot', { headers: { Origin: `http://127.0.0.1:${port}` } })).status, 200);
});

test('AC15 path traversal is refused', async () => {
  for (const p of ['/..%2f..%2f..%2fetc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%5c..%5cpasswd', '/lib/..%2f..%2f..%2fetc/hosts', '/%2e%2e%2fpackage.json']) {
    const r = await req(p);
    assert.ok([403, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.doesNotMatch(r.body, /root:|\/bin\//);
  }
  assert.equal((await req('/..%2f..%2f..%2fetc/passwd')).status, 403);
});

test('AC15 /api/* returns JSON with no-store', async () => {
  for (const [p, key] of [['/api/snapshot', 'sessions'], ['/api/stats', 'today'], ['/api/health', 'adapters'], ['/api/pricing', 'updated']]) {
    const r = await req(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers['content-type'], /application\/json/);
    assert.match(r.headers['cache-control'], /no-store/);
    assert.ok(key in JSON.parse(r.body), `${p} has ${key}`);
  }
});

test('AC15 SSE sends hello first, then envelopes with monotonic seq', async () => {
  const c = openSse();
  const { res } = await c.ready;
  assert.match(res.headers['content-type'], /text\/event-stream/);
  assert.match(res.headers['cache-control'], /no-store|no-cache/);
  await c.waitFor(() => c.frames.length >= 1);
  const hello = c.frames[0];
  assert.equal(hello.type, 'hello');
  assert.equal(hello.v, 1);
  assert.equal(hello.data.apiVersion, 1);
  assert.deepEqual(hello.data.snapshot, snapshot);

  bus.emit('patch', { sessions: [{ id: 'zz-patched' }] });
  bus.emit('stats', { today: { tokens: 9 } });
  bus.emit('notify', { id: 'n1', title: 'Done', body: 'agent finished', level: 'info' });
  bus.emit('health', { adapters: [] });
  await c.waitFor(() => ['patch', 'stats', 'notify', 'health'].every((t) => c.frames.some((f) => f.type === t)));
  const patch = c.frames.find((f) => f.type === 'patch');
  assert.match(JSON.stringify(patch.data), /zz-patched/);
  const notify = c.frames.find((f) => f.type === 'notify');
  assert.equal(notify.data.title, 'Done');
  assert.equal(notify.data.id, 'n1');
  for (const f of c.frames) assert.equal(f.v, 1);
  for (let i = 1; i < c.frames.length; i++) assert.ok(c.frames[i].seq > c.frames[i - 1].seq, 'seq monotonic');
  await c.close();
});

test('AC15 SSE coalesces rapid patches and keeps every changed session', async () => {
  const c = openSse();
  await c.waitFor(() => c.frames.some((f) => f.type === 'hello'));
  for (let i = 0; i < 20; i++) bus.emit('patch', { sessions: [{ id: `burst-${i}` }] });
  await c.waitFor(() => JSON.stringify(c.frames.filter((f) => f.type === 'patch')).includes('burst-19'));
  const patches = c.frames.filter((f) => f.type === 'patch');
  assert.ok(patches.length < 20, 'coalesced');
  const all = JSON.stringify(patches);
  for (let i = 0; i < 20; i++) assert.ok(all.includes(`burst-${i}`), `burst-${i} kept`);
  await c.close();
});

test('AC15 SSE heartbeat comment arrives while idle', async () => {
  const c = openSse();
  await c.waitFor(() => c.comments.length >= 1, 2000);
  assert.match(c.comments[0], /^:/);
  await c.close();
});

test('AC15 slow client is dropped without stalling others', async () => {
  const sbus = new EventEmitter();
  const s2 = await createServer({ port: 0, webRoot: root, api, bus: sbus, patchCoalesceMs: 5, heartbeatMs: 1000, maxClientBuffer: 4096 });
  try {
    const slow = net.connect(s2.port, '127.0.0.1');
    slow.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${s2.port}\r\n\r\n`);
    await new Promise((r) => slow.once('data', r));
    slow.pause();
    let closed = false;
    slow.on('close', () => { closed = true; });
    slow.on('error', () => {});
    const blob = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 200; i++) {
      sbus.emit('notify', { id: 'n' + i, title: blob, body: '', level: 'info' });
      await new Promise((r) => setImmediate(r));
    }
    slow.resume();
    const t0 = Date.now();
    while (!closed && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(closed, 'slow client connection was closed by server');
    slow.destroy();
  } finally {
    await s2.close();
  }
});

test('AC15 close() resolves and ends SSE clients', async () => {
  const b = new EventEmitter();
  const s = await createServer({ port: 0, webRoot: root, api, bus: b, heartbeatMs: 1000 });
  const got = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { Host: `127.0.0.1:${s.port}` }, setHost: false }, (res) => {
      res.on('data', () => {});
      res.on('close', () => resolve('closed'));
      res.once('data', async () => { await s.close(); });
    }).on('error', () => resolve('closed'));
    setTimeout(() => reject(new Error('close timeout')), 4000);
  });
  assert.equal(got, 'closed');
});

test('A22 the base server (no optional api members) 404s the four feature routes', async () => {
  for (const p of ['/api/projects?range=all', '/api/search?q=hello', '/api/replay?from=1&to=2&step=5000', '/api/provider-status']) {
    assert.equal((await req(p)).status, 404, p);
  }
});
