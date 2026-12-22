#!/usr/bin/env node
// go/parity/compare.mjs - API parity harness: runs the Node server (reference) and the Go server against copies of the
// same synthetic home, fetches the main endpoints from both and deep-diffs the JSON after removing volatile fields.
//
// Usage: node go/parity/compare.mjs <go binary> [--home <dir>] [--keep] [--json]
//   Without --home a home is built from test/fixtures/make.js (claude + codex + omp fixtures) plus go/parity/genhome.mjs
//   (a few dozen generated sessions with a fixed clock). --core: only the core endpoints decide the exit code. Each server gets its own copy of the home, because both may
//   write ~/.config/kulis/history.json.
// Exit code: 0 when every compared endpoint matched, 1 otherwise.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..', '..');
const argv = process.argv.slice(2);
const goBin = argv[0];
if (!goBin || goBin.startsWith('--')) { console.error('usage: compare.mjs <go binary> [--home dir] [--keep] [--json]'); process.exit(2); }
const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : null);
const asJson = argv.includes('--json');
const keep = argv.includes('--keep');
// --core: only the endpoints listed in CORE decide the exit code (the others are still reported).
const coreOnly = argv.includes('--core');
const CORE = [/^\/api\/(snapshot|health|stats|pricing|context|models|activity)\b/];

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-parity-'));
let base = opt('--home');
if (!base) {
  base = path.join(work, 'base');
  const { makeFakeHome } = await import(path.join(repo, 'test', 'fixtures', 'make.js'));
  const fake = await makeFakeHome({ claude: { subagents: true }, codex: true, omp: true });
  fs.cpSync(fake.home, base, { recursive: true });
  await fake.cleanup();
  // Generated sessions with a clock two days back: every one of them is finished on both servers.
  execFileSync(process.execPath, [path.join(here, 'genhome.mjs'), base, '--sessions', '40', '--mb', '6', '--seed', '7', '--now', String(Date.now() - 2 * 86_400_000)], { stdio: 'ignore' });
}
const homeNode = path.join(work, 'node');
const homeGo = path.join(work, 'go');
fs.cpSync(base, homeNode, { recursive: true, preserveTimestamps: true });
fs.cpSync(base, homeGo, { recursive: true, preserveTimestamps: true });

function start(cmd, args, home, port) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, KULIS_NET: '0', TZ: process.env.TZ ?? 'UTC' };
  const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  return { child, port, log: () => log };
}
async function get(port, p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
async function waitReady(srv) {
  for (let i = 0; i < 600; i++) {
    try { const h = await get(srv.port, '/api/health'); if (h.body?.ready) return; } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server on ${srv.port} never became ready:\n${srv.log()}`);
}

// Volatile fields: clocks, durations and process facts that legitimately differ between two runs.
const VOLATILE = new Set(['generatedAt', 'serverTime', 'uptimeMs', 'lastScanAt', 'fetchedAt', 'scanMs', 'at', 'version']);
// records.mostSubagents: several sessions can tie on the subagent count; the winner depends on the order files are read,
// which differs between two runs of the Node server itself. Only the count is compared.
const VOLATILE_PATHS = [/records\.mostSubagents\.(id|project|title|harness)$/, /^health\.setup/, /^setup/, /\.history\.(savedAt|bytes|lastSaveAt)/, /^history\.(savedAt|bytes|lastSaveAt)/];
function normalize(v, p = '') {
  if (Array.isArray(v)) return v.map((x, i) => normalize(x, `${p}[${i}]`));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) {
      const q = p ? `${p}.${k}` : k;
      if (VOLATILE.has(k) || VOLATILE_PATHS.some((re) => re.test(q))) continue;
      o[k] = normalize(v[k], q);
    }
    return o;
  }
  return v;
}
/** Sessions are compared by id, not by list order (Map insertion order depends on the order files were read). */
function byId(list) {
  if (!Array.isArray(list) || !list.every((x) => x && typeof x === 'object' && typeof x.id === 'string')) return list;
  return [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
const ID_LISTS = new Set(['sessions', 'adapters', 'attention', 'active']);
// --adapters a,b: compare only these adapter ids in health payloads (ports in progress).
const onlyAdapters = opt('--adapters')?.split(',') ?? null;
function canon(v, key = '') {
  if (key === 'adapters' && onlyAdapters && Array.isArray(v)) v = v.filter((x) => onlyAdapters.includes(x?.id));
  if (Array.isArray(v)) return (ID_LISTS.has(key) ? byId(v) : v).map((x) => canon(x));
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = canon(v[k], k); return o; }
  return v;
}
// Durations measured against "now" (waiting room, a test suite that is still red) differ by the moment each server was asked.
const CLOCK_RELATIVE = /((waited|longest|age|elapsed|idle)Ms|\.redMs)\b/
function close(a, b, p = '') {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && CLOCK_RELATIVE.test(p)) return Math.abs(a - b) <= 5000;
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  return false;
}
function diff(a, b, p, out) {
  if (out.length >= 40) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${p}: length ${a.length} vs ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${p}[${i}]`, out);
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in a)) out.push(`${p}.${k}: missing in node`);
      else if (!(k in b)) out.push(`${p}.${k}: missing in go`);
      else diff(a[k], b[k], `${p}.${k}`, out);
    }
    return;
  }
  if (!close(a, b, p)) out.push(`${p}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`);
}

const node = start(process.execPath, [path.join(repo, 'bin', 'kulis.js'), 'serve', '--port', '4501', '--no-notify'], homeNode, 4501);
const gosrv = start(goBin, ['serve', '--port', '4502', '--no-notify'], homeGo, 4502);
const results = [];
let failed = false;
try {
  await Promise.all([waitReady(node), waitReady(gosrv)]);
  // One quiet second so both servers have run their first post-ready ticks.
  await new Promise((r) => setTimeout(r, 1500));
  const snap = await get(4501, '/api/snapshot');
  const ids = (snap.body?.sessions ?? []).map((s) => s.id).sort().slice(0, 25);
  const endpoints = [
    '/api/snapshot', '/api/health', '/api/stats', '/api/summary', '/api/limits', '/api/pricing', '/api/context',
    '/api/models?window=today', '/api/models?window=7d', '/api/models?window=30d', '/api/activity?days=28',
    '/api/projects?range=all', '/api/projects?range=7d', '/api/search?q=fix', '/api/search?q=widget&limit=5',
    '/api/budget', '/api/waiting', '/api/runs', '/api/tools', '/api/tests', '/api/waste', '/api/trends', '/api/today',
    '/api/commits', '/api/archive?days=30', '/api/provider-status', '/api/replay',
    ...ids.map((id) => `/api/session?id=${encodeURIComponent(id)}`),
  ];
  for (const ep of endpoints) {
    const [a, b] = await Promise.all([get(4501, ep), get(4502, ep)]);
    const r = { endpoint: ep, node: a.status, go: b.status, diffs: [] };
    if (a.status !== b.status) r.diffs.push(`status ${a.status} vs ${b.status}`);
    else if (a.status === 200) diff(normalize(canon(a.body)), normalize(canon(b.body)), '', r.diffs);
    r.ok = r.diffs.length === 0;
    r.core = CORE.some((re) => re.test(ep));
    if (!r.ok && (!coreOnly || r.core)) failed = true;
    results.push(r);
  }
} catch (e) {
  failed = true;
  results.push({ endpoint: '(harness)', ok: false, diffs: [String(e.message ?? e)] });
} finally {
  node.child.kill();
  gosrv.child.kill();
  if (!keep) fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) /* the servers may still be saving history */;
}

if (asJson) console.log(JSON.stringify(results, null, 2));
else {
  for (const r of results) {
    console.log(`${r.ok ? 'same' : 'DIFF'}  ${r.endpoint}${r.ok ? '' : `  (${r.diffs.length}${r.diffs.length >= 40 ? '+' : ''})`}`);
    if (!r.ok) for (const d of r.diffs.slice(0, 8)) console.log(`        ${d}`);
  }
  const same = results.filter((r) => r.ok).length;
  console.log(`\n${same}/${results.length} endpoints identical`);
}
process.exit(failed ? 1 : 0);
