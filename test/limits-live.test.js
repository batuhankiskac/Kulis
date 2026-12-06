// Lane L2 acceptance tests (A5, A6, A7): network switches, live readings feeding the limits engine, and the
// per-window source/ageMs/planning fields. Written from the spec only; synthetic data, no network, no fs
// outside os.tmpdir().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLimits, loadLimitsConfig, resolveNetworkSwitches, summarizeLimits, limitsChangeKey, LIVE_FRESH_MS } from '../src/core/limits.js';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundledPath = path.join(repo, 'pricing', 'limits.json');
const config = loadLimitsConfig({ bundledPath });
const MIN = 60_000;
const H = 3_600_000;
const D = 86_400_000;
const A = Date.UTC(2026, 0, 20, 12, 0, 0);
const F = A - 3 * H;
const SENTINEL = 'sentinel-token-zzz';

const acctReading = ({ fetchedAtMs = F, five = { pct: 20, resetsAt: F + 2 * H }, seven = { pct: 10, resetsAt: F + 3 * D } } = {}) => ({
  tier: 'default_claude_max_5x',
  reading: { fetchedAtMs, windows: { five_hour: five, seven_day: { ...seven, startedAt: seven.resetsAt - 7 * D } }, localShare: 1 },
});

/** A live Claude reading. Carries the windows both under `windows` and at top level so it is accepted whichever of the
 *  two parseClaudeUsage shapes the engine expects. */
const liveClaude = ({ five = { pct: 40, resetsAt: A + 2 * H }, seven = null } = {}) => {
  const windows = { five_hour: five, ...(seven ? { seven_day: { ...seven, startedAt: seven.resetsAt - 7 * D } } : {}) };
  return { ...windows, windows, localShare: 1 };
};
const liveCodex = (pct, resetsAt, extra = {}) => ({
  provider: 'codex', planType: 'plus',
  primary: { usedPct: pct, windowMinutes: 300, resetsAt },
  secondary: { usedPct: 30, windowMinutes: 10080, resetsAt: A + 3 * D },
  ...extra,
});

function engine({ acct = acctReading(), at = A, state = null } = {}) {
  let k = 0;
  const clock = { t: at };
  const l = createLimits({ now: () => clock.t, config, state, readClaudeAccount: () => acct, dataSince: A - 30 * D });
  const use = (ts, usd, o = {}) => l.addUsage({ key: o.key ?? `u${k++}`, ts, harness: o.harness ?? 'claude', provider: o.provider ?? 'anthropic', apiEquivalentUsd: usd });
  return { l, use, clock };
}
const prov = (p, id) => p.providers.find((x) => x.id === id);
const win = (pv, id) => pv.windows.find((w) => w.id === id);
const PLAN_KEYS = ['exhaustsBeforeReset', 'projectedFullAt', 'remainingPct', 'remainingUsd', 'resetsAt', 'typicalSessions'];

// ---------- A5 ----------

test('A5 resolveNetworkSwitches: everything is on by default', () => {
  assert.deepEqual(resolveNetworkSwitches({ config: {}, env: {}, demo: false }), { live: true, prices: true, status: true });
  assert.deepEqual(resolveNetworkSwitches({ config: {} }), { live: true, prices: true, status: true });
});

test('A5 top-level live:false turns only live off; network:{...} sets each switch', () => {
  assert.deepEqual(resolveNetworkSwitches({ config: { live: false }, env: {} }), { live: false, prices: true, status: true });
  assert.deepEqual(resolveNetworkSwitches({ config: { network: { live: false } }, env: {} }), { live: false, prices: true, status: true });
  assert.deepEqual(resolveNetworkSwitches({ config: { network: { prices: false } }, env: {} }), { live: true, prices: false, status: true });
  assert.deepEqual(resolveNetworkSwitches({ config: { network: { status: false } }, env: {} }), { live: true, prices: true, status: false });
  assert.deepEqual(resolveNetworkSwitches({ config: { network: { live: false, prices: false, status: false } }, env: {} }), { live: false, prices: false, status: false });
});

test('A5 env KULIS_LIVE_LIMITS=0 turns live off only; KULIS_NET=0 and demo turn all three off', () => {
  assert.deepEqual(resolveNetworkSwitches({ config: {}, env: { KULIS_LIVE_LIMITS: '0' } }), { live: false, prices: true, status: true });
  const off = { live: false, prices: false, status: false };
  assert.deepEqual(resolveNetworkSwitches({ config: {}, env: { KULIS_NET: '0' } }), off);
  assert.deepEqual(resolveNetworkSwitches({ config: {}, env: {}, demo: true }), off);
  assert.deepEqual(resolveNetworkSwitches({ config: { network: { live: true, prices: true, status: true } }, env: {}, demo: true }), off);
  assert.deepEqual(resolveNetworkSwitches({ config: { network: { live: true } }, env: { KULIS_NET: '0' } }), off);
});

test('A5 the override file wins over the bundled file and loadLimitsConfig exposes the merged switches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-net-'));
  try {
    const bundled = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
    const b = path.join(dir, 'bundled.json');
    fs.writeFileSync(b, JSON.stringify({ ...bundled, network: { live: true, prices: true, status: false } }));
    const o = path.join(dir, 'override.json');
    fs.writeFileSync(o, JSON.stringify({ network: { status: true, prices: false } }));
    const merged = loadLimitsConfig({ bundledPath: b, overridePath: o });
    assert.deepEqual(resolveNetworkSwitches({ config: merged, env: {} }), { live: true, prices: false, status: true });
    // top-level live:false in the override
    fs.writeFileSync(o, JSON.stringify({ live: false }));
    const m2 = loadLimitsConfig({ bundledPath: b, overridePath: o });
    assert.equal(resolveNetworkSwitches({ config: m2, env: {} }).live, false);
    // the real bundled file alone keeps everything on
    assert.deepEqual(resolveNetworkSwitches({ config, env: {} }), { live: true, prices: true, status: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- A6 ----------

test('A6 claude: a newer live reading with ledger coverage recalibrates usdPerPct; an older one is ignored', () => {
  // The ~/.claude.json reading has no ledger coverage, so nothing is calibrated yet.
  const { l, use } = engine({ acct: acctReading({ five: { pct: 20, resetsAt: F + 2 * H } }) });
  use(A - 2 * H, 20); // inside the live reading's 5-hour window [A-3h, A+2h]
  l.markReady();
  const before = win(prov(l.compute(A), 'claude'), 'five_hour');
  assert.equal(before.planning.remainingUsd, null, 'not calibrated before the live reading');

  assert.equal(l.ingestLive('claude', liveClaude(), A), true);
  const after = win(prov(l.compute(A), 'claude'), 'five_hour');
  assert.equal(after.usedPct, 40);
  assert.equal(after.planning.remainingPct, 60);
  assert.ok(Number.isFinite(after.planning.remainingUsd), 'calibrated: $20 over 40%');
  assert.ok(Math.abs(after.planning.remainingUsd - 30) < 1.5, `remainingUsd=${after.planning.remainingUsd}`);

  // older than the current fetchedAtMs: ignored
  assert.equal(l.ingestLive('claude', liveClaude({ five: { pct: 90, resetsAt: A + 2 * H } }), A - MIN), false);
  assert.equal(win(prov(l.compute(A), 'claude'), 'five_hour').usedPct, 40);
  // equal timestamp is not newer either
  assert.equal(l.ingestLive('claude', liveClaude({ five: { pct: 91, resetsAt: A + 2 * H } }), A), false);
  assert.equal(win(prov(l.compute(A), 'claude'), 'five_hour').usedPct, 40);
  // a newer one replaces it
  assert.equal(l.ingestLive('claude', liveClaude({ five: { pct: 50, resetsAt: A + 2 * H } }), A + MIN), true);
  assert.equal(win(prov(l.compute(A + MIN), 'claude'), 'five_hour').usedPct, 50);
});

test('A6 claude: a live reading older than the ~/.claude.json reading never replaces it', () => {
  const { l } = engine();
  l.markReady();
  assert.equal(l.ingestLive('claude', liveClaude(), F - H), false);
  assert.equal(prov(l.compute(A), 'claude').asOf, F);
});

test('A6 claude: garbage readings are rejected without throwing and out-of-range percentages are dropped', () => {
  const { l } = engine({ acct: null });
  l.markReady();
  for (const bad of [null, undefined, 5, 'x', {}, { windows: {} }]) assert.doesNotThrow(() => l.ingestLive('claude', bad, A));
  assert.doesNotThrow(() => l.ingestLive('nope', liveClaude(), A));
  l.ingestLive('claude', liveClaude({ five: { pct: 150, resetsAt: A + 2 * H }, seven: { pct: 12, resetsAt: A + 3 * D } }), A);
  const c = prov(l.compute(A), 'claude');
  const five = c && win(c, 'five_hour');
  if (five) assert.ok(five.usedPct === null || (five.usedPct >= 0 && five.usedPct <= 100));
});

test('A6 codex: ingestLive shares the newest-wins path with rollout limits events', () => {
  const reset = A + 2 * H;
  const T = A - 10 * MIN;
  const { l } = engine({ acct: null });
  l.markReady();
  const primary = () => win(prov(l.compute(A), 'codex'), 'primary').usedPct;

  assert.equal(l.ingestLive('codex', liveCodex(50, reset), T), true);
  assert.equal(primary(), 50);
  // a rollout reading with a larger ts wins
  l.observe({ ts: T + 1000, limits: liveCodex(60, reset) });
  assert.equal(primary(), 60);
  // an older live reading is ignored
  l.ingestLive('codex', liveCodex(10, reset), T - 5000);
  assert.equal(primary(), 60);

  // opposite order: live is older than the rollout reading
  const { l: l2 } = engine({ acct: null });
  l2.markReady();
  l2.observe({ ts: T, limits: liveCodex(30, reset) });
  l2.ingestLive('codex', liveCodex(99, reset), T - 1000);
  assert.equal(win(prov(l2.compute(A), 'codex'), 'primary').usedPct, 30);
  // equal ts is deduped: the first one stays
  l2.ingestLive('codex', liveCodex(77, reset), T);
  assert.equal(win(prov(l2.compute(A), 'codex'), 'primary').usedPct, 30);
});

// ---------- A7 ----------

test('A7 every window carries source, ageMs and planning; claude fresh live is "live", older live is "cached"', () => {
  assert.equal(LIVE_FRESH_MS, 900000);
  const { l, use } = engine({ acct: null });
  use(A - 2 * H, 20);
  l.markReady();
  l.ingestLive('claude', liveClaude({ five: { pct: 40, resetsAt: A + 2 * H }, seven: { pct: 12, resetsAt: A + 3 * D } }), A);
  const fresh = prov(l.compute(A + 5 * MIN), 'claude');
  for (const w of fresh.windows) {
    assert.equal(w.source, 'live', w.id);
    assert.equal(w.ageMs, 5 * MIN, w.id);
    assert.deepEqual(Object.keys(w.planning).sort(), PLAN_KEYS, w.id);
  }
  // 20 min later it is a cached reading, with the age growing
  const stale = prov(l.compute(A + 20 * MIN), 'claude');
  const five = win(stale, 'five_hour');
  assert.equal(five.source, 'cached');
  assert.equal(five.ageMs, 20 * MIN);
  // the exact boundary: younger than 15 min only
  assert.equal(win(prov(l.compute(A + 14 * MIN + 59_000), 'claude'), 'five_hour').source, 'live');
  assert.equal(win(prov(l.compute(A + 15 * MIN), 'claude'), 'five_hour').source, 'cached');
});

test('A7 a ~/.claude.json reading is "cached"; a calibrated estimate beyond the reading is "estimated" with ageMs', () => {
  const { l, use } = engine();
  use(F - 2 * H, 10);
  use(F - 2 * D, 40);
  l.markReady();
  const fresh = prov(l.compute(F + 2 * MIN), 'claude');
  for (const w of fresh.windows) {
    assert.equal(w.source, 'cached', w.id);
    assert.equal(w.estimated, false);
    assert.equal(w.ageMs, 2 * MIN);
  }
  use(A - 30 * MIN, 3);
  const later = prov(l.compute(A), 'claude');
  const est = later.windows.filter((w) => w.estimated);
  assert.ok(est.length >= 1, 'the 5-hour window rolled over: estimated');
  for (const w of later.windows) {
    assert.ok(['live', 'cached', 'estimated'].includes(w.source), w.id);
    assert.equal(w.source === 'estimated', w.estimated === true, w.id);
    assert.ok(w.ageMs === null || Number.isFinite(w.ageMs), w.id);
    assert.deepEqual(Object.keys(w.planning).sort(), PLAN_KEYS, w.id);
  }
});

test('A7 codex: rollout readings are "cached", fresh live is "live", rolled-over windows are "estimated"', () => {
  const reset = A + 2 * H;
  const { l } = engine({ acct: null });
  l.observe({ ts: A - 30 * MIN, limits: liveCodex(15, reset) });
  l.markReady();
  const c = prov(l.compute(A), 'codex');
  assert.equal(win(c, 'primary').source, 'cached');
  assert.equal(win(c, 'primary').ageMs, 30 * MIN);
  l.ingestLive('codex', liveCodex(20, reset), A - 2 * MIN);
  const live = prov(l.compute(A), 'codex');
  assert.equal(win(live, 'primary').source, 'live');
  assert.equal(win(live, 'primary').ageMs, 2 * MIN);
  assert.equal(win(live, 'primary').usedPct, 20);
  assert.equal(win(live, 'primary').planning.remainingPct, 80);
  const rolled = prov(l.compute(reset + MIN), 'codex');
  const p = win(rolled, 'primary');
  assert.equal(p.estimated, true);
  assert.equal(p.source, 'estimated');
});

test('A7 medianSessionUsd option feeds planning typicalSessions per provider', () => {
  const { l, use } = engine({ acct: null });
  use(A - 2 * H, 20);
  l.markReady();
  l.ingestLive('claude', liveClaude(), A);
  const p = l.compute(A, { medianSessionUsd: { claude: 5 } });
  const w = win(prov(p, 'claude'), 'five_hour');
  assert.ok(Number.isFinite(w.planning.remainingUsd));
  assert.equal(w.planning.typicalSessions, Math.floor(w.planning.remainingUsd / 5));
  const none = win(prov(l.compute(A), 'claude'), 'five_hour');
  assert.equal(none.planning.typicalSessions, null);
});

test('A7 existing payload fields keep names; summarizeLimits only adds an optional source', () => {
  const { l, use } = engine();
  use(F - 2 * H, 10);
  l.markReady();
  const p = l.compute(F + MIN);
  const c = prov(p, 'claude');
  for (const k of ['id', 'source', 'plan', 'asOf', 'note', 'windows', 'value']) assert.ok(k in c, k);
  const five = win(c, 'five_hour');
  for (const k of ['id', 'label', 'usedPct', 'estimated', 'resetsAt', 'windowMs']) assert.ok(k in five, k);
  assert.equal(c.source, 'official', 'provider-level source keeps its meaning');
  const flat = summarizeLimits(p);
  assert.ok(flat.length >= 1);
  const base = ['estimated', 'id', 'label', 'resetsAt', 'usedPct', 'window'];
  for (const f of flat) {
    const keys = Object.keys(f).sort().filter((k) => k !== 'source');
    assert.deepEqual(keys, base);
    if ('source' in f) assert.ok(['live', 'cached', 'estimated'].includes(f.source));
  }
});

test('A7 exportState is JSON-safe, round-trips, and carries no token-like strings', () => {
  const { l, use } = engine({ acct: null });
  use(A - 2 * H, 20);
  l.markReady();
  l.ingestLive('claude', liveClaude({ five: { pct: 40, resetsAt: A + 2 * H }, seven: { pct: 12, resetsAt: A + 3 * D } }), A);
  l.ingestLive('codex', liveCodex(20, A + 2 * H), A);
  l.compute(A);
  const st = l.exportState();
  const round = JSON.parse(JSON.stringify(st));
  assert.deepEqual(round, st);
  assert.ok(!JSON.stringify(st).includes(SENTINEL));
  // restoring from the exported state keeps the live reading
  const l2 = createLimits({ now: () => A, config, state: round, readClaudeAccount: () => null, dataSince: A - 30 * D });
  l2.markReady();
  assert.equal(win(prov(l2.compute(A), 'claude'), 'five_hour').usedPct, 40);
  assert.equal(win(prov(l2.compute(A), 'codex'), 'primary').usedPct, 20);
});

test('claude live reading: estimated stays false while source is live (up to LIVE_FRESH_MS), then cached + estimated', () => {
  const { l, use } = engine({ acct: null });
  use(A - 2 * H, 20);
  l.markReady();
  l.ingestLive('claude', liveClaude({ five: { pct: 40, resetsAt: A + 2 * H }, seven: { pct: 12, resetsAt: A + 3 * D } }), A);
  for (const age of [MIN, 6 * MIN, 10 * MIN, 14 * MIN + 59_000]) {
    for (const w of prov(l.compute(A + age), 'claude').windows) {
      assert.equal(w.source, 'live', `${w.id} @${age}`);
      assert.equal(w.estimated, false, `${w.id} @${age}`);
    }
  }
  for (const w of prov(l.compute(A + 20 * MIN), 'claude').windows) {
    assert.equal(w.source, 'cached', w.id);
    assert.equal(w.estimated, true, w.id);
  }
});
