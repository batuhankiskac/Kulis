// AC1: readVaultConfig. Flag beats file; every failure mode is a value, never a throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readVaultConfig } from '../src/core/config.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'kulis-cfg-'));
const cfgFile = (home, obj) => {
  const dir = join(home, '.config', 'kulis');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'vault.json');
  writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return p;
};

test('AC1: nothing configured -> not connected, reason none', () => {
  const home = tmp();
  const r = readVaultConfig({ home });
  assert.equal(r.connected, false);
  assert.equal(r.reason, 'none');
  rmSync(home, { recursive: true, force: true });
});

test('AC1: vault.json under home connects, root is the realpath, hidePrivate defaults to false', () => {
  const home = tmp();
  const vault = tmp();
  cfgFile(home, { path: vault });
  const r = readVaultConfig({ home });
  assert.deepEqual(r, { connected: true, root: realpathSync(vault), hidePrivate: false });
  rmSync(home, { recursive: true, force: true });
  rmSync(vault, { recursive: true, force: true });
});

test('AC1: hidePrivate true is honoured; overridePath replaces the default location', () => {
  const home = tmp();
  const vault = tmp();
  const p = join(home, 'elsewhere.json');
  writeFileSync(p, JSON.stringify({ path: vault, hidePrivate: true }));
  const r = readVaultConfig({ home, overridePath: p });
  assert.equal(r.connected, true);
  assert.equal(r.hidePrivate, true);
  rmSync(home, { recursive: true, force: true });
  rmSync(vault, { recursive: true, force: true });
});

test('AC1: a leading ~ is expanded with home (file and flag)', () => {
  const home = tmp();
  mkdirSync(join(home, 'notes'));
  cfgFile(home, { path: '~/notes' });
  const fromFile = readVaultConfig({ home });
  assert.equal(fromFile.connected, true);
  assert.equal(fromFile.root, realpathSync(join(home, 'notes')));
  const fromFlag = readVaultConfig({ home: tmp(), flag: '~/x' });
  assert.equal(fromFlag.connected, false);
  const home2 = tmp();
  mkdirSync(join(home2, 'v'));
  assert.equal(readVaultConfig({ home: home2, flag: '~/v' }).root, realpathSync(join(home2, 'v')));
});

test('AC1: the flag beats the file', () => {
  const home = tmp();
  const a = tmp();
  const b = tmp();
  cfgFile(home, { path: a, hidePrivate: true });
  const r = readVaultConfig({ home, flag: b });
  assert.equal(r.connected, true);
  assert.equal(r.root, realpathSync(b));
});

test('AC1: bad JSON, oversize file, relative path, missing path, non-directory each give a reason and never throw', () => {
  const home = tmp();
  cfgFile(home, '{not json');
  assert.deepEqual(Object.keys(readVaultConfig({ home })).sort(), ['connected', 'reason']);
  assert.equal(readVaultConfig({ home }).reason, 'bad_json');

  cfgFile(home, JSON.stringify({ path: '/x', pad: 'a'.repeat(70 * 1024) }));
  let r = readVaultConfig({ home });
  assert.equal(r.connected, false);
  assert.equal(r.reason, 'too_large');

  cfgFile(home, { path: 'relative/dir' });
  r = readVaultConfig({ home });
  assert.equal(r.connected, false);
  assert.equal(r.reason, 'not_absolute');

  cfgFile(home, { path: join(home, 'does-not-exist') });
  r = readVaultConfig({ home });
  assert.equal(r.connected, false);
  assert.equal(r.reason, 'not_found');

  const f = join(home, 'afile');
  writeFileSync(f, 'x');
  cfgFile(home, { path: f });
  r = readVaultConfig({ home });
  assert.equal(r.connected, false);
  assert.equal(r.reason, 'not_dir');
  rmSync(home, { recursive: true, force: true });
});

test('AC1: flag problems also give reasons; non-object JSON and non-string path do not throw', () => {
  const home = tmp();
  assert.equal(readVaultConfig({ home, flag: 'rel/path' }).reason, 'not_absolute');
  assert.equal(readVaultConfig({ home, flag: join(home, 'nope') }).reason, 'not_found');
  for (const body of ['null', '[]', '42', '{"path":42}', '{}']) {
    cfgFile(home, body);
    const r = readVaultConfig({ home });
    assert.equal(r.connected, false, body);
    assert.equal(typeof r.reason, 'string');
  }
  rmSync(home, { recursive: true, force: true });
});
