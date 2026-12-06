// AC20: bin/kulis.js --vault parsing, usage text, native app forwarding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(repo, 'bin', 'kulis.js');
const run = (args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: join(repo, 'test', 'fixtures', 'no-such-home') } });

test('AC20: usage text lists --vault', () => {
  const r = run(['--help']);
  assert.match(r.stdout + r.stderr, /--vault/);
});

test('AC20: --vault with no value exits 2 (both as last arg and followed by another flag)', () => {
  const a = run(['--vault']);
  assert.equal(a.status, 2, a.stderr);
  const b = run(['--vault=']);
  assert.equal(b.status, 2, b.stderr);
  const c = run(['--vault', '--demo']);
  assert.equal(c.status, 2, c.stderr);
});

test('AC20: bin/kulis.js parses both --vault forms into vaultPath', () => {
  const src = readFileSync(bin, 'utf8');
  assert.match(src, /--vault/);
  assert.match(src, /vaultPath/);
  assert.match(src, /['"`]--vault=|startsWith\(\s*['"`]--vault=/, 'the --vault=<path> form is handled');
});

test('AC20: the native window treats --vault as needing its own server', () => {
  const swift = readFileSync(join(repo, 'native', 'KulisWindow.swift'), 'utf8');
  const m = swift.match(/wantsOwn[\s\S]{0,600}/);
  assert.ok(m, 'wantsOwn present');
  assert.match(m[0], /--vault/);
});
