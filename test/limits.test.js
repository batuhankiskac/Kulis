// core/limits.js: Claude reading extraction, calibration + estimate + projection, coverage checks, Codex
// readings, request-rate caps, plan value, config merge and the guarded ~/.claude.json reader.
// Synthetic data only; the fake home lives under os.tmpdir().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLimits, loadLimitsConfig, parseClaudeAccount, createClaudeAccountReader, summarizeLimits } from '../src/core/limits.js';
import { isAllowedPath } from '../src/adapters/safe.js';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = loadLimitsConfig({ bundledPath: path.join(repo, 'pricing', 'limits.json') });
const MIN = 60_000;
const H = 3_600_000;
const D = 86_400_000;
const A = Date.UTC(2026, 0, 20, 12, 0, 0); // "now"
const F = A - 3 * H; // official reading fetched at 09:00

/** A reading as parseClaudeAccount returns it. */
const reading = ({ fetchedAtMs = F, five = { pct: 20, resetsAt: F + 2 * H }, seven = { pct: 10, resetsAt: F + 3 * D }, localShare = 1, tier = 'default_claude_max_5x' } = {}) => ({
  tier,
  reading: { fetchedAtMs, windows: { ...(five ? { five_hour: five } : {}), ...(seven ? { seven_day: { ...seven, startedAt: seven.resetsAt - 7 * D } } : {}) }, localShare },
});

function engine({ acct = reading(), at = A, state = null } = {}) {
  let k = 0;
  const l = createLimits({ now: () => at, config, state, readClaudeAccount: () => acct, dataSince: A - 30 * D });
  const use = (ts, usd, o = {}) => l.addUsage({ key: o.key ?? `u${k++}`, ts, harness: o.harness ?? 'claude', provider: o.provider ?? 'anthropic', apiEquivalentUsd: usd });
  return { l, use };
}
const claudeOf = (p) => p.providers.find((x) => x.id === 'claude');
const win = (prov, id) => prov.windows.find((w) => w.id === id);

/** Local history matching the reading: $10 inside its 5-hour window, $50 inside its week. */
function seedCalibration(use) {
  use(F - 2 * H, 10); // inside [F-3h, F]: five_hour and seven_day
  use(F - 2 * D, 40); // inside the week only
}

test('parseClaudeAccount keeps only the reading numbers and the tier id', () => {
  const j = {
    oauthAccount: { organizationRateLimitTier: 'default_claude_max_5x', emailAddress: 'someone@example.invalid', accountUuid: 'acct-1' },
    userID: 'secret-user-id',
    projects: { '/work/x': { history: ['prompt text'] } },
    cachedUsageUtilization: {
      fetchedAtMs: F, accountUuid: 'acct-1',
      utilization: {
        five_hour: { utilization: 45, resets_at: new Date(F + 2 * H).toISOString(), used_dollars: null },
        seven_day: { utilization: 43, resets_at: new Date(F + 2 * D).toISOString() },
        seven_day_breakdown: { window_started_at: new Date(F - 5 * D).toISOString(), rows: [{ key: 'claude_code', percent: 95, percent_of_limit: 41 }, { key: 'chat', percent: 5, percent_of_limit: 2 }] },
        spend: { disclaimer: 'text' },
      },
    },
  };
  const r = parseClaudeAccount(j);
  assert.equal(r.tier, 'default_claude_max_5x');
  assert.equal(r.reading.fetchedAtMs, F);
  assert.deepEqual(r.reading.windows.five_hour, { pct: 45, resetsAt: F + 2 * H });
  assert.deepEqual(r.reading.windows.seven_day, { pct: 43, resetsAt: F + 2 * D, startedAt: F - 5 * D });
  assert.equal(r.reading.localShare, Math.round((41 / 43) * 1e4) / 1e4);
  const s = JSON.stringify(r);
  for (const leak of ['example.invalid', 'acct-1', 'secret-user-id', 'prompt text', '/work/x', 'disclaimer']) assert.ok(!s.includes(leak), leak);
  assert.equal(parseClaudeAccount({}), null);
  assert.equal(parseClaudeAccount({ oauthAccount: { organizationRateLimitTier: 'bad tier; rm -rf' } }), null);
  assert.equal(parseClaudeAccount(null), null);
});

test('claude: calibrated estimate inside the current windows, plan and plan value', () => {
  const { l, use } = engine();
  seedCalibration(use);
  use(A - 30 * MIN, 3); // after the reading, in a new 5-hour window (starts 11:00, floored to the hour)
  l.markReady();
  const c = claudeOf(l.compute(A));
  assert.equal(c.source, 'estimate');
  assert.deepEqual(c.plan, { name: 'Max 5x', monthlyUsd: 100 });
  assert.equal(c.asOf, F);
  assert.match(c.note, /last official reading 3 h ago/);
  const five = win(c, 'five_hour');
  assert.equal(five.estimated, true);
  assert.equal(five.resetsAt, Date.UTC(2026, 0, 20, 16, 0, 0), 'new window 11:00-16:00');
  assert.equal(five.usedPct, 6, '$3 at $0.5 per 1%');
  assert.equal(five.localUsd, 3);
  assert.deepEqual(five.projection, { pctPerHour: 6, fullAt: null }, 'would not fill before the reset');
  const seven = win(c, 'seven_day');
  assert.equal(seven.usedPct, 10.6, 'official 10% + $3 at $5 per 1%');
  assert.equal(seven.resetsAt, F + 3 * D);
  assert.deepEqual(c.value, { apiEquivalentUsd30d: 53, planUsd: 100 });
});

test('claude: projection gives a fill time when the pace would hit 100% before the reset', () => {
  const { l, use } = engine();
  seedCalibration(use);
  use(A - 20 * MIN, 43);
  l.markReady();
  const five = win(claudeOf(l.compute(A)), 'five_hour');
  assert.equal(five.usedPct, 86);
  assert.equal(five.projection.pctPerHour, 86);
  assert.equal(five.projection.fullAt, Math.round(A + (14 / 86) * H));
});

test('claude: a fresh reading is shown as official, unchanged', () => {
  const at = F + 2 * MIN;
  const { l, use } = engine({ at });
  seedCalibration(use);
  l.markReady();
  const c = claudeOf(l.compute(at));
  assert.equal(c.source, 'official');
  assert.equal(c.note, null);
  assert.deepEqual(c.windows.map((w) => [w.id, w.usedPct, w.estimated]), [['five_hour', 20, false], ['seven_day', 10, false]]);
});

test('claude: a reading whose usage is not on this disk is rejected, never turned into a wild estimate', () => {
  const { l, use } = engine({ acct: reading({ five: { pct: 45, resetsAt: F + 2 * H } }) });
  use(F - 2 * D, 5); // some weekly usage, but nothing in the reading's 5-hour window
  use(A - 10 * MIN, 30);
  l.markReady();
  const c = claudeOf(l.compute(A));
  assert.match(c.note, /not in local transcripts/);
  // 5-hour: the reading's window is over and nothing is calibrated: no percentage. Weekly: still the same
  // window as the reading, so its official 10% is a floor (shown as an estimate, nothing added on top).
  assert.deepEqual(c.windows.map((w) => [w.usedPct, w.estimated]), [[null, true], [10, true]]);
  assert.equal(c.source, 'estimate');
  assert.equal(win(c, 'five_hour').localUsd, 30);
  assert.deepEqual(l.exportState().claude.samples, { five_hour: [], seven_day: [] });
});

test('claude: a weekly rate below the 5-hour rate means the week is under-covered: only the 5-hour sample is kept', () => {
  const { l, use } = engine({ acct: reading({ seven: { pct: 60, resetsAt: F + 3 * D } }) });
  use(F - 2 * H, 10); // five: 10/20 = 0.5 ; seven: 10/60 = 0.17 < 0.5
  l.markReady();
  l.compute(A);
  const s = l.exportState().claude.samples;
  assert.equal(s.five_hour.length, 1);
  assert.equal(s.seven_day.length, 0);
});

test('claude: an estimate far above 100% drops the percentage instead of claiming "full"', () => {
  const { l, use } = engine();
  seedCalibration(use);
  use(A - 10 * MIN, 500); // 1000% at $0.5 per 1%
  l.markReady();
  const five = win(claudeOf(l.compute(A)), 'five_hour');
  assert.equal(five.usedPct, null);
  assert.equal(five.projection, null);
});

test('claude: calibration happens once per reading, survives a restart via exportState, and waits for ready', () => {
  const { l, use } = engine();
  seedCalibration(use);
  l.compute(A);
  assert.equal(l.exportState().claude.samples.five_hour.length, 0, 'not before the initial scan is complete');
  l.markReady();
  l.compute(A);
  l.compute(A + 1);
  const st = JSON.parse(JSON.stringify(l.exportState()));
  assert.equal(st.claude.samples.five_hour.length, 1);
  assert.equal(st.claude.tier, 'default_claude_max_5x');
  // restart: no reading in ~/.claude.json any more, local data gone; the persisted reading + samples remain
  const l2 = createLimits({ now: () => A, config, state: st, readClaudeAccount: () => null, dataSince: A - 30 * D });
  l2.addUsage({ key: 'x', ts: A - 30 * MIN, harness: 'claude', provider: 'anthropic', apiEquivalentUsd: 3 });
  l2.markReady();
  const c = claudeOf(l2.compute(A));
  assert.equal(win(c, 'five_hour').usedPct, 6);
  assert.equal(c.asOf, F);
  assert.equal(l2.exportState().claude.samples.five_hour.length, 1, 'the same reading is not sampled twice');
});

test('claude: addUsage is replace-by-key (rescans never double count)', () => {
  const { l } = engine();
  for (let i = 0; i < 3; i++) l.addUsage({ key: 'same', ts: A - 10 * MIN, harness: 'claude', provider: 'anthropic', apiEquivalentUsd: 2 });
  l.markReady();
  assert.equal(claudeOf(l.compute(A)).value.apiEquivalentUsd30d, 2);
});

test('claude: no reading, no tier, no usage -> no provider; usage only -> local with no percentages', () => {
  const none = createLimits({ now: () => A, config });
  assert.equal(claudeOf(none.compute(A)), undefined);
  const { l, use } = engine({ acct: null });
  use(A - 10 * MIN, 1);
  l.markReady();
  const c = claudeOf(l.compute(A));
  assert.equal(c.source, 'local');
  assert.equal(c.plan, null);
  assert.equal(c.value, null);
  assert.match(c.note, /No official reading/);
});

test('codex: official readings, plan value, rollover after the reset and pace from consecutive readings', () => {
  const { l, use } = engine({ acct: null });
  const reset = A + 2 * H;
  const r = (ts, pct) => l.observe({ ts, limits: { provider: 'codex', planType: 'plus', primary: { usedPct: pct, windowMinutes: 300, resetsAt: reset }, secondary: { usedPct: 30, windowMinutes: 10080, resetsAt: A + 3 * D } } });
  r(A - 60 * MIN, 10);
  r(A - 30 * MIN, 15);
  use(A - 30 * MIN, 4, { harness: 'codex', provider: 'openai' });
  l.markReady();
  const c = l.compute(A).providers.find((p) => p.id === 'codex');
  assert.equal(c.source, 'transcript');
  assert.equal(c.asOf, A - 30 * MIN);
  assert.deepEqual(c.plan, { name: 'Plus', monthlyUsd: 20 });
  assert.deepEqual(c.value, { apiEquivalentUsd30d: 4, planUsd: 20 });
  const p = win(c, 'primary');
  assert.deepEqual([p.label, p.usedPct, p.estimated, p.resetsAt, p.windowMs], ['5-hour', 15, false, reset, 5 * H]);
  assert.equal(p.projection.pctPerHour, 10);
  assert.equal(p.projection.fullAt, null, '85% left at 10%/h is after the reset');
  assert.equal(win(c, 'secondary').label, 'Weekly');
  // after the reset the window rolled over: 0%, estimated
  const later = l.compute(reset + MIN).providers.find((x) => x.id === 'codex');
  const p2 = win(later, 'primary');
  assert.deepEqual([p2.usedPct, p2.estimated, p2.resetsAt], [0, true, reset + 5 * H]);
  // persisted reading survives a restart
  const l2 = createLimits({ now: () => A, config, state: JSON.parse(JSON.stringify(l.exportState())) });
  assert.equal(win(l2.compute(A).providers.find((x) => x.id === 'codex'), 'primary').usedPct, 15);
});

test('codex: installed but no reading -> listed with source none and a note', () => {
  const l = createLimits({ now: () => A, config });
  assert.equal(l.compute(A).providers.find((p) => p.id === 'codex'), undefined);
  const c = l.compute(A, { present: (h) => h === 'codex' }).providers.find((p) => p.id === 'codex');
  assert.equal(c.source, 'none');
  assert.deepEqual(c.windows, []);
  assert.match(c.note, /No rate-limit reading/);
});

test('antigravity: reported as "no local limit data", never with invented numbers', () => {
  const l = createLimits({ now: () => A, config });
  assert.equal(l.compute(A).providers.find((p) => p.id === 'agy'), undefined, 'only when installed');
  const g = l.compute(A, { present: (h) => h === 'agy' }).providers.find((p) => p.id === 'agy');
  assert.deepEqual(g, { id: 'agy', label: 'Antigravity', plan: null, source: 'none', asOf: null, note: 'no local limit data', windows: [], rates: [], value: null });
});

test('rates: NVIDIA NIM requests in a sliding 60 s window against the bundled cap; hidden when unused', () => {
  const { l, use } = engine({ acct: null });
  assert.equal(l.compute(A).providers.find((p) => p.id === 'nvidia-nim'), undefined);
  for (let i = 0; i < 7; i++) use(A - i * 5000, 0, { harness: 'omp', provider: 'nvidia-nim' });
  use(A - 61_000, 0, { harness: 'omp', provider: 'nvidia' }); // outside the window
  use(A - 10_000, 0, { harness: 'omp', provider: 'mistral' }); // not a NIM provider
  const n = l.compute(A).providers.find((p) => p.id === 'nvidia-nim');
  assert.equal(n.source, 'local');
  assert.deepEqual(n.rates, [{ id: 'rpm', label: 'Requests / min', used: 7, cap: 40, windowMs: 60_000 }]);
});

test('payload shape: every provider has the documented keys and types', () => {
  const { l, use } = engine();
  seedCalibration(use);
  use(A - 5 * MIN, 1, { harness: 'omp', provider: 'nvidia-nim' });
  l.observe({ ts: A - MIN, limits: { provider: 'codex', planType: 'mystery', primary: { usedPct: 1, windowMinutes: 300, resetsAt: A + H }, secondary: null } });
  l.markReady();
  const p = l.compute(A, { present: () => true });
  assert.equal(p.generatedAt, A);
  for (const x of p.providers) {
    assert.deepEqual(Object.keys(x).sort(), ['asOf', 'id', 'label', 'note', 'plan', 'rates', 'source', 'value', 'windows']);
    assert.ok(['official', 'estimate', 'transcript', 'local', 'none'].includes(x.source));
    for (const w of x.windows) assert.deepEqual(Object.keys(w).sort(), ['ageMs', 'estimated', 'id', 'label', 'localUsd', 'planning', 'projection', 'resetsAt', 'source', 'usedPct', 'windowMs']);
  }
  const codex = p.providers.find((x) => x.id === 'codex');
  assert.equal(codex.plan, null, 'unknown plan id: no invented price');
  assert.match(codex.note, /mystery/);
  const flat = summarizeLimits(p);
  assert.ok(flat.length >= 3);
  for (const f of flat) assert.deepEqual(Object.keys(f).filter((k) => k !== 'source').sort(), ['estimated', 'id', 'label', 'resetsAt', 'usedPct', 'window']);
  assert.ok(flat.some((f) => f.id === 'claude' && f.window === 'five_hour' && f.label === 'Claude · 5-hour'));
});

test('loadLimitsConfig: a user override merges plans and replaces rates by id; a missing override is silent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-limits-'));
  try {
    const over = path.join(dir, 'limits.json');
    fs.writeFileSync(over, JSON.stringify({ providers: { claude: { plans: { custom_tier: { name: 'Team', monthlyUsd: 30 } } } }, rates: [{ id: 'nvidia-nim', label: 'NIM', providers: ['nvidia-nim'], perMinute: 100 }] }));
    const c = loadLimitsConfig({ bundledPath: path.join(repo, 'pricing', 'limits.json'), overridePath: over });
    assert.equal(c.providers.claude.plans.custom_tier.monthlyUsd, 30);
    assert.equal(c.providers.claude.plans.default_claude_max_5x.monthlyUsd, 100, 'bundled plans kept');
    assert.equal(c.rates.find((r) => r.id === 'nvidia-nim').perMinute, 100);
    const m = loadLimitsConfig({ bundledPath: path.join(repo, 'pricing', 'limits.json'), overridePath: path.join(dir, 'missing.json') });
    assert.deepEqual(m.warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claude account reader: reads only <home>/.claude.json through the guard, caches by mtime, refuses symlinks', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-acct-'));
  try {
    const env = { home, platform: process.platform };
    assert.equal(isAllowedPath('claude-account', path.join(home, '.claude.json'), env), true);
    for (const other of [path.join(home, '.claude', 'settings.json'), path.join(home, '.claude.json.backup'), path.join(home, 'x', '.claude.json')]) {
      assert.equal(isAllowedPath('claude-account', other, env), false, other);
    }
    let t = 0;
    const read = createClaudeAccountReader({ home, env, minIntervalMs: 0, now: () => t++ });
    assert.equal(read(), null, 'missing file');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { organizationRateLimitTier: 'default_claude_max_20x', emailAddress: 'x@example.invalid' } }));
    assert.deepEqual(read(), { tier: 'default_claude_max_20x', reading: null });
    fs.writeFileSync(path.join(home, '.claude.json'), '{not json');
    fs.utimesSync(path.join(home, '.claude.json'), new Date(), new Date(Date.now() + 5000));
    assert.equal(read(), null, 'corrupt file degrades to null');
    // symlinked ~/.claude.json is refused
    const real = path.join(home, 'elsewhere.json');
    fs.writeFileSync(real, JSON.stringify({ oauthAccount: { organizationRateLimitTier: 'default_claude_max_5x' } }));
    fs.rmSync(path.join(home, '.claude.json'));
    fs.symlinkSync(real, path.join(home, '.claude.json'));
    assert.equal(read(), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
