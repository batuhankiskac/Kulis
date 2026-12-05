// Runtime guarantees of the perf/model features: boots on an empty HOME, writes only history.json,
// opens no outbound connections, context.json is read-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from '../src/app.js';
import { assertKulisWritable, kulisStateDir } from '../src/adapters/safe.js';

const walk = (root, d = root, out = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(root, p, out);
    else out.push(path.relative(root, p));
  }
  return out;
};

test('real-data mode boots on an empty HOME and writes nothing but history.json; user context.json is read, never written', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-rt-'));
  try {
    fs.mkdirSync(kulisStateDir(home), { recursive: true });
    const ctxFile = path.join(kulisStateDir(home), 'context.json');
    fs.writeFileSync(ctxFile, JSON.stringify({ models: [{ match: 'my-model', window: 4096 }] }));
    const before = fs.readFileSync(ctxFile, 'utf8');
    const app = await startApp({ home, port: 0, notify: false });
    await app.close();
    assert.equal(fs.readFileSync(ctxFile, 'utf8'), before);
    const files = walk(home).filter((f) => f !== path.join('.config', 'kulis', 'context.json'));
    for (const f of files) assert.equal(f, path.join('.config', 'kulis', 'history.json'));
    assert.throws(() => assertKulisWritable(ctxFile.replace('context.json', 'evil/x.json'), home));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('missing context.json is fine (empty HOME)', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-rt2-'));
  try {
    const app = await startApp({ home, port: 0, notify: false });
    await app.close();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('src/ makes no outbound network calls', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const files = [];
  const rec = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) rec(p); else if (p.endsWith('.js')) files.push(p); } };
  rec(root);
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
    assert.ok(!/\bfetch\s*\(/.test(src), `${f} calls fetch`);
    assert.ok(!/http\.(request|get)\s*\(/.test(src), `${f} uses http client`);
    assert.ok(!/from 'node:(https?|net|dgram|tls)'/.test(src) || f.endsWith('server.js'), `${f} imports a network module`);
  }
});
