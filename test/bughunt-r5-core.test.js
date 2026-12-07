// Bug hunt round 5 regression tests (ids from .bughunt/ledger.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenRouterPrices } from '../src/core/extras.js';

test('R5-01 a price cache loaded with a future fetchedAt survives the next export/load round trip', () => {
  const prices = { 'acme/foo': { inPerM: 3, outPerM: 15 } };
  const p = createOpenRouterPrices({ fetchJson: async () => null, now: () => 1000, cached: { fetchedAt: 5000, prices } });
  const out = p.exportCache([{ model: 'acme/foo' }]);
  assert.ok(out.prices['acme/foo']);
  const p2 = createOpenRouterPrices({ fetchJson: async () => null, now: () => 1000, cached: out });
  assert.ok(p2.lookup('acme/foo', null), 'prices must not be dropped after a restart');
});

import { createClaudeAuth } from '../src/core/claude-auth.js';

const T = 1_800_000_000_000;
const kcDoc = (at, rt, exp) => ({ claudeAiOauth: { accessToken: at, refreshToken: rt, expiresAt: exp } });
const stale = kcDoc('ancient-ZZZZZZZZ', 'refresh-Z-99999999', T - 9e8);
const okRefresh = async () => ({ ok: true, status: 200, json: { access_token: 'newaccess-BBBBBBBB', refresh_token: 'refresh-B-56785678', expires_in: 3600 } });

test('R5-03a a Keychain read failure that falls back to a stale credentials file must not drop a just-rotated login', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let n = 0;
  const store = { read: async () => (++n === 3 ? { source: 'file', doc: stale } : { source: 'keychain', doc: kc }), write: async () => true };
  const a = createClaudeAuth({ now: () => T, store, fetchJson: okRefresh, refresh: true });
  const r = await a.getToken();
  assert.equal(r?.token, 'newaccess-BBBBBBBB');
});

test('R5-03b an unpersisted login survives one Keychain read that fell back to a stale file', async () => {
  const kc = kcDoc('oldaccess-AAAAAAAA', 'refresh-A-12341234', T - 1000);
  let blip = false;
  const posted = [];
  const store = { read: async () => (blip ? { source: 'file', doc: stale } : { source: 'keychain', doc: kc }), write: async () => false };
  const fetchJson = async (u, o) => { posted.push(o.json.refresh_token); return okRefresh(); };
  const a = createClaudeAuth({ now: () => T, store, fetchJson, refresh: true });
  assert.equal((await a.getToken())?.token, 'newaccess-BBBBBBBB');
  blip = true;
  assert.equal((await a.getToken())?.token, 'newaccess-BBBBBBBB', 'memory login kept during the blip');
  blip = false;
  assert.equal((await a.getToken())?.token, 'newaccess-BBBBBBBB');
  assert.ok(!posted.includes('refresh-Z-99999999'), 'the stale file token is never posted');
});

import { createLimits } from '../src/core/limits.js';

test('R5-04 live polling keeps one calibration sample per window instance, so older windows are not evicted', () => {
  const H = 3600e3;
  const T0 = Date.UTC(2026, 0, 7, 12, 0, 0);
  let t = T0 - 20 * H;
  const L = createLimits({ now: () => t, config: { providers: { claude: { usage: [{ harness: 'claude' }] } } }, dataSince: T0 - 30 * 86400e3 });
  for (let i = 0; i < 180; i++) L.addUsage({ key: 'k' + i, ts: T0 - 30 * H + i * 600e3, harness: 'claude', provider: 'anthropic', apiEquivalentUsd: 1 });
  L.markReady();
  // an earlier window instance, read once
  L.ingestLive('claude', { windows: { five_hour: { pct: 40, resetsAt: T0 - 18 * H } } }, t);
  L.compute(t);
  // the current instance, polled every 5 minutes for 2 hours
  for (let i = 0; i < 24; i++) {
    t = T0 + i * 300e3;
    L.ingestLive('claude', { windows: { five_hour: { pct: 20 + i, resetsAt: T0 + 2 * H } } }, t);
    L.compute(t);
  }
  const xs = L.exportState().claude.samples.five_hour;
  assert.ok(xs.length <= 2, `expected one sample per instance, got ${xs.length}`);
  assert.ok(xs.some((x) => x.at < T0), 'the earlier window instance keeps its sample');
});
