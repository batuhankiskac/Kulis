// A22/A24/A27 wiring tests for src/app.js, black-box over HTTP. Spec-only: injected fetchImpl, execFileImpl and
// credentialReaders, a sentinel token, a fake home under os.tmpdir(). Never touches the network or real credentials.
// Side effects: binds 127.0.0.1 ephemeral ports; mocks setInterval (node:test mock timers) in the live-poll tests.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/app.js';
import claudeAdapter from '../src/adapters/claude.js';

const SENTINEL = 'SENT1NEL-app-tok-77';
const T0 = Date.now();
const CLAUDE_USAGE = (pct = 62) => ({
  five_hour: { utilization: pct, resets_at: new Date(T0 + 2 * 3_600_000).toISOString() },
  seven_day: { utilization: 20, resets_at: new Date(T0 + 3 * 86_400_000).toISOString() },
});
const CODEX_USAGE = {
  plan_type: 'plus',
  rate_limit: {
    primary_window: { used_percent: 33, limit_window_seconds: 18_000, reset_at: Math.floor((T0 + 3_600_000) / 1000) },
    secondary_window: { used_percent: 8, limit_window_seconds: 604_800, reset_at: Math.floor((T0 + 86_400_000) / 1000) },
  },
};

const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});
const json = async (port, p) => JSON.parse((await get(port, p)).body);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await pred())) { if (Date.now() > end) throw new Error('until: timeout'); await sleep(25); }
}

function rig() {
  const calls = { fetch: [], exec: 0, claude: 0, codex: 0 };
  const fetchImpl = async (url, init = {}) => {
    calls.fetch.push({ url: String(url), init });
    const u = String(url);
    if (u.includes('api.anthropic.com')) return new Response(JSON.stringify(CLAUDE_USAGE()), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('chatgpt.com')) return new Response(JSON.stringify(CODEX_USAGE), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('openrouter.ai')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response(JSON.stringify({ status: { indicator: 'none', description: 'ok' }, incidents: [] }), { status: 200 });
  };
  const execFileImpl = (...a) => { calls.exec++; const cb = a.find((x) => typeof x === 'function'); if (cb) cb(new Error('no keychain in tests')); };
  const credentialReaders = {
    claude: async () => { calls.claude++; return { token: SENTINEL, expiresAt: Date.now() + 3_600_000 }; },
    codex: async () => { calls.codex++; return { token: SENTINEL, accountId: 'acct-test', expiresAt: Date.now() + 3_600_000 }; },
  };
  return { calls, opts: { fetchImpl, execFileImpl, credentialReaders } };
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const s = statSync(p);
    if (s.isDirectory()) walkFiles(p, out); else out.push(p);
  }
  return out;
}
const withEnv = async (env, fn) => {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
const tmpHome = () => mkdtempSync(join(tmpdir(), 'kulis-appnet-'));
const claudeLine = (sid, id, cwd, content, ts = new Date()) => JSON.stringify({
  type: 'assistant', sessionId: sid, cwd, gitBranch: 'feat/net', timestamp: ts.toISOString(), requestId: 'req-' + id,
  message: { id: 'msg-' + id, role: 'assistant', model: 'claude-sonnet-4-5', content, usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
}) + '\n';

test('A27 live poll runs on a 60 s interval, sends the sentinel only in a header, and never leaks it anywhere', { timeout: 60_000 }, async () => {
  const home = tmpHome();
  const r = rig();
  mock.timers.enable({ apis: ['setInterval'] });
  let app;
  try {
    app = await withEnv({ KULIS_NET: '', KULIS_LIVE_LIMITS: '' }, () => startApp({ home, port: 0, notify: false, ...r.opts }));
    for (let i = 0; i < 6 && !r.calls.fetch.some((f) => f.url.includes('api.anthropic.com')); i++) {
      mock.timers.tick(60_000);
      await sleep(60);
    }
    await until(() => r.calls.fetch.some((f) => f.url.includes('api.anthropic.com')), 5000);
    const anth = r.calls.fetch.find((f) => f.url.includes('api.anthropic.com'));
    assert.ok(anth.url.startsWith('https://'));
    assert.equal(anth.init.redirect, 'error');
    assert.ok(JSON.stringify(anth.init.headers).includes(SENTINEL), 'token is placed in the request header');
    assert.ok(!anth.url.includes(SENTINEL), 'token never in the URL');
    assert.ok(r.calls.claude >= 1);
    for (const f of r.calls.fetch) assert.ok(new URL(f.url).protocol === 'https:');

    await until(async () => (await json(app.port, '/api/health')).live?.claude?.state === 'ok', 5000);
    const health = await json(app.port, '/api/health');
    assert.equal(health.live.claude.state, 'ok');
    assert.equal(typeof health.live.claude.lastOkAt, 'number');
    assert.equal(health.live.claude.failures, 0);
    assert.deepEqual(Object.keys(health.network).sort(), ['live', 'prices', 'status']);
    assert.equal(health.network.live, true);

    const lim = await json(app.port, '/api/limits');
    const claude = lim.providers.find((p) => p.id === 'claude');
    const live = claude.windows.find((w) => w.source === 'live');
    assert.ok(live, 'a live window appears after the poll');
    assert.ok(typeof live.ageMs === 'number' && live.ageMs < 15 * 60_000);
    assert.ok(live.planning && 'remainingPct' in live.planning);

    // a second interval tick inside 5 min must not refetch (>= 5 min between polls per provider)
    const before = r.calls.fetch.filter((f) => f.url.includes('api.anthropic.com')).length;
    mock.timers.tick(60_000);
    await sleep(100);
    assert.equal(r.calls.fetch.filter((f) => f.url.includes('api.anthropic.com')).length, before);

    // sentinel sweep: every payload, then files written under home
    for (const p of ['/api/snapshot', '/api/stats', '/api/health', '/api/limits', '/api/summary', '/api/pricing', '/api/projects?range=all', '/api/provider-status', '/api/search?q=sentinel', `/api/replay?from=${T0 - 3_600_000}&to=${T0}&step=60000`]) {
      const res = await get(app.port, p);
      assert.ok(!res.body.includes(SENTINEL), `${p} leaks the token`);
    }
    await app.close();
    app = null;
    for (const f of walkFiles(home)) assert.ok(!readFileSync(f, 'utf8').includes(SENTINEL), `${f} leaks the token`);

    // close() cleared the interval: further ticks fetch nothing
    const n = r.calls.fetch.length;
    mock.timers.tick(3_600_000);
    await sleep(100);
    assert.equal(r.calls.fetch.length, n, 'no polls after close()');
  } finally {
    mock.timers.reset();
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('A27 KULIS_NET=0 constructs nothing for network or credentials', { timeout: 30_000 }, async () => {
  const home = tmpHome();
  const r = rig();
  mock.timers.enable({ apis: ['setInterval'] });
  let app;
  try {
    app = await withEnv({ KULIS_NET: '0' }, () => startApp({ home, port: 0, notify: false, ...r.opts }));
    for (let i = 0; i < 5; i++) { mock.timers.tick(60_000); await sleep(30); }
    assert.equal(r.calls.fetch.length, 0);
    assert.equal(r.calls.exec, 0);
    assert.equal(r.calls.claude + r.calls.codex, 0);
    const h = await json(app.port, '/api/health');
    assert.deepEqual(h.network, { live: false, prices: false, status: false });
  } finally {
    mock.timers.reset();
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('A27 KULIS_LIVE_LIMITS=0 turns only live off: no credential reads, no usage fetch', { timeout: 30_000 }, async () => {
  const home = tmpHome();
  const r = rig();
  mock.timers.enable({ apis: ['setInterval'] });
  let app;
  try {
    app = await withEnv({ KULIS_NET: '', KULIS_LIVE_LIMITS: '0' }, () => startApp({ home, port: 0, notify: false, ...r.opts }));
    for (let i = 0; i < 5; i++) { mock.timers.tick(60_000); await sleep(30); }
    assert.equal(r.calls.claude + r.calls.codex, 0, 'token readers never called');
    assert.ok(!r.calls.fetch.some((f) => /oauth\/usage|wham\/usage/.test(f.url)));
    const h = await json(app.port, '/api/health');
    assert.equal(h.network.live, false);
    assert.equal(h.network.prices, true);
    assert.equal(h.network.status, true);
  } finally {
    mock.timers.reset();
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('A24/A27 demo makes zero fetch, exec and credential-reader calls, exposes network all-off, and writes no home', { timeout: 30_000 }, async () => {
  const missing = join(tmpdir(), `kulis-appnet-demo-${process.pid}`);
  const r = rig();
  mock.timers.enable({ apis: ['setInterval'] });
  let app;
  try {
    app = await startApp({ home: missing, port: 0, demo: true, notify: false, ...r.opts });
    for (let i = 0; i < 5; i++) { mock.timers.tick(60_000); await sleep(30); }
    for (const p of ['/api/limits', '/api/provider-status', '/api/projects?range=all', '/api/health']) assert.equal((await get(app.port, p)).status, 200, p);
    assert.equal(r.calls.fetch.length, 0);
    assert.equal(r.calls.exec, 0);
    assert.equal(r.calls.claude + r.calls.codex, 0);
    assert.deepEqual((await json(app.port, '/api/health')).network, { live: false, prices: false, status: false });
    assert.ok(!existsSync(missing));
  } finally {
    mock.timers.reset();
    if (app) await app.close();
  }
});

test('A27 ingest feeds projects, insights (conflicts) and search; payloads are redacted and show no absolute root', { timeout: 60_000 }, async () => {
  const home = tmpHome();
  const r = rig();
  const cwd = '/work/net-proj';
  const dir = join(home, '.claude', 'projects', '-work-net-proj');
  mkdirSync(dir, { recursive: true });
  const secret = 'sk-ant-api03-' + 'abcdefghijklmnopqrstuvwxyz0123456789ABCD';
  const shared = `${cwd}/src/shared.js`;
  const edit = (id) => [{ type: 'tool_use', id: 'tu-' + id, name: 'Edit', input: { file_path: shared, old_string: 'a', new_string: 'b' + id } }];
  writeFileSync(join(dir, 'sess-one.jsonl'),
    claudeLine('sess-one', '1', cwd, [{ type: 'text', text: `quokkaword hello ${secret}` }]) + claudeLine('sess-one', '2', cwd, edit('1')));
  writeFileSync(join(dir, 'sess-two.jsonl'), claudeLine('sess-two', '3', cwd, edit('2')));
  let app;
  try {
    app = await withEnv({ KULIS_NET: '0' }, () => startApp({ home, port: 0, notify: false, ...r.opts }));
    await until(async () => ((await json(app.port, '/api/snapshot')).conflicts ?? []).length >= 1, 30_000);
    const snap = await json(app.port, '/api/snapshot');
    const c = snap.conflicts[0];
    assert.ok(c.a && c.b && c.a !== c.b);
    assert.match(c.path, /shared\.js$/);
    assert.ok(snap.sessions.some((s) => (s.conflicts ?? []).length >= 1), 'sessionView carries conflicts');

    const projects = await json(app.port, '/api/projects?range=all');
    assert.equal(projects.range, 'all');
    const proj = projects.projects.find((p) => p.name === 'net-proj');
    assert.ok(proj, 'project resolved from cwd');
    assert.ok(proj.tokens > 0);
    assert.ok(proj.branches.some((b) => JSON.stringify(b).includes('feat/net')), 'branch attributed');

    const sr = await json(app.port, '/api/search?q=quokkaword');
    assert.ok(sr.results.length >= 1);
    assert.equal(typeof sr.truncated, 'boolean');
    for (const p of ['/api/search?q=quokkaword', '/api/snapshot', '/api/projects?range=all', '/api/stats']) {
      const body = (await get(app.port, p)).body;
      assert.ok(!body.includes('abcdefghijklmnopqrstuvwxyz0123456789'), `${p} leaks a secret-like string`);
      assert.ok(!body.includes(home), `${p} leaks the real home`);
      assert.ok(!body.includes('"/work/net-proj"'), `${p} leaks an absolute project root`);
    }
    assert.equal((await get(app.port, '/api/search?q=a')).status === 400 || (await json(app.port, '/api/search?q=a')).results?.length === 0, true);
    assert.equal(r.calls.fetch.length, 0);
  } finally {
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('A22 replay endpoint clamps the span to 24 h and returns frames of the documented shape', { timeout: 30_000 }, async () => {
  const missing = join(tmpdir(), `kulis-appnet-replay-${process.pid}`);
  const app = await startApp({ home: missing, port: 0, demo: true, notify: false });
  try {
    const res = await get(app.port, `/api/replay?from=0&to=${Date.now()}&step=1`);
    assert.equal(res.status, 200);
    const b = JSON.parse(res.body);
    assert.ok(b.to - b.from <= 24 * 3_600_000);
    assert.ok(b.step >= 5000);
    assert.ok(Array.isArray(b.frames));
    for (const f of b.frames.slice(0, 20)) {
      assert.equal(typeof f.t, 'number');
      assert.ok(Array.isArray(f.agents) && Array.isArray(f.edges));
    }
    assert.ok(b.frames.length <= 20_000);
  } finally {
    await app.close();
  }
});

test('search indexes text beyond the redactor default 160-char clip (word at ~char 200 is found through the app wiring)', { timeout: 60_000 }, async () => {
  const home = tmpHome();
  const r = rig();
  const cwd = '/work/long-proj';
  const dir = join(home, '.claude', 'projects', '-work-long-proj');
  mkdirSync(dir, { recursive: true });
  const text = `${'lorem ipsum '.repeat(17)}zanzibarlate tail`;
  assert.ok(text.indexOf('zanzibarlate') > 190 && text.indexOf('zanzibarlate') < 300);
  writeFileSync(join(dir, 'sess-long.jsonl'), claudeLine('sess-long', '1', cwd, [{ type: 'text', text }]));
  let app;
  try {
    // Built-in adapters clip message text to 160 chars themselves; this wrapper hands the app longer text so the
    // app-level redact wiring (not the adapter, not an identity redact) is what decides whether it is indexed.
    const wrapped = { ...claudeAdapter, parse: (...a) => { const o = claudeAdapter.parse(...a); const evs = Array.isArray(o) ? o : o.events; for (const e of evs) if (e.type === 'message') e.text = text; return o; } };
    app = await withEnv({ KULIS_NET: '0' }, () => startApp({ home, port: 0, notify: false, adapters: [wrapped], ...r.opts }));
    await until(async () => (await json(app.port, '/api/search?q=zanzibarlate')).results?.length >= 1, 30_000);
  } finally {
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});
