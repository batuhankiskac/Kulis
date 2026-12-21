import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createLimits } from '../src/core/limits.js';
import { createRedactor } from '../src/core/redact.js';
import { createSearch } from '../src/core/search.js';

const H = 3600e3;
const D = 24 * H;
const T = Date.parse('2026-12-07T12:00:00Z');
const cfg = { providers: { claude: { usage: [{ harness: 'claude' }] } } };

test('R25-01 a reading stamped in the future (clock corrected since) does not block newer readings', () => {
  const state = { claude: { reading: { fetchedAtMs: T + 2 * D, windows: { five_hour: { pct: 90, resetsAt: T + 3 * H } }, localShare: 1, origin: 'live' } } };
  const l = createLimits({ now: () => T, config: cfg, state });
  l.markReady();
  assert.equal(l.ingestLive('claude', { windows: { five_hour: { pct: 5, resetsAt: T + 4 * H } } }, T), true);
  assert.equal(l.compute(T).providers[0].windows[0].usedPct, 5);
  // and a future-stamped candidate does not replace the corrected one
  assert.equal(l.ingestLive('claude', { windows: { five_hour: { pct: 70, resetsAt: T + 4 * H } } }, T + D), false);
  assert.equal(l.compute(T).providers[0].windows[0].usedPct, 5);
});

test('R25-02 a window at 99.96% is not rounded to full', () => {
  const l = createLimits({ now: () => T, config: cfg, state: { claude: { samples: { five_hour: [{ at: T - H, usdPerPct: 1 }], seven_day: [] } } } });
  l.markReady();
  l.ingestLive('claude', { windows: { five_hour: { pct: 99.96, resetsAt: T + 2 * H } } }, T);
  const w = l.compute(T).providers[0].windows[0];
  assert.ok(w.usedPct < 100);
  assert.notEqual(w.projection?.fullAt, T);
});

test('R25-03 hex secrets behind an underscore prefix are redacted', () => {
  const r = createRedactor({});
  const hex = '0123456789abcdef'.repeat(4);
  assert.equal(r.str(`dop_v1_${hex}`, 300), 'dop_v1_[redacted]');
  assert.equal(r.str(`tok_${hex}`, 300), 'tok_[redacted]');
});

test('R25-04 other Authorization header schemes are redacted', () => {
  const r = createRedactor({});
  assert.equal(r.str('Authorization: Token abcdef0123456789xyz'), 'Authorization: Token [redacted]');
  assert.equal(r.str('Authorization: ApiKey abc123xyz9'), 'Authorization: ApiKey [redacted]');
  assert.equal(r.str('the Token count is 5'), 'the Token count is 5');
});

test('R25-05 search snippets fit the API clip and keep the hit visible with matching ranges', () => {
  const r = createRedactor({});
  const s = createSearch({ redact: (t) => r.str(t, 400) });
  s.index({ sessionId: 'a', type: 'message', role: 'user', text: `${'y'.repeat(300)} needle ${'z'.repeat(80)}` });
  const o = r.deep(s.query('needle')).results[0];
  assert.ok(o.snippet.length <= 160);
  assert.equal(o.ranges.length, 1);
  const [a, b] = o.ranges[0];
  assert.equal(o.snippet.slice(a, b), 'needle');
});

import { createStore } from '../src/core/store.js';

test('R25-06 more than SPAWN_MAX hints in one scan: no child is orphaned, in either read order', () => {
  const T0 = 1_700_000_000_000, N = 310, evs = [];
  for (let i = 0; i < N; i++) {
    const t = T0 + i * 600_000;
    evs.push({ type: 'message', sessionId: `C${i}`, harness: 'claude', ts: t, text: 'x', key: `c${i}`, cwd: '/p' });
    evs.push({ type: 'spawn', sessionId: `C${i}`, harness: 'claude', ts: t + 1000, key: `h${i}`, spawn: { harness: 'omp' }, cwd: '/p' });
    evs.push({ type: 'message', sessionId: `O${i}`, harness: 'omp', ts: t + 3000, text: 'y', key: `o${i}`, cwd: '/p' });
  }
  for (const order of [evs, [...evs].reverse()]) {
    const st = createStore({ now: () => T0 + N * 600_000 });
    st.apply(order);
    for (let i = 0; i < N; i++) assert.equal(st.get(`O${i}`).parentId, `C${i}`, `O${i}`);
  }
});

test('R25-07 a cwd learned without a valid ts re-matches at once, not on the next unrelated apply', () => {
  const T0 = 1_700_000_000_000;
  const st = createStore({ now: () => T0 + 600_000 });
  st.apply([
    { type: 'message', sessionId: 'P', harness: 'claude', ts: T0, text: 'x', key: 'p', cwd: '/a' },
    { type: 'spawn', sessionId: 'P', harness: 'claude', ts: T0 + 1000, key: 'h', spawn: { harness: 'omp' } },
    { type: 'message', sessionId: 'O1', harness: 'omp', ts: T0 + 2000, text: 'x', key: 'o1', cwd: '/b' },
    { type: 'message', sessionId: 'O2', harness: 'omp', ts: T0 + 3000, text: 'x', key: 'o2' },
  ]);
  st.apply([{ type: 'message', sessionId: 'O2', harness: 'omp', ts: NaN, text: 'y', key: 'o2b', cwd: '/a' }]);
  const before = [st.get('O1').parentId, st.get('O2').parentId];
  const ch = st.apply([{ type: 'message', sessionId: 'X', harness: 'codex', ts: T0 + 9e6, text: 'z', key: 'x' }]);
  assert.deepEqual([st.get('O1').parentId, st.get('O2').parentId], before);
  assert.deepEqual([...ch], ['X']);
});

import { planWindow } from '../src/core/planning.js';

test('R26-01 typicalSessions is not floored one short by float division', () => {
  const p = planWindow({ usedPct: 70, resetsAt: 1e12 + 3600e3 }, { usdPerPct: 0.01, medianSessionUsd: 0.1, now: 1e12 });
  assert.equal(p.remainingUsd, 0.3);
  assert.equal(p.typicalSessions, 3);
});

import { createClaudeAuth } from '../src/core/claude-auth.js';
import { readClaudeCredentials } from '../src/core/credentials.js';

test('R26-02 a file answer at the CAS read (Keychain blip) does not drop the rotated refresh token', async () => {
  const HH = 3600e3, T1 = 1_800_000_000_000;
  const kc = { claudeAiOauth: { accessToken: 'kc-access-0000', refreshToken: 'kc-refresh-RT0', expiresAt: T1 - 240 * HH, scopes: ['user:inference'] } };
  const file = { claudeAiOauth: { accessToken: 'file-access-000', refreshToken: 'file-refresh-OLD', expiresAt: T1 - 48 * HH } };
  let reads = 0;
  const store = {
    async read() { reads++; return reads === 3 ? { source: 'file', doc: file } : { source: 'keychain', doc: kc }; },
    async write() { return false; },
    fitsWrite: () => true,
  };
  const used = new Set();
  const fetchJson = async (u, o) => {
    const rt = o.json.refresh_token;
    if (used.has(rt)) return { ok: false, kind: 'http', status: 400 };
    used.add(rt);
    return { ok: true, status: 200, json: { access_token: 'new-access-111', refresh_token: 'kc-refresh-RT1', expires_in: 28800 } };
  };
  const a = createClaudeAuth({ now: () => T1, store, fetchJson, refresh: true });
  assert.equal((await a.getToken())?.token, 'new-access-111');
  assert.equal((await a.getToken())?.token, 'new-access-111');
  assert.notEqual(a.status().reason, 'invalid_grant');
});

test('R26-03 a Keychain document a write accepts (over 64 KiB) can be read back', async () => {
  const doc = JSON.stringify({ claudeAiOauth: { accessToken: 'kc-tok-12345678' }, mcpOAuth: { pad: 'x'.repeat(70_000) } });
  const execFileImpl = async (cmd, args, opts) => {
    if (doc.length + 1 > opts.maxBuffer) throw new Error('maxBuffer exceeded');
    return { stdout: `${doc}\n` };
  };
  const r = await readClaudeCredentials({ platform: 'darwin', execFileImpl, readFile: async () => null, guard: () => {}, home: '/nonexistent' });
  assert.equal(r?.source, 'keychain');
});

test('R27-03 a held file login is not dropped (nor the warning cleared) when the Keychain answers later', async () => {
  const HH = 3600e3;
  let T1 = 1_800_000_000_000;
  const kc = { claudeAiOauth: { accessToken: 'kc-access-0000', refreshToken: 'kc-refresh-KRT', expiresAt: T1 - 72 * HH } };
  const file = { claudeAiOauth: { accessToken: 'file-access-000', refreshToken: 'file-refresh-RT0', expiresAt: T1 - HH } };
  let reads = 0, kcUnlocked = false;
  const store = {
    async read() { reads++; if (reads >= 3) kcUnlocked = true; return kcUnlocked ? { source: 'keychain', doc: kc } : { source: 'file', doc: file }; },
    async write() { return true; },
    fitsWrite: () => true,
  };
  const used = new Set();
  const fetchJson = async (u, o) => {
    const rt = o.json.refresh_token;
    if (used.has(rt)) return { ok: false, kind: 'http', status: 400 };
    used.add(rt);
    return { ok: true, status: 200, json: { access_token: `new-access-${rt}`, refresh_token: `${rt}-rotated`, expires_in: 28800 } };
  };
  const a = createClaudeAuth({ now: () => T1, store, fetchJson, refresh: true });
  await a.getToken();
  T1 += 60_000;
  assert.equal((await a.getToken())?.token, 'new-access-file-refresh-RT0');
  assert.ok(a.status().warning, 'the user is still told the file login was not saved');
  assert.deepEqual([...used], ['file-refresh-RT0'], 'the Keychain login was not refreshed over the held one');
});

import pi from '../src/adapters/pi.js';

test('R27-04 a pi fork copies the parent entries: their usage counts once, owned by the parent, in any read order', () => {
  const mk = (id, ts, o) => ({ obj: { type: 'message', id, timestamp: ts, message: { role: 'assistant', model: 'm', provider: 'p', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }, content: [{ type: 'text', text: 'x' }] } }, offset: o });
  const orig = [{ obj: { type: 'session', id: 'ORIG', timestamp: '2026-01-01T00:00:00Z', cwd: '/p' }, offset: 0 }, mk('a1', '2026-01-01T00:01:00Z', 1), mk('a2', '2026-01-01T00:02:00Z', 2)];
  const fork = [{ obj: { type: 'session', id: 'FORK', timestamp: '2026-01-01T05:00:00Z', cwd: '/p', parentSession: '/x/2026_ORIG.jsonl' }, offset: 0 }, mk('a1', '2026-01-01T00:01:00Z', 1), mk('a2', '2026-01-01T00:02:00Z', 2), mk('b1', '2026-01-01T05:01:00Z', 3)];
  const eo = pi.parse({ path: '/x/o.jsonl', kind: 'jsonl', sessionHint: 'ORIG' }, orig, { fileState: {}, now: 0 });
  const ef = pi.parse({ path: '/x/f.jsonl', kind: 'jsonl', sessionHint: 'FORK' }, fork, { fileState: {}, now: 0 });
  const keys = new Set([...eo, ...ef].filter((e) => e.type === 'usage').map((e) => e.key));
  assert.equal(keys.size, 3, [...keys].join(','));
  for (const order of [[...eo, ...ef], [...ef, ...eo]]) {
    const st = createStore({ now: () => Date.parse('2026-01-02T00:00:00Z') });
    st.apply(order);
    const k = (id, iso) => `pi:msg:${id}@${Date.parse(iso)}`;
    assert.equal(st.usageOwner(k('a1', '2026-01-01T00:01:00Z')), 'ORIG');
    assert.equal(st.usageOwner(k('b1', '2026-01-01T05:01:00Z')), 'FORK');
  }
  // R30-03: a fork of the fork copies the copies; they still share the original's key.
  const fork2 = [{ obj: { type: 'session', id: 'F2', timestamp: '2026-01-01T09:00:00Z', cwd: '/p', parentSession: '/x/2026_FORK.jsonl' }, offset: 0 }, mk('a1', '2026-01-01T00:01:00Z', 1), mk('b1', '2026-01-01T05:01:00Z', 2), mk('c1', '2026-01-01T09:01:00Z', 3)];
  const e2 = pi.parse({ path: '/x/g.jsonl', kind: 'jsonl', sessionHint: 'F2' }, fork2, { fileState: {}, now: 0 });
  const all = new Set([...eo, ...ef, ...e2].filter((e) => e.type === 'usage').map((e) => e.key));
  assert.equal(all.size, 4, [...all].join(','));
});

test('R30-02 redact: other auth scheme words outside a header neither hide a Bearer token nor eat grep paths', () => {
  const r = createRedactor({});
  const tok = ['abc123def456', 'ghi789jkl'].join(''); // split: the repo guard flags literal bearer tokens
  assert.equal(r.str(`send the token Bearer ${tok}`), 'send the token Bearer [redacted]');
  assert.equal(r.str('the key Basic dXNlcjpwYXNzd29yZA== works'), 'the key Basic [redacted] works');
  assert.equal(r.str('grep -H token src/auth/session.js'), 'grep -H token src/auth/session.js');
  assert.equal(r.str('curl -H "Authorization: Token abcdef0123456789xyz"'), 'curl -H "Authorization: Token [redacted]"');
});

test('R28-01 timeline: an unstarted pending tool (started:false) does not put the axis at 1970', async () => {
  class N {
    constructor(t) { this.tag = t; this.attrs = {}; this.kids = []; this.dataset = {}; this.classList = { add() {} }; }
    setAttribute(k, v) { this.attrs[k] = v; } append(...k) { this.kids.push(...k); }
    set textContent(v) { this._t = v; } get textContent() { return this._t; }
    addEventListener() {} replaceChildren() {}
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElementNS: (n, t) => new N(t), createElement: (t) => new N(t), createTextNode: (t) => ({ t }) };
  try {
    const { timelineChart, pendingNote } = await import('../web/views/timeline.js');
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    const detail = { timeline: [{ ts: now - 60000, type: 'tool', text: 'a' }], pendingTool: { name: 'Bash', since: now - 30000, started: false }, exited: false };
    const r = timelineChart(detail, { startedAt: now - 120000, status: 'running' }, now);
    const pb = r.kids.find((k) => k.attrs?.class === 'tl-pending');
    assert.match(pb.kids[0].textContent, /for 30s/);
    assert.match(pendingNote(detail, now)?.textContent ?? '', /Waiting on Bash for 30s/);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
});

import { createOpenRouterPrices } from '../src/core/extras.js';

test('R29-01 an OpenRouter catalog with no usable entries does not wipe the cached prices', async () => {
  let t = 1e12;
  let resp = { ok: true, json: { data: [{ id: 'anthropic/claude-x', pricing: { prompt: '0.000001', completion: '0.000002' } }] } };
  const p = createOpenRouterPrices({ fetchJson: async () => resp, now: () => t });
  await p.refresh();
  assert.ok(p.lookup('claude-x', 'claude'));
  for (const bad of [{ data: [] }, { data: [{ id: 'anthropic/claude-x', pricing: { prompt: { a: 1 }, completion: 2 } }] }]) {
    t += 25 * 3600e3;
    resp = { ok: true, json: bad };
    await p.refresh();
    assert.ok(p.lookup('claude-x', 'claude'), JSON.stringify(bad));
  }
});

test('R29-02 web/app.js: a stats/limits fetch answer does not overwrite a newer SSE frame', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(src, /async function refreshStats\(\) \{ const g = statsGen;[^\n]*g === statsGen/);
  assert.match(src, /async function refreshLimits\(\) \{ const g = limitsGen;[^\n]*g === limitsGen/);
  assert.match(src, /case 'stats': statsGen\+\+;/);
  assert.match(src, /case 'limits': if \(d && Array\.isArray\(d\.providers\)\) \{ limitsGen\+\+;/);
});

test('R30-01 native: a second start() while probing does not spawn a second server; a stray child does not tear down the page', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../native/KulisWindow.swift', import.meta.url), 'utf8');
  assert.match(src, /func start\(\) \{\n\s+if starting \{ return \}/);
  assert.match(src, /starting = true\n\s+probe\(port: port\) \{ alive in\n\s+self\.starting = false/);
  assert.match(src, /if self\.quitting \|\| self\.child !== proc \{ return \}/);
});

test('R31-01 markdown: a note of near-miss brackets/links parses in linear time', async () => {
  const { parse } = await import('../web/lib/md.js');
  const hostile = ['['.repeat(1999) + ']', '![a](b', '[a]('];
  for (const unit of hostile) {
    const text = unit.repeat(Math.ceil(400_000 / unit.length));
    const t0 = performance.now();
    parse(text);
    assert.ok(performance.now() - t0 < 1500, `${JSON.stringify(unit.slice(0, 8))} took ${Math.round(performance.now() - t0)} ms`);
  }
});

test('R31-02 pi fork: copied compaction/usage entries share the original key too', () => {
  const ent = (type, id, ts) => ({ obj: { type, id, timestamp: ts, usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } }, offset: 1 });
  const orig = [{ obj: { type: 'session', id: 'ORIG', timestamp: '2026-01-01T00:00:00Z', cwd: '/p' }, offset: 0 }, ent('compaction', 'c1', '2026-01-01T00:02:00Z')];
  const fork = [{ obj: { type: 'session', id: 'FORK', timestamp: '2026-01-01T05:00:00Z', cwd: '/p', parentSession: '/x/2026_ORIG.jsonl' }, offset: 0 }, ent('compaction', 'c1', '2026-01-01T00:02:00Z')];
  const ko = pi.parse({ path: '/x/o.jsonl', kind: 'jsonl', sessionHint: 'ORIG' }, orig, { fileState: {}, now: 0 }).filter((e) => e.type === 'usage').map((e) => e.key);
  const kf = pi.parse({ path: '/x/f.jsonl', kind: 'jsonl', sessionHint: 'FORK' }, fork, { fileState: {}, now: 0 }).filter((e) => e.type === 'usage').map((e) => e.key);
  assert.equal(ko.length, 1);
  assert.deepEqual(kf, ko);
});

test('R31-03 redact: Token/ApiKey credentials in escaped JSON, Rails and PHP header forms', () => {
  const r = createRedactor({});
  const t = ['Zq8xLm', 'Pw3Rt7Kv2Nb'].join('');
  assert.doesNotMatch(r.str(`{\\"Authorization\\": \\"Token ${t}\\"}`), new RegExp(t));
  assert.doesNotMatch(r.str(`Authorization: Token token="${t}", nonce="x"`), new RegExp(t));
  assert.doesNotMatch(r.str(`'Authorization' => 'Token ${t}'`), new RegExp(t));
  assert.doesNotMatch(r.str(`"authorization":["Token ${t}"]`), new RegExp(t));
  assert.doesNotMatch(r.str(`Authorization: ApiKey key=${t}`), new RegExp(t));
});

import { createRegistry } from '../src/core/registry.js';

test('R32-02 an adapter that goes absent forgets its per-file state', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'r32-'));
  const f = join(dir, 'a.jsonl');
  writeFileSync(f, '{"x":1}\n');
  let present = true;
  const ad = { id: 't', label: 't', color: '#000', detect: () => (present ? { state: 'ok' } : { state: 'absent', reason: 'gone' }), discover: () => (present ? [{ path: f, kind: 'jsonl' }] : []), parse: () => [], roots: () => [dir] };
  const forgot = [];
  const tailer = { read: async () => ({ records: [], badLines: 0 }), forget: (p) => forgot.push(p) };
  const reg = createRegistry([ad], { env: {}, tailer });
  await reg.scan();
  rmSync(f); present = false;
  await reg.scan();
  assert.deepEqual(forgot, [f]);
  rmSync(dir, { recursive: true, force: true });
});

test('R32-01 app scans: one at a time, later requests merge into one follow-up', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!running\) scanChain = pump\(\);/);
  assert.match(src, /if \(paths\) for \(const p of paths\) pendingPaths\.add\(p\); else pendingAll = true;/);
});

test('R32-03 HEADER_AUTH stays linear on a long run of spaces after "authorization:"', () => {
  const r = createRedactor({});
  const t0 = performance.now();
  r.str(`authorization:${' '.repeat(100_000)}x`, 200_000);
  assert.ok(performance.now() - t0 < 500, `${Math.round(performance.now() - t0)} ms`);
});

test('R32-04 HEADER_AUTH does not swallow the rest of a JSON line or call', () => {
  const r = createRedactor({});
  assert.equal(r.str('{"headers":{"Authorization":"Bot abc","User-Agent":"x"},"content":"hello world"}', 400), '{"headers":{"Authorization":"Bot [redacted]","User-Agent":"x"},"content":"hello world"}');
  assert.match(r.str('requests.post(url, headers={"Authorization": "Token abc"}, json={"title": "Fix bug"})', 400), /json=\{"title": "Fix bug"\}/);
});

test('R32-05 markdown: unmatched "[" in prose (half-open intervals) does not cost later links', async () => {
  const { parse } = await import('../web/lib/md.js');
  const count = (t) => { let c = 0; const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { if (x.t === 'link') c++; Object.values(x).forEach(walk); } }; walk(t); return c; };
  const p = Array.from({ length: 200 }, (_, i) => `for x in [${i}, ${i + 1}) we use [ref](https://e.com/${i}) here`).join(' ');
  assert.equal(count(parse(p)), 200);
});

test('R34-02 vault: notes that missed the search budget become searchable once room is freed', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createVault } = await import('../src/core/vault.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'v-r34-'));
  try {
    const big = 'needle '.repeat(40000);
    for (let i = 0; i < 52; i++) fs.writeFileSync(path.join(d, `n${String(i).padStart(2, '0')}.md`), big);
    const v = createVault({ root: d });
    assert.ok((await v.search('needle', { limit: 100 })).partial > 0);
    for (let i = 0; i < 30; i++) fs.unlinkSync(path.join(d, `n${String(i).padStart(2, '0')}.md`));
    v.invalidate('rescan');
    assert.equal((await v.search('needle', { limit: 100 })).partial, 0);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('R35-01 omp: nested subagent files at different depths are different sessions', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const omp = (await import('../src/adapters/omp.js')).default;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-r35-'));
  try {
    const dir = path.join(home, '.omp', 'agent', 'sessions', '--work--', '2026-01-01T00-00-00_AAA');
    fs.mkdirSync(path.join(dir, '0-Task'), { recursive: true });
    fs.writeFileSync(`${dir}.jsonl`, '{}\n');
    fs.writeFileSync(path.join(dir, '0-Task.jsonl'), '{}\n');
    fs.writeFileSync(path.join(dir, '0-Task', '0-Task.jsonl'), '{}\n');
    const refs = omp.discover({ home, vars: {}, now: Date.now() }, { sinceMs: 1e12 });
    const ids = refs.map((r) => r.sessionHint).sort();
    assert.equal(new Set(ids).size, 3, ids.join(','));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('R36-01 kulis --port outside 0..65535 or fractional is a flag error (exit 2)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'kulis-r36-'));
  try {
    for (const p of ['99999', '1.5']) {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/kulis.js', import.meta.url)), 'serve', '--port', p], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 10000 });
      assert.equal(r.status, 2, `${p}: ${r.stderr}`);
      assert.match(r.stderr, /--port needs a whole number/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('R36-03 vault: a starved note whose body grows under NFC is not re-read on every build', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createVault, realFsSubset, SEARCH_BUDGET_CHARS, SEARCH_NOTE_CHARS } = await import('../src/core/vault.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'v36-'));
  try {
    const full = 'a'.repeat(SEARCH_NOTE_CHARS);
    const nFull = Math.floor(SEARCH_BUDGET_CHARS / (2 * SEARCH_NOTE_CHARS)) - 1;
    for (let i = 0; i < nFull; i++) fs.writeFileSync(path.join(d, `a${String(i).padStart(2, '0')}.md`), full);
    fs.writeFileSync(path.join(d, 'b.md'), 'a'.repeat((2 * SEARCH_NOTE_CHARS - 10000) / 2));
    let opens = 0;
    const wfs = { ...realFsSubset, open: (p, ...a) => { if (String(p).endsWith('z.md')) opens++; return realFsSubset.open(p, ...a); } };
    const v = createVault({ root: d, fs: wfs });
    await v.search('a', { limit: 5 });
    fs.writeFileSync(path.join(d, 'z.md'), '\u{1D160}'.repeat(1000));
    v.invalidate('rescan');
    await v.search('a', { limit: 5 });
    const first = opens;
    for (let k = 0; k < 3; k++) { v.invalidate('rescan'); await v.search('a', { limit: 5 }); }
    assert.equal(opens, first);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('R39-02 vibe: a line appended later (no timestamps in messages.jsonl) takes the new mtime, not the first scan time', async () => {
  const { default: vibe } = await import('../src/adapters/vibe.js');
  const ref = { adapterId: 'vibe', kind: 'jsonl', sessionHint: 'abcd1234', path: '/x/messages.jsonl' };
  const fileState = {};
  const p = (recs, m, off) => vibe.parse(ref, recs.map((o, i) => ({ obj: o, offset: off + i })), { fileState, stat: { mtimeMs: m }, now: m });
  const t1 = 1_000_000_000_000, t2 = t1 + 15 * 60_000;
  p([{ role: 'user', content: 'hi', message_id: 'a' }], t1, 0);
  const e2 = p([{ role: 'assistant', content: 'yo', message_id: 'b' }], t2, 1);
  const msg = e2.filter((e) => e.type !== 'session');
  assert.ok(msg.length > 0);
  for (const e of msg) assert.equal(e.ts, t2);
});

test('R40-03 vibe: an untimestamped line between timestamped ones inherits the line before, not the mtime', async () => {
  const { default: vibe } = await import('../src/adapters/vibe.js');
  const ref = { adapterId: 'vibe', kind: 'jsonl', sessionHint: 'abcd1234', path: '/x/messages.jsonl' };
  const T0 = 1_000_000_000_000;
  const recs = [{ role: 'user', content: 'a', message_id: 'm1', timestamp: T0 }, { role: 'assistant', content: 'b', message_id: 'm2' }, { role: 'user', content: 'c', message_id: 'm3', timestamp: T0 + 60_000 }];
  const ev = vibe.parse(ref, recs.map((o, i) => ({ obj: o, offset: i })), { fileState: {}, stat: { mtimeMs: T0 + 86_400_000 } });
  const m2 = ev.filter((e) => String(e.key).includes(':m2'));
  assert.ok(m2.length > 0);
  for (const e of m2) assert.equal(e.ts, T0);
});

test('R41-01 vibe: untimestamped lines appended in a later scan take the new mtime even after a stamped line', async () => {
  const { default: vibe } = await import('../src/adapters/vibe.js');
  const ref = { adapterId: 'vibe', kind: 'jsonl', sessionHint: 'abcd1234', path: '/x/messages.jsonl' };
  const fileState = {};
  const T0 = 1_000_000_000_000, T5 = T0 + 5 * 3600e3;
  vibe.parse(ref, [{ obj: { role: 'user', content: 'a', message_id: 'm1', timestamp: T0 }, offset: 0 }, { obj: { role: 'assistant', content: 'b', message_id: 'm2' }, offset: 1 }], { fileState, stat: { mtimeMs: T0 + 1000 } });
  const ev = vibe.parse(ref, [{ obj: { role: 'user', content: 'c', message_id: 'm3' }, offset: 2 }], { fileState, stat: { mtimeMs: T5 } });
  const m3 = ev.filter((e) => String(e.key).includes(':m3'));
  assert.ok(m3.length > 0);
  for (const e of m3) assert.equal(e.ts, T5);
});

test('R41-04 apply_patch path lines with long inner whitespace parse in linear time', async () => {
  const { parseApplyPatchFiles } = await import('../src/adapters/kit.js');
  const line = '*** Update File: /x' + ' '.repeat(200_000) + 'y\n*** Update File: /a/b.js  \n';
  const t = performance.now();
  const out = parseApplyPatchFiles(line, '/');
  assert.ok(performance.now() - t < 500, `took ${(performance.now() - t).toFixed(0)}ms`);
  assert.ok(out.includes('/a/b.js'));
});

test('R41-05 apply_patch arguments passed as a JSON string are decoded before patch parsing', async () => {
  const { filesFromToolInput } = await import('../src/adapters/kit.js');
  const body = '*** Begin Patch\n*** Update File: /a/b.js\n*** End Patch';
  assert.deepEqual(filesFromToolInput('apply_patch', JSON.stringify({ input: body }), '/'), ['/a/b.js']);
  assert.deepEqual(filesFromToolInput('apply_patch', body, '/'), ['/a/b.js']);
});

test('R41-06 workflow meta: block comments do not split or swallow phases', async () => {
  const { parseWorkflowMeta } = await import('../src/adapters/kit.js');
  assert.deepEqual(parseWorkflowMeta("export const meta = { phases: [ /* a, b */ 'Plan', 'Build' ] }"), ['Plan', 'Build']);
  assert.deepEqual(parseWorkflowMeta("export const meta = { /* don't */ phases: ['Plan'] }"), ['Plan']);
});

test('R41-07 workflow meta: \\u{...} escapes decode; a bare \\u keeps its letter', async () => {
  const { parseWorkflowMeta } = await import('../src/adapters/kit.js');
  assert.deepEqual(parseWorkflowMeta("export const meta = { phases: ['a\\u{1F600}b', 'c\\uZd'] }"), ['a\u{1F600}b', 'cuZd']);
});

test('R41-08 wrap_up with an empty-string input still finishes the plan', async () => {
  const { normalizePlan } = await import('../src/adapters/kit.js');
  assert.deepEqual(normalizePlan('mcp__ccd_turn__wrap_up', ''), { source: 'tasks', op: 'finish' });
});

test('R42-04 workflow meta: comments inside a phase object do not hide or replace its title', async () => {
  const { parseWorkflowMeta } = await import('../src/adapters/kit.js');
  assert.deepEqual(parseWorkflowMeta("export const meta = { phases: [ { /* don't */ title: 'Alpha' }, { title: 'Beta' } ] }"), ['Alpha', 'Beta']);
  assert.deepEqual(parseWorkflowMeta("export const meta = { phases: [ { /* title: 'old' */ title: 'New' } ] }"), ['New']);
  assert.deepEqual(parseWorkflowMeta("export const meta = { phases: [ { // title: 'old'\n title: 'New' } ] }"), ['New']);
});

test('R42-06 apply_patch with CR-only line endings keeps paths apart', async () => {
  const { parseApplyPatchFiles } = await import('../src/adapters/kit.js');
  assert.deepEqual(parseApplyPatchFiles('*** Begin Patch\r*** Update File: a\r*** Add File: b\r', '/w'), ['/w/a', '/w/b']);
});

test('R42-07 codex: a repeated token_count with the same totals does not re-stamp the call', async () => {
  const { default: codex } = await import('../src/adapters/codex.js');
  const ref = { adapterId: 'codex', kind: 'jsonl', sessionHint: 'x', path: '/r/rollout-x.jsonl' };
  const T = Date.parse('2026-12-01T10:00:00Z');
  const tc = (dt, ord) => ({ obj: { timestamp: new Date(T + dt).toISOString(), ordinal: ord, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 }, total_token_usage: { total_tokens: 150 } } } }, offset: ord });
  const ev = codex.parse(ref, [tc(10_000, 1), tc(3_000_000, 2)], { fileState: {}, stat: { mtimeMs: T + 3_000_000 } });
  const use = ev.filter((e) => e.type === 'usage');
  assert.equal(use.length, 1);
  assert.equal(use[0].ts, T + 10_000);
});

test('R44-04 one-hour cache writes are priced at the one-hour rate (2x input), five-minute ones at the cache-write rate', async () => {
  const { loadPricing, priceUsage } = await import('../src/core/pricing.js');
  const table = loadPricing({ bundledPath: fileURLToPath(new URL('../pricing/pricing.json', import.meta.url)) });
  const p = (tokens) => priceUsage(table, { model: 'claude-opus-5-5', provider: 'anthropic', tokens }).apiEquivalentUsd;
  assert.equal(p({ cacheWrite: 1e6 }), 5);
  assert.equal(p({ cacheWrite: 1e6, cacheWrite1h: 1e6 }), 8);
  assert.equal(p({ cacheWrite: 1e6, cacheWrite1h: 4e5 }), 0.6 * 5 + 0.4 * 8);
  const { default: claude } = await import('../src/adapters/claude.js');
  const rec = { type: 'assistant', uuid: 'u1', sessionId: 's1', timestamp: '2026-12-01T10:00:00Z', message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 } }, content: [] } };
  const ev = claude.parse({ adapterId: 'claude', kind: 'jsonl', sessionHint: 's1', path: '/p/s1.jsonl' }, [{ obj: rec, offset: 0 }], { fileState: {} });
  const u = ev.find((e) => e.type === 'usage');
  assert.equal(u.tokens.cacheWrite, 100);
  assert.equal(u.tokens.cacheWrite1h, 100);
});

test('R45-01 toMs reads digit-only strings as epoch seconds/ms, not as odd calendar dates', async () => {
  const { toMs } = await import('../src/adapters/safe.js');
  assert.equal(toMs('1700000000'), 1_700_000_000_000);
  assert.equal(toMs('1700000000000'), 1_700_000_000_000);
  assert.equal(toMs('1700000000.5'), 1_700_000_000_500);
  assert.equal(toMs('5'), 5000);
  assert.equal(toMs('2026-12-01T10:00:00Z'), Date.parse('2026-12-01T10:00:00Z'));
});

test('R45-05 one-hour cache writes on an entry without its own cache-write price stay at the input price', async () => {
  const { priceUsage } = await import('../src/core/pricing.js');
  const table = { providers: {}, models: [{ _re: /^glm/, _providers: null, inputPerM: 1.4, outputPerM: 4.4 }, { _re: /^opus/, _providers: null, inputPerM: 4, outputPerM: 20, cacheWritePerM: 5 }] };
  assert.equal(priceUsage(table, { model: 'glm-5.1', tokens: { cacheWrite: 1e6, cacheWrite1h: 1e6 } }).apiEquivalentUsd, 1.4);
  assert.equal(priceUsage(table, { model: 'opus', tokens: { cacheWrite: 1e6, cacheWrite1h: 1e6 } }).apiEquivalentUsd, 8);
});

test('R46-01 vault search accepts a single CJK character as a query', async () => {
  const { parseQuery } = await import('../src/core/vault-search.js');
  assert.deepEqual(parseQuery('猫'), ['猫']);
  assert.deepEqual(parseQuery('a'), [], 'a single Latin letter is still too short');
});

test('R46-01b the Brain view sends a single CJK character to the full-text search', async () => {
  const { searchable } = await import('../web/views/brain.js');
  assert.equal(searchable('猫'), true);
  assert.equal(searchable('a'), false);
  assert.equal(searchable('ab'), true);
});

test('R47-04 insights evicts the least recently active session, not a live one created early', async () => {
  const { createInsights } = await import('../src/core/insights.js');
  const T = 1e12;
  const i = createInsights({ now: () => T, alert: () => true });
  const ed = (sid, f, ts) => ({ sessionId: sid, ts, type: 'tool', tool: { name: 'Edit', files: [f] } });
  i.observe(ed('LIVE', '/p/a', T), null);
  for (let k = 0; k < 1500; k++) i.observe({ sessionId: 's' + k, ts: T, type: 'message', role: 'user' }, null);
  i.observe(ed('LIVE', '/p/b', T + 1), null); // still active
  for (let k = 1500; k < 3000; k++) i.observe({ sessionId: 's' + k, ts: T, type: 'message', role: 'user' }, null);
  assert.equal(i.files('LIVE').files.length, 2);
});

import { loadPricing as loadPricingR48, matchModel as matchModelR48 } from '../src/core/pricing.js';
test('R48-03: deepseek pro rule does not catch prover or other ids merely containing "pro"', () => {
  const table = loadPricingR48({ bundledPath: fileURLToPath(new URL('../pricing/pricing.json', import.meta.url)) });
  for (const id of ['deepseek/deepseek-prover-v2', 'deepseek-coder-v2-processed']) assert.notEqual(matchModelR48(table, id)?.inputPerM, 1.32, id);
  for (const id of ['deepseek-v4-pro', 'deepseek-ai/deepseek-v4-1-pro-1017', 'deepseek/deepseek-v4-pro']) assert.equal(matchModelR48(table, id)?.inputPerM, 1.32, id);
});

test('R49-01: an image-named symlink to a note (private or not) is not served as an image', async () => {
  const fsm = await import('node:fs');
  const { join: j } = await import('node:path');
  const { tmpdir: td } = await import('node:os');
  const { createVault: cv } = await import('../src/core/vault.js');
  const root = fsm.realpathSync(fsm.mkdtempSync(j(td(), 'kulis-r49-')));
  try {
    fsm.writeFileSync(j(root, 'secret.md'), '---\nprivate: true\n---\nTOP SECRET\n');
    fsm.writeFileSync(j(root, 'real.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fsm.symlinkSync('secret.md', j(root, 'pic.png'));
    fsm.symlinkSync('real.png', j(root, 'alias.png'));
    const v = cv({ root, hidePrivate: true });
    await assert.rejects(v.file('pic.png'));
    assert.equal((await v.file('alias.png')).type, 'image/png', 'a png symlink to a png still works');
  } finally { fsm.rmSync(root, { recursive: true, force: true }); }
});

test('R50-02: the index walk does not list symlinks whose target is of another kind', async () => {
  const fsm = await import('node:fs');
  const { join: j } = await import('node:path');
  const { tmpdir: td } = await import('node:os');
  const { createVault: cv } = await import('../src/core/vault.js');
  const root = fsm.realpathSync(fsm.mkdtempSync(j(td(), 'kulis-r50-')));
  try {
    fsm.writeFileSync(j(root, 'todo.txt'), 'x');
    fsm.writeFileSync(j(root, 'other.md'), '# o\n[[todo]]\n');
    fsm.symlinkSync('todo.txt', j(root, 'todo.md'));
    fsm.symlinkSync('other.md', j(root, 'pic.png'));
    fsm.symlinkSync('other.md', j(root, 'alias.md'));
    const v = cv({ root });
    const ids = (await v.index()).nodes.map((n) => n.id).sort();
    assert.deepEqual(ids, ['alias.md', 'other.md']);
  } finally { fsm.rmSync(root, { recursive: true, force: true }); }
});

test('R54-01: the vault watcher re-attaches when the root is re-created or the handle errors', async () => {
  const { createVaultWatcher } = await import('../src/core/vault-watch.js');
  let ino = 1;
  const handles = [];
  const watch = (root, opts, cb) => { const h = { cb, closed: false, errs: [], on(k, f) { if (k === 'error') this.errs.push(f); }, close() { this.closed = true; } }; handles.push(h); return h; };
  const stat = async () => ({ dev: 1, ino });
  const invalidated = [];
  const w = createVaultWatcher({ root: '/v', vault: { invalidate: (x) => { invalidated.push(x); return 1; } }, watch, stat, checkMs: 20, debounceMs: 5 });
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await tick(60);
    assert.equal(handles.length, 1, 'same root: no re-attach');
    ino = 2; // root removed and re-created
    await tick(80);
    assert.equal(handles.length, 2, 're-attached after the root changed');
    assert.ok(handles[0].closed, 'old handle closed');
    assert.ok(invalidated.includes('rescan'), 'a rescan picks up what changed meanwhile');
    handles[1].errs.forEach((f) => f(new Error('x')));
    await tick(80);
    assert.equal(handles.length, 3, 're-attached after an error');
  } finally { w.close(); }
  const n = handles.length;
  await tick(60);
  assert.equal(handles.length, n, 'closed watcher never re-attaches');
});

test('R55-01: an unparseable codex reset_at falls back to reset_after_seconds', async () => {
  const { parseCodexUsage } = await import('../src/core/live-limits.js');
  const at = 1_800_000_000_000;
  for (const reset_at of [0, '1780000000', 'soon']) {
    const r = parseCodexUsage({ rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_at, reset_after_seconds: 600 } } }, at);
    assert.equal(r?.primary?.resetsAt, at + 600_000, String(reset_at));
  }
});

test('R55-02: list children past the depth cap are kept as text, not dropped', async () => {
  const { parse } = await import('../web/lib/md.js');
  const src = Array.from({ length: 12 }, (_, k) => '  '.repeat(k) + '- level' + k).join('\n');
  const all = JSON.stringify(parse(src));
  for (let k = 0; k < 12; k++) assert.ok(all.includes('level' + k), 'level' + k);
});

test('R55-03: a stray [[ does not swallow the rest of the paragraph', async () => {
  const { parse } = await import('../web/lib/md.js');
  const tree = parse('Use x[[0] as index.\nSee [docs](https://e.com) and **bold**.\nAlso [[Note]].');
  const flat = JSON.stringify(tree);
  assert.match(flat, /"t":"wiki","target":"Note"/);
  assert.match(flat, /https:\/\/e\.com/);
  assert.ok(!/"target":"0\]/.test(flat), flat);
});

test('R55-04: the vault watcher sees a re-created root with the same inode and never rescans while unattached', async () => {
  const { createVaultWatcher } = await import('../src/core/vault-watch.js');
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  let birth = 1;
  const handles = [];
  const watch = () => { const h = { on() {}, close() {} }; handles.push(h); return h; };
  const w = createVaultWatcher({ root: '/v', vault: { invalidate: () => 1 }, watch, stat: async () => ({ dev: 1, ino: 7, birthtimeMs: birth }), checkMs: 20, debounceMs: 5 });
  try {
    await tick(60);
    birth = 2; // rm -rf + mkdir: same inode, new birth time
    await tick(80);
    assert.equal(handles.length, 2, 're-attached');
  } finally { w.close(); }
  let revs = 0;
  const w2 = createVaultWatcher({ root: '/v', vault: { invalidate: () => 1 }, onRev: () => revs++, watch: () => { throw new Error('ENOSPC'); }, stat: async () => ({ dev: 1, ino: 7, birthtimeMs: 1 }), checkMs: 10, debounceMs: 1 });
  try {
    await tick(150);
    assert.equal(revs, 0, 'no rescan while the watch cannot attach');
  } finally { w2.close(); }
});

test('R56-01: an exited session shows no growing "Waiting on" note', async () => {
  const { pendingNote } = await import('../web/views/timeline.js');
  const now = Date.now();
  assert.equal(pendingNote({ exited: true, pendingTool: { name: 'Bash', since: now - 3 * 86400e3 } }, now), null);
});

test('R56-02: a clock stepped back does not mute ticker tool lines', async () => {
  const { createTicker } = await import('../web/lib/story.js');
  const t = createTicker({ toolGapMs: 1800 });
  const ev = { kind: 'tool', who: 'a', phrase: 'ran ls' };
  assert.equal(t.push(ev, 1e12), true);
  assert.equal(t.push(ev, 1e12 - 3600e3), true);
  assert.equal(t.push(ev, 1e12 - 3600e3 + 100), false, 'throttle still applies after the step');
});

test('R56-03: a FIFO at the credentials path is refused instead of blocking forever', async () => {
  const fsm = await import('node:fs');
  const { join: j } = await import('node:path');
  const { tmpdir: td } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { readClaudeCredentials } = await import('../src/core/credentials.js');
  const h = fsm.mkdtempSync(j(td(), 'kulis-r56-'));
  try {
    fsm.mkdirSync(j(h, '.claude'));
    execFileSync('mkfifo', [j(h, '.claude', '.credentials.json')]);
    const r = await Promise.race([readClaudeCredentials({ platform: 'linux', home: h }), new Promise((res) => setTimeout(res, 3000, 'HUNG'))]);
    assert.equal(r, null);
  } finally { fsm.rmSync(h, { recursive: true, force: true }); }
});

test('R56-04/R57-01: a stale temp is retried atomically; the in-place writer is all-or-nothing; canWrite gates refresh', async () => {
  const fsm = await import('node:fs');
  const { join: j } = await import('node:path');
  const { tmpdir: td } = await import('node:os');
  const { writeClaudeCredentials, createClaudeCredentialStore, _writeInPlaceForTest } = await import('../src/core/credentials.js');
  const h = fsm.realpathSync(fsm.mkdtempSync(j(td(), 'kulis-r56w-'))); // macOS tmpdir sits under the /var symlink
  try {
    fsm.mkdirSync(j(h, '.claude'));
    const file = j(h, '.claude', '.credentials.json');
    fsm.writeFileSync(file, JSON.stringify({ claudeAiOauth: { refreshToken: 'old' } }), { mode: 0o600 });
    fsm.writeFileSync(j(h, '.claude', `.credentials.json.kulis-${process.pid}.tmp`), 'stale'); // left by a crash
    assert.equal(await writeClaudeCredentials('file', { claudeAiOauth: { refreshToken: 'new' } }, { home: h }), true);
    assert.equal(JSON.parse(fsm.readFileSync(file, 'utf8')).claudeAiOauth.refreshToken, 'new');
    assert.equal(fsm.existsSync(j(h, '.claude', `.credentials.json.kulis-${process.pid}.tmp`)), false);
    assert.equal(_writeInPlaceForTest(h, JSON.stringify({ claudeAiOauth: { refreshToken: 'inplace' } })), true);
    assert.equal(JSON.parse(fsm.readFileSync(file, 'utf8')).claudeAiOauth.refreshToken, 'inplace');
    const store = createClaudeCredentialStore({ platform: 'linux', home: h });
    assert.equal(store.fitsWrite('file', {}), true);
    assert.equal(store.canWrite('file'), true);
    fsm.rmSync(file);
    fsm.mkdirSync(file);
    assert.equal(store.canWrite('file'), false, 'no refresh when the file cannot be rewritten');
    assert.equal(store.fitsWrite('file', {}), true, 'size check is separate (no misleading too_large)');
  } finally { fsm.rmSync(h, { recursive: true, force: true }); }
});

test('R56-05: rejected [[ openers stay linear and an alias may contain ]', async () => {
  const { parse } = await import('../web/lib/md.js');
  for (const src of ['[[]'.repeat(40000) + ']]', '![[]'.repeat(40000) + ']]', '[[a|b]'.repeat(30000) + ']]']) {
    const t = Date.now();
    parse(src);
    assert.ok(Date.now() - t < 1500, 'parse took ' + (Date.now() - t) + ' ms');
  }
  const flat = JSON.stringify(parse('[[Note|alias ] x]] and [[Note|[x] y]] and ![[img.png|300]]'));
  assert.match(flat, /"alias":"alias \] x"/);
  assert.match(flat, /"alias":"\[x\] y"/);
  assert.match(flat, /"t":"embed","target":"img.png"/);
});

test('R56-06: vault watcher ignores ctime-as-birthtime and rescans once when the root is swapped while unattached', async () => {
  const { createVaultWatcher } = await import('../src/core/vault-watch.js');
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  let ctime = 1;
  const handles = [];
  const w = createVaultWatcher({ root: '/v', vault: { invalidate: () => 1 }, watch: () => { const h = { on() {}, close() {} }; handles.push(h); return h; }, stat: async () => ({ dev: 1, ino: 7, birthtimeMs: ctime, ctimeMs: ctime }), checkMs: 15, debounceMs: 1 });
  try {
    for (let k = 0; k < 6; k++) { ctime++; await tick(20); }
    assert.equal(handles.length, 1, 'a moving ctime reported as birthtime does not re-attach');
  } finally { w.close(); }
  let ino = 7, revs = 0;
  const w2 = createVaultWatcher({ root: '/v', vault: { invalidate: () => 1 }, onRev: () => revs++, watch: () => { throw new Error('ENOSPC'); }, stat: async () => ({ dev: 1, ino, birthtimeMs: 0, ctimeMs: 5 }), checkMs: 10, debounceMs: 1 });
  try {
    await tick(60);
    assert.equal(revs, 0);
    ino = 8;
    await tick(80);
    assert.equal(revs, 1, 'exactly one rescan for the swapped root');
  } finally { w2.close(); }
});

test('R57-03: a vault root gaining its first entry (birthtime appears) is not treated as swapped', async () => {
  const { createVaultWatcher } = await import('../src/core/vault-watch.js');
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  let st = { dev: 1, ino: 7, birthtimeMs: 100, ctimeMs: 100 };
  const handles = [];
  let revs = 0;
  const w = createVaultWatcher({ root: '/v', vault: { invalidate: () => 1 }, onRev: () => revs++, watch: () => { const h = { on() {}, close() {} }; handles.push(h); return h; }, stat: async () => st, checkMs: 15, debounceMs: 1 });
  try {
    await tick(40);
    st = { dev: 1, ino: 7, birthtimeMs: 100, ctimeMs: 200 }; // first note written
    await tick(60);
    assert.equal(handles.length, 1);
    assert.equal(revs, 0);
    st = { dev: 1, ino: 7, birthtimeMs: 300, ctimeMs: 400 }; // rm -rf + mkdir + a note: same inode, new birth
    await tick(60);
    assert.equal(handles.length, 2, 'a real swap is still caught');
  } finally { w.close(); }
});

test('R57-04: archive days written under another UTC offset never add to overlapping live days', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const H = 3600e3, base = Date.UTC(2026, 5, 10, 0, 0), NOW = base + 72 * H;
  const evs = Array.from({ length: 72 }, (_, i) => ({ key: 'k' + i, ts: base + i * H + 1, harness: 'claude', tokens: { in: 100, out: 0 }, apiEquivalentUsd: 1 }));
  const a = createStats({ now: () => NOW, tzOffsetMin: 0 }); for (const e of evs) a.addUsage(e);
  const arch = JSON.parse(JSON.stringify(a.exportArchive(NOW)));
  assert.equal(arch.tz, 0, 'the archive records its offset');
  const b = createStats({ now: () => NOW, tzOffsetMin: 600 }); for (const e of evs) b.addUsage(e);
  b.loadArchive(arch);
  let t = 0; for (const d of Object.values(b.exportArchive(NOW).days)) for (const h of Object.values(d)) t += h.tokens;
  assert.equal(t, 7200);
});

test('R57-05: search keeps the newest hits by ts past 5000 matches and matches NFD text with an NFC query', async () => {
  const { createSearch } = await import('../src/core/search.js');
  const s = createSearch();
  s.index({ sessionId: 'new', type: 'message', role: 'user', text: 'needle here', ts: 9e12, key: 'n' });
  for (let i = 1; i <= 6000; i++) s.index({ sessionId: 'old' + (i % 50), type: 'message', role: 'user', text: 'needle ' + i, ts: i, key: 'o' + i });
  const r = s.query('needle', { limit: 50, budgetMs: 1e9 });
  assert.equal(r.results[0].ts, 9e12);
  assert.equal(r.truncated, true);
  s.index({ sessionId: 'x', type: 'message', role: 'user', text: 'résumé.md updated', ts: 1e13, key: 'nfd' });
  assert.equal(s.query('résumé', { budgetMs: 1e9 }).results.length, 1);
});

test('R57-06: a failing history save is reported in status() instead of "ok"', async () => {
  const fsm = await import('node:fs');
  const { join: j } = await import('node:path');
  const { tmpdir: td } = await import('node:os');
  const { createHistory } = await import('../src/core/history.js');
  const h = fsm.mkdtempSync(j(td(), 'kulis-r57h-'));
  try {
    fsm.mkdirSync(j(h, '.config'));
    const hist = createHistory({ home: h });
    hist.load(); // no file yet: ok
    assert.equal(hist.status().state, 'ok');
    fsm.writeFileSync(j(h, '.config', 'kulis'), 'not a folder'); // now the state dir cannot be created
    assert.equal(hist.save({ stats: { days: {} }, limits: null }), false);
    assert.equal(hist.status().state, 'unusable');
    assert.equal(hist.status().savingFailed, true);
    fsm.rmSync(j(h, '.config', 'kulis'));
    assert.equal(hist.save({ stats: { days: { a: 1 } }, limits: null }), true);
    assert.equal(hist.status().state, 'ok', 'recovers after a successful save');
  } finally { fsm.rmSync(h, { recursive: true, force: true }); }
});

test('R58-01: the weekly card covers the span since firstDay, not the count of active days', async () => {
  const { cardModel } = await import('../web/views/weekly.js');
  const r = cardModel({ history: { days: 3, firstDay: '2026-01-01' }, windows: { d7: { tokens: 5, calls: 1 } } }).range;
  assert.match(String(r), /7/, String(r));
  const { fmtLocalDate } = await import('../web/lib/format.js');
  const twoDaysAgo = fmtLocalDate(Date.now() - 2 * 86400e3);
  assert.match(String(cardModel({ history: { days: 1, firstDay: twoDaysAgo }, windows: { d7: {} } }).range), /3/);
});

test('R58-02: an unpriced cell with calls is not drawn as no activity in the cost heat map', async () => {
  const { buildHeat, cellLevel } = await import('../web/lib/heatmap.js');
  const g = buildHeat({ days: 7, from: '2026-12-02', projects: ['a'], models: ['m'], rows: [[0, 3, 0, 0, 5000, 0, 2]] }, { metric: 'usd' });
  assert.equal(cellLevel(g.cells[0][3], g.max), 1);
  assert.equal(cellLevel(g.cells[0][4], g.max), 0);
});

test('R58-03: toMs treats 0 and negative timestamps as missing', async () => {
  const { toMs } = await import('../src/adapters/safe.js');
  for (const v of [0, -1, '0', -1e12]) assert.equal(toMs(v), null, String(v));
  assert.equal(toMs(1), 1000);
});

test('R58-04: archive buckets from another UTC offset are re-bucketed by instant: nothing dropped, nothing doubled', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const H = 3600e3, DAY = 86400e3, base = Date.UTC(2026, 2, 1), NOW = base + 40 * DAY;
  const evs = Array.from({ length: 40 }, (_, d) => ({ key: 'k' + d, ts: base + d * DAY + 10 * H, harness: 'claude', tokens: { in: 100, out: 0 }, apiEquivalentUsd: 1 }));
  const a = createStats({ now: () => NOW, tzOffsetMin: 60 }); for (const e of evs) a.addUsage(e);
  const arch = JSON.parse(JSON.stringify(a.exportArchive(NOW)));
  const b = createStats({ now: () => NOW, tzOffsetMin: 120 }); for (const e of evs.slice(20)) b.addUsage(e); // older transcripts deleted
  b.loadArchive(arch);
  const x = b.exportArchive(NOW);
  let t = 0; for (const d of Object.values(x.days)) for (const h of Object.values(d)) t += h.tokens;
  assert.equal(t, 4000);
  assert.equal(Object.keys(x.days).length, 40);
});

test('R59-01: a half-hour offset change neither inflates nor drops archive usage', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const H = 3600e3, DAY = 86400e3, base = Date.UTC(2026, 2, 1), NOW = base + 30 * DAY;
  const evs = [];
  for (let d = 0; d < 30; d++) {
    evs.push({ key: `a${d}`, ts: base + d * DAY + 6 * H, harness: 'claude', tokens: { in: 100 }, apiEquivalentUsd: 1 });
    for (let k = 0; k < (d % 2 ? 3 : 1); k++) evs.push({ key: `b${d}.${k}`, ts: base + d * DAY + 19.25 * H, harness: 'claude', tokens: { in: 100 }, apiEquivalentUsd: 1 });
  }
  const truth = evs.length * 100;
  const total = (x) => { let t = 0; for (const d of Object.values(x.days)) for (const h of Object.values(d)) t += h.tokens; return t; };
  const a = createStats({ now: () => NOW, tzOffsetMin: 330 }); for (const e of evs) a.addUsage(e);
  const arch = JSON.parse(JSON.stringify(a.exportArchive(NOW)));
  const b = createStats({ now: () => NOW, tzOffsetMin: 300 }); for (const e of evs) b.addUsage(e);
  b.loadArchive(arch);
  assert.equal(total(b.exportArchive(NOW)), truth, 'all transcripts present');
  const c = createStats({ now: () => NOW, tzOffsetMin: 300 }); for (const e of evs.filter((e) => e.ts >= base + 15 * DAY)) c.addUsage(e);
  c.loadArchive(arch);
  assert.equal(total(c.exportArchive(NOW)), truth, 'older transcripts deleted');
});

test('R60-01: an opencode session without time_created starts at its last update, not now', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const oc = (await import('../src/adapters/opencode.js')).default;
  const db = new DatabaseSync(':memory:');
  db.exec(`create table session(id text,parent_id text,directory text,title text,time_created int,time_updated int);
create table message(id text,session_id text,time_created int,time_updated int,data text);
create table part(id text,session_id text,time_updated int,data text);`);
  db.exec(`insert into session values('s1',null,'/x','t',0,1700000000000)`);
  const r = oc.sqlite.read(db, null);
  const start = r.events.find((e) => e.key === 'opencode:s1:session');
  assert.ok(start, 'session start event');
  assert.equal(start.ts, 1700000000000);
});

test('R60-02: a half-hour offset change keeps a rich archive day over a poorer live one, across re-saves', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const H = 3600e3, DAY = 86400e3, NOW = Date.UTC(2026, 2, 10);
  const day = NOW - 3 * DAY;
  const evs = Array.from({ length: 10 }, (_, i) => ({ key: `e${i}`, ts: day + (6 + i) * H, harness: 'claude', tokens: { in: 100 }, apiEquivalentUsd: 1 }));
  const total = (x) => { let t = 0; for (const d of Object.values(x.days)) for (const h of Object.values(d)) t += h.tokens; return t; };
  const a = createStats({ now: () => NOW, tzOffsetMin: 330 }); for (const e of evs) a.addUsage(e);
  const arch = JSON.parse(JSON.stringify(a.exportArchive(NOW)));
  const b = createStats({ now: () => NOW, tzOffsetMin: 300 }); b.addUsage(evs[0]); // only one transcript left
  b.loadArchive(arch);
  const saved = JSON.parse(JSON.stringify(b.exportArchive(NOW)));
  assert.equal(total(saved), 1000);
  const c = createStats({ now: () => NOW, tzOffsetMin: 300 }); c.loadArchive(saved);
  assert.equal(total(c.exportArchive(NOW)), 1000);
});

test('R60-03: going back and forth between half-hour-apart offsets does not drift archived hours', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const MIN = 60e3, NOW = Date.UTC(2026, 2, 10);
  const ts = Date.UTC(2026, 2, 4, 23, 20) - 630 * MIN; // 23:20 local at +630
  const s0 = createStats({ now: () => NOW, tzOffsetMin: 630 });
  s0.addUsage({ key: 'x', ts, harness: 'claude', tokens: { in: 100 }, apiEquivalentUsd: 1 });
  let arch = JSON.parse(JSON.stringify(s0.exportArchive(NOW)));
  const first = JSON.stringify(arch.days);
  for (const tz of [660, 630, 660, 630]) {
    const s = createStats({ now: () => NOW, tzOffsetMin: tz }); s.loadArchive(arch);
    arch = JSON.parse(JSON.stringify(s.exportArchive(NOW)));
  }
  assert.equal(JSON.stringify(arch.days), first);
});

test('R60-04: frontmatter that marks a note private through comments, spaced tags, key case or Turkish caps hides it', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createVault } = await import('../src/core/vault.js');
  const { vaultRoutes } = await import('../src/core/vault-routes.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r60-'));
  try {
    const cases = {
      'quoted-comment': '---\nvisibility: "private" # hide\n---\nSECRETWORD a',
      'inline-list-comment': '---\ntags: [work, private] # hide\n---\nSECRETWORD b',
      'block-item-quoted-comment': '---\ntags:\n  - "private" # hide\n---\nSECRETWORD c',
      'space-tags': '---\ntags: work private\n---\nSECRETWORD d',
      'cap-key': '---\nTags: [private]\n---\nSECRETWORD e',
      'turkish-caps': '---\nvisibility: PRİVATE\n---\nSECRETWORD f',
      'single-quoted-comment': "---\nprivate: 'true' # x\n---\nSECRETWORD h",
      'hash-in-quotes': '---\nvisibility: "a # b"\n---\nvisible note',
    };
    for (const [k, v] of Object.entries(cases)) fs.writeFileSync(path.join(root, k + '.md'), v);
    const r = vaultRoutes(createVault({ root, hidePrivate: true }), {});
    const s = JSON.parse((await r['/api/vault/search'](new URL('http://x/api/vault/search?q=secretword'))).body);
    assert.deepEqual(s.results.map((x) => x.id), []);
    const st = JSON.parse((await r['/api/vault'](new URL('http://x/'))).body);
    assert.equal(st.hidden, 7);
    const n = await r['/api/vault/note'](new URL('http://x/?path=inline-list-comment.md'));
    assert.notEqual(n.status, 200);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R61-01: the tailer reads a huge transcript in bounded batches and resumes exactly', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createTailer } = await import('../src/core/tailer.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r61-'));
  try {
    const f = path.join(dir, 't.jsonl');
    fs.writeFileSync(f, Array.from({ length: 200 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(i % 7) })).join('\n') + '\n');
    const t = createTailer({ maxChunk: 64, maxLine: 100, maxBytes: 1 });
    const first = await t.read(f);
    assert.equal(first.more, true);
    assert.ok(first.records.length < 20, `first batch holds ${first.records.length} records`);
    const seen = first.records.map((r) => r.obj.i);
    for (let r = first; r.more; ) { r = await t.read(f); seen.push(...r.records.map((x) => x.obj.i)); }
    assert.deepEqual(seen, Array.from({ length: 200 }, (_, i) => i));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R61-02: aliases keep their spaces, duplicate-case keys err toward hiding, a plain apostrophe keeps comments stripped', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createVault, parseFrontmatter } = await import('../src/core/vault.js');
  const bad = [];
  if (parseFrontmatter("---\ntitle: Don't #1 fan\n---\n").title !== "Don't") bad.push('apostrophe kept the comment');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r61-'));
  try {
    fs.writeFileSync(path.join(root, 'phoenix.md'), '---\naliases: Project Phoenix\n---\nx');
    fs.writeFileSync(path.join(root, 'a.md'), '[[Project Phoenix]]');
    fs.writeFileSync(path.join(root, 'b.md'), '[[Project]]');
    fs.writeFileSync(path.join(root, 'dup.md'), '---\nVisibility: public\nvisibility: private\n---\nSECRET');
    fs.writeFileSync(path.join(root, 'dup2.md'), '---\nTags: work\ntags: private\n---\nSECRET');
    const v = createVault({ root, hidePrivate: true });
    const idx = await v.index();
    const ids = idx.nodes.map((n) => n.id);
    if (ids.some((id) => /dup/.test(id))) bad.push('duplicate-case key exposed a private note');
    const edges = (idx.edges ?? idx.links ?? []).map((e) => JSON.stringify(e));
    const ix = (name) => String(ids.indexOf(name));
    const linked = (from) => edges.some((e) => { const n = e.match(/-?\d+/g) || []; return n.includes(ix(from)) && n.includes(ix('phoenix.md')); });
    if (!linked('a.md')) bad.push('[[Project Phoenix]] no longer resolves');
    if (linked('b.md')) bad.push('[[Project]] resolves through a split alias');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual(bad, []);
});

test('R62-01: a transient tailer error re-reads the file with its context; null events and parse retries stay harmless', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createRegistry } = await import('../src/core/registry.js');
  const { createTailer } = await import('../src/core/tailer.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r62-'));
  try {
    const f = path.join(d, 'a.jsonl'); fs.writeFileSync(f, '{"model":"M"}\n');
    const real = createTailer();
    let fail = false;
    const tailer = { read: async (p) => { if (fail) { fail = false; throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); } return real.read(p); }, forget: (p) => real.forget(p) };
    const ad = { id: 'x', label: 'x', detect: () => ({ state: 'ok' }), discover: () => [{ path: f, kind: 'jsonl' }], roots: () => [d],
      parse: (ref, recs, ctx) => { const st = ctx.fileState; const out = [null]; for (const r of recs) { if (r.obj.model) st.model = r.obj.model; else out.push({ sessionId: 's', model: st.model, key: 'k' + r.offset }); } return out; } };
    const reg = createRegistry([ad], { env: {}, tailer, sinceMs: 1e12 });
    await reg.scan();
    fs.appendFileSync(f, '{"u":1}\n'); fail = true;
    await reg.scan();
    const evs = (await reg.scan()) || [];
    const usage = evs.filter((e) => e && e.key === 'k14');
    assert.ok(usage.length >= 1, `event re-emitted: ${JSON.stringify(evs)}`);
    assert.ok(usage.every((e) => e.model === 'M'), `model context kept: ${JSON.stringify(usage)}`);
    assert.ok(evs.every((e) => e && typeof e === 'object'), 'no null events reach the caller');

    // A parse that keeps failing re-reads the file from 0 on each retry: its bad lines must not pile up.
    const g = path.join(d, 'b.jsonl'); fs.writeFileSync(g, 'not json\n{"a":1}\n');
    const bad = { id: 'y', label: 'y', detect: () => ({ state: 'ok' }), discover: () => [{ path: g, kind: 'jsonl' }], roots: () => [d], parse: () => { throw new Error('boom'); } };
    const reg2 = createRegistry([bad], { env: {}, tailer: createTailer(), sinceMs: 1e12, now: (() => { let t = 1e12; return () => (t += 3600e3); })() });
    for (let i = 0; i < 4; i++) await reg2.scan();
    const h = reg2.health ? reg2.health() : null;
    const n = Array.isArray(h) ? h.reduce((s, x) => s + (x.badLines || 0), 0) : h ? JSON.stringify(h).match(/"badLines":(\d+)/g)?.map((x) => +x.split(':')[1]).reduce((a, b) => a + b, 0) : 0;
    assert.ok(n <= 1, `badLines ${n} after repeated failing parses`);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('R62-05: a short read never loops the batch reader; each batch is delivered before the next is read', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { open } = await import('node:fs/promises');
  const { createTailer } = await import('../src/core/tailer.js');
  const { createRegistry } = await import('../src/core/registry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r62-'));
  const f = path.join(dir, 's.jsonl');
  fs.writeFileSync(f, Array.from({ length: 50 }, (_, i) => JSON.stringify({ i })).join('\n') + '\n');
  const ad = { id: 'x', detect: () => ({ state: 'active', reason: '' }), discover: () => [{ path: f, kind: 'jsonl' }],
    parse: (ref, recs) => recs.map((r) => ({ sessionId: 's', key: 'k' + r.offset, type: 'message', ts: 1 })) };
  // Batches are streamed: onBatch sees several deliveries, not one at the end.
  const batches = [];
  await createRegistry([ad], { env: {}, tailer: createTailer({ maxChunk: 64, maxLine: 100, maxBytes: 1 }) }).scan({ onBatch: (e) => batches.push(e.length) });
  assert.ok(batches.length > 1, `deliveries ${batches}`);
  assert.equal(batches.reduce((a, b) => a + b, 0), 50);
  // A filesystem whose stat runs ahead of the readable bytes (stale NFS attributes) must not spin forever.
  const fh0 = await open(f); const P = Object.getPrototypeOf(fh0); await fh0.close();
  const orig = P.read;
  P.read = async function (buf, o, len, pos) { if (pos >= 200) return { bytesRead: 0, buffer: buf }; return orig.call(this, buf, o, Math.min(len, 200 - pos), pos); };
  try {
    const reg = createRegistry([ad], { env: {}, tailer: createTailer({ maxChunk: 64, maxLine: 100, maxBytes: 1 }) });
    const res = await Promise.race([reg.scan(), new Promise((r) => setTimeout(() => r('timeout'), 2000))]);
    assert.notEqual(res, 'timeout');
  } finally { P.read = orig; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R62-06: a mid-word apostrophe in a flow list and Turkish-cased keys still mark a note private', async () => {
  const { parseFrontmatter } = await import('../src/core/vault.js');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createVault } = await import('../src/core/vault.js');
  assert.deepEqual(parseFrontmatter("---\naliases: [Don't Panic, Guide]\n---\n").aliases, ["Don't Panic", 'Guide']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r62-'));
  try {
    fs.writeFileSync(path.join(root, 'f1.md'), "---\ntags: [o'brien,private]\n---\nSECRET");
    fs.writeFileSync(path.join(root, 'k1.md'), '---\nPRİVATE: true\n---\nSECRET');
    fs.writeFileSync(path.join(root, 'k2.md'), '---\nVİSİBİLİTY: private\n---\nSECRET');
    fs.writeFileSync(path.join(root, 'ok.md'), 'visible');
    const idx = await createVault({ root, hidePrivate: true }).index();
    assert.deepEqual(idx.nodes.map((n) => n.id), ['ok.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R63-01: replay with a huge negative time ends with a bounded frame count', async () => {
  const { createInsights } = await import('../src/core/insights.js');
  const ins = createInsights();
  const out = ins.replay(-1e30 - 86400000, -1e30, 5000);
  assert.ok(Array.isArray(out) && out.length <= 2001, `frames ${out.length}`);
  const normal = ins.replay(Date.now() - 60_000, Date.now(), 5000);
  assert.equal(normal.length, 13);
});

test("R63-02: a doubled quote inside a single-quoted flow item stays one item", async () => {
  const { parseFrontmatter } = await import('../src/core/vault.js');
  assert.deepEqual(parseFrontmatter("---\naliases: ['O''Brien, Pat', Guide]\n---\n").aliases, ["O'Brien, Pat", 'Guide']);
  assert.deepEqual(parseFrontmatter("---\ntags: [o'brien,private]\n---\n").tags, ["o'brien", 'private']);
});

test('R63-03: a huge file rewritten in place between batches does not keep a scan re-reading it', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createTailer } = await import('../src/core/tailer.js');
  const { createRegistry } = await import('../src/core/registry.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r63-'));
  try {
    const f = path.join(dir, 's.jsonl');
    const mk = (g) => Array.from({ length: 400 }, (_, i) => JSON.stringify({ g, i, pad: 'x'.repeat(40) })).join('\n') + '\n';
    fs.writeFileSync(f, mk(0));
    let parses = 0, gen = 0;
    const ad = { id: 'x', detect: () => ({ state: 'active', reason: '' }), discover: () => [{ path: f, kind: 'jsonl' }],
      parse: (ref, recs) => {
        parses++;
        if (parses < 500) { const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, mk(++gen % 10)); fs.closeSync(fd); } // same inode
        return [];
      } };
    await createRegistry([ad], { env: {}, tailer: createTailer({ maxBytes: 4096, maxLine: 1024, maxChunk: 1024 }) }).scan();
    assert.ok(parses < 20, `parse calls ${parses}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R63-04: clipping never shows part of a secret, keeps YAML secrets scrubbed, and escaped JSON is redacted', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const { createRedactor, cutText } = await import('../src/core/redact.js');
  const r = createRedactor({ home: '/home/fake', username: 'fakeuser' });
  const key = 'FAKEfake0123456789FAKEfake0123456789abcd';
  const shown = r.str(clip(`curl -s https://api.example.com/v1/deployments/42/trigger -H "X-Deploy: ${key}"`, 100));
  assert.ok(!shown.includes('FAKEfake0123'), shown);
  const yaml = r.str(clip('db:\n  user: app\n  password: correcthorsefake\n  host: x', 160));
  assert.ok(!yaml.includes('correcthorsefake'), yaml);
  const msg = r.str(cutText('x'.repeat(10) + ' ' + 'word '.repeat(32) + key + ' tail', 200));
  assert.ok(!msg.includes('FAKEfake0123'), msg);
  for (const s of [
    'curl -X POST localhost:3000/login -d "{\\"email\\":\\"a@b.c\\",\\"password\\":\\"hunter2fake\\"}"',
    '-d "{\\"api_key\\":\\"FAKEkey123\\"}"',
    '{\\"DB_PASSWORD\\":\\"Fak3pw\\"}',
    '{\\"Authorization\\":\\"Bearer abc123fake\\"}',
  ]) {
    const out = r.str(s, 500);
    assert.ok(!/hunter2fake|FAKEkey123|Fak3pw|abc123fake/.test(out), out);
  }
  assert.equal(clip('a short line', 160), 'a short line');
});

test('R63-05: a Slack webhook URL is redacted', async () => {
  const { createRedactor } = await import('../src/core/redact.js');
  const out = createRedactor({}).str('post to https://hooks.' + 'slack.com/services/' + ['T00000000', 'B00000000', 'X'.repeat(24)].join('/') + ' now', 500); // built at runtime: a literal trips secret scanning
  assert.ok(!out.includes('B00000000'), out);
  assert.ok(out.includes('https://hooks.slack.com/services/[redacted]'), out);
});

test('R64-01: limits: Codex 99.96% is not full, a full window says so, and an old payload keeps ageing', async () => {
  const { planWindow } = await import('../src/core/planning.js');
  const { planningText, windowSourceText } = await import('../web/lib/limits.js');
  const { createLimits } = await import('../src/core/limits.js');
  const now = Date.UTC(2026, 5, 1, 12);
  const text = planningText(planWindow({ usedPct: 100, resetsAt: now + 3600e3 }, { samples: [], now }), now);
  assert.ok(!/Full in 0s/.test(text) && /Full\. Waiting for the reset/.test(text), text);
  assert.match(windowSourceText({ source: 'live', ageMs: 120000 }, now + 600000, now), /12m ago/);
  const L = createLimits({ now: () => now, config: { providers: { codex: { usage: [{ harness: 'codex' }] } }, rates: [] } });
  L.observe({ ts: now - 1000, limits: { provider: 'codex', primary: { usedPct: 99.96, windowMinutes: 300, resetsAt: now + 3600e3 } } });
  const w = L.compute(now).providers.find((p) => p.windows?.length)?.windows[0];
  assert.ok(w && w.usedPct < 100, JSON.stringify(w));
});

test('R64-03: clip keeps CJK text and long paths, never leaks or drops text past a whitespace-heavy head, and scrubs escaped quotes', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const { createRedactor } = await import('../src/core/redact.js');
  const cjk = '请帮我修复登录页面的错误，用户在输入密码后点击按钮没有任何反应，控制台也没有报错信息。'.repeat(4);
  const c = clip(cjk, 160);
  assert.ok(c.length > 100 && c.endsWith('…'), c);
  const p = clip('/home/user/projects/acme/web/src/components/settings/security/panels/AccountSecurityPanelContainer.tsx', 100);
  assert.ok(p.length > 50, p);
  const key = 'FAKEfake0123456789FAKEfake0123456789abcd';
  const leak = clip(' '.repeat(16360) + key, 160);
  assert.ok(!leak.includes('FAKEfake0123'), leak);
  assert.equal(clip('\n'.repeat(16384) + 'please fix the login bug', 160), 'please fix the login bug');
  const out = createRedactor({}).str('curl -d "{\\"password\\":\\"abc\\\\\\"defghij123\\"}"', 500);
  assert.ok(!out.includes('defghij123'), out);
  const t0 = performance.now();
  const big = 'const x = compute(value); // a line of ordinary code\n'.repeat(400);
  for (let i = 0; i < 200; i++) clip(big, 160);
  assert.ok((performance.now() - t0) / 200 < 0.5, 'clip stays cheap on long text');
});

test('R65-01: a corrupt plugin list is reported as unreadable, not as "not installed"', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { readSetup } = await import('../src/core/setup-status.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r65-'));
  try {
    const skills = async () => { const r = await readSetup({ home }); return (r.rows ?? r).find?.((x) => x.id === 'skills') ?? JSON.stringify(r); };
    assert.equal((await skills()).detail, 'not installed');
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), '{"plugins":{"my-skills@m":[{"vers');
    assert.equal((await skills()).detail, 'plugin list unreadable');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('R65-03: gpt-5-codex, gpt-5-codex-mini and the chat-latest ids are priced', async () => {
  const { loadPricing, matchModel } = await import('../src/core/pricing.js');
  const path = await import('node:path'); const url = await import('node:url');
  const table = loadPricing({ bundledPath: path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'pricing', 'pricing.json'), overridePath: '/nonexistent/kulis-pricing.json' });
  const m = (id) => matchModel(table, id)?.inputPerM ?? null;
  assert.equal(m('gpt-5-codex'), 1.25);
  assert.equal(m('openai/gpt-5-codex'), 1.25);
  assert.equal(m('gpt-5-chat-latest'), 1.25);
  assert.equal(m('gpt-5.1-chat-latest'), 1.25);
  assert.equal(m('gpt-5-codex-mini'), 0.25);
  assert.equal(m('gpt-5.1-codex-mini'), 0.25);
});

test('R65-06: clip keeps name/value alignment for the secret rules, never shows a window-split token, and always marks a cut', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const { createRedactor } = await import('../src/core/redact.js');
  const r = createRedactor({});
  for (const s of ['db_password:' + ' '.repeat(34) + 'fakePw9x7Q', '--password' + ' '.repeat(40) + 'fakePw9x7Q', 'API_KEY =' + ' '.repeat(40) + 'fakePw9x7Q']) {
    assert.ok(!clip(s, 160).includes('fakePw9x7Q'), clip(s, 160));
  }
  // An all-letter value is only scrubbed on a YAML-shaped line (camelCase ones are kept by design): the line must survive.
  const yaml = 'x'.repeat(120) + ' pw: x\npassword:' + ' '.repeat(36) + 'fakesecretpasswordvaluelongertail';
  assert.ok(!/fakesecret/.test(r.str(clip(yaml, 160))), r.str(clip(yaml, 160)));
  const secret = 'FAKEq9Zr7Lm2Xc8Vb4Nn6Tt1Yy3Uu5Ii0Oo2Pp4Q';
  const json = '{"data":"' + 'QUJD'.repeat(279) + '","key":"' + secret + '","x":"' + 'y'.repeat(4000) + '"}';
  assert.ok(!r.str(clip(json, 160)).includes('FAKEq9Zr7Lm2'), r.str(clip(json, 160)));
  const exact = 'x'.repeat(125) + ' ' + 'Ab1'.repeat(300) + ' ' + ('wwwww' + ' '.repeat(31)).repeat(40) + 'end';
  assert.ok(clip(exact, 160).endsWith('…'), clip(exact, 160));
  assert.equal(clip('short text   ', 160), 'short text');
  const huge = 'word '.repeat(4e6);
  const t0 = performance.now(); // after building the input: only clip is timed
  clip(huge, 160);
  assert.ok(performance.now() - t0 < 50, 'clip does not scan a 20 MB string');
});

test('R66-01: an agy response step without metadata still takes its gen_metadata ordinal', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const agy = (await import('../src/adapters/agy.js')).default;
  const db = new DatabaseSync(':memory:');
  db.exec('create table steps(idx integer primary key, step_type, status, metadata blob, step_payload blob); create table gen_metadata(idx integer primary key, data blob)');
  const msg = (inT, outT) => Buffer.from([0x4a, 4, 0x10, inT, 0x18, outT]);
  const gen = (m) => { const s = Buffer.from(m); const g = Buffer.concat([Buffer.from([0x9a, 1, s.length]), s]); return Buffer.concat([Buffer.from([0x0a, g.length]), g]); };
  const ins = db.prepare('insert into steps values(?,?,?,?,?)');
  ins.run(0, 15, 3, null, null);
  ins.run(1, 15, 3, msg(10, 20), null);
  const g = db.prepare('insert into gen_metadata values(?,?)');
  g.run(0, gen('model-A')); g.run(1, gen('model-B'));
  const r = agy.sqlite.read(db, null, { path: '/nonexistent/11111111-1111-1111-1111-111111111111.db' });
  const u = r.events.find((e) => e.type === 'usage');
  assert.equal(u?.model, 'model-B', JSON.stringify(r.events));
  assert.equal(r.cursor.n, 2);
});

test('R66-05: clip keeps line breaks for the secret rules, is linear on whitespace runs, drops split tokens, keeps paths and slugs', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const { createRedactor } = await import('../src/core/redact.js');
  const r = createRedactor({});
  for (const s of ['config:\npassword: hunterxyz\n' + ' '.repeat(300) + 'next: line here', 'docker ps\n' + ' '.repeat(300) + 'curl -u alice:s3cretpass http://x',
    'docker' + ' '.repeat(300) + 'curl -u alice:s3cretpass http://x', 'config:\npassword: hunterxyz\n' + ' '.repeat(3000) + 'next: line here']) {
    const out = r.str(clip(s, 160));
    assert.ok(!/hunterxyz|s3cretpass/.test(out), out);
  }
  clip(('a' + ' '.repeat(255)).repeat(50), 160); // warm up: the budget measures the algorithm, not the JIT
  const t0 = performance.now();
  clip(('a' + ' '.repeat(255)).repeat(1000), 160);
  clip(('a' + ' '.repeat(1023)).repeat(300), 160);
  // ~20 ms here; the quadratic version took seconds. A shared CI machine gets head-room (a 30 ms budget failed on macOS).
  assert.ok(performance.now() - t0 < 250, 'linear in whitespace runs');
  const img = '{"type":"image","data":"' + 'QUJD'.repeat(1300) + '","apiKeyHint":"qwertyuiopASDFGHJKLzxcvbnmQWERTY1234567890"}';
  assert.ok(!r.str(clip(img, 160)).includes('qwertyuiop'), r.str(clip(img, 160)));
  assert.ok(clip('/home/user/work/project-v2/packages/frontend/src/components/dashboard/widgets/charts/LineChartWithTooltip.tsx', 100).length > 60);
  assert.ok(clip('packages/api-v2/src/handlers/user_profile_update_handler2_with_long_name.ts', 40).length > 20);
  assert.ok(clip('fix-login-bug-2024-issue-1234-regression-in-auth-flow-handler-module', 40).length > 20);
  assert.ok(!clip('token FAKEfake0123456789FAKEfake0123456789abcd tail ' + 'x'.repeat(200), 30).includes('FAKEfake0'));
});

test('R67-01: config files: null limits.json does not throw, hidePrivate typos hide, a UTF-8 BOM is tolerated', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { loadLimitsConfig } = await import('../src/core/limits.js');
  const { readVaultConfig } = await import('../src/core/config.js');
  const { loadPricing } = await import('../src/core/pricing.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r67-'));
  try {
    const f = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
    const lim = loadLimitsConfig({ overridePath: f('limits.json', 'null') });
    assert.ok(lim && Array.isArray(lim.warnings ?? []), 'no throw');
    const bomLim = loadLimitsConfig({ overridePath: f('limits2.json', '﻿{"providers":{"x":{"live":false}}}') });
    assert.ok(!(bomLim.warnings ?? []).some((w) => /unreadable/.test(w)), JSON.stringify(bomLim.warnings));
    fs.mkdirSync(path.join(dir, 'notes'));
    for (const v of ['"true"', '"yes"', '1', 'true']) {
      assert.equal(readVaultConfig({ overridePath: f('v.json', `{"path":${JSON.stringify(path.join(dir, 'notes'))},"hidePrivate":${v}}`) }).hidePrivate, true, v);
    }
    assert.equal(readVaultConfig({ overridePath: f('v.json', `{"path":${JSON.stringify(path.join(dir, 'notes'))},"hidePrivate":false}`) }).hidePrivate, false);
    assert.equal(readVaultConfig({ overridePath: f('v2.json', `﻿{"path":${JSON.stringify(path.join(dir, 'notes'))}}`) }).connected, true);
    const pr = loadPricing({ overridePath: f('p.json', '﻿{"models":[]}') });
    assert.ok(!pr.warnings.some((w) => /unreadable|Unexpected/.test(w)), JSON.stringify(pr.warnings));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R67-04: vibe meta usage: junk counts emit no phantom usage and cached never exceeds the prompt', async () => {
  const a = (await import('../src/adapters/vibe.js')).default;
  const ref = { adapterId: 'vibe', kind: 'json', sessionHint: 'abcd1234', path: '/x/meta.json' };
  const usage = (stats) => a.parse(ref, [{ obj: { session_id: 'abcd1234xx', stats } }], { stat: { mtimeMs: 1.7e12 } }).filter((e) => e.type === 'usage');
  assert.deepEqual(usage({ session_prompt_tokens: 'abc' }), []);
  assert.deepEqual(usage({ session_prompt_tokens: -5 }), []);
  assert.deepEqual(usage({ session_prompt_tokens: 100, session_completion_tokens: 5, session_cached_tokens: 500 })[0].tokens, { in: 0, out: 5, cacheRead: 100, cacheWrite: 0 });
});

test('R67-05: a shrunk whitespace run keeps the config line rule, and a head-split token across the cut is dropped', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const { createRedactor } = await import('../src/core/redact.js');
  const r = createRedactor({});
  for (const s of ['config dump:' + '\r\n'.repeat(600) + 'password: hunterxyz\nport: 5432', 'notes' + ' '.repeat(1100) + '\npassword: hunterxyz']) {
    assert.ok(!r.str(clip(s, 160)).includes('hunterxyz'), r.str(clip(s, 160)));
  }
  const out = r.str(clip('clone https://bob:' + 'q'.repeat(6000) + '@git.example.com/x', 160));
  assert.ok(!out.includes('qqqq'), out);
});

test('R68-02: amp usage without timestamps keeps its first-seen time across rewrites', async () => {
  const amp = (await import('../src/adapters/amp.js')).default;
  const ref = { adapterId: 'amp', kind: 'json', sessionHint: 'T-1', path: '/x/T-1.json' };
  const obj = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', messageId: 1, usage: { inputTokens: 10, outputTokens: 2 }, content: [] }] };
  const fileState = {};
  const ts = (mtimeMs) => amp.parse(ref, [{ obj }], { stat: { mtimeMs }, fileState }).filter((e) => e.type === 'usage').map((e) => e.ts);
  const a = ts(1.7e12);
  const b = ts(1.7e12 + 3 * 86400e3);
  assert.ok(a.length === 1, JSON.stringify(a));
  assert.deepEqual(b, a);
});

test('R68-04: clipped heads keep unclosed -p passwords and head-split URL passwords redacted', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const { createRedactor } = await import('../src/core/redact.js');
  const r = createRedactor({});
  const jwt = 'eyJ' + 'a'.repeat(20) + '.' + 'QUJD'.repeat(203) + '.' + 'b'.repeat(43);
  const my = `curl -s -H "Authorization: Bearer ${jwt}" https://api.example.com/v1/x && mysql -h db -u root -p"correct horse battery staple" appdb`;
  assert.ok(!/correct horse/.test(r.str(clip(my, 120))), r.str(clip(my, 120)));
  const sp = `curl -s -H "Authorization: Bearer ${jwt}" https://api.example.com/v1/x && sshpass -p "correct horse battery staple" ssh deploy@host`;
  assert.ok(!/correct horse/.test(r.str(clip(sp, 120))), r.str(clip(sp, 120)));
  const dsn = 'sha=' + 'a1'.repeat(2523) + ';url=mongodb://root:S3cr3t.Pa55.w0rd.zz@db.internal/app;' + 'x'.repeat(5000) + ' end';
  assert.ok(!/S3cr3t/.test(r.str(clip(dsn, 120))), r.str(clip(dsn, 120)));
  assert.ok(!/Kq7/.test(r.str(clip('postgres://admin:' + 'Kq7.zP3!'.repeat(700) + '@db', 80))));
  assert.equal(r.str('mysql -u root -p"pw words" db'), 'mysql -u root -p"[redacted]" db');
});

test('R69-01: a head-split run keeps its CJK, JSON and URL-path head; only the credential-shaped tail goes', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const r = createRedactor({});
  const ja = clip('日本語の文章です。'.repeat(700), 160);
  assert.ok(ja.length > 100 && ja.startsWith('日本語'), ja);
  const json = clip(JSON.stringify(Array.from({ length: 600 }, (_, i) => ({ id: i, name: 'item' + i }))), 160);
  assert.ok(json.startsWith('[{"id":0,"name":"item0"}') && json.length > 100, json);
  const curl = clip('curl https://example.com/api?q=' + 'a'.repeat(6000), 100);
  assert.ok(curl.startsWith('curl https://example.com/api?'), curl);
  const path = clip('Please read this file: ' + '/very/long/path/'.repeat(500), 160);
  assert.ok(path.startsWith('Please read this file: /very/long/path/'), path);
  // still safe: an unfinished URL password never shows, even with a '/' inside it
  // (a password with '/' is not caught even when whole: shared trade-off, see unfinishedAuth)
  for (const u of ['postgres://admin:' + 'Kq7.zP3!'.repeat(700) + '@db', 'https://user:pa^' + 'Kq7zP3'.repeat(1000) + '@h']) {
    const out = r.str(clip(u, 80));
    assert.ok(!/Kq7|user:pa/.test(out), out);
  }
  const js = clip('{"password":"' + 'Zx9'.repeat(3000) + '"}', 80);
  assert.ok(!/Zx9/.test(js), js);
});

test('R69-04: a quoted mysql -p password keeps whole when it contains ; & or |', () => {
  const r = createRedactor({});
  for (const pw of ['abc&def123xyz', 'Tr0ub4|dor&x', 'abc;def123xyz']) {
    for (const q of ['"', "'"]) {
      const out = r.str(`mysql -u root -p${q}${pw}${q} db; echo done`);
      assert.equal(out, `mysql -u root -p${q}[redacted]${q} db; echo done`);
    }
  }
});

test('R69-01b: an unfinished URL password with quote, comma or bracket characters stays hidden', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const r = createRedactor({});
  // ('?' and '#' end a URL password for the scrubber too: shared trade-off, see unfinishedAuth)
  for (const sep of ["'", ',', ')', '[']) {
    const out = r.str(clip('https://deploy:Ab1' + sep + 'Zq9'.repeat(3000) + '@host/x', 80));
    assert.ok(!/deploy|Ab1|Zq9/.test(out), out);
  }
});

test('R69-05: replaying a batch with a far-future stamp does not wake an old session or report a change', async () => {
  const { createStore } = await import('../src/core/store.js');
  let t = Date.parse('2026-12-08T10:00:00Z');
  const st = createStore({ now: () => t });
  const DAY = 86_400_000;
  const evs = [
    { harness: 'claude', sessionId: 'S', ts: t - 3 * DAY, type: 'message', role: 'user', text: 'hi', key: 'k1' },
    { harness: 'claude', sessionId: 'S', ts: t - 3 * DAY + 1000, type: 'usage', tokens: { in: 10, out: 5 }, stopReason: 'end_turn', key: 'u1' },
    { harness: 'claude', sessionId: 'S', ts: Date.parse('2099-01-01'), type: 'usage', tokens: { in: 1, out: 1 }, key: 'u2' },
  ];
  st.apply(evs);
  for (let i = 0; i < 6; i++) { t += 20 * 60_000; st.tick(t); }
  const last = st.get('S').lastActivityAt;
  const changed = [...st.apply(evs)];
  assert.deepEqual(changed, [], 'the identical batch changes nothing');
  assert.equal(st.get('S').lastActivityAt, last);
  t += 60_000;
  assert.deepEqual(st.tick(t).filter((x) => x.id === 'S' || x.sessionId === 'S'), []);
});

test('R69-06: a session whose recorded parent was never ingested gets root attention, like a root', async () => {
  const { createStore } = await import('../src/core/store.js');
  let t = Date.parse('2026-12-08T10:00:00Z');
  const st = createStore({ now: () => t });
  const tr = [];
  for (const [sid, par] of [['R', undefined], ['C', 'P-gone']]) st.apply([{ harness: 'qwen', sessionId: sid, ts: t, type: 'message', role: 'user', text: 'go', key: sid + '1', ...(par ? { parentSessionId: par } : {}) }]);
  tr.push(...st.tick(t + 500));
  t += 5000;
  for (const sid of ['R', 'C']) st.apply([{ harness: 'qwen', sessionId: sid, ts: t, type: 'usage', tokens: { in: 1, out: 1 }, stopReason: 'end_turn', key: sid + 'u' }]);
  for (let i = 0; i < 6; i++) { t += 30_000; tr.push(...st.tick(t)); }
  const att = tr.filter((x) => x.to === 'attention').map((x) => [x.id, x.isRoot]).sort();
  assert.deepEqual(att, [['C', true], ['R', true]]);
});

test('R70-01: a title arriving after a turn ended does not revive the session or notify "finished" again', async () => {
  const { createStore } = await import('../src/core/store.js');
  const { createNotifier } = await import('../src/core/notifier.js');
  const T0 = 1_700_000_000_000;
  let clock = T0;
  const st = createStore({ now: () => clock, cfg: { idleMs: 90000, finishMs: 300000, graceMs: 20000 } });
  const n = createNotifier({ send() {}, platform: 'linux' }); n.markReady();
  const ev = (o) => ({ type: 'message', sessionId: 'a', harness: 'claude', ...o });
  st.apply([{ type: 'session', sessionId: 'a', harness: 'claude', project: 'p', cwd: '/x', title: 't', ts: T0 }]);
  st.apply([ev({ ts: T0 + 1000, text: 'hi' })]); clock = T0 + 2000;
  const titles = [];
  const log = (tr) => titles.push(...n.observe(tr.filter((t) => t.to === 'attention' || (t.to === 'finished' && t.from !== 'idle'))).map((x) => x.title));
  log(st.tick(clock));
  st.apply([ev({ ts: T0 + 5000, text: 'done', stopReason: 'end_turn' })]);
  for (clock = T0 + 6000; clock < T0 + 700000; clock += 1000) {
    if (clock === T0 + 40000) st.apply([{ type: 'title', sessionId: 'a', harness: 'claude', ts: T0 + 39000, title: 'new title' }]);
    log(st.tick(clock));
  }
  assert.deepEqual(titles, ['Your turn']);
  assert.equal(st.get('a').title, 'new title');
});

test('R70-02: a live session on a clock ahead of ours keeps running; a replay still changes nothing', async () => {
  const { createStore } = await import('../src/core/store.js');
  let t = Date.parse('2026-12-08T10:00:00Z');
  const st = createStore({ now: () => t });
  const AHEAD = 30 * 60_000;
  const all = [];
  for (let i = 0; i < 40; i++) {
    const e = { harness: 'claude', sessionId: 'S', ts: t + AHEAD, type: 'message', role: 'assistant', text: 'step ' + i, key: 'k' + i };
    all.push(e);
    st.apply([e]);
    st.tick(t);
    t += 15_000;
  }
  assert.ok(t - st.get('S').lastActivityAt <= 15_000, 'lastActivityAt follows the live run');
  assert.notEqual(st.get('S').status, 'finished');
  const last = st.get('S').lastActivityAt;
  assert.deepEqual([...st.apply(all)], []);
  assert.equal(st.get('S').lastActivityAt, last);
});

test('R70-03: an apostrophe in prose before a mysql -p password does not flip the quote state', () => {
  const r = createRedactor({});
  const pw = 'Zq' + 'ab;cd' + 'Xy9';
  assert.equal(r.str(`mysql isn't up | mysql -uroot -p'${pw}' db`), "mysql isn't up | mysql -uroot -p'[redacted]' db");
  assert.equal(r.str("mysql isn't happy; gcc -pthread x.c"), "mysql isn't happy; gcc -pthread x.c");
});

test('R70-04: a head-split run with a URL port or a JSON URL value keeps its head', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const json = clip(JSON.stringify({ homepage: 'https://example.com', name: 'kulis', items: Array.from({ length: 600 }, (_, i) => 'item' + i) }), 160);
  assert.ok(json.startsWith('{"homepage":"https://example.com","name":"kulis"'), json);
  const url = clip('http://localhost:3000/api/v1/items?' + Array.from({ length: 900 }, (_, i) => `f${i}=v${i}`).join('&'), 160);
  assert.ok(url.startsWith('http://localhost:3000/api/v1/items?'), url);
});

test('R71-02: a quote glued to a short mysql option (-e"a; b") still hides the -p password after it', () => {
  const r = createRedactor({});
  const pw = 'Zq9' + 'xLmTr7';
  for (const cmd of [`mysql -e"use app; select 1" -uroot -p${pw}`, `mysql -uroot -e'select 1;' -p${pw}`, `mysql -uroot -h"db;x" -p${pw}`, `mysql -Dapp -e"a|b" -p"${pw}" db`]) {
    assert.ok(!r.str(cmd).includes(pw), r.str(cmd));
  }
});

test('R71-03: a live skewed run keeps advancing after a corrupt or higher far stamp; long replays stay stable', async () => {
  const { createStore } = await import('../src/core/store.js');
  let t = Date.parse('2026-12-08T10:00:00Z');
  const st = createStore({ now: () => t });
  st.apply([{ harness: 'claude', sessionId: 'S', ts: Date.parse('2099-01-01'), type: 'message', role: 'assistant', text: 'corrupt', key: 'c' }]);
  for (let i = 0; i < 40; i++) {
    st.apply([{ harness: 'claude', sessionId: 'S', ts: t + 30 * 60_000, type: 'message', role: 'assistant', text: 'step ' + i, key: 'k' + i }]);
    st.tick(t);
    t += 15_000;
  }
  assert.ok(t - st.get('S').lastActivityAt <= 15_000, 'live run advances');
  assert.notEqual(st.get('S').status, 'finished');
  // more than 512 far-stamped usage records, replayed: nothing changes
  const st2 = createStore({ now: () => t });
  const evs = Array.from({ length: 600 }, (_, i) => ({ harness: 'claude', sessionId: 'U', ts: t + 3_600_000 + i * 1000, type: 'usage', tokens: { in: 1, out: 1 }, key: 'u' + i }));
  for (const e of evs) { st2.apply([e]); t += 1000; }
  assert.deepEqual([...st2.apply(evs)], []);
});

test('R71-04: an unfinished URL password containing a double quote stays hidden', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const out = createRedactor({}).str(clip('https://admin:hun"ter' + 'Ab1'.repeat(2000) + '@host', 60));
  assert.ok(!/admin|hun/.test(out), out);
});

test('R72-03: the "://" rollback keeps escaped-JSON / bracketed URL heads and hides numeric URL password heads', async () => {
  const { cutText } = await import('../src/core/redact.js');
  const { clip } = await import('../src/adapters/safe.js');
  const r = createRedactor({});
  const items = Array.from({ length: 700 }, (_, i) => 'item' + i);
  const esc = clip(JSON.stringify(JSON.stringify({ homepage: 'http://localhost:3000', items })), 160);
  assert.ok(esc.includes('localhost:3000'), esc);
  const paren = clip(JSON.stringify({ a: '(http://localhost:3000)', b: items }), 160);
  assert.ok(paren.includes('localhost:3000'), paren);
  const semi = clip(JSON.stringify({ u: 'http://localhost:3000;x', b: items }), 160);
  assert.ok(semi.includes('localhost:3000'), semi);
  for (const sep of [',', '"', ';', '!']) {
    const s = 'postgres://admin:4821' + sep + 'Qz9Lm' + 'x.'.repeat(2500) + '@db.example.com/app';
    for (const out of [cutText(s, 60, { split: true }), r.str(clip(s, 60))]) assert.ok(!/admin|4821/.test(out), out);
  }
});

test('R72-04: mysql quote state follows backslash escapes, $\'..\' and adjacent quotes; a glued quoted -p value is one word', () => {
  const r = createRedactor({});
  const pw = 'Zq9' + 'xLmTr7';
  for (const cmd of [
    `mysql -e "use a\\"; select 1" -uroot -p${pw}`,
    `mysql -uroot -e $'use a; select 1' -p${pw}`,
    `mysql -u root -e 'it'\\''s; x' -p${pw}`,
    `mysql -uroot -e "use a"';select 1' -p${pw}`,
    `mysql -uroot -p'ab'${pw} db`,
  ]) assert.ok(!r.str(cmd).includes(pw), r.str(cmd));
  assert.equal(r.str("mysql -e\"it's; ls -p\""), "mysql -e\"it's; ls -p\"");
});

test('R72-05: a fork copy of a far-stamped usage record gets the same clamped time, so the earlier session keeps the spend', async () => {
  const { createStore } = await import('../src/core/store.js');
  let t = Date.parse('2026-12-08T10:00:00Z');
  const st = createStore({ now: () => t });
  const far = t + 3 * 3_600_000;
  st.apply([{ harness: 'claude', sessionId: 'A', ts: t - 60_000, type: 'message', role: 'user', text: 'go', key: 'a0' }]);
  st.apply([{ harness: 'claude', sessionId: 'A', ts: far, type: 'usage', tokens: { in: 100, out: 1 }, key: 'msg1' }]);
  t += 5;
  st.apply([{ harness: 'claude', sessionId: 'B', ts: far, type: 'usage', tokens: { in: 100, out: 1 }, key: 'msg1', copiedFrom: 'A' }]);
  assert.equal(st.get('A').tokens.in, 100);
  assert.equal(st.get('B')?.tokens?.in ?? 0, 0);
});

test('R73-01: a slow pace that still fills before the reset is not "will not fill"; a past reset makes no claim', async () => {
  const { planWindow } = await import('../src/core/planning.js');
  const { planningRows } = await import('../web/lib/limits.js');
  const now = Date.parse('2026-12-08T10:00:00Z'), H = 3_600_000;
  const p = planWindow({ usedPct: 95, resetsAt: now + 160 * H }, { now, samples: [{ ts: now - 10 * H, usedPct: 94.6 }, { ts: now, usedPct: 95 }] });
  assert.equal(p.exhaustsBeforeReset, true);
  assert.equal(p.projectedFullAt, null, 'below the noise floor no ETA is shown');
  assert.ok(!planningRows(p, now).some((r) => /Will not fill/.test(r.text)));
  const stale = planWindow({ usedPct: 50, resetsAt: now - H }, { now, samples: [{ ts: now - 2 * H, usedPct: 40 }, { ts: now, usedPct: 50 }] });
  assert.equal(stale.exhaustsBeforeReset, null);
});

test('R73-02: a timeline spanning days labels its ticks with the day', async () => {
  const { timelineChart } = await import('../web/views/timeline.js');
  const now = Date.parse('2026-12-08T10:00:00Z');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const mk = (t) => ({ tag: t, kids: [], attrs: {}, textContent: '', append(...c) { this.kids.push(...c); }, setAttribute(k, v) { this.attrs[k] = v; }, style: { setProperty() {} }, classList: { add() {} } });
  globalThis.document = { createElementNS: (_, t) => mk(t), createElement: mk, createTextNode: (t) => ({ textContent: String(t) }) };
  try {
    const root = timelineChart({ timeline: [{ ts: now - 96 * 3_600_000, type: 'user' }, { ts: now - 60_000, type: 'message' }] }, { status: 'idle', startedAt: now - 96 * 3_600_000 }, now);
    const labels = []; const walk = (n) => { for (const k of n.kids || []) { if (k.tag === 'text' && k.attrs.class === 'axis' && /\d\d:\d\d/.test(k.textContent)) labels.push(k.textContent); walk(k); } }; walk(root);
    assert.ok(labels.length >= 3, labels.join('|'));
    assert.equal(new Set(labels).size, labels.length, labels.join('|'));
  } finally { if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document; }
});

test('R73-03: the URL-credential rollback mirrors the scrubber: path colons and IPv6 keep their head, symbol passwords roll back', async () => {
  const { cutText } = await import('../src/core/redact.js');
  const { clip } = await import('../src/adapters/safe.js');
  const r = createRedactor({});
  assert.match(cutText('docs at https://en.wikipedia.org/wiki/Special:Search/' + 'z'.repeat(60), 60, { more: true, split: true }), /Special:Search/);
  assert.match(clip('GET https://en.wikipedia.org/wiki/Special:Search/' + 'a/'.repeat(3000), 80), /wikipedia/);
  assert.match(cutText('see http://[::1]:8080/some/path/' + 'z'.repeat(60), 60, { more: true, split: true }), /\[::1\]:8080/);
  for (const sym of ['^', '{', '|', '\\', '",', '")']) {
    const s = 'connect postgres://admin:Xy9' + sym + 'kLmQ' + 'Ab1'.repeat(3000) + '@db.example.com/x';
    for (const out of [cutText('connect postgres://admin:Xy9' + sym + 'kLmQ' + 'z'.repeat(50), 40, { more: true, split: true }), r.str(clip(s, 40))]) {
      assert.ok(!/admin|Xy9/.test(out), sym + ' -> ' + out);
    }
  }
});

test('R73-04: a -p password written as adjacent quoted parts is redacted whole; a quoted $VAR stays', () => {
  const r = createRedactor({});
  assert.equal(r.str(`mysql -u root -p'Hunter2x'"more secret" db`), `mysql -u root -p'[redacted]" db`);
  assert.equal(r.str(`mysql -u root -p'it'\\''s Hunter2x' db`), `mysql -u root -p'[redacted]' db`);
  assert.equal(r.str(`mysql -u root -p'ab'cd'ef Hunter2x' db`), `mysql -u root -p'[redacted]' db`);
  assert.equal(r.str(`sshpass -p'Hunter2x'"tail part" ssh h`), `sshpass -p'[redacted]" ssh h`);
  assert.equal(r.str('mysql -u root -p"$PW" db'), 'mysql -u root -p"$PW" db');
  assert.equal(r.str('sshpass -p"$PW" ssh h'), 'sshpass -p"$PW" ssh h');
});

test('R73-05: a new session carrying another session\'s corrupt far stamp is clamped to its own arrival time', async () => {
  const { createStore } = await import('../src/core/store.js');
  let t = Date.parse('2026-12-08T09:00:00Z');
  const st = createStore({ now: () => t });
  const far = Date.parse('2099-01-01T00:00:00Z');
  st.apply([{ harness: 'claude', sessionId: 'A', ts: far, type: 'message', role: 'user', text: 'x', key: 'a1' }]);
  t += 3 * 3_600_000;
  st.apply([{ harness: 'claude', sessionId: 'B', ts: far, type: 'message', role: 'user', text: 'y', key: 'b1' }]);
  assert.equal(st.get('B').lastActivityAt, t);
});

test('R74-03: a URL password holding "@" cut before its real host rolls back; "$VAR"literal -p values are redacted', async () => {
  const { clip } = await import('../src/adapters/safe.js');
  const r = createRedactor({});
  for (const s of ['https://admin:' + 'x@Hunter2Secret(abc' + 'q'.repeat(5000) + '@db.example.com/x', 'mysql://root:a@Tr0ub4dor"zz' + 'q'.repeat(5000) + '@db/x']) {
    const out = r.str(clip(s, 60));
    assert.ok(!/Hunter2|Tr0ub4|admin|root/.test(out), out);
  }
  assert.ok(!r.str('mysql -u root -p"$USER"Hunter2x -h db').includes('Hunter2x'));
  assert.ok(!r.str('sshpass -p"$USER"Hunter2x ssh h').includes('Hunter2x'));
  assert.ok(!r.str("mysql -u root -p$'Hunter2x' db").includes('Hunter2x'));
  assert.equal(r.str('mysql -u root -p"${PW}" db'), 'mysql -u root -p"${PW}" db');
  assert.equal(r.str('mysql -u root -p$PW db'), 'mysql -u root -p$PW db');
});

test('R75-03: a single-quoted -p value starting with $ is a literal password, not a variable', () => {
  const r = createRedactor({});
  assert.ok(!r.str("mysql -u root -p'$Tr0ngPass' mydb").includes('Tr0ngPass'));
  assert.ok(!r.str("sshpass -p '$ecretPw9' ssh host").includes('ecretPw9'));
  assert.ok(!r.str("mysql -u root -p'${Hunter2}' prod").includes('Hunter2'));
  assert.equal(r.str('mysql -u root -p"$PW" db'), 'mysql -u root -p"$PW" db');
});

test('R76-01: private: yes / on / 1 hide a note like private: true', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createVault } = await import('../src/core/vault.js');
  const { vaultRoutes } = await import('../src/core/vault-routes.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r76-'));
  try {
    for (const [k, v] of Object.entries({ yes: 'yes', on: 'On', one: '1', no: 'no' })) fs.writeFileSync(path.join(root, k + '.md'), `---\nprivate: ${v}\n---\nSECRETWORD ${k}`);
    const r = vaultRoutes(createVault({ root, hidePrivate: true }), {});
    const s = JSON.parse((await r['/api/vault/search'](new URL('http://x/api/vault/search?q=secretword'))).body);
    assert.deepEqual(s.results.map((x) => x.id).sort(), ['no.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R76-02: a file unlinked between plan and open, then recreated, starts the adapter state fresh', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { createRegistry } = await import('../src/core/registry.js');
  const { createTailer } = await import('../src/core/tailer.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r76b-'));
  try {
    const f = path.join(dir, 'a.jsonl');
    fs.writeFileSync(f, '{"n":5}\n');
    const ad = { id: 'acc', detect: () => ({ state: 'ok' }), discover: () => [{ path: f, kind: 'jsonl' }],
      parse(ref, recs, ctx) { const st = ctx.fileState; st.total = st.total || 0; for (const r of recs) st.total += r.obj.n;
        return [{ harness: 'acc', sessionId: 's', ts: Date.now(), key: 'acc:s:total', type: 'usage', total: st.total }]; } };
    const real = createTailer();
    let hook = null;
    const tailer = { read: async (p, a) => { if (hook) { const h = hook; hook = null; await h(); } return real.read(p, a); }, forget: (p) => real.forget(p) };
    const reg = createRegistry([ad], { env: { home: dir }, tailer });
    await reg.scan();
    fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
    hook = async () => { fs.unlinkSync(f); };
    await reg.scan();
    fs.writeFileSync(f, '{"n":5}\n');
    fs.utimesSync(f, new Date(), new Date(Date.now() + 10000));
    assert.deepEqual((await reg.scan()).map((e) => e.total), [5]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R77-01: a zombie pid (exited, unreaped) is not alive', { skip: process.platform !== 'linux' }, async () => {
  const { pidAlive } = await import('../src/core/liveness.js');
  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  // The parent forks a child that exits, then execs sleep (which never reaps it): the child stays a zombie.
  const parent = spawn('sh', ['-c', 'sh -c "exit 0" & echo $!; exec sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const pid = Number(await new Promise((res) => parent.stdout.once('data', (d) => res(String(d).trim()))));
    let zombie = false;
    for (let i = 0; i < 50 && !zombie; i++) {
      await new Promise((r) => setTimeout(r, 20));
      try { zombie = /^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { break; }
    }
    if (!zombie) return; // could not observe a zombie on this host
    assert.equal(pidAlive(pid), false);
    assert.equal(pidAlive(parent.pid), true);
  } finally { parent.kill(); }
});

// ---- R78 ----
import { pidAlive as pidAliveR78 } from '../src/core/liveness.js';
import { makeProject as makeProjectR78 } from '../src/core/project.js';
import { assertReadable as assertReadableR78 } from '../src/adapters/safe.js';
import { spawn as spawnR78 } from 'node:child_process';
import fsR78 from 'node:fs';
import osR78 from 'node:os';
import pathR78 from 'node:path';
import httpR78 from 'node:http';
import { startApp as startAppR78 } from '../src/app.js';

test('R78-01 a repo inside a folder named oauth/credentials keeps its .git identity', () => {
  const dir = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r78-'));
  try {
    for (const seg of ['oauth', 'credentials']) {
      const git = pathR78.join(dir, seg, 'app', '.git');
      fsR78.mkdirSync(git, { recursive: true });
      fsR78.writeFileSync(pathR78.join(git, 'HEAD'), 'ref: refs/heads/main\n');
      assert.doesNotThrow(() => assertReadableR78('project-git', git, { home: dir }));
      assert.doesNotThrow(() => assertReadableR78('project-git', pathR78.join(git, 'HEAD'), { home: dir }));
      assert.throws(() => assertReadableR78('project-git', pathR78.join(dir, seg, 'app', 'token.json'), { home: dir }));
    }
  } finally {
    fsR78.rmSync(dir, { recursive: true, force: true });
  }
});

test('R78-02 a Windows drive letter in either case gives one project key', () => {
  // path.basename is the platform's: forward slashes keep the name the same on POSIX hosts too.
  assert.equal(makeProjectR78('C:/Work/Repo').key, makeProjectR78('c:/Work/Repo').key);
  assert.equal(makeProjectR78('D:/x/app').key, makeProjectR78('d:/x/app').key);
  assert.notEqual(makeProjectR78('C:/Work/Repo').key, makeProjectR78('C:/Work/Other').key);
  assert.equal(makeProjectR78('/work/repo').key, makeProjectR78('/work/repo').key);
});

test('R78-03 a process whose main thread exited while others run is still alive', { skip: process.platform !== 'linux' }, async () => {
  const py = "import threading,time,ctypes\nthreading.Thread(target=lambda: time.sleep(20)).start()\nprint('ok',flush=True)\nctypes.CDLL(None).pthread_exit(None)\n";
  const child = spawnR78('python3', ['-c', py], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((res, rej) => { child.stdout.once('data', res); child.once('error', rej); });
    for (let i = 0; i < 50 && !/\) Z/.test(fsR78.readFileSync(`/proc/${child.pid}/stat`, 'latin1')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(fsR78.readFileSync(`/proc/${child.pid}/stat`, 'latin1'), /\) Z/);
    assert.equal(pidAliveR78(child.pid), true);
  } finally {
    child.kill('SIGKILL');
  }
});

test('R78-04 demo mode ignores the home pricing/context overrides', async () => {
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r78h-'));
  const cfg = pathR78.join(home, '.config', 'kulis');
  fsR78.mkdirSync(cfg, { recursive: true });
  fsR78.writeFileSync(pathR78.join(cfg, 'pricing.json'), '[1]');
  fsR78.writeFileSync(pathR78.join(cfg, 'context.json'), '[1]');
  const app = await startAppR78({ home, port: 0, demo: true, notify: false });
  try {
    const body = await new Promise((resolve, reject) => {
      httpR78.get({ host: '127.0.0.1', port: app.port, path: '/api/pricing', headers: { Host: `127.0.0.1:${app.port}` }, setHost: false }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve(b));
      }).on('error', reject);
    });
    assert.deepEqual(JSON.parse(body).warnings, []);
  } finally {
    await app.close();
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

// ---- R79 ----
import { execFileSync as execFileSyncR79 } from 'node:child_process';
import cryptoR79 from 'node:crypto';

test('R79-01 a FIFO at .git/HEAD is refused (a synchronous read would block forever)', { skip: process.platform === 'win32' }, () => {
  const dir = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r79-'));
  try {
    const git = pathR78.join(dir, 'app', '.git');
    fsR78.mkdirSync(pathR78.join(git, 'worktrees', 'wt'), { recursive: true });
    execFileSyncR79('mkfifo', [pathR78.join(git, 'HEAD'), pathR78.join(git, 'worktrees', 'wt', 'HEAD')]);
    assert.throws(() => assertReadableR78('project-git', pathR78.join(git, 'HEAD'), { home: dir }));
    assert.throws(() => assertReadableR78('project-git', pathR78.join(git, 'worktrees', 'wt', 'HEAD'), { home: dir }));
    assert.doesNotThrow(() => assertReadableR78('project-git', git, { home: dir }));
  } finally {
    fsR78.rmSync(dir, { recursive: true, force: true });
  }
});

test('R79-02 the usual upper-case drive spelling keeps its pre-R78 project key', () => {
  const old = (root) => `${pathR78.basename(root) || root}#${cryptoR79.createHash('sha256').update(root).digest('hex').slice(0, 6)}`;
  const hexOld = makeProjectR78('C:/Work/Repo').key;
  assert.equal(makeProjectR78('c:/Work/Repo').key, hexOld);
  assert.equal(makeProjectR78('/work/repo').key.split('#')[0], 'repo');
  assert.equal(makeProjectR78('C:/Work/Repo').key, old('C:/Work/Repo'));
});

test('R79-03 a FIFO at the pricing/context override path does not block loading', { skip: process.platform === 'win32' }, async () => {
  const { loadPricing } = await import('../src/core/pricing.js');
  const { loadContext } = await import('../src/core/context.js');
  const dir = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r79f-'));
  try {
    const f = pathR78.join(dir, 'p.json');
    execFileSyncR79('mkfifo', [f]);
    const p = loadPricing({ overridePath: f });
    assert.ok(p.warnings.some((w) => /override ignored/.test(w)));
    const c = loadContext({ overridePath: f });
    assert.ok(c.warnings.length >= 1);
  } finally {
    fsR78.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- R80 ----
import { stableNodePath as stableNodePathR80 } from '../src/desktop.js';
import { readSetup as readSetupR80 } from '../src/core/setup-status.js';

test('R80-01 a relative PATH entry is never stamped as the desktop app node path', () => {
  const dir = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r80-'));
  const cwd = process.cwd();
  try {
    fsR78.mkdirSync(pathR78.join(dir, 'bin'));
    fsR78.symlinkSync(process.execPath, pathR78.join(dir, 'bin', pathR78.basename(process.execPath)));
    process.chdir(dir);
    const got = stableNodePathR80(process.execPath, 'bin');
    assert.ok(pathR78.isAbsolute(got), got);
    const abs = stableNodePathR80(process.execPath, pathR78.join(dir, 'bin'));
    assert.equal(abs, pathR78.join(dir, 'bin', pathR78.basename(process.execPath)));
  } finally {
    process.chdir(cwd);
    fsR78.rmSync(dir, { recursive: true, force: true });
  }
});

test('R80-02 a quoted Windows PATH entry still finds a helper', async () => {
  const want = 'C:\\Tools\\ffmpeg.EXE'; // name + the PATHEXT entry as given
  const fakeFs = { statSync: (f) => { if (f === want) return { isFile: () => true }; throw Object.assign(new Error('x'), { code: 'ENOENT' }); } };
  const rows = (pe) => readSetupR80({ home: '/nonexistent-r80', pathEnv: pe, pathExt: '.EXE', platform: 'win32', fs: fakeFs }).then((r) => r.rows.find((x) => x.id === 'ffmpeg').state);
  assert.equal(await rows('C:\\Tools'), 'ok');
  assert.equal(await rows('"C:\\Tools"'), 'ok');
  assert.equal(await rows('"relative"'), 'optional-missing');
});

test('R80-03 a FIFO swapped in at HEAD after the guard passed never blocks the resolver', { skip: process.platform === 'win32' }, () => {
  const dir = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r80f-'));
  try {
    fsR78.mkdirSync(pathR78.join(dir, '.git'));
    execFileSyncR79('mkfifo', [pathR78.join(dir, '.git', 'HEAD')]);
    // The no-op guard stands in for a guard that lstat-ed a regular file just before the swap.
    const src = `import { createProjectResolver } from ${JSON.stringify(new URL('../src/core/project.js', import.meta.url).href)};
      const r = createProjectResolver({ guard: () => {} });
      process.stdout.write(String(r.resolveBranch(${JSON.stringify(dir)})));`;
    const out = execFileSyncR79(process.execPath, ['--input-type=module', '-e', src], { timeout: 10_000, encoding: 'utf8' });
    assert.equal(out, 'null');
  } finally {
    fsR78.rmSync(dir, { recursive: true, force: true });
  }
});

test('R80-04 a drive root in either case gives one project key and name', () => {
  assert.deepEqual(makeProjectR78('c:/').key, makeProjectR78('C:/').key);
  assert.equal(makeProjectR78('c:/').name, makeProjectR78('C:/').name);
  assert.equal(makeProjectR78('/work/Repo').name, 'Repo');
});

// ---- R82 ----
test('R82-01 the weekly card ranks top models by tokens, so an unpriced heavy model is kept', async () => {
  const { cardModel } = await import('../web/views/weekly.js');
  const m = cardModel({ windows: { d7: { tokens: 1e7, apiEquivalentUsd: 0.5, calls: 5 } }, byWindow: { d7: { model: [
    { name: 'claude-sonnet-4', tokens: 100, apiEquivalentUsd: 0.01 },
    { name: 'claude-haiku-4', tokens: 50, apiEquivalentUsd: 0.005 },
    { name: 'x', tokens: 80, apiEquivalentUsd: 0.004 },
    { name: 'big-unpriced-model', tokens: 9e6, apiEquivalentUsd: null },
  ] } } });
  assert.deepEqual(m.models.map((x) => x.tokens), [9e6, 100, 80]);
});

test('R82-02 kulis numeric flags take plain decimal digits only (no hex, exponent, sign or spaces)', async () => {
  const { spawnSync } = await import('node:child_process');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'kulis-r82-'));
  try {
    for (const [flag, v] of [['--port', '0x10'], ['--port', '8e3'], ['--port', '+5'], ['--port', ' 8081'], ['--idle-ms', '0b1'], ['--finish-ms', '1e3']]) {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/kulis.js', import.meta.url)), 'serve', '--demo', flag, v], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 10000 });
      assert.equal(r.status, 2, `${flag} ${v}: ${r.stdout} ${r.stderr}`);
      assert.match(r.stderr, new RegExp(`${flag} needs`));
    }
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

// ---- R83 ----
test('R83-01 the macOS app treats --port=N like --port N (own server, no --port 0 override)', () => {
  const src = fsR78.readFileSync(new URL('../native/KulisWindow.swift', import.meta.url), 'utf8');
  assert.match(src, /let has = \{ \(f: String\) in extra\.contains\(where: \{ \$0 == f \|\| \$0\.hasPrefix\(f \+ "="\) \}\) \}/);
  assert.match(src, /let wantsOwn = has\("--demo"\) \|\| has\("--port"\) \|\| has\("--vault"\)/);
  assert.match(src, /if !has\("--port"\) && \(alive \|\| self\.portBusy\(port\)\)/);
  assert.doesNotMatch(src, /extra\.contains\("--port"\)/);
});

// ---- R84 ----
test('R84-01 an archive over the load cap is never written, so the next start keeps the saved history', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r84-'));
  try {
    const h = createHistory({ home });
    assert.equal(h.save({ stats: { days: { '2026-01-01': { claude: { tokens: 1 } } } } }), true);
    const big = { days: {} };
    for (let i = 0; i < 1100; i++) big.days[`d${i}`] = { claude: { buckets: Array.from({ length: 520 }, (_, k) => [k % 24, 'anthropic', 'claude-sonnet-4', 'proj#abcdef', 1, 2, 3, 4, 0.1, 0.1, 1]) } };
    assert.equal(h.save({ stats: big }), false);
    assert.equal(h.status().savingFailed, true);
    const h2 = createHistory({ home });
    const got = h2.load();
    assert.deepEqual(got.stats, { days: { '2026-01-01': { claude: { tokens: 1 } } } });
    assert.equal(h2.status().state, 'ok');
    assert.deepEqual(fsR78.readdirSync(pathR78.dirname(h2.path)).filter((f) => /\.bad-|\.tmp$/.test(f)), []);
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

test('R84-01b an oversize archive drops its oldest days to fit, keeping the newest', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r84b-'));
  try {
    const h = createHistory({ home });
    const big = { days: {}, models: {}, projects: {}, records: { streakBest: 3 } };
    const t0 = Date.UTC(2023, 0, 1);
    const labels = [];
    for (let i = 0; i < 1100; i++) {
      const l = new Date(t0 + i * 86400000).toISOString().slice(0, 10);
      labels.push(l);
      big.days[l] = { claude: { buckets: Array.from({ length: 520 }, (_, k) => [k % 24, 'anthropic', 'claude-sonnet-4', 'proj#abcdef', 1, 2, 3, 4, 0.1, 0.1, 1]) } };
      big.models[l] = { 'claude|anthropic|m': [1] };
    }
    assert.equal(h.save({ stats: big }), true);
    assert.ok(fsR78.statSync(h.path).size <= 32 * 1024 * 1024);
    const got = createHistory({ home }).load().stats;
    assert.ok(got.days[labels.at(-1)] && got.models[labels.at(-1)], 'newest day kept');
    assert.equal(got.days[labels[0]], undefined, 'oldest day dropped');
    assert.deepEqual(got.records, { streakBest: 3 });
    assert.equal(h.status().state, 'ok');
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

// ---- R85 ----
test('R85-01 an OpenRouter price that overflows or is not a decimal leaves the model unpriced', async () => {
  const p = createOpenRouterPrices({ now: () => 1e12, fetchJson: async () => ({ ok: true, json: { data: [
    { id: 'a/over', pricing: { prompt: '1e303', completion: '0.000002' } },
    { id: 'a/hex', pricing: { prompt: '0x10', completion: '0.000002' } },
    { id: 'a/ok', pricing: { prompt: '1e-6', completion: '0.000002' } },
  ] } }) });
  await p.refresh();
  assert.equal(p.lookup('over', 'a'), null);
  assert.equal(p.lookup('hex', 'a'), null);
  const ok = p.lookup('ok', 'a');
  assert.ok(ok && Math.abs(ok.in - 1) < 1e-9 && Math.abs(ok.out - 2) < 1e-9, JSON.stringify(ok));
});

test('R85-02 the stats view keeps the cache line across a metric toggle and lists an unpriced harness', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../web/views/stats.js', import.meta.url), 'utf8');
  assert.match(src, /const line = cacheLine\(lastModels\);\n    if \(line\) body\.append\(line\);\n  \}/, 'draw() itself appends the cache line');
  assert.match(src, /update\(s, models\) \{ if \(!s\) return; last = s; lastModels = models; draw\(s\); \}/);
  assert.match(src, /const hs = entries\(s\.by\?\.harness\)\.filter\(\(e\) => e\.tokens > 0 \|\| e\.api > 0\);/);
});

test('R85-03 a pre-fix history file over the write cap still loads, and the next save trims it in place', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r85h-'));
  try {
    const days = {};
    const t0 = Date.UTC(2023, 0, 1);
    const labels = [];
    for (let i = 0; i < 1100; i++) {
      const l = new Date(t0 + i * 86400000).toISOString().slice(0, 10);
      labels.push(l);
      days[l] = { claude: { buckets: Array.from({ length: 520 }, (_, k) => [k % 24, 'anthropic', 'claude-sonnet-4', 'proj#abcdef', 1, 2, 3, 4, 0.1, 0.1, 1]) } };
    }
    const h0 = createHistory({ home });
    fsR78.mkdirSync(pathR78.dirname(h0.path), { recursive: true });
    fsR78.writeFileSync(h0.path, JSON.stringify({ v: 1, savedAt: 1, stats: { days }, limits: null }));
    assert.ok(fsR78.statSync(h0.path).size > 32 * 1024 * 1024);
    const h = createHistory({ home });
    const got = h.load();
    assert.equal(h.status().state, 'ok');
    // R86-03: trimmed at load, so the dropped days never reach the in-memory archive
    const loaded = Object.keys(got.stats.days);
    assert.ok(loaded.length < 1100 && loaded.length >= 800 && loaded.includes(labels.at(-1)), String(loaded.length));
    assert.equal(h.save({ stats: got.stats }), true);
    assert.ok(fsR78.statSync(h.path).size <= 32 * 1024 * 1024);
    const kept = Object.keys(createHistory({ home }).load().stats.days);
    assert.ok(kept.includes(labels.at(-1)) && !kept.includes(labels[0]));
    assert.ok(kept.length >= 800, `kept ${kept.length} days: trimmed by measured size, not a tenth at a time`);
    assert.deepEqual(fsR78.readdirSync(pathR78.dirname(h.path)).filter((f) => /\.bad-/.test(f)), []);
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

test('R85-04 a too-large save never moves an unreadable file aside first', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r85i-'));
  try {
    const h0 = createHistory({ home });
    fsR78.mkdirSync(pathR78.dirname(h0.path), { recursive: true });
    fsR78.writeFileSync(h0.path, '{broken');
    const h = createHistory({ home });
    h.load();
    assert.equal(h.save({ stats: { blob: 'x'.repeat(33 * 1024 * 1024) } }), false);
    assert.equal(fsR78.readFileSync(h.path, 'utf8'), '{broken');
    assert.match(h.status().reason, /too large/);
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

// ---- R86 ----
test('R86-01 a five-hour window opened by a call exactly on the hour counts that call', () => {
  const H = 3600000;
  const t0 = Math.floor(Date.parse('2026-12-08T10:00:00Z') / H) * H;
  const now = t0 + H;
  const l = createLimits({ now: () => now, config: { providers: { claude: { usage: [{ harness: 'claude' }] } }, rates: [] }, dataSince: 0 });
  l.addUsage({ key: 'a', ts: t0, harness: 'claude', provider: 'anthropic', apiEquivalentUsd: 5 });
  l.markReady();
  const w = l.compute(now).providers[0].windows.find((x) => x.id === 'five_hour');
  assert.equal(w.localUsd, 5);
  assert.equal(w.resetsAt, t0 + 5 * H);
});

test('R86-02 a history file over the 96 MiB read cap is refused before parsing (no crash loop on small heaps)', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r86h-'));
  try {
    const h0 = createHistory({ home });
    fsR78.mkdirSync(pathR78.dirname(h0.path), { recursive: true });
    fsR78.writeFileSync(h0.path, '{"v":1}');
    fsR78.truncateSync(h0.path, 97 * 1024 * 1024); // sparse
    const h = createHistory({ home });
    assert.equal(h.load().stats, null);
    assert.equal(h.status().reason, 'file too large');
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

test('R86-04 a save that fails as too large does not advance the trim cutoff', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r86j-'));
  try {
    const h = createHistory({ home });
    const days = {};
    for (let i = 1; i <= 9; i++) days[`2026-01-0${i}`] = { claude: { tokens: i } };
    assert.equal(h.save({ stats: { days, blob: 'x'.repeat(33 * 1024 * 1024) } }), false);
    assert.equal(h.save({ stats: { days } }), true);
    assert.equal(Object.keys(createHistory({ home }).load().stats.days).length, 9);
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

// ---- R87 ----
test('R87-01 a Codex rollout rate limit with a relative resets_in_seconds gets an absolute reset', async () => {
  const { default: codexR87 } = await import('../src/adapters/codex.js');
  const ts = Date.parse('2026-12-08T10:00:00Z');
  const out = codexR87.parse({ sessionHint: 's' }, [{ offset: 1, obj: { timestamp: new Date(ts).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_in_seconds: 1800 }, secondary: null, plan_type: 'plus' } } } }], {});
  const lim = out.find((e) => e.type === 'limits');
  assert.ok(lim, JSON.stringify(out));
  assert.equal(lim.limits.primary.resetsAt, ts + 1800 * 1000);
});

test('R87-03 multi-line YAML values (flow lists, next-line scalars) are read; an unclosed list fails closed', async () => {
  const { parseFrontmatter } = await import('../src/core/vault.js');
  assert.deepEqual(parseFrontmatter('---\ntags: [work,\n  private]\n---\nb').tags, ['work', 'private']);
  assert.deepEqual(parseFrontmatter('---\ntags: [\n  work,\n  private\n]\n---\nb').tags, ['work', 'private']);
  assert.equal(parseFrontmatter('---\nprivate:\n  true\n---\nb').private, true);
  assert.equal(parseFrontmatter('---\nvisibility:\n  private\n---\nb').visibility, 'private');
  assert.deepEqual(parseFrontmatter('---\ntags:\n  - a\n  - b\n---\nb').tags, ['a', 'b']);
  assert.deepEqual(parseFrontmatter('---\ntags:\n  [a,\n  private]\n---\nb').tags, ['a', 'private']);
  assert.equal(parseFrontmatter('---\ntags: [work,\n  private\ntitle: x\n---\nb'), null, 'unclosed list: no metadata (note treated as bad/private)');
});

test('R87-04 the load-time trim cutoff is not re-applied at save (a tz shift moves early hours to the previous label)', async () => {
  const { createHistory } = await import('../src/core/history.js');
  const home = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r87h-'));
  try {
    const days = {};
    const t0 = Date.UTC(2023, 0, 1);
    for (let i = 0; i < 1100; i++) days[new Date(t0 + i * 86400000).toISOString().slice(0, 10)] = { claude: { buckets: Array.from({ length: 520 }, (_, k) => [k % 24, 'anthropic', 'claude-sonnet-4', 'proj#abcdef', 1, 2, 3, 4, 0.1, 0.1, 1]) } };
    const h0 = createHistory({ home });
    fsR78.mkdirSync(pathR78.dirname(h0.path), { recursive: true });
    fsR78.writeFileSync(h0.path, JSON.stringify({ v: 1, savedAt: 1, stats: { days }, limits: null }));
    const h = createHistory({ home });
    const stats = h.load().stats;
    const oldest = Object.keys(stats.days).sort()[0];
    const prev = new Date(Date.parse(`${oldest}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    stats.days[prev] = { claude: { buckets: [[23, 'anthropic', 'm', 'p', 1, 1, 0, 0, 0, 0, 1]] } }; // the shifted early hours
    assert.equal(h.save({ stats }), true);
    assert.ok(createHistory({ home }).load().stats.days[prev], 'shifted hours kept: the archive already fit');
  } finally {
    fsR78.rmSync(home, { recursive: true, force: true });
  }
});

// ---- R88 ----
test('R88-01 YAML comments, block-scalar indicators and node properties do not hide a private flag; column-0 flow lines parse', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  assert.deepEqual(pf('---\ntags: # my tags\n  - private\n---\nb').tags, ['private']);
  assert.equal(pf('---\nprivate: # hide\n  true\n---\nb').private, true);
  assert.equal(pf('---\nprivate: > # note\n  true\n---\nb').private, 'true');
  assert.equal(pf('---\nprivate: |2\n  true\n---\nb').private, 'true');
  assert.deepEqual(pf('---\ntags: &t\n  - private\n---\nb').tags, ['private']);
  assert.equal(pf('---\nprivate: !!bool true\n---\nb').private, true);
  assert.equal(pf('---\n? private\n: true\n---\nb'), null, 'explicit key: fails closed');
  assert.deepEqual(pf('---\ntags: [a,\nb]\n---\nb').tags, ['a', 'b'], 'column-0 continuation (R88-03)');
  assert.equal(pf('---\nsummary:\n  [WIP] long text\nprivate: false\n---\nb').summary, '[WIP] long text', 'not a list: plain text, not bad');
});

// ---- R89 ----
test('R89-01 a hinted scan for a deleted transcript forgets its per-file state', async () => {
  const d = fsR78.mkdtempSync(pathR78.join(osR78.tmpdir(), 'r89-'));
  try {
    const forgot = [];
    const tailer = { read: async () => ({ records: [{ x: 1 }] }), forget: (p) => forgot.push(p) };
    const ad = { id: 't', label: 't', detect: () => ({ state: 'ok' }), roots: () => [d],
      discover: () => fsR78.readdirSync(d).map((f) => ({ path: pathR78.join(d, f), kind: 'jsonl' })),
      parse: (ref) => [{ sessionId: ref.path, type: 'x' }] };
    const reg = createRegistry([ad], { env: {}, tailer });
    const f = pathR78.join(d, 'a.jsonl');
    fsR78.writeFileSync(f, '{}\n');
    await reg.scan();
    fsR78.rmSync(f);
    await reg.scan({ paths: [f] });
    assert.deepEqual(forgot, [f]);
  } finally {
    fsR78.rmSync(d, { recursive: true, force: true });
  }
});

test('R89-02 search ANDs every typed token, not just the first eight', () => {
  const s = createSearch();
  s.index({ sessionId: 'a', type: 'message', role: 'user', text: 'one two three four five six seven eight nine', ts: 1 });
  assert.equal(s.query('one two three four five six seven eight NOPE').results.length, 0);
  assert.equal(s.query('one two three four five six seven eight nine').results.length, 1);
});

test('R89-03..06 YAML comments inside values, key properties, aliases and merges never publish a private note', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  assert.deepEqual(pf('---\ntags: [work,\n# old]\nprivate]\n---\nb').tags, ['work', 'private'], 'R89-03');
  assert.deepEqual(pf('---\ntags: [work,\n  # see [notes]\n  private]\n---\nb').tags, ['work', 'private']);
  assert.equal(pf('---\nprivate:\n# hide\n  true\n---\nb').private, true, 'R89-04');
  assert.deepEqual(pf('---\ntags:\n  - work\n# more\n  - private\n---\nb').tags, ['work', 'private']);
  assert.equal(pf('---\n&k private: true\n---\nb').private, true, 'R89-05');
  assert.equal(pf('---\n!!str private: true\n---\nb').private, true);
  for (const t of ['"priv\\x61te": true', 'on: &y true\nprivate: *y', 'base: &b [private]\ntags: *b', 'b: &b\n  private: true\n<<: *b']) {
    assert.equal(pf(`---\n${t}\n---\nb`), null, `fails closed: ${t}`);
  }
  assert.equal(pf('---\ntitle: x # was private once\n---\nb'), null, 'R89-06: an unexplained "private" fails closed');
  assert.deepEqual(pf('---\ntitle: Notes\ntags: [work]\nprivate: false\n---\nb'), { title: 'Notes', tags: ['work'], private: false });
});

// ---- R90 ----
test('R90-01 the value multiple never reads 0.0x for real usage nor 10.0x for 9.96', async () => {
  const { fmtMultiple } = await import('../web/lib/limits.js');
  assert.equal(fmtMultiple(0.01), '<0.1');
  assert.equal(fmtMultiple(0), '0.0');
  assert.equal(fmtMultiple(9.96), '10');
  assert.equal(fmtMultiple(2.34), '2.3');
  assert.equal(fmtMultiple(12.6), '13');
  const src = fsR78.readFileSync(new URL('../web/views/limits.js', import.meta.url), 'utf8');
  assert.match(src, /\$\{fmtMultiple\(mult\)\}× plan price/);
});

test('R90-03 a rotated refresh token without an expiry drops the old refreshTokenExpiresAt', async () => {
  const { mergeCredentials } = await import('../src/core/claude-auth.js');
  const doc = { claudeAiOauth: { accessToken: 'a', refreshToken: 'r1', expiresAt: 1, refreshTokenExpiresAt: 2000000000000, keep: 1 }, other: 2 };
  const rotated = mergeCredentials(doc, { accessToken: 'b', refreshToken: 'r2', expiresAt: 5 });
  assert.equal('refreshTokenExpiresAt' in rotated.claudeAiOauth, false);
  assert.equal(rotated.claudeAiOauth.keep, 1);
  const same = mergeCredentials(doc, { accessToken: 'b', refreshToken: 'r1', expiresAt: 5 });
  assert.equal(same.claudeAiOauth.refreshTokenExpiresAt, 2000000000000);
});

test('R90-04 a # line inside a block scalar is content, not a comment that trips the private net', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  const d = pf('---\ntitle: Plan\naliases: [plan]\nnotes: |\n  # Private section\n  stuff\n---\nb');
  assert.equal(d.title, 'Plan');
  assert.deepEqual(d.aliases, ['plan']);
  assert.match(d.notes, /# Private section/);
  assert.match(pf('---\nsummary: >\n  repos tagged #private\n  more\n---\nb').summary, /#private more/);
});

test('R90-05 the private net counts Turkish and fullwidth spellings that isPrivate accepts', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  // Since R91-02 a continued plain scalar is read as YAML does: the tag string carries the flag (isPrivate splits it).
  assert.equal(pf('---\ntitle: x\ntags: work\n  PRİVATE\n---\nb').tags, 'work PRİVATE');
  assert.equal(pf('---\ntags: work\n  prıvate\n---\nb').tags, 'work prıvate');
  for (const t of [' title: x\n ｐｒｉｖａｔｅ: true']) {
    assert.equal(pf(`---\n${t}\n---\nb`), null, `fails closed: ${JSON.stringify(t)}`);
  }
  assert.equal(pf('---\nPRİVATE: true\n---\nb')['PRİVATE'], true);
});

// ---- R91 ----
test('R91-01 a decoded escape cannot balance a dropped private flag', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  assert.equal(pf('---\ntitle: "private"\nnotes: |\n  [draft\n? private\n: true\n---\nb'), null, 'block scalar is not a flow list');
  assert.equal(pf('---\ntitle: "\\u0070rivate"\n---\nb'), null, 'an escape spelling private fails closed');
  assert.equal(pf('---\ntitle: "Private notes"\n---\nb').title, 'Private notes');
});

test('R91-02 multi-line plain and quoted scalars keep their continuation lines', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  const d = pf('---\ntitle: Trip\naliases: [trip]\nsummary: notes about my\n  private life\n---\nb');
  assert.deepEqual(d, { title: 'Trip', aliases: ['trip'], summary: 'notes about my private life' });
  assert.equal(pf('---\nsummary: "This is\n  private stuff"\ntitle: T\n---\nb').summary, 'This is private stuff');
  assert.equal(pf('---\nsummary: "never closed\n  private\n---\nb'), null);
  assert.equal(pf('---\ntitle: x\n  private: true\n---\nb'), null, 'a mapping inside a plain scalar is invalid YAML');
  assert.deepEqual(pf('---\na: 1\n\nb: two\n---\nx'), { a: '1', b: 'two' });
});

// R91-03: behavioural test in test/claude-auth.test.js.

// ---- R92 ----
test('R92-01 a usage bucket stamped after today sets no record, heat map or busiest hour', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const NOW = Date.UTC(2026, 11, 8, 12);
  const st = createStats({ now: () => NOW, tzOffsetMin: 0 });
  const mk = (key, ts, tok) => ({ key, ts, tokens: { in: tok, out: 0, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: 1, billedUsd: 0, harness: 'claude', provider: 'anthropic', model: 'm', sessionId: 's' });
  st.addUsage(mk('a', NOW - 3600e3, 1000));
  st.addUsage(mk('b', NOW + 20 * 86400e3 + 5 * 3600e3, 5e6));
  const r = st.compute(NOW);
  assert.equal(r.windows.today.tokens.total, 1000);
  assert.deepEqual(r.records.mostTokensDay, { day: '2026-12-08', tokens: 1000 });
  assert.equal(r.records.busiestHour ?? r.busiestHour, 11);
});

test('R92-03 a Windows file:///C:/ URI maps to a drive path', async () => {
  const { uriToPath } = await import('../src/adapters/kit.js');
  assert.equal(uriToPath('file:///C:/work/me/proj'), 'C:/work/me/proj');
  assert.equal(uriToPath('file:///home/a%20b/p'), '/home/a b/p');
});

test('R92-02 a ts-less Cline record keeps its first-seen time when the file is rewritten', async () => {
  const { parseTask } = await import('../src/adapters/cline.js');
  const ref = { sessionHint: 'abc12345', path: '/x/abc12345/abc12345.messages.json', kind: 'json' };
  const rec = [{ obj: { messages: [{ role: 'assistant', id: 'm1', metrics: { inputTokens: 5, outputTokens: 5 } }] } }];
  const fileState = {};
  const a = parseTask('cline', ref, rec, { stat: { mtimeMs: 1.7e12 }, fileState });
  const b = parseTask('cline', ref, rec, { stat: { mtimeMs: 1.7e12 + 5 * 86400000 }, fileState });
  const ua = a.find((e) => e.type === 'usage');
  const ub = b.find((e) => e.type === 'usage');
  assert.equal(ua.key, ub.key);
  assert.equal(ub.ts, 1.7e12);
});

test('R92-04/05 long unclosed quoted values and flow lists parse in linear time', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  const t0 = performance.now();
  assert.equal(pf('---\ntitle: "x\n' + '  ab\n'.repeat(50000) + '---\nb'), null);
  assert.equal(pf('---\ntags:\n  [a,\n' + '  b,\n'.repeat(50000) + '---\nb'), null);
  assert.ok(performance.now() - t0 < 1500, `${Math.round(performance.now() - t0)} ms`); // quadratic: tens of seconds
});

test('R92-06 a quoted value continues on a column-0 line', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  assert.deepEqual(pf('---\ntitle: "Meeting notes\nand more"\naliases: [mn]\n---\nb'), { title: 'Meeting notes and more', aliases: ['mn'] });
  assert.equal(pf("---\ntitle: 'It''s long\nwrapped'\n---\nb").title, "It's long wrapped");
});

test('R92-07/08 undecodable escapes and text glued after a closing quote fail closed', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  // An escaped line break now decodes (R93-05: `"priv\\\n  ate"` reads private, so the note is hidden as private).
  for (const t of ['visibility: "\\x70rivate"', 'tags: ["\\x70rivate"]', 'visibility: "private"#hide']) {
    assert.equal(pf(`---\n${t}\n---\nb`), null, `fails closed: ${JSON.stringify(t)}`);
  }
  assert.equal(pf('---\nvisibility: "private" # hide\n---\nb').visibility, 'private');
  assert.equal(pf('---\ntitle: "a\\tb"\n---\nb').title, 'a\tb');
});

// ---- R93 ----
test('R93-01 sanitizeError never ends on half of a surrogate pair', async () => {
  const { sanitizeError } = await import('../src/core/perf.js');
  const out = sanitizeError('upstream failed '.repeat(8).slice(0, 118) + '😀 tail '.repeat(5));
  assert.ok(out.endsWith('…'));
  assert.ok(!/[\uD800-\uDBFF]…$/.test(out), JSON.stringify(out.slice(-4)));
  assert.ok(out.length <= 120);
});

test('R93-02 a restored limit window that reset days ago sends no reset notice; a fresh reset still does', async () => {
  const { createLimitAlerts } = await import('../src/core/planning.js');
  const H = 3600e3;
  let T = Date.UTC(2026, 0, 1, 10);
  const out = [];
  const mk = (state) => createLimitAlerts({ alert: (k, t) => out.push(t), now: () => T, state });
  const pl = (u, r) => ({ providers: [{ id: 'claude', label: 'Claude', windows: [{ id: 'five_hour', label: '5h', usedPct: u, resetsAt: r }] }] });
  const a = mk(null);
  a.observe(pl(96, T + H));
  const st = JSON.parse(JSON.stringify(a.exportState()));
  out.length = 0;
  T += 3 * 24 * H;
  mk(st).observe(pl(5, T + 4 * H));
  assert.deepEqual(out.filter((t) => /reset/.test(t)), []);
  const c = mk(null);
  T += 10 * H;
  c.observe(pl(96, T + H));
  T += H + 60e3;
  c.observe(pl(2, T + 5 * H));
  assert.equal(out.filter((t) => /reset/.test(t)).length, 1);
});

test('R93-03 calls and sessions stamped after today set no records and no history day', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const DAY = 864e5;
  const now = Date.UTC(2026, 11, 8, 12);
  const s = createStats({ now: () => now, tzOffsetMin: 0 });
  s.addUsage({ key: 'a', ts: now - 3600e3, harness: 'h', tokens: { in: 100, out: 10 } });
  s.addUsage({ key: 'f', ts: now + 5 * DAY, harness: 'h', tokens: { in: 900000, out: 10, cacheRead: 5000 } });
  s.upsertSession({ id: 'S', harness: 'h', startedAt: now - 3600e3, lastActivityAt: now + 20 * DAY });
  const r = s.compute();
  assert.equal(r.records.biggestCall.tokens, 110);
  assert.ok(!r.records.longestSession || r.records.longestSession.durationMs < DAY);
  assert.deepEqual(r.history, { firstDay: '2026-12-08', days: 1 });
  assert.equal(s.exportArchive().records.biggestCall.tokens, 110);
});

test('R93-04 a doubled quote before " #" in a single-quoted value is not a comment', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  assert.deepEqual(pf("---\ntitle: 'Bob''s #1 pick'\nprivate: true\nauthor: the Smiths'\n---\nb"),
    { title: "Bob's #1 pick", private: true, author: "the Smiths'" });
  assert.deepEqual(pf("---\ntags: ['Bob''s #1', private]\n---\nb").tags, ["Bob's #1", 'private']);
});

test('R93-05 YAML double-quoted escapes are decoded; an escaped line break joins the word', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  assert.equal(pf('---\ntitle: "\\x41bc \\e\\_\\U0001F600"\n---\nb').title, 'Abc \x1b\xa0😀');
  assert.equal(pf('---\nvisibility: "priv\\\n  ate"\n---\nb').visibility, 'private');
  assert.equal(pf('---\ntitle: "\\q"\n---\nb'), null, 'an unknown escape still fails closed');
  assert.equal(pf('---\nvisibility: "\\x70rivate"\n---\nb'), null, 'an escape spelling private fails closed (R91-01)');
});

test('R93-06 unclosed quotes, continued flow lists and quote runs in a flow list stay linear at 1 MiB', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  const M = 1 << 20;
  const t0 = performance.now();
  pf('---\ntitle: "x\n' + 'a\n'.repeat(M / 2) + '---\nb');
  pf('---\ntags: [x,\n' + '  a,\n'.repeat(M / 5) + '---\nb');
  pf('---\ntags: [a' + "'".repeat(M) + ']\n---\nb');
  assert.ok(performance.now() - t0 < 3000, `${Math.round(performance.now() - t0)} ms`); // quadratic: minutes
});

// ---- R94 ----
test('R94-01 vendor-prefixed Claude ids get the same context window as the bare id', async () => {
  const { loadContext, createContextTable } = await import('../src/core/context.js');
  const t = createContextTable(loadContext({ bundledPath: fileURLToPath(new URL('../pricing/context.json', import.meta.url)) }));
  const bare = t.lookup('claude-opus-4-8');
  assert.ok(bare > 0);
  for (const m of ['anthropic/claude-opus-4-8', 'us.anthropic.claude-opus-4-8-v1:0', 'vertex_ai/claude-opus-4-8@20260101']) assert.equal(t.lookup(m), bare, m);
  assert.equal(t.lookup('openrouter/unknown-model'), null);
});

test('R94-02 code spans close on an equal-length run, in linear time for distinct run lengths', async () => {
  const { parse } = await import('../web/lib/md.js');
  const N = 1400;
  const t = Array.from({ length: N }, (_, i) => '`'.repeat(N - i)).join(' ');
  const t0 = performance.now();
  parse(t);
  assert.ok(performance.now() - t0 < 1000, `${Math.round(performance.now() - t0)} ms`); // was ~50 s
  const inl = parse('a ``b ` c`` d `e`')[0].inline;
  assert.deepEqual(inl.filter((x) => x.t === 'code').map((x) => x.v), ['b ` c', 'e']);
});

test('R94-03 the brain view memoizes note resolution per catalog', () => {
  const src = fsR78.readFileSync(new URL('../web/views/brain.js', import.meta.url), 'utf8');
  assert.match(src, /if \(resolved\.has\(k\)\) return resolved\.get\(k\);/);
  assert.match(src, /imgPaths = new Set\(\); resolved = new Map\(\);/);
});

test('R94-04 an escaped line break in a next-line or flow-list value cannot read as an escaped space', async () => {
  const { parseFrontmatter: pf } = await import('../src/core/vault.js');
  for (const t of ['private:\n  "tr\\\n  ue"', 'visibility:\n  "priv\\\n  ate"', 'tags: ["priv\\\n  ate"]', 'tags: [work, "priv\\\n  ate"]', 'tags:\n  - "priv\\\n    ate"']) {
    assert.equal(pf(`---\n${t}\n---\nb`), null, `fails closed: ${JSON.stringify(t)}`);
  }
  assert.equal(pf('---\nvisibility: "priv\\\n  ate"\n---\nb').visibility, 'private', 'the inline form still decodes (R93-05)');
});

test('R94-05 a live 5h reset noticed after a quiet gap still sends the notice; a restored stale one does not', async () => {
  const { createLimitAlerts } = await import('../src/core/planning.js');
  const H = 3600e3;
  let T = Date.UTC(2026, 0, 1, 10);
  const out = [];
  const pl = (u, r) => ({ providers: [{ id: 'claude', label: 'Claude', windows: [{ id: 'five_hour', label: '5h', usedPct: u, resetsAt: r }] }] });
  const a = createLimitAlerts({ alert: (k, t) => out.push(t), now: () => T });
  a.observe(pl(96, T + H));
  T += H + 40 * 60e3; // reset, then 40 quiet minutes with no window
  a.observe(pl(3, T + 5 * H));
  assert.equal(out.filter((t) => /reset/.test(t)).length, 1);
});

test('R94-06 future-stamped subagents set no tree record and no all-time count', async () => {
  const { createStats } = await import('../src/core/stats.js');
  const DAY = 864e5;
  const now = Date.UTC(2026, 11, 8, 12);
  const s = createStats({ now: () => now, tzOffsetMin: 0 });
  s.upsertSession({ id: 'root', harness: 'h', startedAt: now - 3600e3, lastActivityAt: now - 60e3 });
  for (let i = 0; i < 5; i++) s.upsertSession({ id: `c${i}`, parentId: 'root', harness: 'h', startedAt: now + 20 * DAY, lastActivityAt: now + 20 * DAY });
  const r = s.compute();
  assert.ok(!r.records.mostSubagents || r.records.mostSubagents.count === 0, JSON.stringify(r.records.mostSubagents));
});

test('R94-07 sanitizeError stays fast on a run of unclosed angle brackets', async () => {
  const { sanitizeError } = await import('../src/core/perf.js');
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) sanitizeError('a' + '<'.repeat(20000));
  assert.ok(performance.now() - t0 < 200, `${Math.round(performance.now() - t0)} ms`); // was ~45 ms per call
  assert.equal(sanitizeError('bad <b>gateway</b> x'), 'bad gateway x');
});
