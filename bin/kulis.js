#!/usr/bin/env node
/**
 * bin/kulis.js - CLI entry. Parses the command and flags, then opens the window or runs the server.
 *
 * Commands: (none)/app = open the Kulis window; serve = run only the local server; install-app /
 * uninstall-app = manage ~/Applications/Kulis.app (macOS).
 *
 * Invariants: read-only dashboard; binds 127.0.0.1 only; no network. Exits non-zero on bad flags.
 * Flags: --port N, --idle-ms N, --finish-ms N, --no-notify, --demo, --show-paths, --vault <path>, --help.
 */
import { startApp } from '../src/app.js';

const HELP = `Kulis - read-only backstage dashboard for AI coding agents

Usage: kulis [command] [options]

Commands:
  (none), app       open Kulis in its own window (macOS app; a chromeless browser window elsewhere)
  serve             run only the local server and print its address
  install-app       build or refresh ~/Applications/Kulis.app (macOS)
  uninstall-app     remove ~/Applications/Kulis.app

Options:
  --port <n>        port to listen on (default 4317, 127.0.0.1 only)
  --idle-ms <n>     quiet time before a session counts as idle (default 90000)
  --finish-ms <n>   quiet time before a session counts as finished (default 300000)
  --no-notify       disable native macOS notifications
  --demo            serve synthetic data, touch no agent directories
  --show-paths      show full project paths instead of folder names
  --vault <path>    show this notes folder (Markdown, read-only) in the Brain view
  -h, --help        show this help
`;

const COMMANDS = ['app', 'serve', 'install-app', 'uninstall-app'];

function parse(argv) {
  const o = {};
  // `flags` keeps the raw server flags so the app bundle can forward them to `kulis serve`.
  o.command = COMMANDS.includes(argv[0]) ? argv.shift() : 'app';
  o.flags = [...argv];
  const numArg = (name, v) => {
    // Plain decimal digits only: Number() would also take 0x10, 1e3, +5 or ' 8081' and bind a port nobody typed.
    const n = Number(v);
    if (v === undefined || !/^\d+(?:\.\d+)?$/.test(String(v)) || !Number.isFinite(n)) { console.error(`kulis: ${name} needs a non-negative number`); process.exit(2); }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const val = () => (inline !== undefined ? inline : argv[++i]);
    if (inline !== undefined && ['--no-notify', '--demo', '--show-paths', '-h', '--help'].includes(flag)) {
      console.error(`kulis: ${flag} takes no value`); process.exit(2);
    }
    switch (flag) {
      case '--port': {
        o.port = numArg(flag, val());
        if (!Number.isInteger(o.port) || o.port > 65535) { console.error('kulis: --port needs a whole number from 0 to 65535'); process.exit(2); }
        break;
      }
      case '--idle-ms': o.idleMs = numArg(flag, val()); break;
      case '--finish-ms': o.finishMs = numArg(flag, val()); break;
      case '--no-notify': o.notify = false; break;
      case '--demo': o.demo = true; break;
      case '--show-paths': o.showPaths = true; break;
      case '--vault': {
        const v = argv[i].startsWith('--vault=') ? argv[i].slice('--vault='.length) : val();
        if (!v || v.startsWith('--')) { console.error('kulis: --vault needs a folder path'); process.exit(2); }
        o.vaultPath = v;
        break;
      }
      case '-h': case '--help': console.log(HELP); process.exit(0); break;
      default: console.error(`kulis: unknown option ${argv[i]}\n\n${HELP}`); process.exit(2);
    }
  }
  return o;
}

const { command, flags, ...opts } = parse(process.argv.slice(2));

async function serve({ announce = true } = {}) {
  // Signals are handled from the start: startApp resolves only after the initial scan, and a quit during indexing
  // must still close the app (watchers, history save) instead of hitting Node's default handler. A second signal
  // while waiting quits at once.
  let app = null;
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(130);
    stopping = true;
    if (!app) { console.error('kulis: finishing the initial scan before quitting (press Ctrl+C again to quit now)'); return; }
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  app = await startApp({
    ...opts,
    onListening: (port) => {
      // native/KulisWindow.swift reads this line to find the port: keep the URL form stable.
      if (announce) console.log(`Kulis ${opts.demo ? '(demo) ' : ''}listening on http://127.0.0.1:${port}  - Ctrl+C to quit`);
      serve.port = port;
    },
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `kulis: port ${opts.port ?? 4317} is already in use (try --port)` : `kulis: ${e.message}`);
    process.exit(1);
  });
  if (stopping) { await app.close(); process.exit(0); }
  return app;
}

if (command === 'serve') {
  await serve();
} else if (command === 'install-app') {
  const { installApp } = await import('../src/desktop.js');
  try {
    const r = await installApp({ force: true, log: (m) => console.log(m) });
    console.log(`Installed ${r.bundle}`);
  } catch (e) { console.error(`kulis: ${e.message}`); process.exit(1); }
} else if (command === 'uninstall-app') {
  const { uninstallApp, appPath } = await import('../src/desktop.js');
  console.log(uninstallApp() ? `Removed ${appPath()}` : 'Kulis.app is not installed.');
} else {
  // Default: a window, not a terminal and a browser tab.
  const desktop = await import('../src/desktop.js');
  let opened = false;
  if (process.platform === 'darwin') {
    try { await desktop.openApp(flags); opened = true; console.log('Kulis is open. Quit the app to stop it.'); }
    catch (e) { console.error(`kulis: ${e.message}\nFalling back to a browser window.`); }
  }
  if (!opened) {
    await serve({ announce: false });
    const url = `http://127.0.0.1:${serve.port}`;
    const ok = await desktop.openBrowserWindow(url);
    console.log(ok ? `Kulis is open in its own window (${url}). Ctrl+C here stops it.` : `Kulis is running at ${url}  - open it in a browser. Ctrl+C to quit`);
  }
}
