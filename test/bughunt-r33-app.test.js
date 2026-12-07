// R33-01: a stale replay (older snapshot of the same message) must not overwrite cost/stats/limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApp } from '../src/app.js';
import { makeFakeHome } from './fixtures/make.js';

const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(b)); }).on('error', rej));

test('R33-01 stats keep the newest snapshot of a message when an older one is replayed', async () => {
  const S = 'aaaaaaaa-1111-2222-3333-444444444444';
  const now = Date.now();
  const iso = (o) => new Date(now - 3600_000 + o).toISOString();
  const mk = (t, out) => JSON.stringify({ type: 'assistant', sessionId: S, uuid: `u${t}`, timestamp: iso(t), cwd: '/work/demo', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-work-demo/${S}.jsonl`]: [] } } });
  const f = join(home, `.claude/projects/-work-demo/${S}.jsonl`);
  writeFileSync(f, `${mk(60000, 500)}\n`);
  const app = await startApp({ home, port: 0, notify: false });
  try {
    const out = async () => JSON.parse(await get(app.port, '/api/stats')).windows.today.tokens.out;
    for (let i = 0; i < 40 && (await out()) !== 500; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await out(), 500);
    writeFileSync(f, `${mk(60000, 500)}\n${mk(0, 100)}\n`);
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(await out(), 500);
  } finally {
    await app.close();
    await cleanup();
  }
});

test('R36-02 a far-future replay the store clamps and drops does not reprice the session', async () => {
  const S = 'bbbbbbbb-1111-2222-3333-444444444444';
  const now = Date.now();
  const iso = (o) => new Date(now + o).toISOString();
  const mk = (t, out, u) => JSON.stringify({ type: 'assistant', sessionId: S, uuid: u, timestamp: iso(t), cwd: '/work/demo', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: out }, content: [{ type: 'text', text: 'x' }] } });
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-work-demo/${S}.jsonl`]: [] } } });
  const f = join(home, `.claude/projects/-work-demo/${S}.jsonl`);
  writeFileSync(f, `${mk(5 * 60000, 500, 'a')}\n`);
  const app = await startApp({ home, port: 0, notify: false });
  try {
    const cost = async () => JSON.parse(await get(app.port, '/api/snapshot')).sessions.find((x) => x.id === S)?.cost?.apiEquivalentUsd;
    for (let i = 0; i < 40 && !(await cost()); i++) await new Promise((r) => setTimeout(r, 100));
    const before = await cost();
    assert.ok(before > 0);
    writeFileSync(f, `${mk(5 * 60000, 500, 'a')}\n${mk(20 * 60000, 100, 'b')}\n`);
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(await cost(), before);
  } finally {
    await app.close();
    await cleanup();
  }
});

test('R40-01 a burst of toasts evicts the oldest non-permission toast, not an unread permission request', async () => {
  const el = () => {
    const n = { className: '', children: [], classList: { add() {}, remove() {} }, parent: null,
      setAttribute() {}, addEventListener() {}, append(...c) { for (const x of c) { x.parent = n; n.children.push(x); } },
      remove() { if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n); } };
    return n;
  };
  const host = el();
  host.prepend = (x) => { x.parent = host; host.children.unshift(x); };
  Object.defineProperty(host, 'lastElementChild', { get: () => host.children[host.children.length - 1] });
  const saved = { document: globalThis.document, raf: globalThis.requestAnimationFrame, st: globalThis.setTimeout };
  globalThis.document = { createElement: el };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.setTimeout = () => 0;
  try {
    const { initToasts, toast } = await import('../web/lib/toast.js');
    initToasts(host);
    toast({ title: 'Needs permission', body: 'a', kind: 'permission', level: 'warn' });
    for (let i = 0; i < 6; i++) toast({ title: 'Agent finished', body: 'b' + i, kind: 'finished' });
    assert.equal(host.children.length, 5);
    assert.ok(host.children.some((c) => c.className.includes('toast-k-permission')), 'the permission toast survives the burst');
  } finally {
    globalThis.document = saved.document; globalThis.requestAnimationFrame = saved.raf; globalThis.setTimeout = saved.st;
  }
});

test('R41-02 with five permission toasts up, a new toast shows and the oldest permission toast goes', async () => {
  const el = () => {
    const n = { className: '', children: [], classList: { add() {}, remove() {} }, parent: null, body: '',
      setAttribute() {}, addEventListener() {}, append(...c) { for (const x of c) { x.parent = n; n.children.push(x); } },
      remove() { if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n); } };
    return n;
  };
  const host = el();
  host.prepend = (x) => { x.parent = host; host.children.unshift(x); };
  Object.defineProperty(host, 'lastElementChild', { get: () => host.children[host.children.length - 1] });
  const saved = { document: globalThis.document, raf: globalThis.requestAnimationFrame, st: globalThis.setTimeout };
  globalThis.document = { createElement: el };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.setTimeout = () => 0;
  try {
    const { initToasts, toast } = await import('../web/lib/toast.js');
    initToasts(host);
    for (let i = 0; i < 5; i++) toast({ title: 'perm' + i, body: '', kind: 'permission' });
    toast({ title: 'done', body: '', kind: 'finished' });
    const titles = host.children.map((c) => c.children[0].textContent);
    assert.equal(host.children.length, 5);
    assert.equal(titles[0], 'done');
    assert.ok(!titles.includes('perm0'), 'the oldest permission toast is the one dropped');
  } finally {
    globalThis.document = saved.document; globalThis.requestAnimationFrame = saved.raf; globalThis.setTimeout = saved.st;
  }
});
