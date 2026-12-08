import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/core/store.js';
import { createStats } from '../src/core/stats.js';
import { createVault, realFsSubset } from '../src/core/vault.js';
import { createHistory } from '../src/core/history.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r3-'));

test('X4: an event ts far in the future is clamped to the store clock', () => {
  let t = 1.7e12;
  const st = createStore({ now: () => t });
  st.apply([{ harness: 'claude', sessionId: 'F', ts: 32503680000000, type: 'message', role: 'user', text: 'x', key: 'f' }]);
  const s = st.get('F');
  assert.ok(s.lastActivityAt <= t + 10 * 60_000, `lastActivityAt ${s.lastActivityAt}`);
  t += 3 * 3600e3;
  st.tick();
  assert.notEqual(st.get('F').status, 'running');
  // modest skew is trusted as is
  const st2 = createStore({ now: () => 1.7e12 });
  st2.apply([{ harness: 'claude', sessionId: 'G', ts: 1.7e12 + 60_000, type: 'message', role: 'user', text: 'x', key: 'g' }]);
  assert.equal(st2.get('G').lastActivityAt, 1.7e12 + 60_000);
});

test('X2: detail() timeline and snapshot activity carry an opaque shared key per event', () => {
  const st = createStore({ now: () => 1.7e12 });
  const e = (k) => ({ harness: 'claude', sessionId: 'A', ts: 1.7e12, type: 'tool', tool: { name: 'Read', summary: 'a.js' }, key: k });
  st.apply([e('/home/secret/file.jsonl:10'), e('/home/secret/file.jsonl:20')]);
  const tl = st.detail('A').timeline;
  const act = st.get('A').activity;
  assert.equal(tl.length, 2);
  assert.equal(new Set(tl.map((x) => x.key)).size, 2, 'distinct keys');
  assert.deepEqual(act.map((x) => x.key), tl.map((x) => x.key), 'same key on both views');
  for (const x of tl) assert.doesNotMatch(x.key, /secret|\//, 'key is opaque');
});

test('X5: re-delivering many errored keys is not quadratic', () => {
  const NOW = Date.UTC(2026, 5, 10, 12);
  const s = createStats({ now: () => NOW, tzOffsetMin: 0 });
  const N = 20000;
  const ev = (i) => ({ key: 'k' + i, ts: NOW - (i % 1000) * 1000, harness: 'claude', provider: 'a', model: 'm', tokens: { in: 1, out: 1 }, errorStatus: 500, errorText: 'boom' });
  for (let i = 0; i < N; i++) s.addUsage(ev(i));
  const t0 = Date.now();
  for (let i = 0; i < N; i++) s.addUsage(ev(i));
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `re-add took ${ms} ms`);
  const h = s.providerHealth ? s.providerHealth('d7', NOW) : null;
  if (Array.isArray(h) && h[0]) assert.equal(h[0].lastErrorText, 'boom');
});

async function vaultWith(files, opts = {}) {
  const root = tmp();
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(root, n), c);
  return createVault({ root, hidePrivate: true, ...opts });
}

test('X6: a transient read failure is not cached as a hidden note', async () => {
  let fail = true;
  // Notes are read through open() (pinned to the checked file); fail that once.
  const fsx = { ...realFsSubset, open: async (p, ...a) => { if (fail && String(p).endsWith('ok.md')) { fail = false; throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); } return realFsSubset.open(p, ...a); } };
  const v = await vaultWith({ 'ok.md': '# hello\n' }, { fs: fsx });
  let idx = await v.index();
  assert.ok(!idx.nodes.some((n) => n.id === 'ok.md'), 'fails closed the first time');
  v.invalidate('rescan');
  idx = await v.index();
  assert.ok(idx.nodes.some((n) => n.id === 'ok.md'), 'visible once the read works');
});

test('X7: leading braces that are not JSON are ordinary body text', async () => {
  const v = await vaultWith({
    'tpl.md': '{{title}} is a template\n',
    'foo.md': '{foo} bar\n',
    'json.md': '{"private": true}\nsecret\n',
    'badjson.md': '---\n{not json\n---\nbody\n',
    'almost.md': '{"private": true,}\nsecret\n',
  });
  const ids = (await v.index()).nodes.map((n) => n.id).sort();
  assert.ok(ids.includes('tpl.md'), ids.join());
  assert.ok(ids.includes('foo.md'), ids.join());
  assert.ok(!ids.includes('json.md'), 'real JSON frontmatter private still hidden');
  assert.ok(!ids.includes('badjson.md'), 'bad fenced frontmatter still hidden');
  assert.ok(!ids.includes('almost.md'), 'a malformed JSON object block fails closed');
});

test('X8: a failed history write removes its tmp file', () => {
  const home = tmp();
  const dir = path.join(home, '.config', 'kulis');
  fs.mkdirSync(dir, { recursive: true });
  const h = createHistory({ home });
  const orig = fs.writeFileSync;
  fs.writeFileSync = (p, d, o) => { orig(p, String(d).slice(0, 10), o); throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  try { h.save({ stats: { days: { b: 1 }, records: {} }, limits: {} }); } finally { fs.writeFileSync = orig; }
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});
