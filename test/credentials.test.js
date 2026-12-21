// A2: credential readers. Spec-only tests: injected execFileImpl, readFile and guard; no real Keychain or files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readClaudeToken, readCodexToken, jwtExpMs } from '../src/core/credentials.js';

const NOW = 1_800_000_000_000;
const home = '/home/demo';
// path.resolve: the readers resolve home first (on Windows /home/demo becomes <drive>:\home\demo).
const j = (...p) => path.join(path.resolve(home), ...p);
const SEC = ['/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 3000, maxBuffer: 256 * 1024 * 2 + 1024 }];
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (payload) => `${b64({ alg: 'none' })}.${typeof payload === 'string' ? payload : b64(payload)}.sig`;

/** Result usable both as a string and as {stdout}, for promise- or callback-style execFile mocks. */
const out = (s) => Object.assign(new String(s), { stdout: s });
function execOk(text) {
  const calls = [];
  const fn = (...args) => {
    calls.push(args);
    const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
    if (cb) { cb(null, out(text), ''); return undefined; }
    return Promise.resolve(out(text));
  };
  fn.calls = calls;
  return fn;
}
function execFail() {
  const calls = [];
  const fn = (...args) => {
    calls.push(args);
    const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
    const err = new Error('security: item not found');
    if (cb) { cb(err); return undefined; }
    return Promise.reject(err);
  };
  fn.calls = calls;
  return fn;
}
const claudeJson = (o = {}) => JSON.stringify({ claudeAiOauth: { accessToken: 'tok-claude', refreshToken: 'ref-x', expiresAt: NOW + 3_600_000, ...o } });
function files(map) {
  const reads = [];
  const guards = [];
  return {
    reads, guards,
    readFile: async (p) => { reads.push(p); if (!(p in map)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return map[p]; },
    guard: (id, p) => { guards.push([id, p]); },
  };
}

test('A2 darwin: execFileImpl called exactly once with the fixed security argv', async () => {
  const exec = execOk(claudeJson());
  const f = files({});
  const r = await readClaudeToken({ platform: 'darwin', execFileImpl: exec, readFile: f.readFile, guard: f.guard, home, now: () => NOW });
  assert.deepEqual(r, { token: 'tok-claude', expiresAt: NOW + 3_600_000 });
  assert.equal(exec.calls.length, 1);
  const [cmd, argv, opts] = exec.calls[0];
  assert.equal(cmd, SEC[0]);
  assert.deepEqual(argv, SEC[1]);
  assert.equal(opts.timeout, 3000);
  assert.equal(opts.maxBuffer, 256 * 1024 * 2 + 1024); // R26-03: reads back what a write accepts
  assert.equal(f.reads.length, 0, 'file must not be read when the Keychain works');
});

test('A2 darwin exec failure falls back to the credentials file through guard claude-credentials', async () => {
  const exec = execFail();
  const f = files({ [j('.claude', '.credentials.json')]: claudeJson({ accessToken: 'tok-file' }) });
  const r = await readClaudeToken({ platform: 'darwin', execFileImpl: exec, readFile: f.readFile, guard: f.guard, home, now: () => NOW });
  assert.equal(exec.calls.length, 1);
  assert.equal(r.token, 'tok-file');
  assert.ok(f.guards.some(([id, p]) => id === 'claude-credentials' && p === j('.claude', '.credentials.json')));
  assert.deepEqual(f.reads, [j('.claude', '.credentials.json')]);
});

test('A2 other platforms never call execFileImpl and read the file', async () => {
  for (const platform of ['linux', 'win32']) {
    const exec = execOk(claudeJson());
    const f = files({ [j('.claude', '.credentials.json')]: claudeJson({ accessToken: 'tok-file' }) });
    const r = await readClaudeToken({ platform, execFileImpl: exec, readFile: f.readFile, guard: f.guard, home, now: () => NOW });
    assert.equal(exec.calls.length, 0, platform);
    assert.equal(r.token, 'tok-file');
    assert.equal(f.guards[0][0], 'claude-credentials');
  }
});

test('A2 readClaudeToken returns null for expiry, bad json, missing token and guard denial', async () => {
  const run = (text, extra = {}) => readClaudeToken({ platform: 'linux', execFileImpl: execFail(), readFile: async () => text, guard: () => {}, home, now: () => NOW, ...extra });
  assert.equal(await run(claudeJson({ expiresAt: NOW + 30_000 })), null, 'expiresAt == now+30s is too close');
  assert.equal(await run(claudeJson({ expiresAt: NOW })), null);
  assert.equal(await run(claudeJson({ expiresAt: NOW - 1 })), null);
  assert.notEqual(await run(claudeJson({ expiresAt: NOW + 30_001 })), null);
  assert.equal(await run('{not json'), null);
  assert.equal(await run(''), null);
  assert.equal(await run(JSON.stringify({ claudeAiOauth: { expiresAt: NOW + 9e6 } })), null);
  assert.equal(await run(JSON.stringify({ claudeAiOauth: { accessToken: '', expiresAt: NOW + 9e6 } })), null);
  assert.equal(await run(JSON.stringify({})), null);
  assert.equal(await run('null'), null);
  const denied = Object.assign(new Error('denied'), { code: 'KULIS_DENIED' });
  assert.equal(await run(claudeJson(), { guard: () => { throw denied; } }), null);
});

test('A2 readClaudeToken: a Keychain payload that is bad json falls back or returns null, never throws', async () => {
  const f = files({});
  const r = await readClaudeToken({ platform: 'darwin', execFileImpl: execOk('garbage'), readFile: f.readFile, guard: f.guard, home, now: () => NOW });
  assert.equal(r, null);
});

test('A2 readClaudeToken never throws even when every dependency throws', async () => {
  const boom = () => { throw new Error('boom'); };
  const r = await readClaudeToken({ platform: 'darwin', execFileImpl: boom, readFile: boom, guard: boom, home, now: boom });
  assert.equal(r, null);
});

test('A2 jwtExpMs decodes exp seconds to ms and rejects junk', () => {
  assert.equal(jwtExpMs(jwt({ exp: 1_900_000_000 })), 1_900_000_000_000);
  for (const t of ['', 'abc', 'a.b', 'a.!!!.c', jwt('bm90anNvbg'), jwt({}), jwt({ exp: 'soon' }), jwt({ exp: null }), null, undefined, 5]) {
    assert.equal(jwtExpMs(t), null, String(t));
  }
});

test('A2 readCodexToken reads auth.json via guard codex-auth and returns expiry from the JWT', async () => {
  const exp = Math.floor((NOW + 3_600_000) / 1000);
  const auth = { tokens: { access_token: jwt({ exp }), account_id: 'acct-123', refresh_token: 'r' } };
  const f = files({ [j('.codex', 'auth.json')]: JSON.stringify(auth) });
  const r = await readCodexToken({ readFile: f.readFile, guard: f.guard, home, now: () => NOW });
  assert.equal(r.token, auth.tokens.access_token);
  assert.equal(r.accountId, 'acct-123');
  assert.equal(r.expiresAt, exp * 1000);
  assert.ok(f.guards.some(([id, p]) => id === 'codex-auth' && p === j('.codex', 'auth.json')));
  assert.deepEqual(Object.keys(r).sort(), ['accountId', 'expiresAt', 'token']);
});

test('A2 readCodexToken: missing account id gives accountId null', async () => {
  const exp = Math.floor((NOW + 3_600_000) / 1000);
  const f = files({ [j('.codex', 'auth.json')]: JSON.stringify({ tokens: { access_token: jwt({ exp }) } }) });
  const r = await readCodexToken({ readFile: f.readFile, guard: f.guard, home, now: () => NOW });
  assert.equal(r.accountId, null);
});

test('A2 readCodexToken returns null for expired, undecodable, malformed, missing and denied', async () => {
  const run = (text, extra = {}) => readCodexToken({ readFile: async () => text, guard: () => {}, home, now: () => NOW, ...extra });
  const exp = (ms) => jwt({ exp: Math.floor(ms / 1000) });
  assert.equal(await run(JSON.stringify({ tokens: { access_token: exp(NOW - 1000) } })), null);
  assert.equal(await run(JSON.stringify({ tokens: { access_token: exp(NOW) } })), null);
  assert.equal(await run(JSON.stringify({ tokens: { access_token: 'not-a-jwt' } })), null);
  assert.equal(await run(JSON.stringify({ tokens: { access_token: jwt({}) } })), null);
  assert.equal(await run(JSON.stringify({ tokens: {} })), null);
  assert.equal(await run('{bad'), null);
  assert.equal(await run(''), null);
  const denied = Object.assign(new Error('denied'), { code: 'KULIS_DENIED' });
  assert.equal(await run(JSON.stringify({ tokens: { access_token: exp(NOW + 9e6) } }), { guard: () => { throw denied; } }), null);
  assert.equal(await run(JSON.stringify({ tokens: { access_token: exp(NOW + 9e6) } }), { readFile: async () => { throw new Error('EACCES'); } }), null);
});

test('A2 neither reader leaks token text through thrown values or errors', async () => {
  const boom = () => { throw new Error('tok-claude leak'); };
  const a = await readClaudeToken({ platform: 'linux', readFile: boom, guard: () => {}, home, now: () => NOW });
  const b = await readCodexToken({ readFile: boom, guard: () => {}, home, now: () => NOW });
  assert.equal(a, null);
  assert.equal(b, null);
});
