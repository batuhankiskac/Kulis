#!/usr/bin/env node
/**
 * bin/kulis.js - CLI entry. Parses the command and flags, then opens the window or runs the server.
 *
 * Commands: (none)/app = open the Kulis window; serve = run only the local server; status = ask a running
 * server what it reports; install-app / uninstall-app = manage ~/Applications/Kulis.app (macOS).
 *
 * Invariants: read-only dashboard; binds 127.0.0.1 only; no network. Exits non-zero on bad flags.
 * Flags: --port N, --idle-ms N, --finish-ms N, --no-notify, --demo, --show-paths, --vault <path>, --json, --help.
 */
import http from 'node:http';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HELP = `Kulis - read-only backstage dashboard for AI coding agents

Usage: kulis [command] [options]

Commands:
  (none), app       open Kulis in its own window (macOS app; a chromeless browser window elsewhere)
  serve             run only the local server and print its address
  window            standalone window for the Windows and Linux downloads: start the server, open an app window
                    in its own browser profile, stop when that window closes
  status            ask the running Kulis server what it reports (never starts one)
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
  --json            with status: print one JSON object
  -h, --help        show this help
`;

const COMMANDS = ['app', 'serve', 'window', 'status', 'install-app', 'uninstall-app'];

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
    if (inline !== undefined && ['--no-notify', '--demo', '--show-paths', '--json', '-h', '--help'].includes(flag)) {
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
      case '--json': o.json = true; break;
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

const KIND_TEXT = { input: 'waiting for input', permission: 'waiting for permission', stalled: 'stalled' };

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Port for `status`: explicit --port, else the installed app's launch.json, else the default. */
function resolveStatusPort(port) {
  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error('kulis: --port needs a whole number from 1 to 65535 for status');
      process.exit(2);
    }
    return port;
  }
  try {
    const cfg = JSON.parse(readFileSync(join(os.homedir(), 'Applications', 'Kulis.app', 'Contents', 'Resources', 'launch.json'), 'utf8'));
    if (isObject(cfg) && Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port <= 65535) return cfg.port;
  } catch {}
  return 4317;
}

/** One bounded loopback GET. Resolves to { status, body }; never rejects. */
function getJson(port, path, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` }, agent: false, timeout: timeoutMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 8 * 1024 * 1024) { res.destroy(); finish({ status: null, body: null }); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          let body = null;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
          finish({ status: res.statusCode, body });
        });
        res.on('error', () => finish({ status: null, body: null }));
      });
    } catch {
      finish({ status: null, body: null });
      return;
    }
    req.on('timeout', () => { req.destroy(); finish({ status: null, body: null }); });
    req.on('error', () => finish({ status: null, body: null }));
  });
}

async function probeStatus(port) {
  const summary = await getJson(port, '/api/summary');
  if (summary.status === 200 && isObject(summary.body)) return summary.body;
  if (summary.status === 404) {
    const snap = await getJson(port, '/api/snapshot');
    if (snap.status === 200 && isObject(snap.body)) {
      const t = isObject(snap.body.totals) ? snap.body.totals : {};
      return {
        running: typeof t.running === 'number' ? t.running : 0,
        waiting: typeof t.waiting === 'number' ? t.waiting : 0,
        attention: [],
        today: null,
        limits: [],
      };
    }
  }
  return null;
}

function fmtToday(today) {
  if (today === null || today === undefined) return '—';
  if (typeof today === 'number' && Number.isFinite(today)) return `$${today.toFixed(2)}`;
  if (isObject(today)) {
    const usd = today.apiEquivalentUsd;
    return typeof usd === 'number' && Number.isFinite(usd) ? `$${usd.toFixed(2)}` : 'unpriced';
  }
  return '—';
}

function printStatus(port, summary) {
  console.log(`Kulis is running at http://127.0.0.1:${port}`);
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  console.log(`Running: ${n(summary.running)} · Waiting on you: ${n(summary.waiting)} · Today: ${fmtToday(summary.today)}`);
  const attention = Array.isArray(summary.attention) ? summary.attention : [];
  for (const a of attention.slice(0, 12)) {
    if (!isObject(a)) continue;
    const text = KIND_TEXT[a.kind] ?? String(a.kind ?? '');
    console.log(`  - ${a.label ?? a.id ?? 'session'} — ${text}`);
  }
  const limits = Array.isArray(summary.limits) ? summary.limits : [];
  for (const l of limits) {
    if (!isObject(l)) continue;
    const pct = typeof l.usedPct === 'number' && Number.isFinite(l.usedPct) ? l.usedPct : 0;
    console.log(`  - ${l.label ?? l.id ?? 'limit'}: ${pct}%${l.estimated ? ' (est.)' : ''}`);
  }
}

/** True when something already listens on 127.0.0.1:<port>. */
async function portTaken(port) {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(false)));
  });
}

async function serve({ announce = true } = {}) {
  // Loaded lazily so read-only commands (status, --help) never pull in the server modules.
  const { startApp } = await import('../src/app.js');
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

if (command === 'status') {
  const port = resolveStatusPort(opts.port);
  const url = `http://127.0.0.1:${port}`;
  const summary = await probeStatus(port);
  if (summary) {
    if (opts.json) console.log(JSON.stringify({ running: true, port, url, summary }));
    else printStatus(port, summary);
    process.exitCode = 0;
  } else {
    if (opts.json) console.log(JSON.stringify({ running: false, port, url, error: 'not_answering' }));
    else console.error(`Kulis is not answering at ${url}`);
    process.exitCode = 1;
  }
} else if (command === 'serve') {
  await serve();
} else if (command === 'window') {
  // Used by the packaged launchers (Kulis.exe, the AppImage). A Kulis that already answers on the usual port is
  // reused (a second launch just raises a window); otherwise this process owns the server and stops it with the window.
  const desktop = await import('../src/desktop.js');
  const own = opts.demo || opts.port !== undefined || opts.vaultPath !== undefined;
  const running = own ? null : await probeStatus(4317);
  let app = null;
  let url = 'http://127.0.0.1:4317';
  if (!running) {
    // The usual port held by something that is not Kulis: let the OS pick one rather than fail.
    if (opts.port === undefined && await portTaken(4317)) opts.port = 0;
    app = await serve({ announce: true });
    url = `http://127.0.0.1:${serve.port}`;
  }
  const r = await desktop.runAppWindow(url);
  if (!r.opened) {
    if (app) {
      console.error(`kulis: no Microsoft Edge, Google Chrome, Chromium or Brave found to open the window. Kulis is running at ${url} - open it in a browser. Ctrl+C to quit`);
    } else {
      console.error(`kulis: no Microsoft Edge, Google Chrome, Chromium or Brave found. Kulis is already running at ${url}`);
      process.exit(3);
    }
  } else if (app) {
    await app.close();
    process.exit(0);
  }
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
