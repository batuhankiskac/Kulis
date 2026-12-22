/**
 * core/claude-auth.js - hands live-limits.js a usable Claude OAuth access token and, when the stored one has
 * expired, renews it with the stored refresh token and writes the new login back, exactly the way the Claude
 * Code CLI does. Why: people who work in the Claude desktop app never run the CLI, so the CLI's Keychain token
 * expires and is never renewed; without this, live Claude limits stop. The user approved this behaviour; it
 * has its own off switch (limits.json network.claudeTokenRefresh:false, KULIS_CLAUDE_TOKEN_REFRESH=0) and is off
 * whenever live limits are off, in --demo, and under `node --test` unless the test injects its I/O.
 *
 * Refresh exchange (mirrors Claude Code CLI 2.1.x, verified from its binary):
 *   POST https://platform.claude.com/v1/oauth/token   Content-Type: application/json, 30 s timeout, no redirects
 *   body {grant_type:'refresh_token', refresh_token:<stored>, client_id:CLIENT_ID, scope:<stored scopes joined ' '>}
 *   200 -> access_token, refresh_token? (absent: keep the old one), expires_in (s), refresh_token_expires_in? (s),
 *          scope? (space separated)
 *
 * Maintainer notes (invariants):
 *  - Refresh only when: switched on, the access token is expired or expires within REFRESH_AHEAD_MS, a refresh
 *    token exists, refreshTokenExpiresAt (if present) is in the future, the refresh token is not blocked by an
 *    earlier 400/401, no backoff is pending, and the merged document stays under the store's sanity bound
 *    (256 KiB; a refresh we could not persist would rotate the CLI's refresh token away, so we do not start one).
 *    Size alone is no reason to refuse on macOS: like the CLI, large documents are written through argv.
 *  - Single-flight: concurrent getToken() calls share one promise, so there is at most one POST at a time.
 *  - The store is re-read (a) right before the POST: if the CLI refreshed meanwhile its token is used and no POST
 *    is made; (b) right before the write (compare-and-swap on the refresh token): if it changed, someone else
 *    refreshed concurrently, the store wins and nothing is written; (c) after the write, to verify that the
 *    stored access token is the new one.
 *  - Failures: HTTP 400/401 (invalid_grant & co.) block that refresh token until the stored one changes. Any other
 *    failure (network, timeout, 429, 5xx, unusable body) backs off exponentially, BACKOFF_START_MS doubling to
 *    BACKOFF_MAX_MS (never earlier than Retry-After). A refresh that succeeded but could not be written or
 *    verified keeps the new login IN MEMORY ONLY (live polling keeps working), retries the write with
 *    WRITE_RETRY_START_MS..BACKOFF_MAX_MS backoff and raises `warning` (WRITE_WARNING) in status(), because the
 *    old refresh token the CLI holds may already be rotated.
 *  - Secrets: tokens exist only in local variables, in `mem` (the unpersisted login) and as the token returned by
 *    getToken() to live-limits (same contract as credentials.readClaudeToken). Blocked / CAS refresh tokens are
 *    remembered only as truncated SHA-256 fingerprints. status() is an allowlisted, secret-free snapshot; no
 *    error, log, history.json, API payload or SSE frame ever receives a token. No console output here.
 *  - getToken() and status() never throw / reject.
 * Side effects: through the injected store (core/credentials.js: Keychain / file reads and the write-back) and the
 * injected fetchJson (core/net.js: one HTTPS POST per refresh). No timers: callers (live-limits) drive it.
 */
import { createHash } from 'node:crypto';
import { claudeOauthFields } from './credentials.js';

export const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
export const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
export const REFRESH_AHEAD_MS = 5 * 60_000;
export const BACKOFF_START_MS = 30 * 60_000;
export const BACKOFF_MAX_MS = 6 * 3_600_000;
export const WRITE_RETRY_START_MS = 5 * 60_000;
export const REFRESH_TIMEOUT_MS = 30_000;
export const WRITE_WARNING = 'Claude CLI credentials could not be updated; if the claude CLI says you are logged out, run /login';

/** An access token must outlive this to be handed out (same skew as credentials.readClaudeToken). */
const SKEW_MS = 30_000;
/** Head-room for the write-size pre-check: new tokens / refreshTokenExpiresAt / scopes may grow the JSON a bit. */
const GROWTH_CHARS = 600;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const okTok = (t) => typeof t === 'string' && t.length >= 8 && t.length <= 4096 && !/[\s\0]/.test(t);
/** Non-reversible short fingerprint, so blocked / compared refresh tokens are not kept in clear. */
/** How long after a Keychain answer a credentials-file answer is distrusted (see readStore). */
const KEYCHAIN_STICKY_MS = 60 * 60 * 1000;
const fp = (s) => (typeof s === 'string' && s ? createHash('sha256').update(s).digest('hex').slice(0, 24) : null);

/**
 * Validated new credential fields from a token-endpoint 200 body, or null. `usedRefreshToken` is kept when the
 * response carries none. Pure.
 */
export function parseTokenResponse(json, usedRefreshToken, atMs) {
  if (!json || typeof json !== 'object') return null;
  if (!okTok(json.access_token)) return null;
  if (!isNum(json.expires_in) || json.expires_in <= 0) return null;
  const refreshToken = json.refresh_token === undefined || json.refresh_token === null ? usedRefreshToken : json.refresh_token;
  if (!okTok(refreshToken)) return null;
  const out = { accessToken: json.access_token, refreshToken, expiresAt: Math.round(atMs + json.expires_in * 1000) };
  if (isNum(json.refresh_token_expires_in) && json.refresh_token_expires_in > 0) out.refreshTokenExpiresAt = Math.round(atMs + json.refresh_token_expires_in * 1000);
  if (typeof json.scope === 'string' && json.scope.trim()) out.scopes = json.scope.trim().split(/\s+/);
  return out;
}

/**
 * The stored document with the new credential fields applied. Every other key, top-level or inside
 * claudeAiOauth, is carried over untouched. Pure (returns a new object).
 */
export function mergeCredentials(doc, nc) {
  const base = doc && typeof doc === 'object' ? doc : {};
  const oauth = base.claudeAiOauth && typeof base.claudeAiOauth === 'object' ? base.claudeAiOauth : {};
  const next = { ...oauth, accessToken: nc.accessToken, refreshToken: nc.refreshToken, expiresAt: nc.expiresAt };
  if (isNum(nc.refreshTokenExpiresAt)) next.refreshTokenExpiresAt = nc.refreshTokenExpiresAt;
  // A rotated refresh token without its own expiry must not inherit the old one: past that date the expiry gate would
  // stop refreshing although the new token is valid (R90-03).
  else if (nc.refreshToken !== oauth.refreshToken) delete next.refreshTokenExpiresAt;
  if (Array.isArray(nc.scopes)) next.scopes = [...nc.scopes];
  return { ...base, claudeAiOauth: next };
}

/**
 * @param {{now?:()=>number,
 *          store:{read:()=>Promise<{source:'keychain'|'file', doc:object|null}|null>, write:(source:string, doc:object)=>Promise<boolean>, fitsWrite?:(source:string, doc:object, extra:number)=>boolean},
 *          fetchJson:(url:string, o:object)=>Promise<{ok:boolean,status?:number,json?:any,kind?:string,retryAfterS?:number}>,
 *          refresh?:boolean}} o
 */
export function createClaudeAuth({ now = Date.now, store, fetchJson, refresh = false } = {}) {
  const enabled = refresh === true && !!store && typeof store.write === 'function' && typeof fetchJson === 'function';
  /** Public, secret-free state. */
  const st = { source: null, tokenState: null, lastRefreshAt: null, reason: null, warning: false };
  /** Refresh token fingerprint refused with 400/401; cleared implicitly when the stored token changes. */
  let blockedFp = null;
  /** Exponential backoff for soft refresh failures, scoped to one refresh token. */
  const back = { fp: null, failures: 0, nextAt: 0, setAt: 0 };
  /** Fingerprint of the access token we obtained last (to report 'refreshed' while it is the stored one). */
  let refreshedFp = null;
  /** A refreshed login that could not be written back: {fields..., storeFp, failures, nextWriteAt}. Memory only. */
  let mem = null;
  let inflight = null;
  /** close() was called: no new refresh starts. */
  let closing = false;
  /** Resolution that is between its POST and the write-back, or null. */
  let exchange = null;
  /** When the Keychain last answered. A file answer soon after is a Keychain read failure falling back to an old
   * credentials file (locked Keychain, timeout), not a newer login: it is treated as an unreadable store, so a
   * rotated or unpersisted login is never dropped in favour of the stale file. */
  let keychainAt = -Infinity;
  /** expiresAt of the login the Keychain last answered with (null: none or no expiry). */
  let keychainExp = null;

  const readStore = async () => {
    try {
      const r = await store.read();
      if (!r || (r.source !== 'keychain' && r.source !== 'file')) return null;
      const f = claudeOauthFields(r.doc);
      if (r.source === 'keychain') {
        keychainAt = now();
        keychainExp = f && isNum(f.expiresAt) ? f.expiresAt : null;
      } else if (now() - keychainAt < KEYCHAIN_STICKY_MS || (mem && mem.src === 'keychain')) {
        // While an unpersisted login that came from the Keychain is held, a file answer never replaces it, however
        // long the Keychain stays locked (the lock is usually why the write-back failed in the first place).
        // Only a file login that expires later than everything the Keychain gave us is a newer login (the user
        // logged in again while the Keychain was unavailable) and is used.
        const ref = Math.max(keychainExp ?? -Infinity, mem && isNum(mem.expiresAt) ? mem.expiresAt : -Infinity);
        if (!(f && isNum(f.expiresAt) && f.expiresAt > ref)) return null;
      }
      return { source: r.source, doc: r.doc, f };
    } catch {
      return null;
    }
  };
  const usable = (f, t) => !!f && okTok(f.accessToken) && (f.expiresAt === null || f.expiresAt > t + SKEW_MS);
  const hand = (f) => ({ token: f.accessToken, expiresAt: f.expiresAt });
  const validState = (f) => (refreshedFp && fp(f.accessToken) === refreshedFp ? 'refreshed' : 'valid');

  /** Merge `nc` into the freshly read store record, write, read back and verify. True only when verified. */
  async function writeBack(cur, nc) {
    let ok = false;
    try {
      ok = await store.write(cur.source, mergeCredentials(cur.doc, nc));
    } catch {
      ok = false;
    }
    if (!ok) return false;
    const after = await readStore();
    return !!after && !!after.f && after.f.accessToken === nc.accessToken;
  }

  function keepInMemory(nc, storeFp, t, failures, src = nc.src) {
    mem = { ...nc, storeFp, src, failures, writeSetAt: t, nextWriteAt: t + Math.min(WRITE_RETRY_START_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS) };
    st.tokenState = 'write_failed';
    st.warning = true;
    st.reason = 'write_retry';
  }

  async function resolve() {
    const t = now();
    let cur = await readStore();
    if (!cur) {
      // Store unreadable (locked Keychain, file gone): an unpersisted login still serves live polling.
      if (mem && usable(mem, t)) return hand(mem);
      st.source = null;
      st.tokenState = null;
      return null;
    }
    st.source = cur.source;
    if (!cur.f) {
      st.tokenState = null;
      return mem && usable(mem, t) ? hand(mem) : null;
    }

    // 1) A refreshed login we could not persist: the store wins as soon as someone else changed it.
    if (mem && mem.src === 'file' && cur.source === 'keychain') {
      // A held FILE login (refreshed while the Keychain was unreadable) and now the Keychain answers: its other
      // refresh token is not a CLI refresh of the file login, and the Keychain is not where that login belongs.
      // Keep it (and the warning) rather than silently dropping the rotated token; the Keychain's own login
      // serves meanwhile, the held one when it cannot. Only when neither is usable does the Keychain login take over.
      if (usable(cur.f, t)) return hand(cur.f);
      if (usable(mem, t)) return hand(mem);
      mem = null;
      st.reason = 'file_login_unsaved';
    }
    if (mem) {
      if (fp(cur.f.refreshToken) !== mem.storeFp) {
        mem = null;
        st.warning = false;
      } else {
        if (t >= mem.nextWriteAt || mem.nextWriteAt - t > BACKOFF_MAX_MS || mem.writeSetAt > t) {
          if (await writeBack(cur, mem)) {
            const f = { accessToken: mem.accessToken, expiresAt: mem.expiresAt };
            mem = null;
            st.tokenState = 'refreshed';
            st.warning = false;
            st.reason = null;
            return hand(f);
          }
          keepInMemory(mem, mem.storeFp, t, mem.failures + 1);
        }
        if (usable(mem, t) && (!enabled || mem.expiresAt === null || mem.expiresAt > t + REFRESH_AHEAD_MS)) return hand(mem);
        // The unpersisted login itself needs renewing: fall through with it as the effective login.
      }
    }

    const eff = mem ?? cur.f;
    const needs = eff.expiresAt !== null && eff.expiresAt <= t + REFRESH_AHEAD_MS;
    if (!needs) {
      if (!mem) {
        st.tokenState = validState(eff);
        st.reason = null;
      }
      return hand(eff);
    }
    const fallback = () => (usable(eff, t) ? hand(eff) : null);
    const gate = (reason, state = 'expired') => {
      if (!mem) st.tokenState = usable(eff, t) ? validState(eff) : state;
      st.reason = reason;
      return fallback();
    };
    if (!enabled) return gate('disabled');
    if (!eff.refreshToken) return gate('no_refresh_token');
    if (isNum(eff.refreshTokenExpiresAt) && eff.refreshTokenExpiresAt <= t) return gate('refresh_token_expired');
    const effFp = fp(eff.refreshToken);
    if (blockedFp && blockedFp === effFp) return gate('invalid_grant', 'refresh_failed');
    if (back.fp !== effFp) { back.fp = effFp; back.failures = 0; back.nextAt = 0; }
    // A deadline further ahead than any backoff (6 h, or a Retry-After up to a day) means the clock stepped back.
    if (t < back.nextAt && back.nextAt - t <= Math.max(BACKOFF_MAX_MS, 86_400_000) && !(back.setAt > t)) return gate('backoff', 'refresh_failed');
    if (typeof store.fitsWrite === 'function' && !store.fitsWrite(cur.source, mergeCredentials(cur.doc, eff), GROWTH_CHARS)) return gate('too_large');
    if (typeof store.canWrite === 'function' && !store.canWrite(cur.source)) return gate('not_writable');

    // 2) Re-read right before the POST: the CLI may have refreshed meanwhile.
    const pre = await readStore();
    if (!pre || !pre.f) return fallback();
    // The other store answering here (Keychain unlocked just now) is no concurrent refresh of the held login.
    if (mem && pre.source !== mem.src) return fallback();
    const preFp = fp(pre.f.refreshToken);
    if (mem ? preFp !== mem.storeFp : preFp !== fp(cur.f.refreshToken) || pre.f.accessToken !== cur.f.accessToken) {
      mem = null;
      st.warning = false;
      st.source = pre.source;
      st.tokenState = usable(pre.f, t) ? validState(pre.f) : 'expired';
      st.reason = null;
      return usable(pre.f, t) ? hand(pre.f) : null;
    }
    cur = pre;

    // Scopes: the effective login's, else the stored ones (an unpersisted login may lack them). Omitted when none.
    const scopes = eff.scopes ?? cur.f.scopes;
    const body = { grant_type: 'refresh_token', refresh_token: eff.refreshToken, client_id: CLIENT_ID };
    if (Array.isArray(scopes) && scopes.length) body.scope = scopes.join(' ');
    if (closing) return fallback();
    exchange = inflight;
    let res;
    try {
      res = await fetchJson(TOKEN_URL, { json: body, timeoutMs: REFRESH_TIMEOUT_MS, maxBytes: 64 * 1024 });
    } catch {
      res = { ok: false, kind: 'network' };
    }
    const t1 = now();
    const nc = res && res.ok === true ? parseTokenResponse(res.json, eff.refreshToken, t1) : null;
    // The kept refresh token keeps its own expiry (an unsaved held login has it only in memory) (R91-03).
    if (nc && nc.refreshToken === eff.refreshToken && !isNum(nc.refreshTokenExpiresAt) && isNum(eff.refreshTokenExpiresAt)) {
      nc.refreshTokenExpiresAt = eff.refreshTokenExpiresAt;
    }
    if (!nc) {
      const status = res && res.ok === false && res.kind === 'http' ? res.status : null;
      if (status === 400 || status === 401) {
        blockedFp = effFp;
        if (!mem) st.tokenState = 'refresh_failed';
        st.reason = 'invalid_grant';
        return usable(eff, t1) ? hand(eff) : null;
      }
      back.failures += 1;
      const ra = isNum(res?.retryAfterS) && res.retryAfterS > 0 ? res.retryAfterS * 1000 : 0;
      back.setAt = t1;
      back.nextAt = t1 + Math.max(Math.min(BACKOFF_START_MS * 2 ** (back.failures - 1), BACKOFF_MAX_MS), ra);
      if (!mem) st.tokenState = 'refresh_failed';
      st.reason = 'backoff';
      return usable(eff, t1) ? hand(eff) : null;
    }
    back.failures = 0;
    back.nextAt = 0;
    st.lastRefreshAt = t1;
    refreshedFp = fp(nc.accessToken);

    // 3) Compare-and-swap: write only if the store still holds the refresh token state we started from.
    const basisFp = mem ? mem.storeFp : fp(cur.f.refreshToken);
    const cas = await readStore();
    // A different store answering (Keychain read failed, file fallback) says nothing about the store we refreshed:
    // its other refresh token is not a concurrent CLI refresh, and yielding to it would drop the rotated token.
    if (!cas || !cas.f || cas.source !== cur.source) {
      keepInMemory(nc, basisFp, t1, 1, cur.source);
      return hand(nc);
    }
    if (fp(cas.f.refreshToken) !== basisFp) {
      // Someone else (the CLI) refreshed concurrently: never overwrite; use what the store has.
      mem = null;
      st.warning = false;
      st.source = cas.source;
      st.tokenState = usable(cas.f, t1) ? validState(cas.f) : 'expired';
      st.reason = null;
      return usable(cas.f, t1) ? hand(cas.f) : null;
    }
    st.source = cas.source;
    if (await writeBack(cas, nc)) {
      mem = null;
      st.tokenState = 'refreshed';
      st.warning = false;
      st.reason = null;
      return hand(nc);
    }
    keepInMemory(nc, basisFp, t1, 1, cur.source);
    return hand(nc);
  }

  /** {token, expiresAt} or null; same contract as credentials.readClaudeToken. Never rejects. */
  function getToken() {
    if (inflight) return inflight;
    inflight = resolve()
      .catch(() => null)
      .finally(() => {
        inflight = null;
        exchange = null;
      });
    return inflight;
  }

  /** Secret-free snapshot for /api/health. Only enums, booleans, timestamps and one fixed sentence. */
  function status() {
    const out = { enabled, source: st.source, tokenState: st.tokenState, lastRefreshAt: st.lastRefreshAt };
    if (st.reason) out.reason = st.reason;
    if (st.warning) out.warning = WRITE_WARNING;
    return out;
  }

  /**
   * Stops new refreshes and waits, at most `ms`, for a running one to store its login: the server has already rotated
   * the refresh token by then, so exiting before the write would log the claude CLI out. Never rejects.
   */
  async function close(ms = 5000) {
    closing = true;
    if (!exchange) return;
    let timer;
    await Promise.race([exchange, new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }

  return { getToken, status, close };
}
