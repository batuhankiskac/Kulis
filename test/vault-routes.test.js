// AC6 (raw route handlers), AC7 (no leakage, 405), AC20 (demo vault, createApp options).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, statSync, realpathSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createVault } from '../src/core/vault.js';
import { vaultRoutes } from '../src/core/vault-routes.js';
import { demoVaultFs, DEMO_VAULT_ROOT } from '../src/core/vault-demo.js';

const SECRET = 'ZEBRA-SECRET-BODY-7731';
const LONG = SECRET + ' ' + 'lorem ipsum '.repeat(40);

function mk(files) {
  const base = mkdtempSync(join(tmpdir(), 'kulis-vr-'));
  const root = join(base, 'myvault');
  mkdirSync(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return { base, root: realpathSync(root), done: () => rmSync(base, { recursive: true, force: true }) };
}
const U = (p) => new URL('http://127.0.0.1:1' + p);
const json = (r) => JSON.parse(r.body.toString('utf8'));
const files = () => ({
  'a.md': `---\ntitle: Alpha\n---\n${LONG}\n[[b]]`,
  'b.md': 'bee',
  'Klasör/ç.md': 'x',
  'img.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  'big.md': Buffer.alloc(1024 * 1024 + 5, 97),
});
function assertCommon(r) {
  assert.equal(r.headers['Cache-Control'] ?? r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['X-Content-Type-Options'] ?? r.headers['x-content-type-options'], 'nosniff');
  assert.ok(Buffer.isBuffer(r.body));
}
const h = (r, k) => r.headers[k] ?? r.headers[k.toLowerCase()];

test('AC6: routes object exposes exactly the six endpoints', () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  assert.deepEqual(Object.keys(routes).sort(), ['/api/vault', '/api/vault/file', '/api/vault/index', '/api/vault/note', '/api/vault/search', '/api/vault/sessions']);
  t.done();
});

test('AC6: /api/vault returns status with root basename only', async () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  const r = await routes['/api/vault'](U('/api/vault'));
  assert.equal(r.status, 200);
  assertCommon(r);
  const b = json(r);
  assert.equal(b.connected, true);
  assert.equal(b.rootName, 'myvault');
  assert.ok(b.counts.notes >= 3);
  assert.equal(typeof b.hidden, 'number');
  assert.equal(typeof b.rev, 'number');
  assert.ok(!r.body.toString().includes(t.base), 'no absolute path');
  t.done();
});

test('AC6: /api/vault/index returns tree, nodes, groups, edges', async () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  const r = await routes['/api/vault/index'](U('/api/vault/index'));
  assert.equal(r.status, 200);
  assertCommon(r);
  const b = json(r);
  assert.ok(b.tree && Array.isArray(b.nodes) && Array.isArray(b.groups) && Array.isArray(b.edges));
  assert.equal(typeof b.truncated, 'boolean');
  assert.ok(!r.body.toString().includes(SECRET), 'index carries no note text');
  assert.ok(!r.body.toString().includes(t.base));
  t.done();
});

test('AC6: /api/vault/note returns the whole body even over 160 chars, with links and backlinks', async () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  const r = await routes['/api/vault/note'](U('/api/vault/note?path=' + encodeURIComponent('a.md')));
  assert.equal(r.status, 200);
  assertCommon(r);
  const b = json(r);
  assert.equal(b.path, 'a.md');
  assert.ok(b.body.length > 160);
  assert.ok(b.body.includes(LONG));
  assert.deepEqual(b.links, ['b.md']);
  assert.ok(Array.isArray(b.backlinks));
  const nonAscii = await routes['/api/vault/note'](U('/api/vault/note?path=' + encodeURIComponent('Klasör/ç.md')));
  assert.equal(nonAscii.status, 200);
  t.done();
});

test('AC6: /api/vault/file serves an allowlisted type with CSP default-src none', async () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  const r = await routes['/api/vault/file'](U('/api/vault/file?path=img.png'));
  assert.equal(r.status, 200);
  assertCommon(r);
  assert.equal(h(r, 'Content-Type'), 'image/png');
  assert.equal(h(r, 'Content-Security-Policy'), "default-src 'none'");
  assert.deepEqual([...r.body.subarray(0, 4)], [137, 80, 78, 71]);
  t.done();
});

test('AC6: errors are generic codes without paths or note text', async () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  const cases = [
    ['/api/vault/note', '/api/vault/note?path=' + encodeURIComponent('../etc/passwd.md'), 400, 'bad_path'],
    ['/api/vault/note', '/api/vault/note', 400, null],
    ['/api/vault/note', '/api/vault/note?path=nope-secret-name.md', 404, 'not_found'],
    ['/api/vault/note', '/api/vault/note?path=big.md', 413, 'too_large'],
    ['/api/vault/file', '/api/vault/file?path=' + encodeURIComponent('/abs.png'), 400, 'bad_path'],
    ['/api/vault/file', '/api/vault/file?path=missing-secret-name.png', 404, 'not_found'],
    ['/api/vault/file', '/api/vault/file?path=a.md', 400, null],
  ];
  for (const [route, url, status, code] of cases) {
    const r = await routes[route](U(url));
    assert.equal(r.status, status, url);
    assertCommon(r);
    const b = json(r);
    assert.deepEqual(Object.keys(b), ['error']);
    if (code) assert.equal(b.error, code);
    const txt = r.body.toString();
    assert.ok(!/secret-name|passwd|myvault|big\.md|abs\.png/.test(txt), txt);
    assert.ok(!txt.includes(t.base));
  }
  t.done();
});

test('AC6: no vault configured -> /api/vault is {connected:false, reason}, the rest 404', async () => {
  const routes = vaultRoutes(null, { reason: 'none' });
  const r = await routes['/api/vault'](U('/api/vault'));
  assert.equal(r.status, 200);
  assertCommon(r);
  assert.deepEqual(json(r), { connected: false, reason: 'none' });
  for (const p of ['/api/vault/index', '/api/vault/note?path=a.md', '/api/vault/file?path=a.png']) {
    const rr = await routes[p.split('?')[0]](U(p));
    assert.equal(rr.status, 404, p);
    assertCommon(rr);
  }
});

test('AC7: nothing reaches console or stdout while the routes run', async () => {
  const t = mk(files());
  const routes = vaultRoutes(createVault({ root: t.root }));
  const seen = [];
  const orig = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) { orig[k] = console[k]; console[k] = (...a) => seen.push(a.join(' ')); }
  const ow = process.stdout.write; const ew = process.stderr.write;
  process.stdout.write = (c) => { seen.push(String(c)); return true; };
  process.stderr.write = (c) => { seen.push(String(c)); return true; };
  try {
    await routes['/api/vault'](U('/api/vault'));
    await routes['/api/vault/index'](U('/api/vault/index'));
    await routes['/api/vault/note'](U('/api/vault/note?path=a.md'));
    await routes['/api/vault/note'](U('/api/vault/note?path=../x.md'));
    await routes['/api/vault/file'](U('/api/vault/file?path=img.png'));
  } finally {
    Object.assign(console, orig); process.stdout.write = ow; process.stderr.write = ew;
  }
  const all = seen.join('\n');
  assert.ok(!all.includes(SECRET));
  assert.ok(!/a\.md|img\.png|Klasör/.test(all));
  t.done();
});

// ---- demo vault (AC20) ----
test('AC20: demo vault: about 25 notes, non-ASCII and emoji folders, one private note, one image', async () => {
  assert.equal(DEMO_VAULT_ROOT, '/demo-vault');
  assert.ok(!existsSync(DEMO_VAULT_ROOT), 'the demo root is virtual');
  const v = createVault({ root: DEMO_VAULT_ROOT, fs: demoVaultFs() });
  const st = await v.status();
  assert.ok(st.counts.notes >= 20 && st.counts.notes <= 32, `notes=${st.counts.notes}`);
  assert.equal(st.counts.images, 1);
  assert.ok(st.counts.edges > 0);
  assert.equal(st.hidden, 0);
  const idx = await v.index();
  assert.ok(idx.groups.some((g) => /[^\x00-\x7f]/.test(g) && !/\p{Extended_Pictographic}/u.test(g)), 'a non-ASCII folder');
  assert.ok(idx.groups.some((g) => /\p{Extended_Pictographic}/u.test(g)), 'an emoji folder');
  const hidden = createVault({ root: DEMO_VAULT_ROOT, fs: demoVaultFs(), hidePrivate: true });
  const st2 = await hidden.status();
  assert.equal(st2.hidden, 1);
  assert.equal(st2.counts.notes, st.counts.notes - 1);
  // every note readable, and the one image served
  for (const n of idx.nodes) await v.note(n.id);
  const imgRel = JSON.stringify(idx.tree).match(/[^"]+\.png/)[0];
  assert.equal((await v.file(imgRel)).type, 'image/png');
});

// ---- integration through startApp ----
let startApp;
try { ({ startApp } = await import('../src/app.js')); } catch { /* app not importable: integration skipped */ }
const skip = startApp ? false : 'src/app.js not importable';

const req = (port, path, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path, method, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    const c = []; res.on('data', (d) => c.push(d));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString('utf8') }));
  });
  r.on('error', reject); r.end();
});
const walk = (d) => readdirSync(d).flatMap((e) => { const p = join(d, e); return statSync(p).isDirectory() ? walk(p) : [p]; });

test('AC7: integration: vault endpoints serve, POST is 405, note text stays out of snapshot, history and SSE', { skip, timeout: 30000 }, async () => {
  const t = mk(files());
  const home = mkdtempSync(join(tmpdir(), 'kulis-vh-'));
  const app = await startApp({ home, port: 0, notify: false, vaultPath: t.root, vaultConfigPath: join(home, 'none.json') });
  const frames = [];
  const sse = http.get({ host: '127.0.0.1', port: app.port, path: '/api/events', headers: { Host: `127.0.0.1:${app.port}` }, setHost: false }, (res) => {
    res.setEncoding('utf8'); res.on('data', (d) => frames.push(d));
  });
  sse.on('error', () => {});
  try {
    const st = await req(app.port, '/api/vault');
    assert.equal(JSON.parse(st.body).connected, true);
    assert.equal(st.headers['cache-control'], 'no-store');
    assert.equal(st.headers['x-content-type-options'], 'nosniff');
    const note = await req(app.port, '/api/vault/note?path=a.md');
    assert.ok(note.body.includes(SECRET));
    const file = await req(app.port, '/api/vault/file?path=img.png');
    assert.equal(file.headers['content-type'], 'image/png');
    for (const p of ['/api/vault', '/api/vault/index', '/api/vault/note?path=a.md', '/api/vault/file?path=img.png']) {
      assert.equal((await req(app.port, p, 'POST')).status, 405, p);
    }
    const snap = await req(app.port, '/api/snapshot');
    assert.ok(!snap.body.includes(SECRET));
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(!frames.join('').includes(SECRET));
  } finally {
    sse.destroy();
    await app.close();
    for (const f of walk(home)) assert.ok(!readFileSync(f).includes(SECRET), f);
    t.done();
    rmSync(home, { recursive: true, force: true });
  }
});

test('AC20: integration: vaultConfigPath connects; no config -> connected:false; demo ignores vaultPath and vaultConfigPath', { skip, timeout: 30000 }, async () => {
  const t = mk(files());
  const home = mkdtempSync(join(tmpdir(), 'kulis-vh-'));
  const cfg = join(home, 'v.json');
  writeFileSync(cfg, JSON.stringify({ path: t.root }));
  let app = await startApp({ home, port: 0, notify: false, vaultConfigPath: cfg });
  try { assert.equal(JSON.parse((await req(app.port, '/api/vault')).body).rootName, 'myvault'); } finally { await app.close(); }

  app = await startApp({ home, port: 0, notify: false, vaultConfigPath: join(home, 'absent.json') });
  try {
    assert.equal(JSON.parse((await req(app.port, '/api/vault')).body).connected, false);
    assert.equal((await req(app.port, '/api/vault/index')).status, 404);
  } finally { await app.close(); }

  const missing = join(tmpdir(), 'kulis-no-home-' + process.pid);
  app = await startApp({ home: missing, port: 0, demo: true, notify: false, vaultPath: t.root, vaultConfigPath: cfg });
  try {
    const st = await req(app.port, '/api/vault');
    const b = JSON.parse(st.body);
    assert.equal(b.connected, true);
    assert.notEqual(b.rootName, 'myvault');
    const idx = await req(app.port, '/api/vault/index');
    assert.ok(!idx.body.includes('big.md'));
    assert.equal((await req(app.port, '/api/vault/note?path=big.md')).status, 404);
    assert.ok(!existsSync(missing));
  } finally { await app.close(); }
  t.done();
  rmSync(home, { recursive: true, force: true });
});
