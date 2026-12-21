// Unit tests for src/desktop.js pure helpers. Nothing here compiles Swift, opens a window or writes outside a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { appPath, infoPlist, isCurrent, launchConfig, stableNodePath, findChromium, APP_NAME } from '../src/desktop.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'kulis-desktop-')));

test('desktop: the bundle lives in the user Applications folder under the product name', () => {
  assert.equal(appPath(join('/', 'home', 'demo')), join('/', 'home', 'demo', 'Applications', 'Kulis.app'));
});

test('desktop: Info.plist allows loopback http only and carries a sanitised version', () => {
  const p = infoPlist('1.2.3-beta<x>');
  assert.match(p, /<key>NSAllowsLocalNetworking<\/key><true\/>/);
  assert.doesNotMatch(p, /NSAllowsArbitraryLoads/);
  assert.match(p, /<key>CFBundleShortVersionString<\/key><string>1\.2\.3<\/string>/);
  assert.match(p, new RegExp(`<key>CFBundleExecutable</key><string>${APP_NAME}</string>`));
});

test('desktop: isCurrent is false until launch.json and the binary both exist and match', () => {
  const dir = tmp();
  try {
    const bundle = join(dir, 'Kulis.app');
    const want = launchConfig({ node: '/n', script: '/s', port: 1, version: '9', swiftSrc: join(dir, 'missing.swift') });
    assert.equal(isCurrent(bundle, want), false);
    mkdirSync(join(bundle, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(join(bundle, 'Contents', 'Resources', 'launch.json'), JSON.stringify(want));
    assert.equal(isCurrent(bundle, want), false, 'stamp without a binary is not an install');
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(bundle, 'Contents', 'MacOS', APP_NAME), '');
    assert.equal(isCurrent(bundle, want), true);
    assert.equal(isCurrent(bundle, { ...want, script: '/moved' }), false, 'a moved checkout forces a rebuild');
    assert.equal(isCurrent(bundle, { ...want, sourceHash: 'other' }), false, 'changed Swift source forces a rebuild');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('desktop: stableNodePath prefers a PATH symlink to the resolved binary', () => {
  const dir = tmp();
  try {
    const real = join(dir, 'cellar', 'node'); mkdirSync(join(dir, 'cellar')); writeFileSync(real, '');
    mkdirSync(join(dir, 'bin')); symlinkSync(real, join(dir, 'bin', 'node'));
    mkdirSync(join(dir, 'other'));
    assert.equal(stableNodePath(real, [join(dir, 'other'), join(dir, 'bin')].join(delimiter)), join(dir, 'bin', 'node'));
    assert.equal(stableNodePath(real, join(dir, 'other')), real, 'no PATH match falls back to the resolved path');
    assert.equal(stableNodePath(join(dir, 'nope'), ''), join(dir, 'nope'), 'never throws on a missing binary');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('desktop: findChromium returns the first installed browser or null', () => {
  assert.equal(findChromium('linux', (p) => p === '/usr/bin/chromium'), '/usr/bin/chromium');
  assert.equal(findChromium('linux', () => false), null);
  assert.equal(findChromium('plan9', () => true), null);
});

test('R15-02 openBrowserWindow resolves false when the browser cannot be started', async () => {
  const { openBrowserWindow } = await import('../src/desktop.js');
  assert.equal(await openBrowserWindow('http://127.0.0.1:1', { chromium: '/nonexistent/kulis-chromium' }), false);
  assert.equal(await openBrowserWindow('http://127.0.0.1:1', { chromium: null }), false);
});

// The stub browsers are #!/bin/sh scripts, which Windows cannot execute directly.
test('R16-04 openBrowserWindow: a browser that exits at once with an error is not a window; a running one is', { skip: process.platform === 'win32' && 'shell-script stub browsers cannot run on Windows' }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { openBrowserWindow } = await import('../src/desktop.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-chrome-'));
  const bad = path.join(d, 'bad'); fs.writeFileSync(bad, '#!/bin/sh\necho "no sandbox" >&2\nexit 1\n', { mode: 0o755 });
  const good = path.join(d, 'good'); fs.writeFileSync(good, '#!/bin/sh\nsleep 1\n', { mode: 0o755 });
  try {
    assert.equal(await openBrowserWindow('http://127.0.0.1:1', { chromium: bad, settleMs: 800 }), false);
    assert.equal(await openBrowserWindow('http://127.0.0.1:1', { chromium: good, settleMs: 300 }), true);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('R17-01 openBrowserWindow keeps the browser in the terminal process group (Ctrl+C closes it)', { skip: process.platform === 'win32' }, async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/desktop.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function openBrowserWindow'));
  assert.doesNotMatch(fn.slice(0, fn.indexOf('\n}\n')), /detached:\s*(true|process)/);
});

test('standalone window: own profile per platform and app-mode flags', async () => {
  const { windowProfileDir, appWindowArgs } = await import('../src/desktop.js');
  assert.equal(windowProfileDir('win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\H'), 'C:\\L\\Kulis\\window');
  assert.equal(windowProfileDir('linux', {}, '/h'), '/h/.config/kulis/window');
  assert.equal(windowProfileDir('linux', { XDG_CONFIG_HOME: '/x' }, '/h'), '/x/kulis/window');
  const a = appWindowArgs('http://127.0.0.1:4317', '/p');
  assert.ok(a.includes('--app=http://127.0.0.1:4317') && a.includes('--user-data-dir=/p'));
});

test('runAppWindow resolves when the browser process exits, and reports a missing browser', async () => {
  const { runAppWindow } = await import('../src/desktop.js');
  assert.deepEqual(await runAppWindow('http://127.0.0.1:1', { chromium: null }), { opened: false, code: null });
  const r = await runAppWindow('http://127.0.0.1:1', { chromium: process.execPath, profileDir: '/nonexistent' });
  assert.equal(r.opened, true); // node rejects the flags and exits: that counts as the window closing
  assert.deepEqual(await runAppWindow('http://127.0.0.1:1', { chromium: '/no/such/browser', profileDir: '/p' }), { opened: false, code: null });
});
