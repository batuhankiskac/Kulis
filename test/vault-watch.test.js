// AC8 (watcher + integration) and AC7 (watcher payload and console silence).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVaultWatcher } from '../src/core/vault-watch.js';

function fakeWatch() {
  const state = { cb: null, closed: 0, args: null, emitter: new EventEmitter() };
  const watch = (root, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    state.args = { root, opts }; state.cb = cb;
    state.emitter.close = () => { state.closed++; };
    return state.emitter;
  };
  return { state, watch };
}
function fakeVault() {
  let rev = 0;
  const calls = [];
  return { calls, invalidate(p) { calls.push(p === 'rescan' ? 'rescan' : [...p]); return ++rev; }, get rev() { return rev; } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('AC8: a burst of changes is debounced to one onRev({rev}) after about 500 ms', () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const { state, watch } = fakeWatch();
    const vault = fakeVault();
    const got = [];
    const w = createVaultWatcher({ root: '/r', vault, onRev: (p) => got.push(p), watch });
    assert.equal(state.args.root, '/r');
    assert.equal(state.args.opts.recursive, true);
    state.cb('change', 'a.md');
    mock.timers.tick(200);
    state.cb('rename', 'dir/b.md');
    mock.timers.tick(200);
    state.cb('change', 'a.md');
    mock.timers.tick(499);
    assert.equal(got.length, 0, 'still inside the debounce window');
    mock.timers.tick(2);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0], { rev: 1 });
    assert.deepEqual(Object.keys(got[0]), ['rev']);
    const flat = vault.calls.flat();
    assert.ok(flat.includes(join('/r', 'a.md')) || flat.includes('rescan'));
    mock.timers.tick(2000);
    assert.equal(got.length, 1, 'once per burst');
    state.cb('change', 'c.md');
    mock.timers.tick(501);
    assert.equal(got.length, 2);
    assert.equal(got[1].rev, 2);
    w.close();
  } finally { mock.timers.reset(); }
});

test('AC8: dot paths are ignored, Buffer filenames and null filenames do not throw', async () => {
  const { state, watch } = fakeWatch();
  const got = [];
  const w = createVaultWatcher({ root: '/r', vault: fakeVault(), onRev: (p) => got.push(p), watch, debounceMs: 20 });
  state.cb('change', '.obsidian/workspace.json');
  state.cb('change', 'dir/.hidden.md');
  await sleep(80);
  assert.equal(got.length, 0);
  assert.doesNotThrow(() => state.cb('change', null));
  assert.doesNotThrow(() => state.cb('change', Buffer.from('x.md')));
  await sleep(80);
  assert.ok(got.length <= 2);
  w.close();
});

test('AC8: close() stops pending work, closes the handle, and is safe twice', async () => {
  const { state, watch } = fakeWatch();
  const got = [];
  const w = createVaultWatcher({ root: '/r', vault: fakeVault(), onRev: (p) => got.push(p), watch, debounceMs: 30 });
  state.cb('change', 'a.md');
  w.close();
  w.close();
  await sleep(100);
  assert.equal(got.length, 0);
  assert.ok(state.closed >= 1);
  assert.doesNotThrow(() => state.cb('change', 'b.md'));
  await sleep(80);
  assert.equal(got.length, 0);
});

test('AC8: watch errors (thrown or emitted) are swallowed', () => {
  const vault = fakeVault();
  let w;
  assert.doesNotThrow(() => { w = createVaultWatcher({ root: '/r', vault, onRev() {}, watch: () => { throw new Error('ENOSPC'); } }); });
  assert.doesNotThrow(() => { w.close(); w.close(); });
  const { state, watch } = fakeWatch();
  const w2 = createVaultWatcher({ root: '/r', vault, onRev() {}, watch });
  assert.doesNotThrow(() => state.emitter.emit('error', new Error('boom')));
  w2.close();
});

test('AC7: the watcher callback payload is exactly {rev} and nothing is printed', async () => {
  const seen = [];
  const orig = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) { orig[k] = console[k]; console[k] = (...a) => seen.push(a.join(' ')); }
  const { state, watch } = fakeWatch();
  const payloads = [];
  try {
    const w = createVaultWatcher({ root: '/r', vault: fakeVault(), onRev: (p) => payloads.push(p), watch, debounceMs: 20 });
    state.cb('change', 'Secret Note Name.md');
    state.emitter.emit('error', new Error('Secret Note Name.md failed'));
    await sleep(80);
    w.close();
  } finally { Object.assign(console, orig); }
  assert.equal(payloads.length, 1);
  assert.deepEqual(Object.keys(payloads[0]), ['rev']);
  assert.equal(typeof payloads[0].rev, 'number');
  assert.ok(!seen.join('\n').includes('Secret Note Name'));
});

// ---- integration through startApp ----
let startApp;
try { ({ startApp } = await import('../src/app.js')); } catch { /* integration skipped */ }
const skip = startApp ? false : 'src/app.js not importable';

function sse(port) {
  const frames = [];
  let buf = '';
  const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const b = buf.slice(0, i); buf = buf.slice(i + 2);
        for (const l of b.split('\n')) if (l.startsWith('data: ')) { try { frames.push(JSON.parse(l.slice(6))); } catch { /* ignore */ } }
      }
    });
  });
  r.on('error', () => {});
  const waitFor = async (pred, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(50); } return false; };
  return { frames, waitFor, close: () => r.destroy() };
}
function mkVault() {
  const base = mkdtempSync(join(tmpdir(), 'kulis-vw-'));
  const root = join(base, 'v');
  mkdirSync(root);
  writeFileSync(join(root, 'a.md'), 'first PINEAPPLE-77');
  return { base, root: realpathSync(root), done: () => rmSync(base, { recursive: true, force: true }) };
}

test('AC8: integration: a real vault relays changes as SSE vault event with data exactly {rev}', { skip, timeout: 30000 }, async () => {
  const t = mkVault();
  const home = mkdtempSync(join(tmpdir(), 'kulis-vwh-'));
  const app = await startApp({ home, port: 0, notify: false, vaultPath: t.root, vaultConfigPath: join(home, 'none.json') });
  const c = sse(app.port);
  try {
    await c.waitFor(() => c.frames.length > 0, 10000);
    await sleep(300);
    writeFileSync(join(t.root, 'b.md'), 'second PINEAPPLE-77 change');
    const ok = await c.waitFor(() => c.frames.some((f) => f.type === 'vault'), 15000);
    assert.ok(ok, 'got a vault event');
    const f = c.frames.find((x) => x.type === 'vault');
    assert.deepEqual(Object.keys(f.data), ['rev']);
    assert.equal(typeof f.data.rev, 'number');
    assert.ok(!JSON.stringify(c.frames).includes('PINEAPPLE-77'));
  } finally { c.close(); await app.close(); t.done(); rmSync(home, { recursive: true, force: true }); }
});

test('AC8: integration: demo mode starts no vault watcher', { skip, timeout: 30000 }, async () => {
  const t = mkVault();
  const home = join(tmpdir(), 'kulis-no-home-w-' + process.pid);
  const app = await startApp({ home, port: 0, demo: true, notify: false, vaultPath: t.root });
  const c = sse(app.port);
  try {
    await c.waitFor(() => c.frames.length > 0, 10000);
    await sleep(300);
    writeFileSync(join(t.root, 'b.md'), 'changed');
    const got = await c.waitFor(() => c.frames.some((f) => f.type === 'vault'), 1800);
    assert.equal(got, false);
  } finally { c.close(); await app.close(); t.done(); }
});
