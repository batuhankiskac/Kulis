// A28: Claude OAuth token refresh + write-back (core/claude-auth.js, core/credentials.js store, net.js POST).
// Spec-only: a fake Keychain (injected execFileImpl + spawnImpl), an injected fetchImpl behind the real net.js,
// an injected clock and, for the file path, a throwaway home under os.tmpdir(). Never touches the network, the
// real Keychain or real credentials. All tokens are sentinels that must never appear in status/health payloads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fetchJson as netFetchJson } from '../src/core/net.js';
import { createClaudeCredentialStore, securityWriteLine, securityWriteArgv, keychainAccount, MAX_SECURITY_LINE } from '../src/core/credentials.js';
import {
  createClaudeAuth, CLIENT_ID, TOKEN_URL, WRITE_WARNING, BACKOFF_START_MS, BACKOFF_MAX_MS, WRITE_RETRY_START_MS, REFRESH_AHEAD_MS,
} from '../src/core/claude-auth.js';
import { createLiveLimits, CLAUDE_USAGE_URL } from '../src/core/live-limits.js';
import { resolveClaudeTokenRefresh, loadLimitsConfig } from '../src/core/limits.js';
import { startApp } from '../src/app.js';

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const OLD_AT = 'OLD-ACCESS-sentinel-a1';
const OLD_RT = 'OLD-REFRESH-sentinel-r1';
const NEW_AT = 'NEW-ACCESS-sentinel-a2';
const NEW_RT = 'NEW-REFRESH-sentinel-r2';
const CLI_AT = 'CLI-ACCESS-sentinel-a3';
const CLI_RT = 'CLI-REFRESH-sentinel-r3';
const SECRETS = [OLD_AT, OLD_RT, NEW_AT, NEW_RT, CLI_AT, CLI_RT, 'sentinel'];
const SCOPES = ['user:inference', 'user:profile', 'user:sessions:claude_code'];

/** A stored document with every field the CLI keeps, plus an unrelated top-level key that must survive. */
const doc = (o = {}, extraTop = {}) => ({
  claudeAiOauth: {
    accessToken: OLD_AT, refreshToken: OLD_RT, expiresAt: T0 - 99 * 3_600_000, scopes: SCOPES,
    subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', accountUuid: 'acc-uuid-1', organizationUuid: 'org-uuid-1',
    subscriptionTypeSource: 'oauth', someFutureField: { nested: [1, 2, 3] }, ...o,
  },
  mcpOAuth: { 'server-x': { kept: true } },
  ...extraTop,
});

/** Fake macOS Keychain: execFileImpl answers `find-generic-password -w`, spawnImpl emulates `security -i`. */
function keychain(initial) {
  const k = { text: JSON.stringify(initial), reads: 0, execCalls: [], spawns: [], lines: [], writeExit: 0, applyWrite: true, onRead: null };
  k.exec = async (cmd, argv, opts) => {
    k.execCalls.push([cmd, argv, opts]);
    k.reads += 1;
    if (k.onRead) k.onRead(k.reads, k);
    return { stdout: k.text };
  };
  k.spawn = (cmd, argv, opts) => {
    k.spawns.push([cmd, argv, opts]);
    const child = new EventEmitter();
    let buf = '';
    child.kill = () => {};
    if (argv[0] === 'add-generic-password') {
      // argv fallback: the hex is the last argument; stdin is not used
      setImmediate(() => {
        if (k.writeExit === 0 && k.applyWrite) k.text = Buffer.from(argv[argv.length - 1], 'hex').toString('utf8');
        child.emit('close', k.writeExit);
      });
      return child;
    }
    child.stdin = Object.assign(new EventEmitter(), {
      write(s) { buf += s; return true; },
      end() {
        setImmediate(() => {
          k.lines.push(buf);
          const m = /-X "([0-9a-f]+)"\n$/.exec(buf);
          if (k.writeExit === 0 && k.applyWrite && m) k.text = Buffer.from(m[1], 'hex').toString('utf8');
          child.emit('close', k.writeExit);
        });
      },
    });
    return child;
  };
  k.doc = () => JSON.parse(k.text);
  return k;
}

/** Real net.js with an injected fetchImpl; `token` answers the refresh POST, usage answers the usage GET. */
function net({ token = () => ({ status: 200, body: tokenBody() }), onPost } = {}) {
  const n = { posts: [], gets: [] };
  n.fetchImpl = async (url, init) => {
    if (init.method === 'POST') {
      n.posts.push({ url, init, body: JSON.parse(init.body) });
      onPost?.(n.posts.length);
      const r = token(n.posts.length);
      const headers = r.headers ?? {};
      return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'content-type': 'application/json', ...headers } });
    }
    n.gets.push({ url, init });
    return new Response(JSON.stringify({ five_hour: { utilization: 41, resets_at: new Date(T0 + 3_600_000).toISOString() } }), { status: 200 });
  };
  n.fetchJson = (url, o = {}) => netFetchJson(url, { ...o, fetchImpl: n.fetchImpl });
  return n;
}
const tokenBody = (o = {}) => ({ token_type: 'Bearer', access_token: NEW_AT, refresh_token: NEW_RT, expires_in: 28_800, refresh_token_expires_in: 2_592_000, scope: SCOPES.join(' '), ...o });

function rig({ stored = doc(), refresh = true, token, onPost, user = 'demo.user' } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const k = keychain(stored);
  const n = net({ token, onPost });
  const store = createClaudeCredentialStore({ platform: 'darwin', execFileImpl: k.exec, spawnImpl: k.spawn, user, home: '/nonexistent-home' });
  const auth = createClaudeAuth({ now, store, fetchJson: n.fetchJson, refresh });
  return { clock, k, n, store, auth };
}
const noSecrets = (v, label = 'value') => {
  const s = JSON.stringify(v) ?? '';
  for (const x of SECRETS) assert.ok(!s.includes(x), `${label} leaks ${x}`);
};

// ---------------------------------------------------------------- happy paths

test('A28 a valid token is handed out without any POST or write', async () => {
  const r = rig({ stored: doc({ expiresAt: T0 + 3_600_000 }) });
  const t = await r.auth.getToken();
  assert.deepEqual(t, { token: OLD_AT, expiresAt: T0 + 3_600_000 });
  assert.equal(r.n.posts.length, 0);
  assert.equal(r.k.spawns.length, 0);
  assert.deepEqual(r.auth.status(), { enabled: true, source: 'keychain', tokenState: 'valid', lastRefreshAt: null });
});

test('A28 expired: exactly one POST with the CLI body, then one `security -i` line whose hex is the merged JSON', async () => {
  const r = rig();
  const before = r.k.doc();
  const [a, b] = await Promise.all([r.auth.getToken(), r.auth.getToken()]); // single-flight
  assert.deepEqual(a, { token: NEW_AT, expiresAt: T0 + 28_800_000 });
  assert.deepEqual(b, a);
  assert.equal(r.n.posts.length, 1, 'exactly one POST');

  const p = r.n.posts[0];
  assert.equal(p.url, TOKEN_URL);
  assert.equal(p.url, 'https://platform.claude.com/v1/oauth/token');
  assert.equal(p.init.method, 'POST');
  assert.equal(p.init.redirect, 'error');
  assert.equal(p.init.headers['content-type'], 'application/json');
  assert.ok(!('authorization' in p.init.headers) && !('Authorization' in p.init.headers));
  assert.deepEqual(p.body, { grant_type: 'refresh_token', refresh_token: OLD_RT, client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e', scope: SCOPES.join(' ') });
  assert.equal(CLIENT_ID, '9d1c250a-e61b-44d9-88ed-5944d1962f5e');

  assert.equal(r.k.spawns.length, 1);
  assert.deepEqual(r.k.spawns[0].slice(0, 2), ['/usr/bin/security', ['-i']]);
  assert.deepEqual(r.k.spawns[0][2].stdio, ['pipe', 'ignore', 'ignore']);
  const line = r.k.lines[0];
  const m = /^add-generic-password -U -a "demo\.user" -s "Claude Code-credentials" -X "([0-9a-f]+)"\n$/.exec(line);
  assert.ok(m, 'stdin line has the exact CLI form');
  const written = JSON.parse(Buffer.from(m[1], 'hex').toString('utf8'));
  const expected = structuredClone(before);
  Object.assign(expected.claudeAiOauth, { accessToken: NEW_AT, refreshToken: NEW_RT, expiresAt: T0 + 28_800_000, refreshTokenExpiresAt: T0 + 2_592_000_000, scopes: SCOPES });
  assert.deepEqual(written, expected, 'every other field and top-level key preserved');
  for (const [, argv] of [...r.k.execCalls, ...r.k.spawns]) noSecrets(argv, 'argv');

  const st = r.auth.status();
  assert.deepEqual(st, { enabled: true, source: 'keychain', tokenState: 'refreshed', lastRefreshAt: T0 });
  noSecrets(st, 'status');

  // later polls use the stored new token and do not refresh again
  r.clock.t += 10 * MIN;
  assert.deepEqual(await r.auth.getToken(), { token: NEW_AT, expiresAt: T0 + 28_800_000 });
  assert.equal(r.n.posts.length, 1);
  assert.equal(r.k.spawns.length, 1);
  assert.equal(r.auth.status().tokenState, 'refreshed');
});

test('A28 a token that expires within 5 minutes is refreshed; one with more left is not', async () => {
  const soon = rig({ stored: doc({ expiresAt: T0 + REFRESH_AHEAD_MS - 1 }) });
  assert.equal((await soon.auth.getToken()).token, NEW_AT);
  assert.equal(soon.n.posts.length, 1);
  const later = rig({ stored: doc({ expiresAt: T0 + REFRESH_AHEAD_MS + 1000 }) });
  assert.equal((await later.auth.getToken()).token, OLD_AT);
  assert.equal(later.n.posts.length, 0);
});

test('A28 a response without refresh_token keeps the old one; missing optional fields are not invented', async () => {
  const r = rig({ token: () => ({ status: 200, body: { access_token: NEW_AT, expires_in: 3600 } }) });
  assert.equal((await r.auth.getToken()).token, NEW_AT);
  const o = r.k.doc().claudeAiOauth;
  assert.equal(o.refreshToken, OLD_RT);
  assert.equal(o.expiresAt, T0 + 3_600_000);
  assert.equal('refreshTokenExpiresAt' in o, false);
  assert.deepEqual(o.scopes, SCOPES);
});

// ---------------------------------------------------------------- races

test('A28 the CLI refreshed between the first read and the POST: no POST, its token is used', async () => {
  const r = rig();
  r.k.onRead = (n, k) => {
    if (n === 2) k.text = JSON.stringify(doc({ accessToken: CLI_AT, refreshToken: CLI_RT, expiresAt: T0 + 8 * 3_600_000 }));
  };
  const t = await r.auth.getToken();
  assert.deepEqual(t, { token: CLI_AT, expiresAt: T0 + 8 * 3_600_000 });
  assert.equal(r.n.posts.length, 0);
  assert.equal(r.k.spawns.length, 0);
  assert.equal(r.auth.status().tokenState, 'valid');
});

test('A28 compare-and-swap: a concurrent CLI refresh during the POST means no write, the store wins', async () => {
  let k;
  const r = rig({ onPost: () => { k.text = JSON.stringify(doc({ accessToken: CLI_AT, refreshToken: CLI_RT, expiresAt: T0 + 8 * 3_600_000 })); } });
  k = r.k;
  const t = await r.auth.getToken();
  assert.equal(r.n.posts.length, 1);
  assert.equal(r.k.spawns.length, 0, 'never overwrite a concurrent refresh');
  assert.deepEqual(t, { token: CLI_AT, expiresAt: T0 + 8 * 3_600_000 });
  assert.equal(r.k.doc().claudeAiOauth.refreshToken, CLI_RT);
  noSecrets(r.auth.status(), 'status');
});

// ---------------------------------------------------------------- failures

test('A28 invalid_grant (400/401) stops refreshing until the stored refresh token changes', async () => {
  for (const code of [400, 401]) {
    const r = rig({ token: () => ({ status: code, body: { error: 'invalid_grant', error_description: `bad ${OLD_RT}` } }) });
    assert.equal(await r.auth.getToken(), null);
    assert.equal(r.n.posts.length, 1);
    const st = r.auth.status();
    assert.equal(st.tokenState, 'refresh_failed');
    assert.equal(st.reason, 'invalid_grant');
    noSecrets(st, 'status');
    for (const dt of [MIN, 2 * 3_600_000, 7 * 3_600_000, 48 * 3_600_000]) {
      r.clock.t = T0 + dt;
      assert.equal(await r.auth.getToken(), null);
    }
    assert.equal(r.n.posts.length, 1, `${code}: no further attempts with the same refresh token`);
    assert.equal(r.k.spawns.length, 0);
    // the user logs in again elsewhere (still expired access token, new refresh token): one new attempt
    r.k.text = JSON.stringify(doc({ refreshToken: CLI_RT }));
    await r.auth.getToken();
    assert.equal(r.n.posts.length, 2);
    assert.equal(r.n.posts[1].body.refresh_token, CLI_RT);
  }
});

test('A28 5xx / network / 429 back off exponentially from 30 min, capped at 6 h, honouring Retry-After', async () => {
  let mode = 503;
  const r = rig({ token: () => (mode === 'net' ? (() => { throw new Error(`down ${OLD_RT}`); })() : { status: mode, body: '{}', headers: mode === 429 ? { 'retry-after': String(3 * 3600) } : {} }) });
  assert.equal(await r.auth.getToken(), null);
  assert.equal(r.n.posts.length, 1);
  assert.equal(r.auth.status().tokenState, 'refresh_failed');
  assert.equal(r.auth.status().reason, 'backoff');
  const at = async (dt) => { r.clock.t = T0 + dt; await r.auth.getToken(); return r.n.posts.length; };
  assert.equal(await at(BACKOFF_START_MS - 1), 1);
  mode = 'net';
  assert.equal(await at(BACKOFF_START_MS), 2); // 2nd failure -> 60 min
  assert.equal(await at(BACKOFF_START_MS + 60 * MIN - 1), 2);
  mode = 429;
  assert.equal(await at(BACKOFF_START_MS + 60 * MIN), 3); // 3rd failure -> max(120 min, Retry-After 3 h)
  const t3 = BACKOFF_START_MS + 60 * MIN;
  assert.equal(await at(t3 + 3 * 3_600_000 - 1), 3);
  mode = 500;
  assert.equal(await at(t3 + 3 * 3_600_000), 4); // 4th -> 240 min
  let t = t3 + 3 * 3_600_000;
  assert.equal(await at(t + 240 * MIN), 5); // 5th -> 480 min, capped to 6 h
  t += 240 * MIN;
  assert.equal(await at(t + BACKOFF_MAX_MS - 1), 5);
  assert.equal(await at(t + BACKOFF_MAX_MS), 6);
  assert.equal(r.k.spawns.length, 0);
  noSecrets(r.auth.status(), 'status');
});

test('A28 write failure: the new token is used from memory, health warns, the write is retried with backoff', async () => {
  const r = rig();
  r.k.writeExit = 1;
  const t = await r.auth.getToken();
  assert.deepEqual(t, { token: NEW_AT, expiresAt: T0 + 28_800_000 }, 'in-memory token serves live polling');
  const st = r.auth.status();
  assert.equal(st.tokenState, 'write_failed');
  assert.equal(st.warning, WRITE_WARNING);
  assert.match(WRITE_WARNING, /could not be updated.*run \/login/);
  noSecrets(st, 'status');
  assert.equal(r.k.doc().claudeAiOauth.accessToken, OLD_AT, 'store unchanged');

  // before the retry delay: memory token, no new write, no new POST
  r.clock.t = T0 + WRITE_RETRY_START_MS - 1;
  assert.equal((await r.auth.getToken()).token, NEW_AT);
  assert.equal(r.k.spawns.length, 1);
  assert.equal(r.n.posts.length, 1);
  // retry fails again (10 min backoff next)
  r.clock.t = T0 + WRITE_RETRY_START_MS;
  assert.equal((await r.auth.getToken()).token, NEW_AT);
  assert.equal(r.k.spawns.length, 2);
  r.clock.t = T0 + WRITE_RETRY_START_MS + 2 * WRITE_RETRY_START_MS - 1;
  await r.auth.getToken();
  assert.equal(r.k.spawns.length, 2);
  // the Keychain works again: the write lands, the warning clears, no second POST was ever made
  r.k.writeExit = 0;
  r.clock.t = T0 + 3 * WRITE_RETRY_START_MS;
  assert.equal((await r.auth.getToken()).token, NEW_AT);
  assert.equal(r.k.spawns.length, 3);
  assert.equal(r.k.doc().claudeAiOauth.accessToken, NEW_AT);
  assert.equal(r.k.doc().claudeAiOauth.refreshToken, NEW_RT);
  assert.deepEqual(r.auth.status(), { enabled: true, source: 'keychain', tokenState: 'refreshed', lastRefreshAt: T0 });
  assert.equal(r.n.posts.length, 1);
});

test('A28 a write that "succeeds" but does not read back (other Keychain item) counts as write_failed', async () => {
  const r = rig();
  r.k.applyWrite = false; // exit 0, but the item we read is not the one written
  assert.equal((await r.auth.getToken()).token, NEW_AT);
  assert.equal(r.auth.status().tokenState, 'write_failed');
  assert.equal(r.auth.status().warning, WRITE_WARNING);
});

test('A28 while a login is only in memory, a store change by the CLI wins and drops it', async () => {
  const r = rig();
  r.k.writeExit = 1;
  await r.auth.getToken();
  r.k.text = JSON.stringify(doc({ accessToken: CLI_AT, refreshToken: CLI_RT, expiresAt: T0 + 8 * 3_600_000 }));
  r.clock.t += MIN;
  assert.equal((await r.auth.getToken()).token, CLI_AT);
  const st = r.auth.status();
  assert.equal(st.tokenState, 'valid');
  assert.equal('warning' in st, false);
});

test('A28 a write failure never puts a secret into a returned or thrown value', async () => {
  const r = rig();
  r.k.spawn = () => { throw new Error(`spawn failed ${NEW_AT} ${NEW_RT}`); };
  const store = createClaudeCredentialStore({ platform: 'darwin', execFileImpl: r.k.exec, spawnImpl: r.k.spawn, user: 'demo.user', home: '/nonexistent-home' });
  const ok = await store.write('keychain', doc({ accessToken: NEW_AT }));
  assert.equal(ok, false);
  const auth = createClaudeAuth({ now: () => T0, store, fetchJson: r.n.fetchJson, refresh: true });
  const t = await auth.getToken();
  assert.equal(t.token, NEW_AT);
  noSecrets(auth.status(), 'status');
});

// ---------------------------------------------------------------- refusals

test('A28 an expired refresh token, or none, is not used', async () => {
  const exp = rig({ stored: doc({ refreshTokenExpiresAt: T0 - 1 }) });
  assert.equal(await exp.auth.getToken(), null);
  assert.equal(exp.n.posts.length, 0);
  assert.equal(exp.auth.status().tokenState, 'expired');
  assert.equal(exp.auth.status().reason, 'refresh_token_expired');
  const none = rig({ stored: doc({ refreshToken: undefined }) });
  assert.equal(await none.auth.getToken(), null);
  assert.equal(none.n.posts.length, 0);
  assert.equal(none.auth.status().reason, 'no_refresh_token');
  const future = rig({ stored: doc({ refreshTokenExpiresAt: T0 + 1000 }) });
  assert.equal((await future.auth.getToken()).token, NEW_AT);
});

test('A28 switched off: nothing is POSTed or written, an expired token is reported as expired', async () => {
  const r = rig({ refresh: false });
  assert.equal(await r.auth.getToken(), null);
  assert.equal(r.n.posts.length, 0);
  assert.equal(r.k.spawns.length, 0);
  assert.deepEqual(r.auth.status(), { enabled: false, source: 'keychain', tokenState: 'expired', lastRefreshAt: null, reason: 'disabled' });
});

/** A ~7000-char login like the real one: small claudeAiOauth plus a big mcpOAuth object that must survive as-is. */
function bigMcp() {
  const servers = {};
  for (let i = 0; i < 20; i++) {
    servers[`mcp-server-${i}|${'h'.repeat(8)}${i}`] = {
      serverName: `mcp-server-${i}`, serverUrl: `https://mcp${i}.example.invalid/sse`, clientId: `client-${i}`,
      expiresAt: 1_700_000_000_000 + i, scope: 'read write', discoveryState: { authorizationServerUrl: `https://auth${i}.example.invalid` },
      accessToken: `mcp-access-${i}-sentinel`, refreshToken: `mcp-refresh-${i}-sentinel`,
    };
  }
  return servers;
}

test('A28 a ~7000-char login takes the CLI argv path; mcpOAuth survives byte-for-byte; no too_large refusal', async () => {
  const stored = doc({}, { mcpOAuth: bigMcp() });
  const storedText = JSON.stringify(stored);
  assert.ok(storedText.length > 6500 && storedText.length < 9000, `fixture size ${storedText.length}`);
  const r = rig({ stored });
  const t = await r.auth.getToken();
  assert.deepEqual(t, { token: NEW_AT, expiresAt: T0 + 28_800_000 });
  assert.equal(r.n.posts.length, 1);
  assert.equal(r.k.spawns.length, 1);
  const [cmd, argv, opts] = r.k.spawns[0];
  assert.equal(cmd, '/usr/bin/security');
  assert.equal(argv.length, 8);
  assert.deepEqual(argv.slice(0, 7), ['add-generic-password', '-U', '-a', 'demo.user', '-s', 'Claude Code-credentials', '-X']);
  assert.match(argv[7], /^[0-9a-f]+$/);
  assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'ignore']);
  assert.equal('shell' in opts, false);
  assert.equal(r.k.lines.length, 0, 'nothing written to stdin on the argv path');
  const written = JSON.parse(Buffer.from(argv[7], 'hex').toString('utf8'));
  assert.equal(JSON.stringify(written.mcpOAuth), JSON.stringify(stored.mcpOAuth), 'mcpOAuth preserved byte-for-byte');
  const expected = structuredClone(stored);
  Object.assign(expected.claudeAiOauth, { accessToken: NEW_AT, refreshToken: NEW_RT, expiresAt: T0 + 28_800_000, refreshTokenExpiresAt: T0 + 2_592_000_000, scopes: SCOPES });
  assert.deepEqual(written, expected);
  assert.deepEqual(r.auth.status(), { enabled: true, source: 'keychain', tokenState: 'refreshed', lastRefreshAt: T0 });
  assert.equal(r.k.doc().claudeAiOauth.accessToken, NEW_AT, 'read-back verified');
});

test('A28 the stdin/argv switch is the CLI limit 4032 on the whole line; only absurd documents (>256 KiB) are refused', async () => {
  assert.equal(MAX_SECURITY_LINE, 4032);
  const prefix = 'add-generic-password -U -a "demo" -s "Claude Code-credentials" -X "';
  const fit = 'y'.repeat(Math.floor((MAX_SECURITY_LINE - prefix.length - 2) / 2)); // 2 hex chars per byte, then `"\n`
  assert.ok(securityWriteLine(fit, 'demo').length >= MAX_SECURITY_LINE - 1 && securityWriteLine(fit, 'demo').length <= MAX_SECURITY_LINE);
  assert.equal(securityWriteLine(fit + 'y', 'demo'), null);
  assert.match(securityWriteLine('{}', 'demo'), /^add-generic-password -U -a "demo" -s "Claude Code-credentials" -X "7b7d"\n$/);
  assert.deepEqual(securityWriteArgv('{}', 'bad user'), ['add-generic-password', '-U', '-a', 'claude-code-user', '-s', 'Claude Code-credentials', '-X', '7b7d']);
  assert.equal(keychainAccount('bad user"; rm'), 'claude-code-user');
  assert.equal(keychainAccount(undefined), 'claude-code-user');
  assert.equal(keychainAccount('demo.user-1_x'), 'demo.user-1_x');
  // a small doc still uses stdin (covered in detail above); a huge one is not refreshed at all
  const small = rig();
  await small.auth.getToken();
  assert.deepEqual(small.k.spawns[0][1], ['-i']);
  const huge = rig({ stored: doc({}, { padding: 'x'.repeat(256 * 1024) }) });
  assert.equal(await huge.auth.getToken(), null);
  assert.equal(huge.n.posts.length, 0, 'never rotate a login we would refuse to save');
  assert.equal(huge.auth.status().reason, 'too_large');
});

test('A28 resolveClaudeTokenRefresh: on by default, off by config, env, live off, KULIS_NET=0 and demo', () => {
  assert.equal(resolveClaudeTokenRefresh({ config: {}, env: {} }), true);
  assert.equal(resolveClaudeTokenRefresh({ config: { network: { claudeTokenRefresh: false } }, env: {} }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: { network: { claudeTokenRefresh: true } }, env: {} }), true);
  assert.equal(resolveClaudeTokenRefresh({ config: {}, env: { KULIS_CLAUDE_TOKEN_REFRESH: '0' } }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: {}, env: { KULIS_CLAUDE_TOKEN_REFRESH: 'off' } }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: {}, env: { KULIS_LIVE_LIMITS: '0' } }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: { live: false }, env: {} }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: { network: { live: false, claudeTokenRefresh: true } }, env: {} }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: {}, env: { KULIS_NET: '0' } }), false);
  assert.equal(resolveClaudeTokenRefresh({ config: {}, env: {}, demo: true }), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-auth-cfg-'));
  try {
    const o = path.join(dir, 'limits.json');
    fs.writeFileSync(o, JSON.stringify({ network: { claudeTokenRefresh: false } }));
    assert.equal(resolveClaudeTokenRefresh({ config: loadLimitsConfig({ overridePath: o }), env: {} }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- file store (non-darwin)

test('A28 non-darwin: the credentials file is rewritten atomically with mode 0600, other fields preserved', { skip: process.platform === 'win32' && 'POSIX modes' }, async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-auth-home-')));
  try {
    const dir = path.join(home, '.claude');
    fs.mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, '.credentials.json');
    const before = doc();
    fs.writeFileSync(file, JSON.stringify(before), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'settings.json'), '{"keep":1}');
    const n = net();
    const store = createClaudeCredentialStore({ platform: 'linux', home, env: { home } });
    const auth = createClaudeAuth({ now: () => T0, store, fetchJson: n.fetchJson, refresh: true });
    assert.equal((await auth.getToken()).token, NEW_AT);
    assert.equal(n.posts.length, 1);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    const expected = structuredClone(before);
    Object.assign(expected.claudeAiOauth, { accessToken: NEW_AT, refreshToken: NEW_RT, expiresAt: T0 + 28_800_000, refreshTokenExpiresAt: T0 + 2_592_000_000, scopes: SCOPES });
    assert.deepEqual(after, expected);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.credentials.json', 'settings.json'], 'no temp file left behind');
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), '{"keep":1}');
    assert.deepEqual(auth.status(), { enabled: true, source: 'file', tokenState: 'refreshed', lastRefreshAt: T0 });

    // the write guard refuses anything but the credentials file, and a symlinked file
    assert.equal(await store.write('file', null), false);
    fs.rmSync(file);
    fs.symlinkSync(path.join(dir, 'settings.json'), file);
    assert.equal(await store.write('file', doc()), false);
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), '{"keep":1}', 'never written through a link');
    // an absent file is never created
    fs.rmSync(file);
    assert.equal(await store.write('file', doc()), false);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- live-limits + app wiring

test('A28 live-limits: a poll that triggers the refresh fetches usage right away with the new token', async () => {
  const r = rig();
  const readings = [];
  const ll = createLiveLimits({
    now: () => r.clock.t, fetchJson: r.n.fetchJson, readClaudeToken: r.auth.getToken, readCodexToken: async () => null,
    enabled: { claude: true }, onReading: (p, reading) => readings.push([p, reading]),
  });
  await ll.poll('claude');
  assert.equal(r.n.posts.length, 1);
  assert.equal(r.n.gets.length, 1, 'usage polled in the same round');
  assert.equal(r.n.gets[0].url, CLAUDE_USAGE_URL);
  assert.equal(r.n.gets[0].init.headers.Authorization, `Bearer ${NEW_AT}`);
  assert.equal(readings.length, 1);
  assert.equal(ll.status().claude.state, 'ok');
  noSecrets(ll.status(), 'live status');
});

const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve(b));
  }).on('error', reject);
});

test('A28 app: an injected store is refreshed, health.claudeAuth reports it, no payload carries a token', { timeout: 30_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-auth-app-'));
  const k = keychain(doc({ expiresAt: Date.now() - 3_600_000 }));
  const writes = [];
  const store = {
    read: async () => ({ source: 'keychain', doc: k.doc() }),
    write: async (source, d) => { writes.push(source); k.text = JSON.stringify(d); return true; },
  };
  const n = net({ token: () => ({ status: 200, body: tokenBody() }) });
  let app;
  try {
    app = await startApp({ home, port: 0, notify: false, env: {}, fetchImpl: n.fetchImpl, claudeCredentialStore: store, credentialReaders: { codex: async () => null } });
    await app.livePoll;
    assert.equal(n.posts.length, 1);
    assert.deepEqual(writes, ['keychain']);
    assert.ok(n.gets.some((g) => g.url === CLAUDE_USAGE_URL && g.init.headers.Authorization === `Bearer ${NEW_AT}`));
    const h = JSON.parse(await getJson(app.port, '/api/health'));
    assert.equal(h.claudeAuth.enabled, true);
    assert.equal(h.claudeAuth.source, 'keychain');
    assert.equal(h.claudeAuth.tokenState, 'refreshed');
    assert.equal(typeof h.claudeAuth.lastRefreshAt, 'number');
    for (const p of ['/api/snapshot', '/api/health', '/api/limits', '/api/summary', '/api/stats']) noSecrets(await getJson(app.port, p), p);
  } finally {
    if (app) await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('A28 app: config claudeTokenRefresh:false, KULIS_CLAUDE_TOKEN_REFRESH=0, missing injection under test and demo keep it off', { timeout: 30_000 }, async () => {
  const cases = [
    { name: 'env', env: { KULIS_CLAUDE_TOKEN_REFRESH: '0' }, inject: true },
    { name: 'config', env: {}, inject: true, config: { network: { claudeTokenRefresh: false } } },
    { name: 'no write injection under node --test', env: {}, inject: false },
  ];
  for (const c of cases) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-auth-off-'));
    const k = keychain(doc({ expiresAt: Date.now() - 3_600_000 }));
    const n = net();
    let app;
    try {
      let limitsOverridePath;
      if (c.config) { limitsOverridePath = path.join(home, 'limits.json'); fs.writeFileSync(limitsOverridePath, JSON.stringify(c.config)); }
      const io = c.inject
        ? { claudeCredentialStore: { read: async () => ({ source: 'keychain', doc: k.doc() }), write: async () => { throw new Error('must not write'); } } }
        : { execFileImpl: k.exec }; // Keychain read only, no spawnImpl: refresh must stay off
      app = await startApp({ home, port: 0, notify: false, env: c.env, limitsOverridePath, fetchImpl: n.fetchImpl, credentialReaders: { codex: async () => null }, ...io });
      await app.livePoll;
      assert.equal(n.posts.length, 0, c.name);
      assert.equal(k.spawns.length, 0, c.name);
      const h = JSON.parse(await getJson(app.port, '/api/health'));
      assert.equal(h.claudeAuth.enabled, false, c.name);
      // Without an injected store the Keychain fake is only consulted on macOS (elsewhere the empty file store is).
      if (c.inject || process.platform === 'darwin') assert.equal(h.claudeAuth.tokenState, 'expired', c.name);
    } finally {
      if (app) await app.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-auth-demo-'));
  const n = net();
  let app;
  try {
    app = await startApp({ home, port: 0, notify: false, demo: true, seed: 1, env: {}, fetchImpl: n.fetchImpl, claudeCredentialStore: { read: async () => { throw new Error('demo must not read'); }, write: async () => false } });
    await app.livePoll;
    const h = JSON.parse(await getJson(app.port, '/api/health'));
    assert.deepEqual(h.claudeAuth, { enabled: false, source: null, tokenState: null, lastRefreshAt: null });
    assert.equal(n.posts.length, 0);
  } finally {
    if (app) await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('A28 web: claudeAuthText says one plain sentence per state and stays silent for a plain valid login', async () => {
  const { claudeAuthText } = await import('../web/lib/limits.js');
  const now = T0;
  assert.equal(claudeAuthText(null), null);
  assert.equal(claudeAuthText({ enabled: true, source: 'keychain', tokenState: 'valid', lastRefreshAt: null }, now), null);
  assert.match(claudeAuthText({ enabled: true, source: 'keychain', tokenState: 'refreshed', lastRefreshAt: now - 5 * MIN }, now), /renewed the expired Claude Code login .*Keychain/);
  const wf = claudeAuthText({ enabled: true, source: 'file', tokenState: 'write_failed', lastRefreshAt: now, warning: WRITE_WARNING }, now);
  assert.match(wf, /could not save it to ~\/\.claude\/\.credentials\.json/);
  assert.ok(wf.includes(WRITE_WARNING));
  assert.match(claudeAuthText({ enabled: true, source: 'keychain', tokenState: 'refresh_failed', reason: 'invalid_grant' }, now), /\/login/);
  assert.match(claudeAuthText({ enabled: false, source: 'keychain', tokenState: 'expired', reason: 'disabled' }, now), /renewal is off/);
  assert.match(claudeAuthText({ enabled: true, source: 'keychain', tokenState: 'expired', reason: 'refresh_token_expired' }, now), /\/login/);
});

test('R91-03 refreshing an unsaved held login whose response omits refresh_token keeps that token\'s own expiry', async () => {
  const second = { access_token: 'NEW-ACCESS-sentinel-a4', expires_in: 28_800 };
  const r = rig({ token: (n) => ({ status: 200, body: n === 1 ? tokenBody() : second }) });
  r.k.writeExit = 1; // the rotated login (NEW_RT, expiry T0 + 30 d) lives only in memory
  assert.equal((await r.auth.getToken()).token, NEW_AT);
  r.clock.t = T0 + 28_800_000 + MIN; // the held access token expired: refresh again with NEW_RT (writes still fail)
  assert.equal((await r.auth.getToken()).token, 'NEW-ACCESS-sentinel-a4');
  assert.equal(r.n.posts.length, 2);
  r.k.writeExit = 0; // the next write retry lands the held login
  r.clock.t += BACKOFF_MAX_MS;
  await r.auth.getToken();
  const o = r.k.doc().claudeAiOauth;
  assert.equal(o.refreshToken, NEW_RT);
  assert.equal(o.refreshTokenExpiresAt, T0 + 2_592_000_000);
});

// Quitting while the refresh POST runs: the server has rotated the refresh token, so close() must wait until the new
// login is stored, and no refresh may start afterwards.
test('close() waits for a running refresh to be stored and starts no new one', async () => {
  const k = keychain(doc());
  const store = createClaudeCredentialStore({ platform: 'darwin', execFileImpl: k.exec, spawnImpl: k.spawn, user: 'demo.user', home: '/nonexistent-home' });
  let posts = 0, answer, posted;
  const reached = new Promise((r) => { posted = r; });
  const auth = createClaudeAuth({ now: () => T0, store, refresh: true, fetchJson: () => {
    posts += 1;
    posted();
    return new Promise((r) => { answer = () => r({ ok: true, status: 200, json: tokenBody() }); });
  } });
  auth.getToken();
  await reached;
  await auth.close(20); // bounded while the server does not answer
  assert.equal(k.doc().claudeAiOauth.refreshToken, OLD_RT);
  setTimeout(answer, 30);
  await auth.close(10_000);
  assert.equal(k.doc().claudeAiOauth.refreshToken, NEW_RT);
  k.text = JSON.stringify(doc());
  await auth.getToken();
  assert.equal(posts, 1);
});

test('app.close(): a second caller waits for the same shutdown', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-close-'));
  try {
    const app = await startApp({ home, port: 0, notify: false, history: true });
    let done = false;
    const first = app.close().then(() => { done = true; });
    await app.close();
    await Promise.resolve();
    assert.equal(done, true);
    await first;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
