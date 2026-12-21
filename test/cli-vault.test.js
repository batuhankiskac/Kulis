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

test('R12-05 cli: flags that take no value refuse an inline value', () => {
  const r = run(['serve', '--demo=false', '--port', '0']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /takes no value/);
});

// Windows has no SIGTERM delivery: child.kill('SIGTERM') there terminates the process outright, so the graceful
// handler this test is about cannot run.
test('R12-06 cli: SIGTERM right after the listening line still closes the app (exit 0)', { skip: process.platform === 'win32' && 'no POSIX signals on Windows' }, async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'kulis-r12-'));
  try {
    const p = spawn(process.execPath, [bin, 'serve', '--port', '0', '--no-notify'], { env: { ...process.env, HOME: home } });
    let out = '';
    const code = await new Promise((resolve) => {
      p.stdout.on('data', (d) => { out += d; if (/listening on/.test(out)) p.kill('SIGTERM'); });
      p.on('exit', (c, sig) => resolve(c ?? sig));
      setTimeout(() => { p.kill('SIGKILL'); }, 20000);
    });
    assert.equal(code, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
