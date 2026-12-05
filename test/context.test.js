// AC8: context-window table. Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContext, createContextTable } from '../src/core/context.js';

const bundledPath = fileURLToPath(new URL('../pricing/context.json', import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-ctx-'));
// The file shape is not pinned by the spec's interfaces; write the list under both likely keys.
const write = (file, list) => fs.writeFileSync(file, JSON.stringify({ models: list, entries: list }));

function bundled() { return createContextTable(loadContext({ bundledPath })); }

test('AC8 bundled table: claude windows', () => {
  const t = bundled();
  assert.equal(t.lookup('claude-opus-4-6[1m]', 'anthropic'), 1000000);
  assert.equal(t.lookup('claude-sonnet-4-5-1m', 'anthropic'), 1000000);
  assert.equal(t.lookup('claude-sonnet-4-5', 'anthropic'), 200000);
  assert.equal(t.lookup('claude-opus-4-1', 'claude'), 200000);
  assert.equal(t.lookup('claude-3-5-haiku-20241022', 'anthropic'), 200000);
});

test('AC8 bundled table: qwen4 is 131072 under any provider', () => {
  const t = bundled();
  for (const p of ['kaggle-qwen4', 'colab-qwen4', 'nvidia-nim', 'whatever']) {
    assert.equal(t.lookup('qwen4-35b-a3b', p), 131072, p);
  }
});

test('AC8 unknown model is null', () => {
  const t = bundled();
  assert.equal(t.lookup('totally-unknown-model-zzz-9000', 'mystery'), null);
  assert.equal(t.lookup('', ''), null);
  assert.equal(t.lookup(undefined, undefined), null);
});

test('AC8 loadContext shape and describe()', () => {
  const r = loadContext({ bundledPath });
  assert.ok(Array.isArray(r.entries) && r.entries.length > 0);
  assert.ok(Array.isArray(r.warnings));
  for (const e of r.entries) {
    assert.equal(typeof e.match, 'string');
    assert.ok(Number.isFinite(e.window) && e.window > 0);
    assert.equal(e.source, 'bundled');
  }
  const d = createContextTable(r).describe();
  assert.ok(Array.isArray(d.entries));
  assert.ok(Array.isArray(d.warnings));
  assert.equal(d.entries.length, r.entries.length);
});

test('AC8 user override precedes bundled; first match wins; provider restriction', () => {
  const dir = tmp();
  const b = path.join(dir, 'b.json');
  const o = path.join(dir, 'o.json');
  write(b, [{ match: 'foo-*', window: 1000 }, { match: 'bar', window: 2000 }]);
  write(o, [{ match: 'foo-special', window: 7777 }, { match: 'bar', provider: 'p1', window: 3333 }]);
  const r = loadContext({ bundledPath: b, overridePath: o });
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.entries.map((e) => e.source), ['user', 'user', 'bundled', 'bundled']);
  assert.equal(r.entries[0].match, 'foo-special');
  const t = createContextTable(r);
  assert.equal(t.lookup('foo-special', 'x'), 7777);
  assert.equal(t.lookup('foo-other', 'x'), 1000);
  assert.equal(t.lookup('bar', 'p1'), 3333);
  assert.equal(t.lookup('bar', 'p2'), 2000);
});

test('AC8 missing override is not a warning', () => {
  const dir = tmp();
  const r = loadContext({ bundledPath, overridePath: path.join(dir, 'nope.json') });
  assert.deepEqual(r.warnings, []);
  assert.ok(r.entries.length > 0);
});

test('AC8 malformed override JSON warns, never throws, bundled still works', () => {
  const dir = tmp();
  const o = path.join(dir, 'o.json');
  fs.writeFileSync(o, '{ not json !!');
  let r;
  assert.doesNotThrow(() => { r = loadContext({ bundledPath, overridePath: o }); });
  assert.ok(r.warnings.length > 0);
  assert.equal(createContextTable(r).lookup('claude-opus-4-1', 'anthropic'), 200000);
  fs.writeFileSync(o, JSON.stringify([1, 2, 3]));
  assert.doesNotThrow(() => loadContext({ bundledPath, overridePath: o }));
  fs.writeFileSync(o, 'null');
  assert.doesNotThrow(() => loadContext({ bundledPath, overridePath: o }));
});

test('AC8 malformed entries are skipped with warnings, valid ones kept', () => {
  const dir = tmp();
  const o = path.join(dir, 'o.json');
  write(o, [
    { match: 'good-model', window: 4096 },
    { match: 'no-window' },
    { match: 'neg', window: -5 },
    { match: 'str', window: 'big' },
    { window: 100 },
    null,
    'junk',
  ]);
  let r;
  assert.doesNotThrow(() => { r = loadContext({ bundledPath, overridePath: o }); });
  assert.ok(r.warnings.length > 0);
  const t = createContextTable(r);
  assert.equal(t.lookup('good-model', 'x'), 4096);
  assert.equal(t.lookup('no-window', 'x'), null);
  assert.equal(t.lookup('neg', 'x'), null);
  assert.equal(t.lookup('str', 'x'), null);
  assert.ok(r.entries.every((e) => e.window > 0));
});

test('AC8 loadContext with unreadable bundled path does not throw', () => {
  let r;
  assert.doesNotThrow(() => { r = loadContext({ bundledPath: path.join(tmp(), 'missing.json') }); });
  assert.ok(Array.isArray(r.entries));
  assert.ok(Array.isArray(r.warnings));
});
