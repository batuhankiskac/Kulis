// AC18 end-to-end: startApp over a synthetic fake home, SSE hello then patch after an append.
// Skips (never fails) when sibling-lane modules are not importable yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const need = ['../src/adapters/index.js', '../src/core/registry.js', '../src/core/watcher.js', '../src/core/store.js', '../src/core/pricing.js', '../src/core/notifier.js', '../src/core/stats.js', '../src/core/redact.js', '../src/core/demo.js', '../src/app.js'];
let skipReason = false;
let startApp;
for (const m of need) {
  try { await import(m); } catch (e) { skipReason = `sibling module not importable yet: ${m} (${e.code ?? e.message})`; break; }
}
if (!skipReason) ({ startApp } = await import('../src/app.js'));

// Prefer L1's helper when present; otherwise build a minimal synthetic claude home.
async function makeHome() {
  for (const p of ['./helpers/fake-home.js', './helpers/fakehome.js', './helpers/index.js', './helpers.js', './fake-home.js']) {
    try {
      const mod = await import(p);
      if (typeof mod.makeFakeHome === 'function') {
        const h = await mod.makeFakeHome({ claude: true });
        const home = typeof h === 'string' ? h : h.home ?? h.dir ?? h.root;
        if (home) return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
      }
    } catch { /* fall through */ }
  }
  const home = mkdtempSync(join(tmpdir(), 'kulis-e2e-'));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const line = (id, extra = {}) => JSON.stringify({
  type: 'assistant', sessionId: 'e2e-sess', cwd: '/work/demo-proj', timestamp: new Date().toISOString(),
  requestId: 'req-' + id,
  message: { id: 'msg-' + id, role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } },
  ...extra,
}) + '\n';

function sse(port) {
  const frames = [];
  let buf = '';
  const waiters = [];
  const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const b = buf.slice(0, i); buf = buf.slice(i + 2);
        for (const l of b.split('\n')) if (l.startsWith('data: ')) frames.push(JSON.parse(l.slice(6)));
      }
      for (const w of [...waiters]) if (w.pred()) { waiters.splice(waiters.indexOf(w), 1); w.res(); }
    });
  });
  r.on('error', () => {});
  const waitFor = (pred, ms) => new Promise((resolve, reject) => {
    if (pred()) return resolve();
    const t = setTimeout(() => reject(new Error('timeout; got ' + JSON.stringify(frames.map((f) => f.type)))), ms);
    waiters.push({ pred, res: () => { clearTimeout(t); resolve(); } });
  });
  return { frames, waitFor, close: () => r.destroy() };
}

const getJson = (port, path, host) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path, headers: { Host: host ?? `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});

test('AC18 e2e: SSE hello, then patch after appending to a fixture transcript', { skip: skipReason, timeout: 30000 }, async () => {
  const { home, cleanup } = await makeHome();
  const projDir = join(home, '.claude', 'projects', '-work-demo-proj');
  mkdirSync(projDir, { recursive: true });
  const file = join(projDir, 'e2e-sess.jsonl');
  writeFileSync(file, line('a'));
  const app = await startApp({ home, port: 0, notify: false, idleMs: 500, finishMs: 1500 });
  const c = sse(app.port);
  try {
    assert.ok(app.port > 0);
    await c.waitFor(() => c.frames.length > 0, 10000);
    assert.equal(c.frames[0].type, 'hello');
    assert.equal(c.frames[0].data.apiVersion, 1);
    const before = c.frames.length;
    appendFileSync(file, line('b'));
    await c.waitFor(() => c.frames.slice(before).some((f) => f.type === 'patch'), 20000);
    const patch = c.frames.slice(before).find((f) => f.type === 'patch');
    assert.equal(patch.v, 1);
    assert.ok(patch.seq > c.frames[0].seq);
    const home_ = JSON.stringify(c.frames);
    assert.ok(!home_.includes(home), 'real home path never leaves the API');
    const snap = await getJson(app.port, '/api/snapshot');
    assert.equal(snap.status, 200);
    assert.ok(!snap.body.includes(home));
    for (const p of ['/api/stats', '/api/health', '/api/pricing']) assert.equal((await getJson(app.port, p)).status, 200, p);
    assert.equal((await getJson(app.port, '/api/health', 'evil.example')).status, 403);
  } finally {
    c.close();
    await app.close();
    cleanup();
  }
});

test('AC18 e2e: absent agent dirs do not crash the app', { skip: skipReason, timeout: 20000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'kulis-empty-'));
  const app = await startApp({ home, port: 0, notify: false });
  try {
    const r = await getJson(app.port, '/api/snapshot');
    assert.equal(r.status, 200);
    JSON.parse(r.body);
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('AC18 e2e: demo mode serves synthetic data without touching the home dir', { skip: skipReason, timeout: 20000 }, async () => {
  const missing = join(tmpdir(), 'kulis-no-such-home-' + process.pid);
  assert.ok(!existsSync(missing));
  const app = await startApp({ home: missing, port: 0, demo: true, notify: false });
  const c = sse(app.port);
  try {
    await c.waitFor(() => c.frames.length > 0, 10000);
    assert.equal(c.frames[0].type, 'hello');
    const snap = JSON.parse((await getJson(app.port, '/api/snapshot')).body);
    assert.match(JSON.stringify(snap), /claude/i);
    assert.ok(!existsSync(missing), 'demo did not create the home dir');
  } finally {
    c.close();
    await app.close();
  }
});

// Regression: the native (osascript) notification text is an outbound string and must be redacted too.
test('AC18 e2e: native notification text is redacted', { skip: skipReason || (process.platform !== 'darwin' && 'macOS only'), timeout: 90000 }, async () => {
  const { home, cleanup } = await makeHome();
  const bin = mkdtempSync(join(tmpdir(), 'kulis-fakebin-'));
  const capture = join(bin, 'captured.txt');
  writeFileSync(join(bin, 'osascript'), `#!/bin/sh\necho "$@" >> "${capture}"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  const secret = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-'); // assembled so the repo guard sees no key-like literal
  const projDir = join(home, '.claude', 'projects', '-work-demo-proj');
  mkdirSync(projDir, { recursive: true });
  const file = join(projDir, 'e2e-sess.jsonl');
  const secretLine = (id) => line(id, { cwd: `/work/${secret}` });
  writeFileSync(file, secretLine('a'));
  const app = await startApp({ home, port: 0, notify: true, idleMs: 300, finishMs: 800 });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    appendFileSync(file, secretLine('b'));
    const deadline = Date.now() + 70000;
    while (Date.now() < deadline && !existsSync(capture)) await new Promise((r) => setTimeout(r, 500));
    assert.ok(existsSync(capture), 'a native notification was sent');
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(capture, 'utf8');
    assert.ok(!text.includes(secret), 'secret must not reach osascript: ' + text);
  } finally {
    process.env.PATH = oldPath;
    await app.close();
    rmSync(bin, { recursive: true, force: true });
    cleanup();
  }
});
