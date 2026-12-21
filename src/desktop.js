/**
 * src/desktop.js - the Kulis window: install and open ~/Applications/Kulis.app on macOS, or a
 * chromeless browser window elsewhere.
 *
 * Why a bundle: a real .app gets its own Dock icon, name and single-instance behaviour from
 * LaunchServices, and it owns the server's lifetime (native/KulisWindow.swift starts `kulis serve`
 * and stops it on quit). No terminal has to stay open and no browser tab is involved.
 *
 * Invariants:
 *  - The only processes started here are swiftc, iconutil, open, the freshly built bundle binary
 *    (icon rendering only) and, off macOS, a Chromium-family browser in --app mode. All via execFile
 *    with argument arrays, never a shell. test/repo-guard.test.js pins this list.
 *  - Nothing is written outside the bundle directory and a temp iconset inside it.
 *  - installApp is idempotent: launch.json doubles as the stamp, so an unchanged install is a no-op.
 *
 * Side effects: installApp compiles Swift (needs the Xcode command line tools) and rewrites the bundle.
 */
import { execFile as execFileCb, spawn as spawnCb } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SWIFT_SRC = join(ROOT, 'native', 'KulisWindow.swift');
const SCRIPT = join(ROOT, 'bin', 'kulis.js');
export const APP_NAME = 'Kulis';
export const BUNDLE_ID = 'dev.kulis.app';
export const DEFAULT_PORT = 4317;

export const appPath = (home = homedir()) => join(home, 'Applications', `${APP_NAME}.app`);

/** Everything the bundle depends on. A change in any field means the bundle must be rebuilt. */
export function launchConfig({ node = stableNodePath(), script = SCRIPT, port = DEFAULT_PORT, version = pkgVersion(), swiftSrc = SWIFT_SRC } = {}) {
  const sourceHash = existsSync(swiftSrc) ? createHash('sha256').update(readFileSync(swiftSrc)).digest('hex').slice(0, 16) : 'missing';
  return { node, script, port, version, sourceHash };
}

/**
 * process.execPath is fully resolved (Homebrew: .../Cellar/node/<version>/bin/node), so it dies on the next
 * Node upgrade. Prefer a PATH entry that points at the same binary; fall back to execPath.
 */
export function stableNodePath(execPath = process.execPath, pathVar = process.env.PATH ?? '') {
  let real; try { real = realpathSync(execPath); } catch { return execPath; }
  for (const dir of pathVar.split(delimiter)) {
    // A relative entry (bin, node_modules/.bin) would be stamped into launch.json and fail under LaunchServices (cwd /).
    if (!dir || !isAbsolute(dir)) continue;
    const cand = join(dir, basename(execPath));
    try { if (realpathSync(cand) === real) return cand; } catch { /* not in this dir */ }
  }
  return execPath;
}

function pkgVersion() {
  try { return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0'; } catch { return '0.0.0'; }
}

/** Info.plist text. NSAllowsLocalNetworking lets WKWebView load plain http from 127.0.0.1 and nothing else. */
export function infoPlist(version) {
  const v = String(version).replace(/[^0-9.]/g, '') || '0.0.0';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>${APP_NAME}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${v}</string>
  <key>CFBundleVersion</key><string>${v}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
`;
}

/** True when the installed bundle was built from this checkout, this Node and this Swift source. */
export function isCurrent(bundle = appPath(), want = launchConfig()) {
  try {
    const have = JSON.parse(readFileSync(join(bundle, 'Contents', 'Resources', 'launch.json'), 'utf8'));
    return existsSync(join(bundle, 'Contents', 'MacOS', APP_NAME)) && Object.keys(want).every((k) => have[k] === want[k]);
  } catch { return false; }
}

/**
 * Build ~/Applications/Kulis.app. Returns { bundle, built }.
 * Throws an Error with code 'KULIS_NO_SWIFT' when swiftc is missing, so callers can fall back.
 */
export async function installApp({ force = false, log = () => {} } = {}) {
  if (process.platform !== 'darwin') throw Object.assign(new Error('the Kulis app bundle is macOS only'), { code: 'KULIS_NOT_MAC' });
  const bundle = appPath();
  const cfg = launchConfig();
  if (!force && isCurrent(bundle, cfg)) return { bundle, built: false };
  const macos = join(bundle, 'Contents', 'MacOS');
  const res = join(bundle, 'Contents', 'Resources');
  mkdirSync(macos, { recursive: true }); mkdirSync(res, { recursive: true });
  const bin = join(macos, APP_NAME);
  log('Building the Kulis window (one-time, about 20 seconds)...');
  try {
    await execFile('swiftc', ['-O', SWIFT_SRC, '-o', bin]);
  } catch (e) {
    if (e.code === 'ENOENT') throw Object.assign(new Error('swiftc not found: install the Xcode command line tools (xcode-select --install)'), { code: 'KULIS_NO_SWIFT' });
    throw new Error(`could not build the Kulis window: ${String(e.stderr || e.message).slice(0, 600)}`);
  }
  // The icon is drawn by the binary itself, so the repo ships no binary assets.
  const iconset = join(res, 'AppIcon.iconset');
  try {
    await execFile(bin, ['--make-icon', iconset]);
    await execFile('iconutil', ['-c', 'icns', iconset, '-o', join(res, 'AppIcon.icns')]);
  } catch { /* an app without a custom icon still works */ }
  rmSync(iconset, { recursive: true, force: true });
  writeFileSync(join(bundle, 'Contents', 'Info.plist'), infoPlist(cfg.version));
  writeFileSync(join(res, 'launch.json'), JSON.stringify(cfg, null, 2) + '\n'); // written last: it is the "install complete" stamp
  return { bundle, built: true };
}

/** Remove the bundle. Returns true when something was removed. */
export function uninstallApp() {
  const bundle = appPath();
  if (!existsSync(bundle)) return false;
  rmSync(bundle, { recursive: true, force: true });
  return true;
}

/** Open the installed app, forwarding server flags (only honoured when the app is not already running). */
export async function openApp(flags = []) {
  const { bundle } = await installApp({ log: (m) => console.log(m) });
  await execFile('open', flags.length ? [bundle, '--args', ...flags] : [bundle]);
  return bundle;
}

const CHROMIUM = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/snap/bin/chromium'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
};

/** A Chromium-family browser that can open a chromeless --app window, or null. */
export function findChromium(platform = process.platform, exists = existsSync) {
  return (CHROMIUM[platform] ?? []).find((p) => exists(p)) ?? null;
}

/**
 * Fallback window for platforms without the bundle: a browser window with no tabs or address bar.
 * Resolves true when a window was opened. The caller keeps the server running.
 */
export async function openBrowserWindow(url, { chromium = findChromium(), settleMs = 1500 } = {}) {
  if (!chromium) return false;
  // True only once the browser process has started: a path that exists but cannot run (EACCES, a dangling
  // wrapper, removed since the check) must fall back to the "open it in a browser" line.
  // A browser that starts and exits at once with an error (root without --no-sandbox, a broken snap wrapper) is
  // not a window either. A clean quick exit is a hand-off to a running browser. spawn with ignored stdio: a long-lived
  // browser's stderr chatter must not fill an execFile buffer and get it killed.
  return new Promise((resolve) => {
    let child;
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish(true), settleMs);
    timer.unref?.();
    try {
      // Not detached: Ctrl+C in the terminal closes the window along with the server.
      child = spawnCb(chromium, [`--app=${url}`, '--new-window'], { stdio: 'ignore' });
    } catch {
      finish(false);
      return;
    }
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
    child.unref?.();
  });
}

/** Where the standalone window keeps its own browser profile (separate from the user's browser). */
export function windowProfileDir(platform = process.platform, env = process.env, home = homedir()) {
  // path.win32 / path.posix by the target platform, not the host, so the result is the same in tests on any OS.
  const p = platform === 'win32' ? win32 : posix;
  if (platform === 'win32') return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Kulis', 'window');
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'Kulis', 'window');
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'kulis', 'window');
}

/** Browser flags for the standalone window: app mode in a profile of its own, no first-run pages. */
export function appWindowArgs(url, profileDir) {
  return [`--app=${url}`, `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--new-window'];
}

/**
 * Standalone window for the downloadable Windows and Linux builds (`kulis window`): a Chromium-family app window in
 * a profile of its own, so the browser process lives exactly as long as the Kulis window and the caller can stop
 * the server when it closes. Resolves { opened, code } once that browser process exits; opened is false when no
 * browser could be started. A second launch hands off to the open window and exits at once, which is harmless
 * because the caller that started the server is the one waiting on the first window.
 */
export function runAppWindow(url, { chromium = findChromium(), profileDir = windowProfileDir() } = {}) {
  if (!chromium) return Promise.resolve({ opened: false, code: null });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnCb(chromium, appWindowArgs(url, profileDir), { stdio: 'ignore' });
    } catch {
      resolve({ opened: false, code: null });
      return;
    }
    child.once('error', () => resolve({ opened: false, code: null }));
    child.once('exit', (code) => resolve({ opened: true, code }));
  });
}
