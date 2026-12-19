/**
 * limits.js - plan limits from LOCAL data only: official readings where a harness stores one, calibrated
 * estimates where it does not, request-rate counters for capped free providers, and plan value.
 *
 * Sources (this module itself never fetches and never reads credentials; live readings are fetched by
 * core/live-limits.js and handed in through ingestLive()):
 *  - Live: ingestLive('claude'|'codex'|'opencode-go', reading, atMs) takes an official reading fetched with the user's own
 *    login. A Claude live reading replaces the current one only when atMs is newer than its fetchedAtMs and
 *    then goes through the same calibration as a cached one; a Codex live reading is observed like a rollout
 *    reading (newest ts wins, equal ts is a duplicate). Percentages outside 0..100 or non-finite are dropped
 *    before they can reach the usdPerPct calibration.
 *  - Claude: ~/.claude.json `cachedUsageUtilization` (Claude Code's own cached copy of the plan-usage
 *    reading) and `oauthAccount.organizationRateLimitTier`. readClaudeAccount() opens that one file through
 *    safe.assertReadable('claude-account', ...), keeps ONLY those two keys reduced to numbers / a tier id, and
 *    drops everything else at once. The file holds account data: never log it, never return more than this.
 *  - Codex: `limits` events from the codex adapter (rollout token_count.rate_limits): official as of the
 *    last Codex call.
 *  - OpenCode Go: ingestLive('opencode-go', {windows:{rolling?, weekly?, monthly?:{pct, resetsAt}}}, atMs), the
 *    live percent-only reading fetched with the OpenCode Go API key omp stores (newest ts wins). Three windows:
 *    rolling = 5-hour window starting at first use, weekly = resets Monday 00:00 UTC, monthly = billing cycle. A
 *    window whose reset has passed since the reading is shown rolled over (0%, estimated): the rolling one then
 *    has no known reset (the next one starts at first use), weekly advances in 7-day steps, monthly in calendar
 *    months (UTC). No USD calibration and no plan price (the response has no plan type). Shown only when a
 *    reading exists, local usage with provider opencode-go exists, or present('opencode-go') (a key was found).
 *  - Request caps (NVIDIA NIM 40/min): usage events counted in a sliding 60 s window.
 *  - Caps, plan prices and which usage counts toward which plan: pricing/limits.json (+ user override).
 *
 * Claude estimate (the cached reading is refreshed rarely, often days old):
 *  - Weight = API-equivalent USD of local usage that counts toward the plan (config `usage` match, default:
 *    harness claude). Whenever a NEW official reading is seen (by fetchedAtMs) and the local data covers its
 *    window, one calibration sample per window instance is kept (the latest reading of it): usdPerPct = localUsd(window start .. fetchedAt) /
 *    (utilization * localShare). localShare is the Claude Code share of the weekly limit from the reading's
 *    seven_day_breakdown (claude_code percent_of_limit / utilization), else 1: usage from other surfaces
 *    (chat, other machines) is not on this disk and must not inflate the USD per 1%. Samples below 3% are
 *    skipped (too noisy). The rate used is the median of the last 12 samples of the same tier.
 *  - Current window: 7-day resets advance in fixed 7-day steps from the official reset. 5-hour windows
 *    start at the first counted message after the previous one ended (start floored to the hour, as seen in
 *    official resets_at) and last 5 h. If the official reading belongs to the current window the estimate is
 *    official% + localUsd(since reading)/usdPerPct; otherwise localUsd(window)/usdPerPct. Clamped to [0,100].
 *  - Projection: pace = counted USD of the last 60 min / usdPerPct per hour; fullAt = when 100% would be hit
 *    at that pace, null when not before the reset (or no pace). Everything not fresh (> 5 min old) is
 *    marked estimated:true and the provider note states the age of the last official reading.
 *  - Calibration samples and the last readings persist via core/history.js (exportState / state option).
 *
 * Every window carries `source` ('live' = live reading younger than LIVE_FRESH_MS, 'estimated' = estimated:true,
 * else 'cached': ~/.claude.json, a rollout, or an older live reading), `ageMs` (age of the reading the window
 * is based on, null when there is none) and `planning` (planning.js planWindow: remaining %, projected time
 * to 100%, remaining API-equivalent USD, typical sessions left).
 *
 * Payload shape: docs/PROTOCOL.md (`/api/limits`). Pure apart from readClaudeAccount() and loadLimitsConfig().
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertReadable } from '../adapters/safe.js';
import { planWindow } from './planning.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const FRESH_MS = 5 * MIN;
/** A live reading younger than this is labelled source:'live'; older ones count as cached. */
export const LIVE_FRESH_MS = 15 * MIN;
const PLAN_WINDOW_MS = 2 * HOUR; // pace for planning looks at the last 2 h of samples
const INSTANCE_TOL_MS = 2 * MIN; // resets_at of the same window instance never differs by more than this
const MIN_CAL_PCT = 3;
const MAX_SAMPLES = 12;
const SAME_INSTANCE_MS = 10 * 60000; // resets_at of one window instance may jitter between readings
const KEEP_USAGE_MS = 35 * DAY;
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const norm = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

// ---------------------------------------------------------------- config

/** Bundled limits.json merged with an optional user override (providers by id, rates by id). Never throws. */
export function loadLimitsConfig({ bundledPath, overridePath } = {}) {
  const warnings = [];
  const read = (p, label) => {
    if (!p) return {};
    try {
      const v = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); // a BOM (Notepad's UTF-8) is not a syntax error
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      warnings.push(`${label} limits ignored: not a JSON object`); // `null` used to throw on .providers
      return {};
    } catch (e) {
      if (!(e && e.code === 'ENOENT' && label === 'override')) warnings.push(`${label} limits unreadable: ${e && e.message}`);
      return {};
    }
  };
  const b = read(bundledPath, 'bundled');
  const o = read(overridePath, 'override');
  const providers = { ...(b.providers || {}) };
  for (const [id, v] of Object.entries(o.providers || {})) {
    if (v && typeof v === 'object') providers[id] = { ...(providers[id] || {}), ...v, plans: { ...(providers[id]?.plans || {}), ...(v.plans || {}) } };
  }
  const rates = new Map();
  for (const r of [...(Array.isArray(b.rates) ? b.rates : []), ...(Array.isArray(o.rates) ? o.rates : [])]) {
    if (r && typeof r.id === 'string' && Number.isFinite(r.perMinute) && r.perMinute > 0) rates.set(r.id, r);
  }
  // Network switches: per file network:{live,prices,status,claudeTokenRefresh} plus the shorthand top-level live; the override
  // file wins key by key. Only booleans count.
  const netOf = (f) => {
    const n = f && typeof f.network === 'object' && f.network ? f.network : {};
    const out = {};
    for (const k of ['live', 'prices', 'status', 'claudeTokenRefresh']) if (typeof n[k] === 'boolean') out[k] = n[k];
    if (out.live === undefined && typeof f.live === 'boolean') out.live = f.live;
    return out;
  };
  const network = { ...netOf(b), ...netOf(o) };
  return { providers, rates: [...rates.values()], warnings, live: network.live, network };
}

const envOff = (v) => typeof v === 'string' && /^(0|false|off|no)$/i.test(v.trim());

/**
 * Which network features are on: {live, prices, status}, all true by default. Master switches: demo and
 * KULIS_NET=0 turn all three off; KULIS_LIVE_LIMITS=0 turns live limits off; config `network:{...}` / `live`
 * set each one (already merged with the user override by loadLimitsConfig). Pure.
 */
export function resolveNetworkSwitches({ config, env = {}, demo = false } = {}) {
  if (demo || envOff(env?.KULIS_NET)) return { live: false, prices: false, status: false };
  const n = config?.network && typeof config.network === 'object' ? config.network : {};
  const pick = (k, shorthand) => (typeof n[k] === 'boolean' ? n[k] : typeof shorthand === 'boolean' ? shorthand : true);
  return {
    live: pick('live', config?.live) && !envOff(env?.KULIS_LIVE_LIMITS),
    prices: pick('prices'),
    status: pick('status'),
  };
}

/**
 * Whether Kulis may renew an expired Claude Code login with its stored refresh token and write it back
 * (core/claude-auth.js). On by default, but never without live limits: it is off when resolveNetworkSwitches()
 * turns live off (demo, KULIS_NET=0, KULIS_LIVE_LIMITS=0, live:false), with config
 * network.claudeTokenRefresh:false, or with env KULIS_CLAUDE_TOKEN_REFRESH=0. app.js additionally keeps it off
 * under `node --test` unless the test injects the credential I/O. Pure.
 */
export function resolveClaudeTokenRefresh({ config, env = {}, demo = false } = {}) {
  if (!resolveNetworkSwitches({ config, env, demo }).live) return false;
  const n = config?.network && typeof config.network === 'object' ? config.network : {};
  if (n.claudeTokenRefresh === false) return false;
  return !envOff(env?.KULIS_CLAUDE_TOKEN_REFRESH);
}

// ---------------------------------------------------------------- ~/.claude.json reader

/**
 * Reduce the parsed ~/.claude.json to the plan-usage reading: numbers, timestamps and the tier id only.
 * Exported for tests. Returns null when there is no usable reading and no tier.
 */
export function parseClaudeAccount(j) {
  if (!j || typeof j !== 'object') return null;
  const tierRaw = j.oauthAccount && typeof j.oauthAccount === 'object' ? j.oauthAccount.organizationRateLimitTier : null;
  const tier = typeof tierRaw === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(tierRaw) ? tierRaw : null;
  const c = j.cachedUsageUtilization;
  let reading = null;
  if (c && typeof c === 'object' && num(c.fetchedAtMs) && c.utilization && typeof c.utilization === 'object') {
    const u = c.utilization;
    const win = (w) => {
      if (!w || typeof w !== 'object' || num(w.utilization) === null) return null;
      const resetsAt = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : null;
      return { pct: Math.min(100, Math.max(0, w.utilization)), resetsAt: Number.isFinite(resetsAt) ? resetsAt : null };
    };
    const windows = {};
    const five = win(u.five_hour);
    const seven = win(u.seven_day);
    if (five) windows.five_hour = five;
    if (seven) {
      const bd = u.seven_day_breakdown;
      const started = bd && typeof bd.window_started_at === 'string' ? Date.parse(bd.window_started_at) : NaN;
      if (Number.isFinite(started)) seven.startedAt = started;
      windows.seven_day = seven;
    }
    // Claude Code's share of the weekly usage: only that part can be matched against this machine's transcripts.
    let localShare = 1;
    const rows = u.seven_day_breakdown && Array.isArray(u.seven_day_breakdown.rows) ? u.seven_day_breakdown.rows : [];
    const cc = rows.find((r) => r && r.key === 'claude_code');
    if (cc && num(cc.percent_of_limit) !== null && seven && seven.pct > 0) localShare = Math.min(1, Math.max(0, cc.percent_of_limit / seven.pct));
    else if (cc && num(cc.percent) !== null) localShare = Math.min(1, Math.max(0, cc.percent / 100));
    if (Object.keys(windows).length) reading = { fetchedAtMs: c.fetchedAtMs, windows, localShare: r4(localShare) };
  }
  if (!reading && !tier) return null;
  return { tier, reading };
}

/**
 * Reader for ~/.claude.json with an mtime cache (re-read at most every `minIntervalMs`). Goes through the
 * path guard; refuses files over 16 MiB. Returns parseClaudeAccount()'s value or null; never throws.
 */
export function createClaudeAccountReader({ home, env, minIntervalMs = 30_000, now = Date.now }) {
  const file = path.join(path.resolve(home), '.claude.json');
  let checkedAt = -Infinity;
  let mtime = null;
  let value = null;
  return function readClaudeAccount() {
    const t = now();
    if (t - checkedAt < minIntervalMs) return value;
    checkedAt = t;
    try {
      assertReadable('claude-account', file, env ?? { home });
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 16 * 1024 * 1024) return (value = null);
      if (mtime === st.mtimeMs) return value;
      mtime = st.mtimeMs;
      value = parseClaudeAccount(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      value = null;
    }
    return value;
  };
}

// ---------------------------------------------------------------- engine

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const ageText = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown time';
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MIN))} min`;
  if (ms < 2 * DAY) return `${Math.round(ms / HOUR)} h`;
  return `${Math.round(ms / DAY)} d`;
};

const VOLATILE_DROP = new Set(['ageMs', 'generatedAt']);
const VOLATILE_COARSE = new Set(['projectedFullAt', 'fullAt']);
const COARSE_MS = 15 * MIN;

/**
 * Stable string key of a limits payload for "emit only when changed" checks. Drops fields that advance with the clock
 * on every compute() (ageMs, generatedAt) and buckets extrapolated timestamps (projectedFullAt, projection.fullAt:
 * they slide 1:1 with `now` while the pace stays constant), so an idle state yields an identical key. A new reading,
 * a usedPct change or a source flip (live -> cached -> estimated, the age buckets) still changes the key.
 */
export function limitsChangeKey(payload) {
  return JSON.stringify(payload, (k, v) => {
    if (VOLATILE_DROP.has(k)) return undefined;
    if (VOLATILE_COARSE.has(k) && typeof v === 'number') return Math.round(v / COARSE_MS);
    return v;
  });
}

/** source label of a window, see the header. */
function sourceOf(estimated, live, ageMs, rolled = false) {
  // A stale live reading is 'cached' unless its window instance already rolled over (then nothing official is left).
  // Invariant: estimated:true never carries source 'live'.
  if (live && !estimated && ageMs !== null && ageMs < LIVE_FRESH_MS) return 'live';
  if (live && !rolled) return 'cached';
  return estimated ? 'estimated' : 'cached';
}

/** OpenCode Go windows: [id, label, fixed length in ms or null for the calendar-month window]. */
const GO_WINDOWS = [['rolling', '5-hour', 5 * HOUR], ['weekly', 'Weekly', 7 * DAY], ['monthly', 'Monthly', null]];

/** Validated OpenCode Go windows ({id:{pct 0..100, resetsAt|null}}) or null when none is usable. Pure. */
function goWindowsOf(ws) {
  if (!ws || typeof ws !== 'object') return null;
  const out = {};
  for (const [id] of GO_WINDOWS) {
    const x = ws[id];
    if (!x || num(x.pct) === null || x.pct < 0 || x.pct > 100) continue;
    out[id] = { pct: x.pct, resetsAt: num(x.resetsAt) };
  }
  return Object.keys(out).length ? out : null;
}

/** t shifted by n calendar months in UTC, the day clamped to the target month's length. Pure. */
function addMonthsUtc(t, n) {
  const d = new Date(t);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, dim));
  return d.getTime();
}

function windowLabel(minutes) {
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  if (minutes >= 40320 && minutes <= 44640) return 'Monthly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

/**
 * @param {{now?:()=>number, config:{providers:object, rates:object[]}, state?:object|null,
 *          readClaudeAccount?:()=>({tier:string|null, reading:object|null}|null)}} o
 */
export function createLimits({ now = Date.now, config, state = null, readClaudeAccount = () => null, dataSince } = {}) {
  // Oldest instant the local usage ledger is complete from (the scan reads files touched in the last 30 days).
  const horizon = Number.isFinite(dataSince) ? dataSince : now() - 30 * DAY;
  const providersCfg = config?.providers ?? {};
  const ratesCfg = Array.isArray(config?.rates) ? config.rates : [];
  // usage key -> {ts, groups:string[], providerNorm, api}
  const usage = new Map();
  let version = 0;
  let sortedCache = { version: -1 };
  let ready = false;
  /** In-memory log of Claude official readings (cached + live) for planning pace; never persisted. */
  const claudeLog = [];
  /*
   * Newest wins, but a stamp from the future (clock ran ahead, then was corrected) must not pin a reading until
   * real time catches up: a current reading stamped more than a minute ahead loses to any non-future one, and a
   * future-stamped candidate never replaces a non-future current reading.
   */
  const future = (t) => t > now() + 60_000;
  const replaces = (next, cur, orEqual) => {
    if (num(cur) === null) return true;
    if (future(cur)) return !future(next) || (orEqual ? next >= cur : next > cur);
    return !future(next) && (orEqual ? next >= cur : next > cur);
  };

  // ---- persisted state (validated: it is our own file but still untrusted input) ----
  const st = { claude: { samples: { five_hour: [], seven_day: [] }, reading: null, tier: null, calibrated: [], rejected: null }, codex: { reading: null, recent: [] }, go: { reading: null, recent: [] } };
  try {
    const c = state?.claude;
    if (c && typeof c === 'object') {
      for (const w of ['five_hour', 'seven_day']) {
        const xs = Array.isArray(c.samples?.[w]) ? c.samples[w] : [];
        st.claude.samples[w] = xs.filter((x) => x && num(x.at) && num(x.usdPerPct) > 0).map((x) => ({ at: x.at, usdPerPct: x.usdPerPct, tier: typeof x.tier === 'string' ? x.tier : null, ...(num(x.resetsAt) ? { resetsAt: x.resetsAt } : {}) })).slice(-MAX_SAMPLES);
      }
      if (c.reading && num(c.reading.fetchedAtMs)) st.claude.reading = c.reading;
      if (typeof c.tier === 'string') st.claude.tier = c.tier;
      if (Array.isArray(c.calibrated)) st.claude.calibrated = c.calibrated.filter((x) => num(x)).slice(-50);
      if (c.rejected && num(c.rejected.at) && typeof c.rejected.why === 'string') st.claude.rejected = { at: c.rejected.at, why: c.rejected.why };
    }
    const x = state?.codex;
    if (x && typeof x === 'object' && x.reading && num(x.reading.ts)) st.codex.reading = x.reading;
    const g = state?.opencodeGo;
    if (g && typeof g === 'object' && g.reading && num(g.reading.ts)) {
      const windows = goWindowsOf(g.reading.windows);
      if (windows) st.go.reading = { ts: g.reading.ts, windows };
    }
  } catch { /* ignore a bad state */ }

  const matchers = Object.entries(providersCfg).map(([id, p]) => ({
    id,
    rules: (Array.isArray(p?.usage) ? p.usage : []).filter((r) => r && typeof r === 'object'),
  }));
  const groupsOf = (harness, provider) => {
    const h = norm(harness);
    const pv = norm(provider);
    const out = [];
    for (const m of matchers) {
      if (m.rules.some((r) => (r.harness === undefined || norm(r.harness) === h) && (r.provider === undefined || norm(r.provider) === pv))) out.push(m.id);
    }
    return out;
  };

  /** Idempotent per key (replace semantics), like stats.addUsage. */
  function addUsage(u) {
    if (!u || !Number.isFinite(u.ts)) return;
    const key = u.key ?? `anon:${u.ts}:${Math.random()}`;
    const rec = { ts: u.ts, groups: groupsOf(u.harness, u.provider), provider: norm(u.provider), api: Number.isFinite(u.apiEquivalentUsd) && u.apiEquivalentUsd > 0 ? u.apiEquivalentUsd : 0 };
    const replaced = usage.has(key);
    usage.set(key, rec);
    // A new call in time order extends the cached series; anything else (a replaced key, an older ts) rebuilds them.
    // Rebuilding on every event made compute() O(n log n) over 35 days of usage on each 5 s tick during ingest.
    if (replaced || sortedCache.version !== version || !appendCached(rec)) version++;
  }
  function appendCached(rec) {
    if (rec.ts < now() - KEEP_USAGE_MS) return false; // a rebuild prunes it; an append would keep it
    const hit = [];
    for (const g of rec.groups) {
      const c = sortedCache.by.get(g);
      if (!c) continue;
      if (c.ts.length && rec.ts < c.ts[c.ts.length - 1]) return false;
      hit.push(c);
    }
    for (const c of hit) { c.ts.push(rec.ts); c.pre.push(c.pre[c.pre.length - 1] + rec.api); }
    return true;
  }

  /** A `limits` event payload from an adapter (currently codex). Keeps the newest reading by ts. */
  function observe(ev) {
    const l = ev?.limits;
    if (!l || l.provider !== 'codex' || !Number.isFinite(ev.ts)) return;
    observeCodex(l, ev.ts, null);
  }

  /** Shared by rollout events and live readings. strict: reject usedPct outside 0..100 (live input). */
  function observeCodex(l, ts, origin, strict = false) {
    const w = (x) => {
      if (!x || num(x.usedPct) === null || !num(x.windowMinutes) || x.windowMinutes <= 0) return null;
      if (strict && (x.usedPct < 0 || x.usedPct > 100)) return null;
      return { usedPct: x.usedPct, windowMinutes: x.windowMinutes, resetsAt: num(x.resetsAt) };
    };
    const reading = { ts, planType: typeof l.planType === 'string' ? l.planType : null, primary: w(l.primary), secondary: w(l.secondary) };
    if (origin) reading.origin = origin;
    if (strict && !reading.primary && !reading.secondary) return false;
    const rec = st.codex.recent;
    if (!rec.some((r) => r.ts === reading.ts)) {
      rec.push(reading);
      rec.sort((a, b) => a.ts - b.ts);
      if (rec.length > 200) rec.splice(0, rec.length - 200);
    }
    // Newest wins; an equal ts is the same moment seen twice (rollout re-read, live vs rollout): keep the first.
    if (!st.codex.reading || replaces(reading.ts, st.codex.reading.ts, false)) {
      st.codex.reading = reading;
      return true;
    }
    return false;
  }

  /** Take an OpenCode Go live reading; newest ts wins. Returns true when it became the current reading. */
  function observeGo(reading, ts) {
    const windows = goWindowsOf(reading?.windows);
    if (!windows) return false;
    const r = { ts, windows };
    const rec = st.go.recent;
    if (!rec.some((x) => x.ts === ts)) {
      rec.push(r);
      rec.sort((a, b) => a.ts - b.ts);
      if (rec.length > 200) rec.splice(0, rec.length - 200);
    }
    if (!st.go.reading || replaces(ts, st.go.reading.ts, false)) {
      st.go.reading = r;
      return true;
    }
    return false;
  }

  function logClaude(reading) {
    if (!reading || !num(reading.fetchedAtMs) || claudeLog.some((x) => x.ts === reading.fetchedAtMs)) return;
    claudeLog.push({ ts: reading.fetchedAtMs, windows: reading.windows });
    claudeLog.sort((a, b) => a.ts - b.ts);
    if (claudeLog.length > 200) claudeLog.splice(0, claudeLog.length - 200);
  }

  /**
   * Take a live official reading (core/live-limits.js). Returns true when it became the current reading.
   * claude: {windows:{five_hour?:{pct,resetsAt}, seven_day?:{...}}}; codex: {planType, primary, secondary}
   * (the NormalizedEvent limits shape). Invalid percentages are dropped; nothing here throws.
   */
  function ingestLive(provider, reading, atMs) {
    try {
      if (!reading || typeof reading !== 'object' || !num(atMs)) return false;
      if (provider === 'codex') return observeCodex(reading, atMs, 'live', true);
      if (provider === 'opencode-go') return observeGo(reading, atMs);
      if (provider !== 'claude') return false;
      const windows = {};
      for (const wid of ['five_hour', 'seven_day']) {
        const x = reading.windows?.[wid];
        if (!x || num(x.pct) === null || x.pct < 0 || x.pct > 100) continue;
        windows[wid] = { pct: x.pct, resetsAt: num(x.resetsAt) };
        if (num(x.startedAt) !== null) windows[wid].startedAt = x.startedAt;
      }
      if (!Object.keys(windows).length) return false;
      syncClaudeAccount();
      const cur = st.claude.reading;
      if (cur && !replaces(atMs, cur.fetchedAtMs, false)) return false;
      // The live endpoint has no per-surface breakdown: keep the last known Claude Code share of the weekly limit.
      const localShare = num(cur?.localShare) ?? 1;
      st.claude.reading = { fetchedAtMs: atMs, windows, localShare, origin: 'live' };
      logClaude(st.claude.reading);
      return true;
    } catch {
      return false;
    }
  }

  function markReady() {
    ready = true;
  }

  /** Counted usage of one group, sorted by ts, with prefix sums for O(log n) range queries. */
  function series(group) {
    // Rebuilt when the data changed out of order, and hourly so old usage is still pruned while calls only append.
    if (sortedCache.version !== version || !(Math.abs(now() - sortedCache.at) < 3600e3)) {
      const cutoff = now() - KEEP_USAGE_MS;
      for (const [k, u] of usage) if (u.ts < cutoff) usage.delete(k);
      version++;
      sortedCache = { version, at: now(), by: new Map() };
    }
    let s = sortedCache.by.get(group);
    if (!s) {
      const xs = [];
      for (const u of usage.values()) if (u.groups.includes(group)) xs.push(u);
      xs.sort((a, b) => a.ts - b.ts);
      const ts = xs.map((x) => x.ts);
      const pre = [0];
      for (let i = 0; i < xs.length; i++) pre.push(pre[i] + xs[i].api);
      s = { ts, pre };
      sortedCache.by.set(group, s);
    }
    return s;
  }
  const lowerBound = (arr, x) => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (arr[m] < x) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  /**
   * Sum of counted USD with from <= ts <= to. Both ends are inclusive at epoch-ms magnitude (`+ 1e-6` is lost to float
   * spacing), and that is relied on: a five-hour window starts at its first call floored to the hour, so a call exactly
   * on the hour opens the window and must be counted in it (R86-01). Only exact-millisecond ties share a call.
   */
  function usd(group, from, to) {
    const s = series(group);
    const i = lowerBound(s.ts, from + 1e-6);
    const j = lowerBound(s.ts, to + 1e-6);
    return j > i ? s.pre[j] - s.pre[i] : 0;
  }
  const firstTs = (group) => {
    const s = series(group);
    return s.ts.length ? s.ts[0] : null;
  };
  const firstAfter = (group, t) => {
    const s = series(group);
    const i = lowerBound(s.ts, t + 1e-6);
    return i < s.ts.length ? s.ts[i] : null;
  };

  // ---- claude ----
  function claudeWindowsCfg() {
    const w = providersCfg.claude?.windows ?? {};
    return {
      five_hour: { label: w.five_hour?.label ?? '5-hour', windowMs: num(w.five_hour?.windowMs) ?? 5 * HOUR },
      seven_day: { label: w.seven_day?.label ?? 'Weekly', windowMs: num(w.seven_day?.windowMs) ?? 7 * DAY },
    };
  }

  /**
   * Take calibration samples from a reading not seen before (needs the initial scan: ready).
   * Coverage checks, because a reading also counts usage this disk never saw (other machines, cloud
   * sessions, deleted transcripts) and one bad sample would make every later estimate absurd:
   *  - a window whose official share is >= 3% but whose local USD is ~0 proves the reading's recent usage is
   *    not local: the WHOLE reading is rejected (the other window shares that blind spot);
   *  - the weekly limit is larger than the 5-hour one, so USD per weekly 1% must be >= USD per 5-hour 1%;
   *    a smaller weekly rate means the week is under-covered and only the 5-hour sample is kept.
   * The verdict is remembered per fetchedAtMs (st.claude.calibrated) so a reading is judged once.
   */
  function calibrate(reading, tier) {
    if (!ready || !reading || st.claude.calibrated.includes(reading.fetchedAtMs)) return;
    if (firstTs('claude') === null) return; // no local data yet: try again later
    st.claude.calibrated.push(reading.fetchedAtMs);
    if (st.claude.calibrated.length > 50) st.claude.calibrated.shift();
    const cfgW = claudeWindowsCfg();
    const cand = {};
    for (const wid of ['five_hour', 'seven_day']) {
      const off = reading.windows?.[wid];
      if (!off || !num(off.resetsAt) || off.resetsAt <= reading.fetchedAtMs) continue;
      const start = num(off.startedAt) ?? off.resetsAt - cfgW[wid].windowMs;
      if (start < horizon) continue; // local data does not cover the whole window (scan horizon)
      const pctLocal = off.pct * (num(reading.localShare) ?? 1);
      if (pctLocal < MIN_CAL_PCT) continue;
      const local = usd('claude', start, reading.fetchedAtMs);
      if (local < 0.01) {
        st.claude.rejected = { at: reading.fetchedAtMs, why: 'uncovered' };
        return;
      }
      cand[wid] = local / pctLocal;
    }
    if (cand.five_hour && cand.seven_day && cand.seven_day < cand.five_hour) {
      delete cand.seven_day;
      st.claude.rejected = { at: reading.fetchedAtMs, why: 'week-uncovered' };
    }
    for (const [wid, usdPerPctV] of Object.entries(cand)) {
      const xs = st.claude.samples[wid];
      // One sample per window instance: live polling reads the same window every few minutes, and a dozen
      // correlated samples of one instance would evict every earlier window from the median. The latest
      // reading of an instance replaces the earlier one (more usage in it, less noise).
      const resetsAt = reading.windows[wid].resetsAt;
      const same = xs.findIndex((x) => num(x.resetsAt) && Math.abs(x.resetsAt - resetsAt) <= SAME_INSTANCE_MS);
      if (same >= 0) xs.splice(same, 1);
      xs.push({ at: reading.fetchedAtMs, usdPerPct: usdPerPctV, tier, resetsAt });
      xs.sort((x, y) => x.at - y.at);
      if (xs.length > MAX_SAMPLES) xs.splice(0, xs.length - MAX_SAMPLES);
    }
  }

  function usdPerPct(wid, tier) {
    const xs = st.claude.samples[wid].filter((x) => !tier || !x.tier || x.tier === tier);
    return median(xs.map((x) => x.usdPerPct));
  }

  /** [start, reset] of the current 5-hour window, or null when no window is running (see header). */
  function fiveHourWindow(at, off, W) {
    if (off && num(off.resetsAt) && off.resetsAt > at && off.resetsAt - W <= at) return { start: off.resetsAt - W, reset: off.resetsAt };
    let anchor = off && num(off.resetsAt) && off.resetsAt <= at ? off.resetsAt : at - 30 * DAY;
    for (let guard = 0; guard < 400; guard++) {
      const t = firstAfter('claude', anchor);
      if (t === null || t > at) return null;
      const start = Math.floor(t / HOUR) * HOUR;
      const reset = start + W;
      if (reset > at) return { start, reset };
      anchor = reset;
    }
    return null;
  }

  /** Merge the ~/.claude.json account reading into state (newest wins). Shared by compute and ingestLive. */
  function syncClaudeAccount() {
    const acct = (() => { try { return readClaudeAccount(); } catch { return null; } })();
    if (acct?.tier) st.claude.tier = acct.tier;
    if (acct?.reading && (!st.claude.reading || replaces(acct.reading.fetchedAtMs, st.claude.reading.fetchedAtMs, true))) st.claude.reading = acct.reading;
    return acct;
  }

  function claudeProvider(at, medianUsd = null) {
    const acct = syncClaudeAccount();
    logClaude(acct?.reading);
    if (st.claude.reading) logClaude(st.claude.reading);
    const tier = st.claude.tier;
    const reading = st.claude.reading;
    calibrate(reading, tier);
    const cfg = providersCfg.claude ?? {};
    const planCfg = tier ? cfg.plans?.[tier] : null;
    const plan = planCfg && typeof planCfg.name === 'string' ? { name: planCfg.name, monthlyUsd: num(planCfg.monthlyUsd) } : null;
    const cfgW = claudeWindowsCfg();
    const hasLocal = firstTs('claude') !== null;
    if (!reading && !hasLocal && !tier) return null;

    const windows = [];
    let anyEstimated = false;
    let anyPct = false;
    let calibratedAny = false;
    let suspect = false;
    for (const wid of ['five_hour', 'seven_day']) {
      const W = cfgW[wid].windowMs;
      const off = reading?.windows?.[wid] ?? null;
      let win;
      if (wid === 'seven_day') {
        if (off && num(off.resetsAt)) {
          let reset = off.resetsAt;
          if (reset <= at) reset += Math.ceil((at - reset + 1) / W) * W;
          win = { start: reset - W, reset };
        } else win = { start: at - W, reset: null }; // rolling view: no known cadence
      } else win = fiveHourWindow(at, off, W);
      const rate = usdPerPct(wid, tier);
      if (rate) calibratedAny = true;
      const localUsd = win ? usd('claude', win.start, at) : 0;
      let usedPct = null;
      let estimated = true;
      const sameWindow = !!(win && off && num(off.resetsAt) && win.reset !== null && Math.abs(off.resetsAt - win.reset) < MIN && reading.fetchedAtMs >= win.start);
      if (!win) {
        usedPct = 0; // no 5-hour window running: nothing counted since the last one ended
      } else if (sameWindow) {
        // A live fetch is re-polled every few minutes, so it stays "fresh" (and source 'live') for LIVE_FRESH_MS; a file
        // reading (~/.claude.json) only for FRESH_MS. Keeps estimated:true => source !== 'live' and stops the label
        // flipping between polls.
        const age = at - reading.fetchedAtMs;
        const fresh = reading.origin === 'live' ? age < LIVE_FRESH_MS : age <= FRESH_MS;
        const delta = usd('claude', reading.fetchedAtMs, at);
        usedPct = off.pct + (rate && !fresh ? delta / rate : 0);
        estimated = !fresh;
      } else if (rate) {
        usedPct = localUsd / rate;
      }
      // Far above 100% cannot be real (the plan blocks at 100): the calibration does not fit this machine's
      // usage any more. Say so instead of showing a confident "100%".
      let rateUsable = !!rate;
      if (usedPct !== null && usedPct > 125 && estimated) {
        usedPct = null;
        rateUsable = false;
        suspect = true;
      }
      if (usedPct !== null) {
        const raw = Math.min(100, Math.max(0, usedPct));
        // 99.96 must not round to a "full" 100 (and a projection of full now): only a real 100 reads as full.
        usedPct = raw < 100 ? Math.min(99.9, r1(raw)) : 100;
        anyPct = true;
      }
      if (estimated) anyEstimated = true;
      let projection = null;
      if (rateUsable && usedPct !== null && win) {
        const pctPerHour = usd('claude', at - HOUR, at) / rate;
        let fullAt = null;
        if (usedPct >= 100) fullAt = at;
        else if (pctPerHour > 0) {
          fullAt = Math.round(at + ((100 - usedPct) / pctPerHour) * HOUR);
          if (win.reset !== null && fullAt >= win.reset) fullAt = null;
        }
        projection = { pctPerHour: r2(pctPerHour), fullAt };
      }
      const w = { id: wid, label: cfgW[wid].label, usedPct, estimated, resetsAt: win ? win.reset : null, windowMs: W, projection, localUsd: r4(localUsd) };
      const ageMs = reading ? Math.max(0, at - reading.fetchedAtMs) : null;
      w.source = sourceOf(estimated, reading?.origin === 'live', ageMs, !sameWindow);
      w.ageMs = ageMs;
      // Pace samples: official readings of THIS window instance, then the current value; with only one point
      // the last hour of local usage (projection.pctPerHour) stands in for a second one.
      let samples = [];
      if (win && win.reset !== null) {
        samples = claudeLog
          .filter((x) => x.ts >= at - PLAN_WINDOW_MS && x.windows?.[wid] && num(x.windows[wid].resetsAt) !== null && Math.abs(x.windows[wid].resetsAt - win.reset) < INSTANCE_TOL_MS)
          .map((x) => ({ ts: x.ts, usedPct: x.windows[wid].pct }));
        if (usedPct !== null && !samples.some((x) => x.ts >= at)) samples.push({ ts: at, usedPct });
        if (samples.length < 2 && projection && projection.pctPerHour > 0 && usedPct !== null) samples = [{ ts: at - HOUR, usedPct: usedPct - projection.pctPerHour }, { ts: at, usedPct }];
      }
      w.planning = planWindow(w, { samples, usdPerPct: rateUsable ? rate : null, medianSessionUsd: medianUsd, now: at });
      windows.push(w);
    }
    let source;
    let note = null;
    const rej = st.claude.rejected && reading && st.claude.rejected.at === reading.fetchedAtMs ? st.claude.rejected : null;
    const why = suspect
      ? 'Calibration does not fit current local usage; waiting for a fresh official reading'
      : rej
        ? `Not calibrated: the last official reading (${ageText(at - reading.fetchedAtMs)} old) counts usage that is not in local transcripts (other machines, cloud sessions or deleted files)`
        : reading ? 'Not calibrated yet: needs an official reading whose window the local transcripts cover' : 'No official reading on this machine; showing local usage only';
    if (!anyPct || (suspect && !calibratedAny)) {
      source = hasLocal ? 'local' : 'none';
      note = why;
    } else if (!anyEstimated) source = 'official';
    else {
      source = 'estimate';
      const age = reading ? `last official reading ${ageText(at - reading.fetchedAtMs)} ago` : 'no official reading';
      note = `Estimated from local Claude Code usage; ${age}${calibratedAny ? (suspect ? `. ${why}` : '') : `. ${why}`}`;
    }
    if (tier && !plan) note = `${note ? `${note}. ` : ''}Plan "${tier}" has no price in limits.json`;
    return {
      id: 'claude',
      label: cfg.label ?? 'Claude',
      plan,
      source,
      asOf: reading ? reading.fetchedAtMs : null,
      note,
      windows,
      rates: [],
      value: plan && plan.monthlyUsd !== null ? { apiEquivalentUsd30d: r2(usd('claude', at - 30 * DAY, at)), planUsd: plan.monthlyUsd } : null,
    };
  }

  // ---- codex ----
  function codexProvider(at, present, medianUsd = null) {
    const r = st.codex.reading;
    const cfg = providersCfg.codex ?? {};
    const hasLocal = firstTs('codex') !== null;
    if (!r && !hasLocal && !present('codex')) return null;
    const planCfg = r?.planType ? cfg.plans?.[r.planType] : null;
    const plan = planCfg && typeof planCfg.name === 'string' ? { name: planCfg.name, monthlyUsd: num(planCfg.monthlyUsd) } : null;
    const windows = [];
    for (const [id, w] of [['primary', r?.primary], ['secondary', r?.secondary]]) {
      if (!w) continue;
      const W = w.windowMinutes * MIN;
      let reset = w.resetsAt;
      let usedPct = w.usedPct;
      let estimated = false;
      if (reset !== null && reset <= at) {
        // The window rolled over since the last Codex call, and every call records a fresh reading: nothing was
        // used here since. Other machines are invisible, hence estimated.
        reset += Math.ceil((at - reset + 1) / W) * W;
        usedPct = 0;
        estimated = true;
      }
      // Pace from consecutive official readings inside the current window (last 2 h).
      let projection = null;
      const pts = st.codex.recent.filter((x) => x.ts >= at - 2 * HOUR && x[id] && w.resetsAt !== null && x[id].resetsAt !== null && Math.abs(x[id].resetsAt - w.resetsAt) < 2 * MIN);
      if (!estimated && pts.length >= 2) {
        const a = pts[0];
        const b = pts[pts.length - 1];
        const hours = (b.ts - a.ts) / HOUR;
        if (hours > 0) {
          const pctPerHour = Math.max(0, (b[id].usedPct - a[id].usedPct) / hours);
          let fullAt = pctPerHour > 0 ? Math.round(b.ts + ((100 - b[id].usedPct) / pctPerHour) * HOUR) : null;
          if (fullAt !== null && reset !== null && fullAt >= reset) fullAt = null;
          // A pace from old readings is not the current pace: drop it when the newest reading is over 30 min old (Codex readings arrive only with a call) or fullAt is past.
          if (at - b.ts <= 30 * MIN && (fullAt === null || fullAt > at)) projection = { pctPerHour: r2(pctPerHour), fullAt };
        }
      }
      // 99.96 must not round to a "full" 100 (as for Claude, R25-02).
      const win = { id, label: windowLabel(w.windowMinutes), usedPct: usedPct < 100 ? Math.min(99.9, r1(usedPct)) : r1(usedPct), estimated, resetsAt: reset, windowMs: W, projection, localUsd: r4(usd('codex', reset !== null ? reset - W : at - W, at)) };
      const ageMs = Math.max(0, at - r.ts);
      win.source = sourceOf(estimated, r.origin === 'live', ageMs, estimated);
      win.ageMs = ageMs;
      const samples = estimated || w.resetsAt === null
        ? []
        : st.codex.recent.filter((x) => x.ts >= at - PLAN_WINDOW_MS && x[id] && x[id].resetsAt !== null && Math.abs(x[id].resetsAt - w.resetsAt) < INSTANCE_TOL_MS).map((x) => ({ ts: x.ts, usedPct: x[id].usedPct }));
      win.planning = planWindow(win, { samples, usdPerPct: null, medianSessionUsd: medianUsd, now: at });
      windows.push(win);
    }
    return {
      id: 'codex',
      label: cfg.label ?? 'Codex',
      plan,
      source: r ? 'transcript' : hasLocal ? 'local' : 'none',
      asOf: r ? r.ts : null,
      note: r ? (r.planType && !plan ? `Plan "${r.planType}" has no price in limits.json` : null) : 'No rate-limit reading in recent Codex sessions',
      windows,
      rates: [],
      value: plan && plan.monthlyUsd !== null ? { apiEquivalentUsd30d: r2(usd('codex', at - 30 * DAY, at)), planUsd: plan.monthlyUsd } : null,
    };
  }

  // ---- opencode go ----
  function goProvider(at, present) {
    const r = st.go.reading;
    const cfg = providersCfg['opencode-go'] ?? {};
    const hasLocal = firstTs('opencode-go') !== null;
    if (!r && !hasLocal && !present('opencode-go')) return null;
    const windows = [];
    for (const [id, label, fixedW] of GO_WINDOWS) {
      const w = r?.windows?.[id];
      if (!w) continue;
      let reset = w.resetsAt;
      let usedPct = w.pct;
      let estimated = false;
      if (reset !== null && reset <= at) {
        // Rolled over since the reading: nothing official is known about the new instance.
        usedPct = 0;
        estimated = true;
        if (id === 'rolling') reset = null; // the next 5-hour window starts at first use
        else if (id === 'weekly') reset += Math.ceil((at - reset + 1) / fixedW) * fixedW;
        else for (let i = 0; i < 240 && reset <= at; i++) reset = addMonthsUtc(reset, 1);
      }
      const W = fixedW ?? (reset !== null ? reset - addMonthsUtc(reset, -1) : 30 * DAY);
      // Pace from consecutive live readings of THIS window instance (last 2 h), as for Codex.
      const pts = estimated || w.resetsAt === null ? [] : st.go.recent.filter((x) => x.ts >= at - PLAN_WINDOW_MS && x.windows[id] && x.windows[id].resetsAt !== null && Math.abs(x.windows[id].resetsAt - w.resetsAt) < INSTANCE_TOL_MS);
      let projection = null;
      if (pts.length >= 2) {
        const a = pts[0];
        const b = pts[pts.length - 1];
        const hours = (b.ts - a.ts) / HOUR;
        if (hours > 0) {
          const pctPerHour = Math.max(0, (b.windows[id].pct - a.windows[id].pct) / hours);
          let fullAt = pctPerHour > 0 ? Math.round(b.ts + ((100 - b.windows[id].pct) / pctPerHour) * HOUR) : null;
          if (fullAt !== null && reset !== null && fullAt >= reset) fullAt = null;
          if (at - b.ts <= 30 * MIN && (fullAt === null || fullAt > at)) projection = { pctPerHour: r2(pctPerHour), fullAt };
        }
      }
      const shown = usedPct < 100 ? Math.min(99.9, r1(usedPct)) : r1(usedPct);
      const win = { id, label, usedPct: shown, estimated, resetsAt: reset, windowMs: W, projection, localUsd: r4(usd('opencode-go', reset !== null ? reset - W : at - W, at)) };
      const ageMs = Math.max(0, at - r.ts);
      win.source = sourceOf(estimated, true, ageMs, estimated);
      win.ageMs = ageMs;
      win.planning = planWindow(win, { samples: pts.map((x) => ({ ts: x.ts, usedPct: x.windows[id].pct })), usdPerPct: null, medianSessionUsd: null, now: at });
      windows.push(win);
    }
    return {
      id: 'opencode-go',
      label: typeof cfg.label === 'string' ? cfg.label : 'OpenCode Go',
      plan: null,
      source: r ? 'official' : hasLocal ? 'local' : 'none',
      asOf: r ? r.ts : null,
      note: r ? null : 'No live OpenCode Go reading yet (it needs the OpenCode Go API key that omp stores)',
      windows,
      rates: [],
      value: null,
    };
  }

  function rateProviders(at) {
    const out = [];
    for (const rc of ratesCfg) {
      const set = new Set((Array.isArray(rc.providers) ? rc.providers : [rc.id]).map(norm));
      let used = 0;
      let seen = false;
      for (const u of usage.values()) {
        if (!set.has(u.provider)) continue;
        if (u.ts > at - 30 * DAY) seen = true;
        if (u.ts > at - MIN && u.ts <= at) used++;
      }
      if (!seen) continue;
      out.push({
        id: rc.id,
        label: typeof rc.label === 'string' ? rc.label : rc.id,
        plan: null,
        source: 'local',
        asOf: at,
        note: typeof rc.note === 'string' ? rc.note : null,
        windows: [],
        rates: [{ id: 'rpm', label: 'Requests / min', used, cap: rc.perMinute, windowMs: MIN }],
        value: null,
      });
    }
    return out;
  }

  /**
   * @param {number} [at]
   * @param {{present?:(harness:string)=>boolean, medianSessionUsd?:{claude?:number|null, codex?:number|null}}} [o]
   *   present: the harness is installed (adapter not absent); medianSessionUsd: typical priced session cost per
   *   provider for the planning panel (null = unknown, never 0).
   */
  function compute(at = now(), { present = () => false, medianSessionUsd: med = null } = {}) {
    const providers = [];
    try {
      const c = claudeProvider(at, num(med?.claude));
      if (c) providers.push(c);
    } catch { /* a broken reading must not take the payload down */ }
    try {
      const x = codexProvider(at, present, num(med?.codex));
      if (x) providers.push(x);
    } catch { /* idem */ }
    try {
      const g = goProvider(at, present);
      if (g) providers.push(g);
    } catch { /* idem */ }
    for (const [id, p] of Object.entries(providersCfg)) {
      if (id === 'claude' || id === 'codex' || id === 'opencode-go' || !present(id)) continue;
      providers.push({ id, label: typeof p.label === 'string' ? p.label : id, plan: null, source: 'none', asOf: null, note: typeof p.note === 'string' ? p.note : 'no local limit data', windows: [], rates: [], value: null });
    }
    providers.push(...rateProviders(at));
    return { generatedAt: at, providers };
  }

  /** Persistable state (numbers, plan ids, timestamps only). */
  function exportState() {
    return {
      claude: { samples: st.claude.samples, reading: st.claude.reading, tier: st.claude.tier, calibrated: st.claude.calibrated, rejected: st.claude.rejected },
      codex: { reading: st.codex.reading },
      opencodeGo: { reading: st.go.reading },
    };
  }

  return { addUsage, observe, ingestLive, markReady, compute, exportState };
}

/** Flatten a limits payload for /api/summary: one entry per window with a percentage. */
export function summarizeLimits(payload) {
  const out = [];
  for (const p of payload?.providers ?? []) {
    for (const w of p.windows ?? []) {
      if (w.usedPct === null || w.usedPct === undefined) continue;
      const item = { id: p.id, label: `${p.label} · ${w.label}`, window: w.id, usedPct: w.usedPct, resetsAt: w.resetsAt, estimated: !!w.estimated };
      if (typeof w.source === 'string') item.source = w.source;
      out.push(item);
    }
  }
  return out;
}
