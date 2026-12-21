#!/usr/bin/env node
// go/parity/memprobe.mjs - starts one Kulis server (Node or Go) against a home directory and reports its RSS: peak
// during the initial scan, at ready, and steady (after --settle seconds). Linux (/proc) and macOS (ps) supported.
//
// Usage: node go/parity/memprobe.mjs <home> <port> -- <command...>
//   e.g. node go/parity/memprobe.mjs /tmp/h 4401 -- node bin/kulis.js serve --port 4401 --no-notify
//        node go/parity/memprobe.mjs /tmp/h 4402 -- go/kulis serve --port 4402 --no-notify
// Options (before --): --settle <s> (default 30)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
if (dd < 2) { console.error('usage: memprobe.mjs <home> <port> [--settle s] -- <cmd...>'); process.exit(2); }
const [home, portArg, ...rest] = argv.slice(0, dd);
const settle = rest.includes('--settle') ? Number(rest[rest.indexOf('--settle') + 1]) : 30;
const cmd = argv.slice(dd + 1);
const port = Number(portArg);

const env = { ...process.env, HOME: home, USERPROFILE: home, KULIS_NET: '0' };
const t0 = Date.now();
const child = spawn(cmd[0], cmd.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });

function rssKb(pid) {
  try {
    if (process.platform === 'linux') {
      const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+)/.exec(s);
      const h = /VmHWM:\s+(\d+)/.exec(s);
      return { rss: m ? Number(m[1]) : 0, hwm: h ? Number(h[1]) : 0 };
    }
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
    const r = Number(out.trim()) || 0;
    return { rss: r, hwm: 0 };
  } catch { return { rss: 0, hwm: 0 }; }
}

let peak = 0;
const samples = [];
const sampler = setInterval(() => {
  const { rss, hwm } = rssKb(child.pid);
  peak = Math.max(peak, rss, hwm);
  samples.push(rss);
}, 100);

async function get(p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  return r.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let readyAt = null;
let readyRss = 0;
let health = null;
try {
  for (let i = 0; i < 6000; i++) {
    try { health = await get('/api/health'); if (health.ready) break; } catch { /* not up yet */ }
    await sleep(100);
  }
  if (!health?.ready) throw new Error('server never became ready');
  readyAt = Date.now();
  readyRss = rssKb(child.pid).rss;
  // One snapshot + stats like the page does on load.
  await get('/api/snapshot');
  await get('/api/stats');
  await sleep(settle * 1000);
  const steady = rssKb(child.pid).rss;
  const sessions = (await get('/api/snapshot')).sessions.length;
  const res = {
    cmd: cmd.slice(0, 2).join(' '),
    scanSeconds: Math.round((readyAt - t0) / 100) / 10,
    sessions,
    peakMB: Math.round(peak / 1024),
    readyMB: Math.round(readyRss / 1024),
    steadyMB: Math.round(steady / 1024),
  };
  console.log(JSON.stringify(res));
} catch (e) {
  console.error(log);
  console.error(`memprobe failed: ${e.message}`);
  process.exitCode = 1;
} finally {
  clearInterval(sampler);
  child.kill('SIGKILL');
}
