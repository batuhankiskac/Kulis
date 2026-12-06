// A3/A4: live limit poller and pure parsers. Spec-only tests with injected clock, token readers and fetchJson.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLiveLimits, parseClaudeUsage, parseCodexUsage, MIN_INTERVAL_MS, MAX_BACKOFF_MS, CLAUDE_USAGE_URL, CODEX_USAGE_URL,
} from '../src/core/live-limits.js';
import { HOSTS } from '../src/core/net.js';
import { parseClaudeAccount } from '../src/core/limits.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 20, 12, 0, 0);
const SENTINEL = 'SENT1NEL-tok-9a8b';

const claudeBody = (five = 37, seven = 12, resets = T0 + 2 * 3_600_000) => ({
  five_hour: { utilization: five, resets_at: new Date(resets).toISOString() },
  seven_day: { utilization: seven, resets_at: new Date(T0 + 3 * 86_400_000).toISOString() },
});
const codexBody = (used = 41) => ({
  plan_type: 'plus',
  rate_limit: {
    primary_window: { used_percent: used, limit_window_seconds: 18_000, reset_at: Math.floor((T0 + 3_600_000) / 1000) },
    secondary_window: { used_percent: 9, limit_window_seconds: 604_800, reset_at: Math.floor((T0 + 86_400_000) / 1000) },
  },
});

function rig({ enabled = { claude: true, codex: true }, claudeTok = { token: SENTINEL, expiresAt: T0 + 9e6 }, codexTok = { token: SENTINEL, accountId: 'acct-1', expiresAt: T0 + 9e6 }, respond } = {}) {
  const clock = { t: T0 };
  const fetches = [];
  const readings = [];
  const reads = { claude: 0, codex: 0 };
  const queue = [];
  const fetchJson = async (url, opts) => {
    fetches.push({ url, opts });
    if (queue.length) { const q = queue.shift(); return typeof q === 'function' ? q(url) : q; }
    if (respond) return respond(url);
    return { ok: true, status: 200, json: url === CLAUDE_USAGE_URL ? claudeBody() : codexBody() };
  };
  const ll = createLiveLimits({
    now: () => clock.t,
    fetchJson,
    readClaudeToken: async () => { reads.claude++; return claudeTok; },
    readCodexToken: async () => { reads.codex++; return codexTok; },
    onReading: (...a) => readings.push(a),
    enabled,
  });
  return { ll, clock, fetches, readings, reads, queue };
}
const ofUrl = (r, url) => r.fetches.filter((f) => f.url === url).length;
const hdr = (headers, name) => Object.entries(headers || {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

/** Advance in 1-minute steps and report the number of minutes until a poll hits the network again. */
async function minutesUntilFetch(r, provider = 'claude', max = 200) {
  const before = r.fetches.length;
  for (let m = 1; m <= max; m++) {
    r.clock.t += MIN;
    await r.ll.poll(provider);
    if (r.fetches.length > before) return m;
  }
  return Infinity;
}

test('A3 constants and endpoint urls are https on allowlisted hosts', () => {
  assert.equal(MIN_INTERVAL_MS, 300_000);
  assert.equal(MAX_BACKOFF_MS, 3_600_000);
  for (const u of [CLAUDE_USAGE_URL, CODEX_USAGE_URL]) {
    const p = new URL(u);
    assert.equal(p.protocol, 'https:');
    assert.ok(HOSTS.includes(p.hostname), p.hostname);
  }
});

test('A3 a successful poll fetches once and reports the reading with the poll time', async () => {
  const r = rig();
  await r.ll.poll('claude');
  assert.equal(r.fetches.length, 1);
  assert.equal(r.fetches[0].url, CLAUDE_USAGE_URL);
  assert.equal(r.readings.length, 1);
  const [prov, reading, at] = r.readings[0];
  assert.equal(prov, 'claude');
  assert.equal(at, T0);
  assert.equal(reading.windows.five_hour.pct, 37);
  const st = r.ll.status();
  assert.equal(st.claude.state, 'ok');
  assert.equal(st.claude.lastOkAt, T0);
  assert.equal(st.claude.failures, 0);
});

test('A3 codex poll sends the account header and reports a limits object', async () => {
  const r = rig();
  await r.ll.poll('codex');
  assert.equal(r.fetches[0].url, CODEX_USAGE_URL);
  assert.equal(hdr(r.fetches[0].opts.headers, 'ChatGPT-Account-Id'), 'acct-1');
  assert.ok(String(hdr(r.fetches[0].opts.headers, 'Authorization')).includes(SENTINEL));
  const [prov, limits, at] = r.readings[0];
  assert.equal(prov, 'codex');
  assert.equal(at, T0);
  assert.equal(limits.primary.usedPct, 41);
});

test('A3 the token goes only into the request header', async () => {
  const r = rig();
  await r.ll.poll('claude');
  const h = r.fetches[0].opts.headers;
  assert.ok(String(hdr(h, 'Authorization')).includes(SENTINEL));
  assert.ok(!r.fetches[0].url.includes(SENTINEL));
});

test('A3 at most one fetch per 5 minutes per provider', async () => {
  const r = rig();
  await r.ll.poll('claude');
  for (const d of [0, 1000, MIN, 4 * MIN, 5 * MIN - 1]) { r.clock.t = T0 + d; await r.ll.poll('claude'); }
  assert.equal(r.fetches.length, 1);
  r.clock.t = T0 + 5 * MIN;
  await r.ll.poll('claude');
  assert.equal(r.fetches.length, 2);
  await r.ll.poll('codex');
  assert.equal(ofUrl(r, CODEX_USAGE_URL), 1, 'providers throttle independently');
});

test('A3 concurrent polls share one in-flight promise', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const r = rig({ respond: async () => { await gate; return { ok: true, status: 200, json: claudeBody() }; } });
  const ps = [r.ll.poll('claude'), r.ll.poll('claude'), r.ll.poll('claude')];
  release();
  await Promise.all(ps);
  assert.equal(r.fetches.length, 1);
  assert.equal(r.readings.length, 1);
});

test('A3 failures back off with exponential growth, a 5 min floor and a 60 min cap', async () => {
  for (const failure of [
    { ok: false, kind: 'http', status: 401 }, { ok: false, kind: 'http', status: 403 }, { ok: false, kind: 'http', status: 429 },
    { ok: false, kind: 'http', status: 503 }, { ok: false, kind: 'timeout' }, { ok: false, kind: 'badjson' },
  ]) {
    const r = rig({ respond: async () => failure });
    await r.ll.poll('claude');
    const st = r.ll.status().claude;
    assert.equal(st.state, 'backoff', JSON.stringify(failure));
    assert.equal(st.failures, 1);
    assert.equal(typeof st.kind, 'string');
    const delays = [];
    for (let i = 0; i < 7; i++) delays.push(await minutesUntilFetch(r));
    assert.ok(delays[0] >= 5, `first delay ${delays[0]}`);
    for (let i = 1; i < delays.length; i++) assert.ok(delays[i] >= delays[i - 1], `non-decreasing ${delays}`);
    assert.ok(delays[delays.length - 1] > delays[0], `grows ${delays}`);
    assert.ok(delays.every((d) => d <= 60 + 1), `capped ${delays}`);
    assert.ok(delays[delays.length - 1] >= 60, `reaches the cap ${delays}`);
    assert.equal(r.ll.status().claude.failures, 8);
  }
});

test('A3 Retry-After raises the delay and may exceed the cap', async () => {
  const r = rig({ respond: async () => ({ ok: false, kind: 'http', status: 429, retryAfterS: 2 * 3600 }) });
  await r.ll.poll('claude');
  const d = await minutesUntilFetch(r);
  assert.ok(d >= 120, `delay ${d} min`);
  assert.ok(d <= 121);
  const r2 = rig({ respond: async () => ({ ok: false, kind: 'http', status: 429, retryAfterS: 1 }) });
  await r2.ll.poll('claude');
  assert.ok((await minutesUntilFetch(r2)) >= 5, 'a tiny Retry-After never undercuts the throttle');
});

test('A3 a success resets failures and returns to the normal 5 minute cadence', async () => {
  const r = rig();
  r.queue.push({ ok: false, kind: 'timeout' }, { ok: false, kind: 'timeout' });
  await r.ll.poll('claude');
  await minutesUntilFetch(r);
  assert.equal(r.ll.status().claude.failures, 2);
  await minutesUntilFetch(r);
  const st = r.ll.status().claude;
  assert.equal(st.failures, 0);
  assert.equal(st.state, 'ok');
  assert.equal(st.lastOkAt, r.clock.t);
  assert.equal(await minutesUntilFetch(r), 5);
});

test('A3 a failed poll does not invoke onReading', async () => {
  const r = rig({ respond: async () => ({ ok: false, kind: 'network' }) });
  await r.ll.poll('claude');
  assert.equal(r.readings.length, 0);
});

test('A3 an unparsable success body counts as a failure and never feeds onReading', async () => {
  const r = rig({ respond: async () => ({ ok: true, status: 200, json: { unexpected: true } }) });
  await r.ll.poll('claude');
  assert.equal(r.readings.length, 0);
  assert.equal(r.ll.status().claude.state, 'backoff');
});

test('A3 a null token makes no fetch and waits 5 minutes', async () => {
  const r = rig({ claudeTok: null });
  await r.ll.poll('claude');
  assert.equal(r.fetches.length, 0);
  assert.equal(r.ll.status().claude.state, 'no-credentials');
  r.clock.t = T0 + 5 * MIN - 1;
  await r.ll.poll('claude');
  assert.equal(r.reads.claude, 1, 'token reader is also throttled');
  r.clock.t = T0 + 5 * MIN;
  await r.ll.poll('claude');
  assert.equal(r.reads.claude, 2);
  assert.equal(r.fetches.length, 0);
});

test('A3 disabled providers never read tokens or fetch', async () => {
  const r = rig({ enabled: { claude: false, codex: false } });
  await r.ll.poll('claude');
  await r.ll.poll('codex');
  await r.ll.pollAll();
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(r.reads, { claude: 0, codex: 0 });
  assert.equal(r.readings.length, 0);
  assert.equal(r.ll.status().claude.state, 'off');
  assert.equal(r.ll.status().codex.state, 'off');
  const half = rig({ enabled: { claude: true, codex: false } });
  await half.ll.pollAll();
  assert.equal(half.reads.codex, 0);
  assert.equal(half.fetches.length, 1);
  assert.equal(half.ll.status().codex.state, 'off');
});

test('A3 pollAll polls every enabled provider; unknown providers are ignored', async () => {
  const r = rig();
  await r.ll.pollAll();
  assert.equal(ofUrl(r, CLAUDE_USAGE_URL), 1);
  assert.equal(ofUrl(r, CODEX_USAGE_URL), 1);
  await r.ll.poll('nope');
  await r.ll.poll(undefined);
  assert.equal(r.fetches.length, 2);
});

test('A3 idle before the first poll', () => {
  const r = rig();
  const st = r.ll.status();
  assert.equal(st.claude.state, 'idle');
  assert.equal(st.claude.lastOkAt, null);
  assert.equal(st.claude.failures, 0);
});

test('A3 poll never rejects even when every dependency throws', async () => {
  const boom = () => { throw new Error(`explode ${SENTINEL}`); };
  const ll = createLiveLimits({ now: () => T0, fetchJson: boom, readClaudeToken: boom, readCodexToken: boom, onReading: boom, enabled: { claude: true, codex: true } });
  await ll.poll('claude');
  await ll.poll('codex');
  await ll.pollAll();
  assert.ok(!JSON.stringify(ll.status()).includes(SENTINEL));
  const ll2 = createLiveLimits({ now: () => T0, fetchJson: async () => ({ ok: true, status: 200, json: claudeBody() }), readClaudeToken: async () => ({ token: SENTINEL, expiresAt: T0 + 9e6 }), readCodexToken: async () => null, onReading: boom, enabled: { claude: true, codex: false } });
  await ll2.poll('claude');
  assert.ok(!JSON.stringify(ll2.status()).includes(SENTINEL));
});

test('A3 the sentinel token never appears in status, onReading arguments or return values', async () => {
  const r = rig();
  const ret = [await r.ll.poll('claude'), await r.ll.poll('codex'), await r.ll.pollAll()];
  const failing = rig({ respond: async () => ({ ok: false, kind: 'http', status: 401 }) });
  ret.push(await failing.ll.poll('claude'));
  for (const s of [r.ll.status(), failing.ll.status(), r.readings, failing.readings, ret]) assert.ok(!JSON.stringify(s).includes(SENTINEL));
  assert.ok(!JSON.stringify(r.ll.status()).includes('acct-1'));
});

test('A3 status shape contains only state, lastOkAt, failures and an optional kind', async () => {
  const r = rig({ respond: async () => ({ ok: false, kind: 'timeout' }) });
  await r.ll.poll('claude');
  for (const p of ['claude', 'codex']) {
    for (const k of Object.keys(r.ll.status()[p])) assert.ok(['state', 'lastOkAt', 'failures', 'kind'].includes(k), k);
  }
});

// ---- A4 parsers

test('A4 parseClaudeUsage matches the shape of parseClaudeAccount windows for identical data', () => {
  const body = claudeBody(45, 43);
  const live = parseClaudeUsage(body);
  const acct = parseClaudeAccount({ cachedUsageUtilization: { fetchedAtMs: T0, utilization: body } });
  assert.deepEqual(live.windows, acct.reading.windows);
  assert.deepEqual(Object.keys(live.windows.five_hour).sort(), ['pct', 'resetsAt']);
});

test('A4 parseClaudeUsage keeps seven_day_* windows and drops bad percentages', () => {
  const r = (iso) => new Date(iso).toISOString();
  const body = {
    five_hour: { utilization: 150, resets_at: r(T0) },
    seven_day: { utilization: -1, resets_at: r(T0) },
    seven_day_opus: { utilization: 20, resets_at: r(T0 + 1000) },
    seven_day_sonnet: { utilization: 'x', resets_at: r(T0) },
    seven_day_oauth_apps: { utilization: NaN, resets_at: r(T0) },
    seven_day_cowork: { utilization: Infinity, resets_at: r(T0) },
  };
  const p = parseClaudeUsage(body);
  assert.deepEqual(Object.keys(p.windows), ['seven_day_opus']);
  assert.deepEqual(p.windows.seven_day_opus, { pct: 20, resetsAt: T0 + 1000 });
  assert.equal(parseClaudeUsage({ five_hour: { utilization: 0, resets_at: r(T0) } }).windows.five_hour.pct, 0);
  assert.equal(parseClaudeUsage({ five_hour: { utilization: 100, resets_at: r(T0) } }).windows.five_hour.pct, 100);
});

test('A4 parseClaudeUsage: an unparsable reset becomes null and junk input becomes null', () => {
  for (const resets_at of ['not a date', null, undefined, 12345, {}]) {
    const p = parseClaudeUsage({ five_hour: { utilization: 10, resets_at } });
    assert.equal(p.windows.five_hour.resetsAt, null, String(resets_at));
  }
  for (const bad of [null, undefined, 'x', 5, [], {}, { five_hour: null }, { five_hour: { utilization: 999 } }]) {
    assert.equal(parseClaudeUsage(bad), null, JSON.stringify(bad));
  }
});

test('A4 parseClaudeUsage output carries no foreign fields', () => {
  const p = parseClaudeUsage({ five_hour: { utilization: 10, resets_at: new Date(T0).toISOString(), secret: 'SECRET-FIELD' }, account: 'SECRET-FIELD' });
  assert.ok(!JSON.stringify(p).includes('SECRET-FIELD'));
});

test('A4 parseCodexUsage returns the NormalizedEvent limits shape', () => {
  const p = parseCodexUsage(codexBody(41));
  assert.equal(p.provider, 'openai');
  assert.equal(p.planType, 'plus');
  assert.deepEqual(p.primary, { usedPct: 41, windowMinutes: 300, resetsAt: T0 + 3_600_000 });
  assert.deepEqual(p.secondary, { usedPct: 9, windowMinutes: 10080, resetsAt: T0 + 86_400_000 });
  assert.deepEqual(Object.keys(p.primary).sort(), ['resetsAt', 'usedPct', 'windowMinutes']);
});

test('A4 parseCodexUsage drops windows with bad percentages and nulls unparsable resets', () => {
  const body = codexBody(150);
  body.rate_limit.secondary_window.reset_at = 'garbage';
  const p = parseCodexUsage(body);
  assert.equal(p.primary, null);
  assert.equal(p.secondary.usedPct, 9);
  assert.equal(p.secondary.resetsAt, null);
  for (const used of [-1, NaN, Infinity, 'x', null]) {
    const q = parseCodexUsage(codexBody(used));
    assert.ok(q === null || q.primary === null, String(used));
  }
  const edge = parseCodexUsage(codexBody(0));
  assert.equal(edge.primary.usedPct, 0);
  assert.equal(parseCodexUsage(codexBody(100)).primary.usedPct, 100);
});

test('A4 parseCodexUsage returns null for junk', () => {
  for (const bad of [null, undefined, 'x', 5, [], {}]) assert.equal(parseCodexUsage(bad), null, JSON.stringify(bad));
});

test('A4 parsers are pure: they do not mutate their input', () => {
  const a = claudeBody();
  const b = codexBody();
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  parseClaudeUsage(a);
  parseCodexUsage(b);
  assert.equal(JSON.stringify(a), sa);
  assert.equal(JSON.stringify(b), sb);
});
