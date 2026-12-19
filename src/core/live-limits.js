/**
 * core/live-limits.js - polls the providers' own plan-usage endpoints with the user's EXISTING login and hands
 * the parsed readings to the limits engine (limits.ingestLive) as official readings.
 *
 * Verified endpoints (checked against the installed CLIs; shapes below are what the parsers accept):
 *  - Codex: GET https://chatgpt.com/backend-api/wham/usage
 *      headers: Authorization (bearer access token from ~/.codex/auth.json), ChatGPT-Account-Id (tokens.account_id).
 *      Verified with a real request (HTTP 200). Shape (keys we use):
 *        plan_type: string
 *        rate_limit.primary_window   : {used_percent:number 0..100, limit_window_seconds:number,
 *                                       reset_after_seconds:number, reset_at:number (epoch SECONDS)}
 *        rate_limit.secondary_window : same shape, or null when the plan has a single window
 *      Other keys (email, user_id, credits, spend_control, ...) exist and are deliberately never read.
 *  - Claude: GET https://api.anthropic.com/api/oauth/usage
 *      headers: Authorization (bearer OAuth access token), anthropic-beta: oauth-2025-04-20.
 *      The URL and the beta header string were found in the installed Claude Code binary (path
 *      /api/oauth/usage, beta oauth-2025-04-20, window keys five_hour / seven_day / seven_day_opus /
 *      seven_day_sonnet / seven_day_oauth_apps). The live response could NOT be verified on the build machine
 *      (its stored token had expired, the request returned 401), so the shape is the documented one:
 *        five_hour / seven_day / seven_day_<model|apps> : {utilization:number percent 0..100, resets_at:ISO string}|null
 *      A window whose utilization is not a finite number in 0..100 is dropped, never clamped.
 *  - OpenCode Go: GET https://opencode.ai/inference/go/v1/usage
 *      headers: Authorization (bearer OpenCode Go API key that omp stored in ~/.omp/agent/agent.db, read by
 *      core/credentials.js readOpencodeGoKey). Verified with a real request (HTTP 200). Shape:
 *        usage.rolling / usage.weekly / usage.monthly : {status:string, percent:number 0..100, resetsAt:ISO string}
 *      rolling = 5-hour window that starts at first use; weekly resets Monday 00:00 UTC; monthly at each billing
 *      cycle. Percent only (no dollar amounts, no plan type). 401 = bad key, 403 = key not covered by Go. A window
 *      whose percent is not a finite number in 0..100 is dropped, never clamped.
 *
 * Maintainer notes (invariants):
 *  - Credentials are read ONLY inside a due poll (injected readers from core/credentials.js) and the
 *    Authorization header is built ONLY here. The token never reaches onReading, status(), a log, an error or
 *    any payload; this module has no console output and never refreshes a token itself. A null token
 *    (missing, expired, unreadable) is a silent skip: no fetch, retry no sooner than MIN_INTERVAL_MS.
 *  - In the app the Claude reader is core/claude-auth.js getToken(): when the stored Claude login has expired it
 *    renews it (opt-out) INSIDE this due poll, so the usage request that follows already uses the new token. A
 *    successful refresh is therefore polled right away without any extra request or throttle bypass.
 *  - Throttle: at most one request per provider per MIN_INTERVAL_MS. Failures (401/403/429/5xx/timeout/network/
 *    badjson/unparseable) back off to now + min(MIN_INTERVAL_MS * 2^failures, MAX_BACKOFF_MS), and never earlier
 *    than Retry-After. A success resets failures. Concurrent poll() calls share one in-flight promise.
 *  - poll()/pollAll() never reject. Disabled providers never call the token readers or fetchJson.
 *  - Readings are validated (finite, 0..100) before they can reach the estimator calibration.
 *  - Timers: none here (app.js owns one unref'd interval and calls pollAll()).
 * Side effects: through the injected fetchJson (core/net.js) one HTTPS GET per due poll.
 */

export const MIN_INTERVAL_MS = 300_000;
export const MAX_BACKOFF_MS = 3_600_000;
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';

const PROVIDERS = ['claude', 'codex', 'opencode-go'];
/** OpenCode Go window keys in display order. */
export const OPENCODE_GO_WINDOWS = ['rolling', 'weekly', 'monthly'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
/** Percentage 0..100 or null (no clamping: an out-of-range value means we misread the payload). */
const pctOf = (v) => (isNum(v) && v >= 0 && v <= 100 ? v : null);
/** Epoch ms from an ISO string / ms / seconds, or null. */
function resetMs(v) {
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  if (isNum(v) && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  return null;
}

/**
 * Claude /api/oauth/usage body -> {windows:{five_hour?, seven_day?, seven_day_*?: {pct, resetsAt}}} or null.
 * Same per-window shape as limits.parseClaudeAccount(...).reading.windows. Pure.
 */
export function parseClaudeUsage(json) {
  if (!json || typeof json !== 'object') return null;
  const windows = {};
  for (const key of Object.keys(json)) {
    if (key !== 'five_hour' && !/^seven_day(_[a-z0-9]+)*$/.test(key)) continue;
    const w = json[key];
    if (!w || typeof w !== 'object') continue;
    const pct = pctOf(w.utilization);
    if (pct === null) continue;
    windows[key] = { pct, resetsAt: resetMs(typeof w.resets_at === 'string' ? w.resets_at : null) };
  }
  return Object.keys(windows).length ? { windows } : null;
}

function codexWindow(w, atMs) {
  if (!w || typeof w !== 'object') return null;
  const usedPct = pctOf(w.used_percent);
  const secs = w.limit_window_seconds;
  if (usedPct === null || !isNum(secs) || secs <= 0) return null;
  let resetsAt = null;
  if (w.reset_at !== undefined && w.reset_at !== null) resetsAt = resetMs(w.reset_at);
  // An unparseable reset_at (0, a numeric string) falls back to reset_after_seconds: a null reset never rolls over.
  if (resetsAt === null && isNum(atMs) && isNum(w.reset_after_seconds) && w.reset_after_seconds >= 0) resetsAt = Math.round(atMs + w.reset_after_seconds * 1000);
  return { usedPct, windowMinutes: Math.max(1, Math.round(secs / 60)), resetsAt };
}

/**
 * Codex wham/usage body -> {provider:'openai', planType, primary, secondary} or null when neither window is usable.
 * `atMs` (optional) only anchors reset_after_seconds when reset_at is absent. Pure.
 */
export function parseCodexUsage(json, atMs) {
  if (!json || typeof json !== 'object') return null;
  const rl = json.rate_limit;
  if (!rl || typeof rl !== 'object') return null;
  const primary = codexWindow(rl.primary_window, atMs);
  const secondary = codexWindow(rl.secondary_window, atMs);
  if (!primary && !secondary) return null;
  const plan = typeof json.plan_type === 'string' && /^[a-z0-9_-]{1,24}$/i.test(json.plan_type) ? json.plan_type.toLowerCase() : null;
  return { provider: 'openai', planType: plan, primary, secondary };
}

/**
 * OpenCode Go usage body -> {windows:{rolling?, weekly?, monthly?: {pct, resetsAt}}} or null when no window is
 * usable. Pure.
 */
export function parseOpencodeGoUsage(json) {
  const u = json && typeof json === 'object' ? json.usage : null;
  if (!u || typeof u !== 'object') return null;
  const windows = {};
  for (const key of OPENCODE_GO_WINDOWS) {
    const w = u[key];
    if (!w || typeof w !== 'object') continue;
    const pct = pctOf(w.percent);
    if (pct === null) continue;
    windows[key] = { pct, resetsAt: resetMs(typeof w.resetsAt === 'string' ? w.resetsAt : null) };
  }
  return Object.keys(windows).length ? { windows } : null;
}

/**
 * @param {{now?:()=>number,
 *          fetchJson:(url:string, o:{headers:Record<string,string>})=>Promise<{ok:boolean,status?:number,json?:any,kind?:string,retryAfterS?:number}>,
 *          readClaudeToken:()=>Promise<{token:string}|null>|{token:string}|null,
 *          readCodexToken:()=>Promise<{token:string,accountId?:string|null}|null>|{token:string,accountId?:string|null}|null,
 *          readOpencodeGoKey?:()=>Promise<{token:string}|null>|{token:string}|null,
 *          onReading:(provider:'claude'|'codex'|'opencode-go', reading:object, atMs:number)=>void,
 *          enabled?:{claude?:boolean, codex?:boolean, 'opencode-go'?:boolean}}} o
 */
export function createLiveLimits({ now = Date.now, fetchJson, readClaudeToken, readCodexToken, readOpencodeGoKey, onReading, enabled = {} } = {}) {
  const on = { claude: enabled.claude === true, codex: enabled.codex === true, 'opencode-go': enabled['opencode-go'] === true };
  const st = {};
  for (const p of PROVIDERS) st[p] = { nextAt: 0, failures: 0, inflight: null, state: on[p] ? 'idle' : 'off', lastOkAt: null, kind: undefined };

  const readers = { claude: readClaudeToken, codex: readCodexToken, 'opencode-go': readOpencodeGoKey };

  async function run(provider) {
    const s = st[provider];
    const t0 = now();
    let cred = null;
    try {
      cred = await readers[provider]?.();
    } catch {
      cred = null;
    }
    if (!cred || typeof cred.token !== 'string' || !cred.token) {
      s.nextAt = t0 + MIN_INTERVAL_MS;
      s.setAt = now();
      s.state = 'no-credentials';
      s.kind = undefined;
      return;
    }
    // The only place a credential becomes a header. `headers` is not retained or passed anywhere else.
    const headers = { Authorization: `Bearer ${cred.token}` };
    let url;
    if (provider === 'claude') {
      url = CLAUDE_USAGE_URL;
      headers['anthropic-beta'] = 'oauth-2025-04-20';
    } else if (provider === 'codex') {
      url = CODEX_USAGE_URL;
      if (typeof cred.accountId === 'string' && cred.accountId) headers['ChatGPT-Account-Id'] = cred.accountId;
    } else {
      url = OPENCODE_GO_USAGE_URL;
    }
    cred = null;

    let res;
    try {
      res = await fetchJson(url, { headers });
    } catch {
      res = { ok: false, kind: 'network' };
    }
    const t1 = now();
    let kind = null;
    let retryAfterS;
    if (res && res.ok === true) {
      const reading = provider === 'claude' ? parseClaudeUsage(res.json) : provider === 'codex' ? parseCodexUsage(res.json, t1) : parseOpencodeGoUsage(res.json);
      if (reading) {
        try {
          onReading?.(provider, reading, t1);
        } catch {
          /* a consumer bug must not break polling */
        }
        s.failures = 0;
        s.nextAt = t1 + MIN_INTERVAL_MS;
        s.setAt = now();
        s.state = 'ok';
        s.lastOkAt = t1;
        s.kind = undefined;
        return;
      }
      kind = 'badjson';
    } else {
      kind = typeof res?.kind === 'string' ? res.kind : 'network';
      if (isNum(res?.retryAfterS) && res.retryAfterS > 0) retryAfterS = res.retryAfterS;
    }
    s.failures += 1;
    const backoff = Math.min(MIN_INTERVAL_MS * 2 ** Math.min(s.failures, 10), MAX_BACKOFF_MS);
    s.nextAt = t1 + Math.max(backoff, retryAfterS ? retryAfterS * 1000 : 0);
    s.setAt = now();
    s.state = 'backoff';
    s.kind = kind;
  }

  function poll(provider) {
    const s = st[provider];
    if (!s || !on[provider]) return Promise.resolve();
    if (s.inflight) return s.inflight;
    // A deadline further ahead than any interval this module sets (1 h backoff, Retry-After capped at a day) was
    // set while the clock ran ahead and has since stepped back: it is due now, not in weeks.
    const wait = s.nextAt - now();
    // s.setAt > now: the deadline was set later than now, so the clock stepped back (by any amount): due now.
    if (wait > 0 && wait <= Math.max(MAX_BACKOFF_MS, 86_400_000) && !(s.setAt > now())) return Promise.resolve();
    s.inflight = run(provider)
      .catch(() => {
        s.failures += 1;
        s.nextAt = now() + Math.min(MIN_INTERVAL_MS * 2 ** Math.min(s.failures, 10), MAX_BACKOFF_MS);
        s.setAt = now();
        s.state = 'backoff';
        s.kind = 'network';
      })
      .finally(() => {
        s.inflight = null;
      });
    return s.inflight;
  }

  async function pollAll() {
    await Promise.all(PROVIDERS.map((p) => poll(p)));
  }

  /** Secret-free snapshot for the health view. */
  function status() {
    const out = {};
    for (const p of PROVIDERS) {
      const s = st[p];
      out[p] = { state: s.state, lastOkAt: s.lastOkAt, failures: s.failures };
      if (s.kind) out[p].kind = s.kind;
    }
    return out;
  }

  return { poll, pollAll, status };
}
