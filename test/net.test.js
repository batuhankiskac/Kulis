// A1: the network boundary. Spec-only tests with an injected fetchImpl; nothing here touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchJson, HOSTS } from '../src/core/net.js';

const URL_OK = 'https://api.anthropic.com/api/oauth/usage';
const okImpl = (body, init = {}) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, ...init });

test('A1 HOSTS is the exact eight-host allowlist', () => {
  assert.deepEqual([...HOSTS], ['api.anthropic.com', 'api.github.com', 'chatgpt.com', 'opencode.ai', 'openrouter.ai', 'platform.claude.com', 'status.anthropic.com', 'status.openai.com']);
});

test('A1 success returns ok, status and parsed json', async () => {
  const r = await fetchJson(URL_OK, { fetchImpl: okImpl({ a: 1 }) });
  assert.deepEqual(r, { ok: true, status: 200, json: { a: 1 } });
});

test('A1 fetchImpl is always called with redirect:error and the given headers', async () => {
  let seen;
  await fetchJson(URL_OK, { headers: { 'x-test': 'v' }, fetchImpl: async (u, init) => { seen = { u, init }; return new Response('{}'); } });
  assert.equal(seen.init.redirect, 'error');
  assert.equal(seen.init.headers['x-test'] ?? new Headers(seen.init.headers).get('x-test'), 'v');
});

test('A1 non-https and non-allowlisted hosts are blocked without calling fetchImpl', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response('{}'); };
  const urls = [
    'http://api.anthropic.com/x', 'https://evil.example.com/x', 'https://api.anthropic.com.evil.com/x',
    'https://evilapi.anthropic.com/x', 'https://sub.api.anthropic.com/x', 'ftp://api.anthropic.com/x',
    'https://api.anthropic.com@evil.com/x', 'not a url', '', 'file:///etc/passwd', 'https://chatgpt.com.evil.io/',
  ];
  for (const u of urls) {
    const r = await fetchJson(u, { fetchImpl });
    assert.equal(r.ok, false, u);
    assert.equal(r.kind, 'blocked', u);
  }
  assert.equal(calls, 0);
});

test('A1 every allowlisted host is accepted over https', async () => {
  for (const h of HOSTS) {
    const r = await fetchJson(`https://${h}/x`, { fetchImpl: okImpl({}) });
    assert.equal(r.ok, true, h);
  }
});

test('A1 non-string url or missing options never throw', async () => {
  for (const u of [null, undefined, 42, {}, []]) {
    const r = await fetchJson(u);
    assert.equal(r.ok, false);
    assert.equal(r.kind, 'blocked');
  }
});

test('A1 timeout aborts and reports kind timeout', async () => {
  const fetchImpl = (u, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted secret-msg'), { name: 'AbortError' })));
  });
  const t0 = Date.now();
  const r = await fetchJson(URL_OK, { fetchImpl, timeoutMs: 30 });
  assert.deepEqual({ ok: r.ok, kind: r.kind }, { ok: false, kind: 'timeout' });
  assert.ok(Date.now() - t0 < 2000);
});

test('A1 a body over maxBytes is toolarge, a body at the limit is fine', async () => {
  const big = JSON.stringify({ pad: 'x'.repeat(500) });
  const r = await fetchJson(URL_OK, { fetchImpl: okImpl(big), maxBytes: 100 });
  assert.deepEqual({ ok: r.ok, kind: r.kind }, { ok: false, kind: 'toolarge' });
  const fits = await fetchJson(URL_OK, { fetchImpl: okImpl(big), maxBytes: big.length + 10 });
  assert.equal(fits.ok, true);
});

test('A1 a streamed body without content-length is still capped', async () => {
  const fetchImpl = async () => new Response(new ReadableStream({
    start(c) { for (let i = 0; i < 50; i++) c.enqueue(new TextEncoder().encode('x'.repeat(100))); c.close(); },
  }), { status: 200 });
  const r = await fetchJson(URL_OK, { fetchImpl, maxBytes: 1000 });
  assert.equal(r.kind, 'toolarge');
});

test('A1 non-2xx is http with status', async () => {
  for (const status of [400, 401, 403, 404, 429, 500, 503]) {
    const r = await fetchJson(URL_OK, { fetchImpl: async () => new Response('{"e":1}', { status }) });
    assert.equal(r.ok, false);
    assert.equal(r.kind, 'http');
    assert.equal(r.status, status);
  }
});

test('A1 Retry-After seconds is parsed into retryAfterS', async () => {
  const r = await fetchJson(URL_OK, { fetchImpl: async () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }) });
  assert.equal(r.kind, 'http');
  assert.equal(r.status, 429);
  assert.equal(r.retryAfterS, 120);
});

test('A1 a missing or garbage Retry-After yields no usable retryAfterS', async () => {
  for (const h of [undefined, 'soon', '-5']) {
    const r = await fetchJson(URL_OK, { fetchImpl: async () => new Response('{}', { status: 503, headers: h === undefined ? {} : { 'retry-after': h } }) });
    assert.equal(r.kind, 'http');
    assert.ok(r.retryAfterS === undefined || r.retryAfterS === null || (Number.isFinite(r.retryAfterS) && r.retryAfterS >= 0));
    if (h !== undefined) assert.ok(!(r.retryAfterS < 0));
  }
});

test('A1 invalid JSON is badjson', async () => {
  for (const body of ['not json', '{"a":', '']) {
    const r = await fetchJson(URL_OK, { fetchImpl: okImpl(body) });
    assert.deepEqual({ ok: r.ok, kind: r.kind }, { ok: false, kind: 'badjson' }, JSON.stringify(body));
  }
});

test('A1 a rejecting fetchImpl (including a refused redirect) is network and never throws', async () => {
  const r = await fetchJson(URL_OK, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual({ ok: r.ok, kind: r.kind }, { ok: false, kind: 'network' });
  const r2 = await fetchJson(URL_OK, { fetchImpl: () => { throw new Error('sync boom'); } });
  assert.equal(r2.ok, false);
  assert.equal(r2.kind, 'network');
});

test('A1 a result never contains the url, a header value or the error message', async () => {
  const U = 'https://api.anthropic.com/path-MARKER-9f2';
  const H = 'HEADER-SENTINEL-77';
  const M = 'ERRMSG-SENTINEL-55';
  const impls = [
    async () => { throw new Error(`${M} ${U} ${H}`); },
    async () => new Response('nope', { status: 200 }),
    async () => new Response(`{"x":"${M}"}`, { status: 500, headers: { 'retry-after': '3', 'x-echo': H } }),
    () => new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(M), { name: 'AbortError' })), 60)),
  ];
  for (const fetchImpl of impls) {
    const r = await fetchJson(U, { headers: { Authorization: H }, fetchImpl, timeoutMs: 20 });
    const s = JSON.stringify(r);
    for (const leak of [U, 'MARKER-9f2', H, M]) assert.ok(!s.includes(leak), `${leak} leaked in ${s}`);
  }
  const blocked = JSON.stringify(await fetchJson('https://evil.example.com/MARKER-9f2', { headers: { Authorization: H }, fetchImpl: okImpl({}) }));
  assert.ok(!blocked.includes('MARKER-9f2') && !blocked.includes(H) && !blocked.includes('evil.example.com'));
});
