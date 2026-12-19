// OpenCode Go live plan usage: parser, the omp agent.db key reader, the poller wiring, the limits provider and the
// app wiring. Never touches the network or the real ~/.omp: fake homes under os.tmpdir(), injected fetch/readers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, symlinkSync, readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLiveLimits, parseOpencodeGoUsage, OPENCODE_GO_USAGE_URL, MIN_INTERVAL_MS } from '../src/core/live-limits.js';
import { readOpencodeGoKey, OPENCODE_GO_SQL } from '../src/core/credentials.js';
import { createLimits, summarizeLimits } from '../src/core/limits.js';
import { fetchJson as netFetchJson } from '../src/core/net.js';
import * as safe from '../src/adapters/safe.js';
import { startApp } from '../src/app.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 19, 15, 0, 0);
const SENTINEL = 'SENT1NEL-go-key-4242';
const iso = (t) => new Date(t).toISOString();
const goBody = ({ rolling = 0, weekly = 3, monthly = 1, at = T0 } = {}) => ({
  usage: {
    rolling: { status: 'ok', percent: rolling, resetsAt: iso(at + 4 * HOUR) },
    weekly: { status: 'ok', percent: weekly, resetsAt: iso(at + 2 * DAY) },
    monthly: { status: 'ok', percent: monthly, resetsAt: iso(at + 20 * DAY) },
  },
});

// ---------------------------------------------------------------- parser

test('parseOpencodeGoUsage reads the three windows of a real-shaped body', () => {
  const r = parseOpencodeGoUsage(goBody({ rolling: 0, weekly: 3, monthly: 1 }));
  assert.deepEqual(Object.keys(r.windows), ['rolling', 'weekly', 'monthly']);
  assert.deepEqual(r.windows.rolling, { pct: 0, resetsAt: T0 + 4 * HOUR });
  assert.deepEqual(r.windows.weekly, { pct: 3, resetsAt: T0 + 2 * DAY });
  assert.deepEqual(r.windows.monthly, { pct: 1, resetsAt: T0 + 20 * DAY });
});

test('parseOpencodeGoUsage drops out-of-range or non-numeric percents and never clamps', () => {
  const b = goBody();
  b.usage.rolling.percent = 140;
  b.usage.weekly.percent = -1;
  b.usage.monthly.percent = '5';
  assert.equal(parseOpencodeGoUsage(b), null);
  const c = goBody();
  c.usage.rolling.percent = 101;
  assert.deepEqual(Object.keys(parseOpencodeGoUsage(c).windows), ['weekly', 'monthly']);
});

test('parseOpencodeGoUsage tolerates missing windows, a missing reset and junk', () => {
  assert.deepEqual(parseOpencodeGoUsage({ usage: { weekly: { percent: 7 } } }), { windows: { weekly: { pct: 7, resetsAt: null } } });
  assert.deepEqual(Object.keys(parseOpencodeGoUsage({ usage: { monthly: { percent: 2, resetsAt: 'x' } } }).windows), ['monthly']);
  for (const j of [null, 1, 'x', [], {}, { usage: null }, { usage: {} }, { usage: { rolling: null, other: { percent: 3 } } }]) assert.equal(parseOpencodeGoUsage(j), null);
});

// ---------------------------------------------------------------- credential reader

// realpath: on macOS tmpdir() sits behind the /var -> /private/var link, and the exact credential guard refuses any link.
const tmpHome = () => realpathSync(mkdtempSync(join(tmpdir(), 'kulis-go-')));
function makeDb(home, rows) {
  const dir = join(home, '.omp', 'agent');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'agent.db'));
  db.exec(`CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL,
    data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, identity_key TEXT DEFAULT NULL, created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0, salt TEXT DEFAULT NULL)`);
  const ins = db.prepare('INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, updated_at) VALUES (?,?,?,?,?)');
  for (const r of rows) ins.run(r.provider ?? 'opencode-go', r.type ?? 'api_key', r.data, r.disabled ?? null, r.updated ?? 0);
  db.close();
  return join(dir, 'agent.db');
}
const keyData = (key) => JSON.stringify({ key, source: 'test' });

test('readOpencodeGoKey: the newest enabled opencode-go api_key row wins; disabled and other rows are ignored', async () => {
  const home = tmpHome();
  try {
    makeDb(home, [
      { data: keyData('old-key-aaaaaaaa'), updated: 100 },
      { data: keyData('newest-but-disabled-x'), updated: 300, disabled: 'revoked' },
      { data: keyData('newer-key-bbbbbbbb'), updated: 200 },
      { provider: 'anthropic', data: keyData('other-provider-key'), updated: 999 },
      { type: 'oauth', data: keyData('oauth-row-key-zzzz'), updated: 998 },
    ]);
    assert.deepEqual(await readOpencodeGoKey({ home }), { token: 'newer-key-bbbbbbbb' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('readOpencodeGoKey: no db, no row, malformed JSON or an unusable key -> null, never a throw', async () => {
  const home = tmpHome();
  try {
    assert.equal(await readOpencodeGoKey({ home }), null);
    makeDb(home, [{ data: '{not json', updated: 5 }, { data: keyData('valid-but-older-key'), updated: 1 }]);
    assert.equal(await readOpencodeGoKey({ home }), null, 'the newest row is malformed: no fallback to an older one');
  } finally { rmSync(home, { recursive: true, force: true }); }
  for (const data of [JSON.stringify({ key: 'short' }), JSON.stringify({ key: 'has space inside key' }), JSON.stringify(['k']), JSON.stringify({ token: 'xxxxxxxxxxxx' }), 'null']) {
    const h = tmpHome();
    try {
      makeDb(h, [{ data, updated: 1 }]);
      assert.equal(await readOpencodeGoKey({ home: h }), null, data);
    } finally { rmSync(h, { recursive: true, force: true }); }
  }
  const h2 = tmpHome();
  try {
    makeDb(h2, []);
    assert.equal(await readOpencodeGoKey({ home: h2 }), null);
  } finally { rmSync(h2, { recursive: true, force: true }); }
});

test('readOpencodeGoKey: opens read-only, runs only the fixed SQL and closes the handle', async () => {
  const home = tmpHome();
  try {
    const file = makeDb(home, [{ data: keyData('the-real-key-123'), updated: 1 }]);
    const seen = { sql: [], closed: 0, opened: [] };
    const openDb = (p) => {
      seen.opened.push(p);
      const db = new DatabaseSync(p, { readOnly: true });
      return { prepare: (sql) => { seen.sql.push(sql); return db.prepare(sql); }, close: () => { seen.closed++; db.close(); } };
    };
    assert.deepEqual(await readOpencodeGoKey({ home, openDb }), { token: 'the-real-key-123' });
    assert.deepEqual(seen.opened, [file]);
    assert.deepEqual(seen.sql, [OPENCODE_GO_SQL]);
    assert.equal(seen.closed, 1);
    // A throwing handle is still closed and yields null.
    let closed = 0;
    const bad = () => ({ prepare: () => { throw new Error('boom ' + SENTINEL); }, close: () => { closed++; } });
    assert.equal(await readOpencodeGoKey({ home, openDb: bad }), null);
    assert.equal(closed, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('readOpencodeGoKey: the guard refuses a symlinked agent.db and any other path', async () => {
  const home = tmpHome();
  const elsewhere = tmpHome();
  try {
    const real = makeDb(elsewhere, [{ data: keyData('linked-key-123456'), updated: 1 }]);
    mkdirSync(join(home, '.omp', 'agent'), { recursive: true });
    symlinkSync(real, join(home, '.omp', 'agent', 'agent.db'));
    assert.equal(await readOpencodeGoKey({ home }), null, 'a symlinked agent.db is never opened');
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); }
  const env = { home: '/home/demo' };
  const denied = (e) => e instanceof Error && e.code === 'KULIS_DENIED';
  assert.doesNotThrow(() => safe.assertReadable('omp-auth-db', '/home/demo/.omp/agent/agent.db', env));
  for (const p of ['/home/demo/.omp/agent/agent.db-wal', '/home/demo/.omp/agent/agent.db.bak', '/home/demo/.omp/agent/sessions/x.jsonl',
    '/home/demo/.omp/agent.db', '/home/demo/.codex/auth.json', '/etc/passwd', '', null]) {
    assert.throws(() => safe.assertReadable('omp-auth-db', p, env), (e) => e instanceof Error, String(p));
  }
  assert.throws(() => safe.assertReadable('omp-auth-db', '/home/demo/.claude/.credentials.json', env), denied);
  // Adapters still cannot touch the credentials table.
  assert.throws(() => safe.guardTable('auth_credentials', 'omp'));
});

// ---------------------------------------------------------------- poller

function rig({ key = { token: SENTINEL }, respond } = {}) {
  const clock = { t: T0 };
  const fetches = [];
  const readings = [];
  let reads = 0;
  const ll = createLiveLimits({
    now: () => clock.t,
    fetchJson: async (url, o) => { fetches.push({ url, o }); return respond ? respond(url) : { ok: true, status: 200, json: goBody() }; },
    readOpencodeGoKey: async () => { reads++; return key; },
    onReading: (...a) => readings.push(a),
    enabled: { 'opencode-go': true },
  });
  return { ll, clock, fetches, readings, reads: () => reads };
}

test('poller: one GET to the Go usage URL with the key only in the Authorization header; the reading reaches onReading', async () => {
  const r = rig();
  await r.ll.pollAll();
  assert.equal(r.fetches.length, 1);
  assert.equal(r.fetches[0].url, OPENCODE_GO_USAGE_URL);
  assert.deepEqual(r.fetches[0].o.headers, { Authorization: `Bearer ${SENTINEL}` });
  assert.equal(r.readings.length, 1);
  const [prov, reading, at] = r.readings[0];
  assert.equal(prov, 'opencode-go');
  assert.equal(at, T0);
  assert.deepEqual(Object.keys(reading.windows), ['rolling', 'weekly', 'monthly']);
  assert.ok(!JSON.stringify(r.readings).includes(SENTINEL));
  const st = r.ll.status();
  assert.deepEqual(st['opencode-go'], { state: 'ok', lastOkAt: T0, failures: 0 });
  assert.equal(st.claude.state, 'off');
  assert.ok(!JSON.stringify(st).includes(SENTINEL));
  // throttled: no second request inside MIN_INTERVAL_MS
  r.clock.t += MIN_INTERVAL_MS - 1;
  await r.ll.pollAll();
  assert.equal(r.fetches.length, 1);
  r.clock.t += 1;
  await r.ll.pollAll();
  assert.equal(r.fetches.length, 2);
});

test('poller: no key -> no request; 401/403 back off with a secret-free status', async () => {
  const none = rig({ key: null });
  await none.ll.pollAll();
  assert.equal(none.fetches.length, 0);
  assert.equal(none.ll.status()['opencode-go'].state, 'no-credentials');
  const bad = rig({ respond: () => ({ ok: false, kind: 'http', status: 401 }) });
  await bad.ll.pollAll();
  assert.deepEqual(bad.ll.status()['opencode-go'], { state: 'backoff', lastOkAt: null, failures: 1, kind: 'http' });
  assert.equal(bad.readings.length, 0);
  bad.clock.t += MIN_INTERVAL_MS;
  await bad.ll.pollAll();
  assert.equal(bad.fetches.length, 1, 'backoff doubles the wait after a failure');
  const junk = rig({ respond: () => ({ ok: true, status: 200, json: { usage: { rolling: { percent: 900 } } } }) });
  await junk.ll.pollAll();
  assert.equal(junk.ll.status()['opencode-go'].kind, 'badjson');
});

test('poller: disabled -> the key reader is never called', async () => {
  let reads = 0;
  const ll = createLiveLimits({ fetchJson: async () => { throw new Error('no'); }, readOpencodeGoKey: async () => { reads++; return { token: SENTINEL }; }, enabled: { claude: true } });
  await ll.pollAll();
  assert.equal(reads, 0);
  assert.equal(ll.status()['opencode-go'].state, 'off');
});

test('net.js allows opencode.ai over https only', async () => {
  const calls = [];
  const fetchImpl = async (u) => { calls.push(u); return new Response(JSON.stringify(goBody()), { status: 200 }); };
  const ok = await netFetchJson(OPENCODE_GO_USAGE_URL, { fetchImpl });
  assert.equal(ok.ok, true);
  for (const u of ['http://opencode.ai/inference/go/v1/usage', 'https://evil.opencode.ai/x', 'https://opencode.ai.evil.io/x']) {
    assert.deepEqual(await netFetchJson(u, { fetchImpl }), { ok: false, kind: 'blocked' });
  }
  assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------- limits provider

const CONFIG = { providers: { 'opencode-go': { label: 'OpenCode Go', usage: [{ provider: 'opencode-go' }] } }, rates: [] };

test('limits: a live reading yields an OpenCode Go provider with three live windows', () => {
  let t = T0;
  const lim = createLimits({ now: () => t, config: CONFIG });
  assert.equal(lim.compute(t).providers.find((p) => p.id === 'opencode-go'), undefined, 'hidden without reading, usage or key');
  assert.equal(lim.ingestLive('opencode-go', parseOpencodeGoUsage(goBody({ rolling: 12, weekly: 30, monthly: 8 })), T0), true);
  t = T0 + 60_000;
  const p = lim.compute(t).providers.find((x) => x.id === 'opencode-go');
  assert.equal(p.label, 'OpenCode Go');
  assert.equal(p.source, 'official');
  assert.equal(p.plan, null);
  assert.equal(p.value, null);
  assert.equal(p.asOf, T0);
  assert.deepEqual(p.windows.map((w) => [w.id, w.label, w.usedPct, w.source, w.estimated]), [
    ['rolling', '5-hour', 12, 'live', false], ['weekly', 'Weekly', 30, 'live', false], ['monthly', 'Monthly', 8, 'live', false],
  ]);
  assert.deepEqual(p.windows.map((w) => w.resetsAt), [T0 + 4 * HOUR, T0 + 2 * DAY, T0 + 20 * DAY]);
  assert.equal(p.windows[0].windowMs, 5 * HOUR);
  assert.equal(p.windows[1].windowMs, 7 * DAY);
  assert.ok(p.windows[2].windowMs >= 28 * DAY && p.windows[2].windowMs <= 31 * DAY);
  for (const w of p.windows) { assert.equal(w.ageMs, 60_000); assert.ok(w.planning && 'remainingPct' in w.planning); }
  // reaches the top-bar summary
  assert.ok(summarizeLimits(lim.compute(t)).some((x) => x.id === 'opencode-go' && x.label === 'OpenCode Go · Weekly' && x.usedPct === 30));
  // an older reading never replaces a newer one; invalid percents are refused
  assert.equal(lim.ingestLive('opencode-go', { windows: { weekly: { pct: 1, resetsAt: null } } }, T0 - 1), false);
  assert.equal(lim.ingestLive('opencode-go', { windows: { weekly: { pct: 101, resetsAt: null } } }, T0 + 5), false);
});

test('limits: windows whose reset passed roll over to 0% estimated (5-hour reset unknown, weekly +7 d, monthly +1 month)', () => {
  let t = T0;
  const lim = createLimits({ now: () => t, config: CONFIG });
  lim.ingestLive('opencode-go', parseOpencodeGoUsage(goBody({ rolling: 50, weekly: 60, monthly: 70 })), T0);
  t = T0 + 21 * DAY; // past all three resets
  const p = lim.compute(t).providers.find((x) => x.id === 'opencode-go');
  const [roll, week, month] = p.windows;
  for (const w of p.windows) { assert.equal(w.usedPct, 0); assert.equal(w.estimated, true); assert.equal(w.source, 'estimated'); }
  assert.equal(roll.resetsAt, null);
  assert.equal(week.resetsAt, T0 + 2 * DAY + 3 * 7 * DAY);
  assert.ok(week.resetsAt > t);
  const m = new Date(T0 + 20 * DAY);
  assert.equal(month.resetsAt, Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, m.getUTCDate(), m.getUTCHours(), m.getUTCMinutes()));
  // only the 5-hour window rolled: the other two stay as read (cached once older than 15 min)
  t = T0 + 5 * HOUR;
  const q = lim.compute(t).providers.find((x) => x.id === 'opencode-go');
  assert.deepEqual(q.windows.map((w) => [w.usedPct, w.source]), [[0, 'estimated'], [60, 'cached'], [70, 'cached']]);
});

test('limits: shown without a reading when a key exists (present) or local opencode-go usage exists; state persists', () => {
  const lim = createLimits({ now: () => T0, config: CONFIG });
  const p = lim.compute(T0, { present: (id) => id === 'opencode-go' }).providers.find((x) => x.id === 'opencode-go');
  assert.equal(p.source, 'none');
  assert.deepEqual(p.windows, []);
  assert.match(p.note, /OpenCode Go/);
  const lim2 = createLimits({ now: () => T0, config: CONFIG });
  lim2.addUsage({ key: 'u1', ts: T0 - HOUR, harness: 'omp', provider: 'opencode-go', apiEquivalentUsd: 0.5 });
  lim2.addUsage({ key: 'u2', ts: T0 - HOUR, harness: 'omp', provider: 'anthropic', apiEquivalentUsd: 9 });
  assert.equal(lim2.compute(T0).providers.find((x) => x.id === 'opencode-go').source, 'local');
  lim2.ingestLive('opencode-go', parseOpencodeGoUsage(goBody()), T0);
  const w = lim2.compute(T0).providers.find((x) => x.id === 'opencode-go').windows[0];
  assert.equal(w.localUsd, 0.5, 'only opencode-go usage counts toward the window');
  // exportState -> state round trip (validated)
  const lim3 = createLimits({ now: () => T0 + 60_000, config: CONFIG, state: lim2.exportState() });
  assert.equal(lim3.compute(T0 + 60_000).providers.find((x) => x.id === 'opencode-go').windows.length, 3);
  const lim4 = createLimits({ now: () => T0, config: CONFIG, state: { opencodeGo: { reading: { ts: T0, windows: { weekly: { pct: 400 } } } } } });
  assert.equal(lim4.compute(T0).providers.find((x) => x.id === 'opencode-go'), undefined);
});

// ---------------------------------------------------------------- app wiring

const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) walk(p, out); else out.push(p); }
  return out;
}

test('app: the injected OpenCode Go reader feeds /api/limits and health; the key leaks nowhere', { timeout: 30_000 }, async () => {
  const home = tmpHome();
  const saved = { KULIS_NET: process.env.KULIS_NET, KULIS_LIVE_LIMITS: process.env.KULIS_LIVE_LIMITS };
  process.env.KULIS_NET = '';
  process.env.KULIS_LIVE_LIMITS = '';
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith(OPENCODE_GO_USAGE_URL)) return new Response(JSON.stringify(goBody({ at: Date.now(), weekly: 42 })), { status: 200 });
    return new Response('{}', { status: 401 });
  };
  const credentialReaders = { claude: async () => null, codex: async () => null, 'opencode-go': async () => ({ token: SENTINEL }) };
  let app;
  try {
    app = await startApp({ home, port: 0, notify: false, fetchImpl, credentialReaders });
    await app.livePoll;
    const go = calls.find((c) => c.url === OPENCODE_GO_USAGE_URL);
    assert.ok(go, 'the Go usage endpoint was polled');
    assert.equal(go.init.headers.Authorization, `Bearer ${SENTINEL}`);
    const lim = JSON.parse((await get(app.port, '/api/limits')).body);
    const p = lim.providers.find((x) => x.id === 'opencode-go');
    assert.ok(p, 'provider present');
    assert.deepEqual(p.windows.map((w) => w.id), ['rolling', 'weekly', 'monthly']);
    assert.equal(p.windows[1].usedPct, 42);
    assert.equal(p.windows[1].source, 'live');
    const health = JSON.parse((await get(app.port, '/api/health')).body);
    assert.equal(health.live['opencode-go'].state, 'ok');
    for (const path of ['/api/snapshot', '/api/stats', '/api/health', '/api/limits', '/api/summary']) {
      assert.ok(!(await get(app.port, path)).body.includes(SENTINEL), `${path} leaks the key`);
    }
    await app.close();
    app = null;
    for (const f of walk(home)) assert.ok(!readFileSync(f, 'utf8').includes(SENTINEL), `${f} leaks the key`);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('app: live limits off (KULIS_LIVE_LIMITS=0) never calls the OpenCode Go reader', { timeout: 30_000 }, async () => {
  const home = tmpHome();
  const saved = process.env.KULIS_LIVE_LIMITS;
  process.env.KULIS_LIVE_LIMITS = '0';
  let reads = 0;
  let app;
  try {
    app = await startApp({ home, port: 0, notify: false, fetchImpl: async () => new Response('{}'), credentialReaders: { 'opencode-go': async () => { reads++; return { token: SENTINEL }; } } });
    await app.livePoll;
    assert.equal(reads, 0);
    const health = JSON.parse((await get(app.port, '/api/health')).body);
    assert.equal(health.live['opencode-go'].state, 'off');
  } finally {
    if (saved === undefined) delete process.env.KULIS_LIVE_LIMITS; else process.env.KULIS_LIVE_LIMITS = saved;
    if (app) await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

