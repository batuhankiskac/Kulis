#!/usr/bin/env node
/**
 * bin/kulis.js - CLI entry. Parses flags and calls startApp(); nothing else.
 *
 * Invariants: read-only dashboard; binds 127.0.0.1 only; no network. Exits non-zero on bad flags.
 * Flags: --port N, --idle-ms N, --finish-ms N, --no-notify, --demo, --show-paths, --help.
 */
import { startApp } from '../src/app.js';

const HELP = `Kulis - read-only backstage dashboard for AI coding agents

Usage: kulis [options]
  --port <n>        port to listen on (default 4317, 127.0.0.1 only)
  --idle-ms <n>     quiet time before a session counts as idle (default 90000)
  --finish-ms <n>   quiet time before a session counts as finished (default 300000)
  --no-notify       disable native macOS notifications
  --demo            serve synthetic data, touch no agent directories
  --show-paths      show full project paths instead of folder names
  -h, --help        show this help
`;

function parse(argv) {
  const o = {};
  const numArg = (name, v) => {
    const n = Number(v);
    if (v === undefined || !Number.isFinite(n) || n < 0) { console.error(`kulis: ${name} needs a non-negative number`); process.exit(2); }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const val = () => (inline !== undefined ? inline : argv[++i]);
    switch (flag) {
      case '--port': o.port = numArg(flag, val()); break;
      case '--idle-ms': o.idleMs = numArg(flag, val()); break;
      case '--finish-ms': o.finishMs = numArg(flag, val()); break;
      case '--no-notify': o.notify = false; break;
      case '--demo': o.demo = true; break;
      case '--show-paths': o.showPaths = true; break;
      case '-h': case '--help': console.log(HELP); process.exit(0); break;
      default: console.error(`kulis: unknown option ${argv[i]}\n\n${HELP}`); process.exit(2);
    }
  }
  return o;
}

const opts = parse(process.argv.slice(2));
const app = await startApp({
  ...opts,
  onListening: (port) => {
    console.log(`Kulis ${opts.demo ? '(demo) ' : ''}listening on http://127.0.0.1:${port}  - Ctrl+C to quit`);
  },
}).catch((e) => {
  console.error(e.code === 'EADDRINUSE' ? `kulis: port ${opts.port ?? 4317} is already in use (try --port)` : `kulis: ${e.message}`);
  process.exit(1);
});

const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
