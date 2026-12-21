/**
 * core/net.js - the ONLY module in src/ that performs network I/O (global fetch).
 *
 * Maintainer notes (invariants):
 *  - https only, and only for the exact hosts in HOSTS. Anything else resolves to {ok:false, kind:'blocked'}
 *    without calling fetchImpl. Redirects are refused (`redirect:'error'`), so an allowed host can never
 *    bounce a request (and its headers) to another origin.
 *  - fetchJson NEVER throws or rejects. Results carry only an enum `kind`, a numeric status and a numeric
 *    retryAfterS. No URL, header value, error message or response text is ever copied into a result, so a
 *    caller can log/serialize a result without leaking a token or a path.
 *  - Headers are passed straight to fetchImpl and not retained. This module does not know what a token is.
 *  - Bounded: the timeout (AbortController, unref'd timer so it can never keep the process alive) covers the
 *    whole exchange including the body read; the body is streamed and cut off at maxBytes.
 *  - No console output, no filesystem, no cookies, no retries (callers own backoff, see live-limits.js and
 *    claude-auth.js).
 *  - GET by default. Passing `json` makes it a POST whose body is JSON.stringify(json) with
 *    Content-Type: application/json (used only by claude-auth.js for the OAuth token refresh on
 *    platform.claude.com). The body is handed to fetchImpl and not retained; like headers, it never appears in a
 *    result. Every other guarantee above applies unchanged to POST.
 * Side effects: one outbound HTTPS request (GET, or POST when `json` is given) per call; nothing else.
 * Tests inject fetchImpl; nothing in the test-suite touches the real network.
 */

/** Exact-match allowlist of outbound hosts (guarded by test/repo-guard.test.js). */
export const HOSTS = ['api.anthropic.com', 'api.github.com', 'chatgpt.com', 'opencode.ai', 'openrouter.ai', 'platform.claude.com', 'status.anthropic.com', 'status.openai.com'];

const MAX_RETRY_AFTER_S = 24 * 3600;

/** Retry-After: delta-seconds or an HTTP date -> whole seconds (0..24h), or undefined. */
function parseRetryAfter(h, nowMs) {
  try {
    const v = h && typeof h.get === 'function' ? h.get('retry-after') : null;
    if (typeof v !== 'string' || !v.trim()) return undefined;
    const s = v.trim();
    let sec = /^\d+$/.test(s) ? Number(s) : (Date.parse(s) - nowMs) / 1000;
    if (!Number.isFinite(sec)) return undefined;
    sec = Math.max(0, Math.ceil(sec));
    return Math.min(sec, MAX_RETRY_AFTER_S);
  } catch {
    return undefined;
  }
}

/** Read a response body as text, aborting once more than maxBytes arrive. Returns null when too large. */
async function readCapped(res, maxBytes) {
  const declared = Number(res.headers && res.headers.get && res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    return null;
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const t = await res.text();
    return t.length > maxBytes ? null : t;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      return null;
    }
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

/**
 * GET (or, with `json`, POST) a JSON document from an allowlisted https host.
 * @param {string} url
 * @param {{headers?:Record<string,string>, json?:any, fetchImpl?:typeof fetch, timeoutMs?:number, maxBytes?:number, now?:()=>number}} [o]
 * @returns {Promise<{ok:true,status:number,json:any}|{ok:false,kind:'blocked'|'timeout'|'network'|'http'|'badjson'|'toolarge',status?:number,retryAfterS?:number}>}
 */
export async function fetchJson(url, { headers = {}, json, fetchImpl = globalThis.fetch, timeoutMs = 10000, maxBytes = 2 * 1024 * 1024, now = Date.now } = {}) {
  let timer = null;
  try {
    let u;
    try {
      u = new URL(String(url));
    } catch {
      return { ok: false, kind: 'blocked' };
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !HOSTS.includes(u.hostname)) return { ok: false, kind: 'blocked' };
    if (typeof fetchImpl !== 'function') return { ok: false, kind: 'network' };

    const ac = new AbortController();
    let timedOut = false;
    timer = setTimeout(() => { timedOut = true; ac.abort(); }, Math.max(1, Number(timeoutMs) || 10000));
    if (typeof timer.unref === 'function') timer.unref();
    // A fetch stub that ignores the signal must still time out: race the exchange against the abort.
    const aborted = new Promise((resolve) => ac.signal.addEventListener('abort', () => resolve('abort'), { once: true }));

    let init = { method: 'GET', headers: { accept: 'application/json', ...headers }, redirect: 'error', signal: ac.signal };
    if (json !== undefined) {
      let body;
      try { body = JSON.stringify(json); } catch { return { ok: false, kind: 'network' }; }
      if (typeof body !== 'string') return { ok: false, kind: 'network' };
      init = { ...init, method: 'POST', headers: { ...init.headers, 'content-type': 'application/json' }, body };
    }
    const exchange = (async () => {
      const res = await fetchImpl(u.href, init);
      if (!res || typeof res.status !== 'number') return { ok: false, kind: 'network' };
      if (res.status < 200 || res.status >= 300) {
        const out = { ok: false, kind: 'http', status: res.status };
        const ra = parseRetryAfter(res.headers, now());
        if (ra !== undefined) out.retryAfterS = ra;
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        return out;
      }
      const body = await readCapped(res, maxBytes);
      if (body === null) return { ok: false, kind: 'toolarge' };
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        return { ok: false, kind: 'badjson' };
      }
      return { ok: true, status: res.status, json };
    })();
    exchange.catch(() => {}); // a late rejection after the race is lost must not become unhandled

    const first = await Promise.race([exchange.catch(() => ({ ok: false, kind: timedOut ? 'timeout' : 'network' })), aborted]);
    if (first === 'abort') return { ok: false, kind: 'timeout' };
    if (!first.ok && timedOut && first.kind === 'network') return { ok: false, kind: 'timeout' };
    return first;
  } catch {
    return { ok: false, kind: 'network' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
