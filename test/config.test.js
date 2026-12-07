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

test('R38-01 a broken vault.json with --vault keeps private notes hidden (fails closed)', async () => {
  const { readVaultConfig } = await import('../src/core/config.js');
  const fsm = await import('node:fs'); const osm = await import('node:os'); const pm = await import('node:path');
  const d = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'r38-')); const vault = pm.join(d, 'notes'); fsm.mkdirSync(vault);
  const cfgPath = pm.join(d, 'vault.json');
  try {
    fsm.writeFileSync(cfgPath, `{"path": ${JSON.stringify(vault)}, "hidePrivate": true,}\n`);
    const r = readVaultConfig({ overridePath: cfgPath, flag: vault });
    assert.equal(r.connected, true);
    assert.equal(r.hidePrivate, true);
    fsm.writeFileSync(cfgPath, JSON.stringify({ path: vault }));
    assert.equal(readVaultConfig({ overridePath: cfgPath, flag: vault }).hidePrivate, false, 'a valid file without the key keeps the default');
    fsm.rmSync(cfgPath);
    assert.equal(readVaultConfig({ overridePath: cfgPath, flag: vault }).hidePrivate, false, 'no file keeps the default');
  } finally { fsm.rmSync(d, { recursive: true, force: true }); }
});

test('R39-01 a vault.json that is not a regular file also keeps private notes hidden with --vault', async () => {
  const { readVaultConfig } = await import('../src/core/config.js');
  const fsm = await import('node:fs'); const osm = await import('node:os'); const pm = await import('node:path');
  const d = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'r39-')); const vault = pm.join(d, 'notes'); fsm.mkdirSync(vault);
  const cfgPath = pm.join(d, 'vault.json');
  try {
    fsm.mkdirSync(cfgPath);
    assert.equal(readVaultConfig({ overridePath: cfgPath, flag: vault }).hidePrivate, true);
    assert.equal(readVaultConfig({ overridePath: cfgPath }).reason, 'unreadable', 'R40-02: not blamed on a parse error');
    fsm.rmdirSync(cfgPath);
    fsm.symlinkSync(pm.join(d, 'gone.json'), cfgPath); // R40-02: a dangling link is a config the user set up
    assert.equal(readVaultConfig({ overridePath: cfgPath, flag: vault }).hidePrivate, true);
    assert.equal(readVaultConfig({ overridePath: cfgPath }).reason, 'unreadable');
    fsm.rmSync(cfgPath);
    assert.equal(readVaultConfig({ overridePath: cfgPath }).reason, 'none');
  } finally { fsm.rmSync(d, { recursive: true, force: true }); }
});

test('R41-03 a vault.json under a dangling symlinked directory keeps private notes hidden with --vault', async () => {
  const { readVaultConfig } = await import('../src/core/config.js');
  const fsm = await import('node:fs'); const osm = await import('node:os'); const pm = await import('node:path');
  const d = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'r41-')); const vault = pm.join(d, 'notes'); fsm.mkdirSync(vault);
  try {
    fsm.symlinkSync(pm.join(d, 'unmounted', 'kulis'), pm.join(d, 'kulis'));
    const cfgPath = pm.join(d, 'kulis', 'vault.json');
    const r = readVaultConfig({ overridePath: cfgPath, flag: vault });
    assert.equal(r.hidePrivate, true);
    assert.equal(readVaultConfig({ overridePath: pm.join(d, 'nothere', 'vault.json') }).reason, 'none', 'a plain missing directory is still no config');
  } finally { fsm.rmSync(d, { recursive: true, force: true }); }
});
