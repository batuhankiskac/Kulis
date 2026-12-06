// Review round 4: SSE big-snapshot hello, vault fail-closed/NFD/symlink listing, plan redaction, workflow phase home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fsp from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createServer } from '../src/server.js';
import { createVault } from '../src/core/vault.js';
import { startApp } from '../src/app.js';
import claude from '../src/adapters/claude.js';
import { makeFakeHome, claudeToolUse, claudeUser, T0 } from './fixtures/make.js';

function mkVault(files) {
  const base = mkdtempSync(join(tmpdir(), 'kulis-rf4-'));
  const root = join(base, 'v');
  mkdirSync(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return { base, root: realpathSync(root), done: () => rmSync(base, { recursive: true, force: true }) };
}

// ---- 1. SSE: a snapshot larger than the buffer cap is a normal first frame, not a slow client ----
test('review-4 #1: hello frame bigger than maxClientBuffer is delivered intact and the client stays connected', async () => {
  const big = { sessions: [{ id: 's1', blob: 'x'.repeat(1_600_000) }], at: 1 };
  const api = { snapshot: () => big, stats: () => ({}), health: () => ({ adapters: [] }), limits: () => ({ ok: true }) };
  const bus = new EventEmitter();
  const srv = await createServer({ port: 0, api, bus, heartbeatMs: 1000, maxClientBuffer: 1 << 20 });
  try {
    const frames = await new Promise((resolve, reject) => {
      const got = [];
      let buf = '';
      const r = http.get({ host: '127.0.0.1', port: srv.port, path: '/api/events', headers: { Host: `127.0.0.1:${srv.port}` }, setHost: false }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const b = buf.slice(0, i); buf = buf.slice(i + 2);
            for (const l of b.split('\n')) if (l.startsWith('data: ')) got.push(JSON.parse(l.slice(6)));
          }
          if (got.some((f) => f.type === 'limits')) { r.destroy(); resolve(got); }
        });
        res.on('close', () => resolve(got));
      });
      r.on('error', () => resolve(got));
      setTimeout(() => reject(new Error('timeout')), 8000);
    });
    assert.equal(frames[0]?.type, 'hello');
    assert.equal(frames[0].data.snapshot.sessions[0].blob.length, 1_600_000);
    assert.equal(frames[1]?.type, 'limits');
  } finally { await srv.close(); }
});

test('review-4 #1: a never-reading client is still dropped after a big hello', async () => {
  const big = { sessions: [{ id: 's1', blob: 'x'.repeat(100_000) }], at: 1 };
  const api = { snapshot: () => big, stats: () => ({}), health: () => ({ adapters: [] }) };
  const bus = new EventEmitter();
  const srv = await createServer({ port: 0, api, bus, patchCoalesceMs: 5, heartbeatMs: 1000, maxClientBuffer: 4096 });
  try {
    const slow = net.connect(srv.port, '127.0.0.1');
    slow.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\n\r\n`);
    await new Promise((r) => slow.once('data', r));
    slow.pause();
    let closed = false;
    slow.on('close', () => { closed = true; });
    slow.on('error', () => {});
    const blob = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 200; i++) {
      bus.emit('notify', { id: 'n' + i, title: blob, body: '', level: 'info' });
      await new Promise((r) => setImmediate(r));
    }
    slow.resume();
    const t0 = Date.now();
    while (!closed && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    assert.ok(closed, 'slow client was dropped');
    slow.destroy();
  } finally { await srv.close(); }
});

// ---- 2. hidePrivate fails closed ----
test('review-4 #2: with hidePrivate, oversized and unparsable-front-matter notes are hidden', async () => {
  const t = mkVault({
    'ok.md': '---\ntitle: Fine\n---\nhello',
    'big.md': Buffer.alloc(1024 * 1024 + 10, 97),
    'broken.md': '---\ntitle: [unclosed\nprivate: true\nnever closed',
    'badjson.md': '---\n{"private": tru\n---\nbody',
  });
  try {
    const hidden = await createVault({ root: t.root, hidePrivate: true }).index();
    assert.deepEqual(hidden.nodes.map((n) => n.id).sort(), ['ok.md']);
    const open = await createVault({ root: t.root, hidePrivate: false }).index();
    assert.equal(open.nodes.length, 4, 'nothing is hidden without hidePrivate');
  } finally { t.done(); }
});

// ---- 3. NFD on-disk name, NFC request, no prior index walk ----
test('review-4 #3: safeResolve finds an NFD-named file from an NFC path before any index walk', async () => {
  const nfc = 'Güncel Ünite.md'.normalize('NFC');
  const nfd = nfc.normalize('NFD');
  const t = mkVault({});
  try {
    writeFileSync(join(t.root, nfd), 'x');
    const probe = await fsp.readdir(t.root);
    if (probe[0] === nfc) return; // normalizing filesystem: the NFD form cannot exist separately
    const v = createVault({ root: t.root });
    const info = await v.safeResolve(nfc);
    assert.equal(info.kind, 'note');
    assert.equal(info.rel, nfc);
  } finally { t.done(); }
});

// ---- 6. symlinks leaving the vault are not listed ----
test('review-4 #6: a file symlink whose target is outside the vault is not in the index; inside ones are', async () => {
  const t = mkVault({ 'real.md': 'in' });
  try {
    const outside = join(t.base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.md'), 'TOPSECRET');
    symlinkSync(join(outside, 'secret.md'), join(t.root, 'leak.md'));
    symlinkSync(join(t.root, 'real.md'), join(t.root, 'alias.md'));
    const ids = (await createVault({ root: t.root }).index()).nodes.map((n) => n.id).sort();
    assert.deepEqual(ids, ['alias.md', 'real.md']);
  } finally { t.done(); }
});

// ---- 4. plan text is redacted at ingest ----
test('review-4 #4: a secret-looking token in a plan task title is redacted in /api/snapshot progress', async () => {
  const SECRET = ['sk', 'abcdefghijklmnop1234567890'].join('-');
  const sid = 'cccccccc-1111-2222-3333-666666666666';
  const files = {
    [`projects/-work-demo/${sid}.jsonl`]: [
      claudeUser({ sid }),
      claudeToolUse({ sid, name: 'TodoWrite', input: { todos: [{ content: `deploy with ${SECRET}`, status: 'in_progress' }] } }),
    ],
  };
  const { home, cleanup } = await makeFakeHome({ claude: { files } });
  const app = await startApp({ home, port: 0, notify: false });
  try {
    let body = '';
    for (let i = 0; i < 40 && !body.includes('"progress"'); i++) {
      await new Promise((r) => setTimeout(r, 250));
      body = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: app.port, path: '/api/snapshot', headers: { Host: `127.0.0.1:${app.port}` }, setHost: false }, (res) => {
        let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve(b));
      }).on('error', reject));
    }
    assert.match(body, /"progress"/, 'progress present');
    assert.ok(!body.includes(SECRET), 'raw secret never in snapshot');
    assert.ok(body.includes('[redacted]'), 'task title was redacted');
  } finally { await app.close(); await cleanup(); }
});

// ---- 7. workflow phase script home comes from the discovered ref, not a path substring ----
test('review-4 #7: readRunPhases uses the home carried on the ref; a ref without it yields no phases', async () => {
  const sid = 'bbbbbbbb-1111-2222-3333-555555555555';
  const run = 'wf_demo_run1';
  const base = `projects/-home-demo-proj/${sid}`;
  const files = {
    [`projects/-home-demo-proj/${sid}.jsonl`]: [claudeUser({ sid })],
    [`${base}/subagents/workflows/${run}/journal.jsonl`]: [{ type: 'launched' }],
    [`${base}/workflows/scripts/demo-flow-${run}.js`]: "export const meta = { phases: [{ title: 'Scout' }, { title: 'Build' }] }",
  };
  const { home, cleanup } = await makeFakeHome({ claude: { files } });
  try {
    const env = { home, platform: 'darwin', now: T0 + 3_600_000 };
    const ref = claude.discover(env, { sinceMs: 0, maxDepth: 12, maxFiles: 1000 }).find((r) => r.path.endsWith('journal.jsonl'));
    assert.equal(ref.home, home);
    const recs = [{ obj: { type: 'launched' }, offset: 0 }];
    const phases = (r) => claude.parse(r, recs, { now: T0, fileState: {} }).filter((e) => e.plan?.phases);
    assert.deepEqual(phases(ref)[0]?.plan.phases, ['Scout', 'Build']);
    const { home: _h, ...bare } = ref;
    assert.equal(phases(bare).length, 0);
  } finally { await cleanup(); }
});
