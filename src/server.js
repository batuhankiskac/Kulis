/**
 * server.js - hardened loopback-only HTTP server: static files, JSON API, SSE protocol v1.
 *
 * Invariants (for the AI maintainer):
 *  - Binds loopback only (127.0.0.1). Any other `host` option is rejected.
 *  - Every request must carry Host 127.0.0.1:<port> or localhost:<port> (DNS-rebinding defence);
 *    a present Origin header must equal http://<Host>. Violations -> 403.
 *  - Only GET and HEAD are served; anything else -> 405. The server is read-only by design.
 *  - Static files are resolved inside `webRoot` with a resolve-and-prefix check; traversal -> 403.
 *  - This module never redacts: callers (src/app.js) pass already-redacted api/bus payloads.
 *  - This module makes no outbound requests (the only fetch caller in src is core/net.js). Only node:http, node:fs, node:path.
 *  - Optional api members map to routes only when present: /api/projects, /api/search (api returns {error:'bad_query'}
 *    -> 400), /api/replay, /api/provider-status.
 * Side effects: opens one listening socket, per-client timers (heartbeat) and one patch
 *  coalescing timer; close() releases all of them and ends every SSE response.
 * Wire format: docs/PROTOCOL.md. Frame = 'data: ' + JSON({v:1,type,seq,data}) + '\n\n'.
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, sep, extname, join } from 'node:path';

export const API_VERSION = 1;
const RANGES = ['today', '7d', '30d', 'all'];
const DAY_MS = 86_400_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // 'unsafe-inline' for styles only: the canvas HUD and charts set style attributes.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(extra = {}) {
  return {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  };
}

function sendText(res, status, body, extra = {}) {
  const buf = Buffer.from(body);
  res.writeHead(status, securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length, ...extra }));
  res.end(res.req?.method === 'HEAD' ? undefined : buf);
}

export async function createServer(opts = {}) {
  const {
    port = 4317,
    host = '127.0.0.1',
    webRoot,
    api,
    bus,
    patchCoalesceMs = 250,
    heartbeatMs = 15000,
    maxClientBuffer = 1 << 20,
  } = opts;
  if (host !== '127.0.0.1') throw new Error('kulis binds 127.0.0.1 only');
  if (!api || !bus) throw new Error('createServer needs {api, bus}');
  const root = webRoot ? resolve(webRoot) : null;

  /** @type {Set<{res:any, seq:number, hb:NodeJS.Timeout}>} */
  const clients = new Set();
  let boundPort = port;
  let closed = false;

  // ---- SSE ----------------------------------------------------------------
  function writeFrame(c, type, data) {
    if (closed || c.res.destroyed) return;
    c.seq += 1;
    const frame = 'data: ' + JSON.stringify({ v: API_VERSION, type, seq: c.seq, data }) + '\n\n';
    // The initial frames (hello, limits) may exceed the cap by their own size: a big snapshot is not a slow client.
    if (c.initial) c.allow += Buffer.byteLength(frame);
    c.res.write(frame);
    // Slow-client policy: never let one stalled consumer buffer unbounded memory. Backlog beyond the cap
    // plus the initial allowance (released once the socket drains) is dropped.
    if (c.res.writableLength > maxClientBuffer + c.allow) dropClient(c);
  }
  function dropClient(c) {
    clearInterval(c.hb);
    clients.delete(c);
    // Graceful half-close first (the peer sees EOF, not a reset), then a hard destroy
    // after a short grace so a client that never reads cannot pin the socket forever.
    const sock = c.res.socket;
    if (!sock || sock.destroyed) return c.res.destroy();
    sock.end();
    setTimeout(() => sock.destroy(), 1500).unref();
  }
  const broadcast = (type, data) => { for (const c of [...clients]) writeFrame(c, type, data); };

  // Patches are coalesced per session id so bursts become one frame; last write wins per id.
  let pending = null; // Map<key, session>
  let pendingTimer = null;
  let anon = 0;
  function flushPatch() {
    pendingTimer = null;
    if (!pending) return;
    const sessions = [...pending.values()];
    pending = null;
    broadcast('patch', { sessions });
  }
  const onPatch = (payload) => {
    const list = Array.isArray(payload) ? payload : payload?.sessions ?? [];
    // A removed session travels as a tombstone {id, removed:true}; last write per id still wins in the coalescer.
    const removed = !Array.isArray(payload) && Array.isArray(payload?.removed) ? payload.removed.filter((id) => typeof id === 'string' && id) : [];
    if (!list.length && !removed.length) return;
    pending ??= new Map();
    for (const s of list) pending.set(s?.id ?? `__anon${anon++}`, s);
    for (const id of removed) pending.set(id, { id, removed: true });
    pendingTimer ??= setTimeout(flushPatch, patchCoalesceMs);
  };
  const lazy = (fn) => async (payload) => {
    try { broadcast(fn.type, payload !== undefined ? payload : await fn()); } catch { /* api failure must not kill the bus */ }
  };
  const onStats = lazy(Object.assign(() => api.stats(), { type: 'stats' }));
  const onLimits = lazy(Object.assign(() => api.limits?.(), { type: 'limits' }));
  const onHealth = lazy(Object.assign(() => api.health(), { type: 'health' }));
  const onNotify = (n) => broadcast('notify', n);
  bus.on('patch', onPatch);
  bus.on('stats', onStats);
  bus.on('health', onHealth);
  bus.on('notify', onNotify);
  bus.on('limits', onLimits);
  // Vault live-update hint: the payload is {rev} only (built by the vault watcher), never note names or text.
  const onVault = (p) => broadcast('vault', { rev: p?.rev });
  bus.on('vault', onVault);

  async function openStream(req, res) {
    res.writeHead(200, securityHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    }));
    if (req.method === 'HEAD') return res.end();
    const snapshot = await api.snapshot();
    const c = { res, seq: 0, hb: null, initial: true, allow: 0 };
    clients.add(c);
    c.hb = setInterval(() => {
      if (res.destroyed) return dropClient(c);
      res.write(': heartbeat\n\n');
      if (res.writableLength > maxClientBuffer + c.allow) dropClient(c);
    }, heartbeatMs);
    c.hb.unref?.();
    req.on('close', () => { clearInterval(c.hb); clients.delete(c); });
    writeFrame(c, 'hello', { apiVersion: API_VERSION, snapshot });
    // Limits change slowly (frames only on change, checked every 5 s): give a new client the current state now.
    if (typeof api.limits === 'function') {
      try { const l = await api.limits(); if (l) writeFrame(c, 'limits', l); } catch { /* optional */ }
    }
    c.initial = false;
    // Once everything written so far has been flushed, the allowance no longer applies.
    if (!res.destroyed) res.write('', () => { c.allow = 0; });
  }

  // ---- static -------------------------------------------------------------
  async function serveStatic(req, res, pathname) {
    if (!root) return sendText(res, 404, 'not found');
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return sendText(res, 400, 'bad request'); }
    if (decoded.includes('\0') || decoded.includes('\\')) return sendText(res, 403, 'forbidden');
    const segs = decoded.split('/');
    if (segs.includes('..')) return sendText(res, 403, 'forbidden');
    if (segs.some((s) => s.startsWith('.') && s !== '')) return sendText(res, 404, 'not found'); // no dotfiles
    let rel = decoded.endsWith('/') ? decoded + 'index.html' : decoded;
    const full = resolve(join(root, rel));
    if (full !== root && !full.startsWith(root + sep)) return sendText(res, 403, 'forbidden');
    try {
      let target = full;
      let st = await stat(target);
      if (st.isDirectory()) { target = join(target, 'index.html'); st = await stat(target); }
      if (!st.isFile()) return sendText(res, 404, 'not found');
      const body = req.method === 'HEAD' ? null : await readFile(target);
      res.writeHead(200, securityHeaders({
        'Content-Type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
      }));
      res.end(body ?? undefined);
    } catch {
      sendText(res, 404, 'not found');
    }
  }

  // A route returning null/undefined is a 404 (e.g. an unknown session id). Optional api members are
  // only routed when the caller provides them.
  const routes = {
    '/api/snapshot': () => api.snapshot(),
    '/api/stats': () => api.stats(),
    '/api/health': () => api.health(),
    ...(api.setup ? { '/api/setup': () => api.setup() } : {}),
    '/api/pricing': () => api.pricing(),
    ...(api.models ? { '/api/models': (url) => api.models(url.searchParams.get('window')) } : {}),
    ...(api.activity ? { '/api/activity': (url) => api.activity(url.searchParams.get('days')) } : {}),
    ...(api.context ? { '/api/context': () => api.context() } : {}),
    ...(api.limits ? { '/api/limits': () => api.limits() } : {}),
    ...(api.summary ? { '/api/summary': () => api.summary() } : {}),
    ...(api.budget ? { '/api/budget': () => api.budget() } : {}),
    ...(api.waiting ? { '/api/waiting': () => api.waiting() } : {}),
    ...(api.runs ? { '/api/runs': () => api.runs() } : {}),
    ...(api.tools ? { '/api/tools': () => api.tools() } : {}),
    ...(api.tests ? { '/api/tests': () => api.tests() } : {}),
    ...(api.waste ? { '/api/waste': () => api.waste() } : {}),
    ...(api.trends ? { '/api/trends': () => api.trends() } : {}),
    ...(api.today ? { '/api/today': () => api.today() } : {}),
    ...(api.commits ? { '/api/commits': () => api.commits() } : {}),
    ...(api.archive ? { '/api/archive': (url) => api.archive(url.searchParams.get('days')) } : {}),
    ...(api.hotspots ? { '/api/hotspots': (url) => api.hotspots(url.searchParams.get('key')) } : {}),
    ...(api.session ? { '/api/session': (url) => api.session(url.searchParams.get('id')) } : {}),
    // Parameters are validated/clamped HERE (the api clamps again defensively): range is one of RANGES (default 7d);
    // q must be 2..200 chars (else 400); limit is an integer 1..50; replay span <= 24 h, step >= 5 s.
    ...(api.projects ? { '/api/projects': (url) => api.projects(RANGES.includes(url.searchParams.get('range')) ? url.searchParams.get('range') : '7d') } : {}),
    ...(api.search ? {
      '/api/search': (url) => {
        const q = (url.searchParams.get('q') ?? '').trim();
        if (q.length < 2 || q.length > 200) return { error: 'bad_query' };
        // Number(null) is 0 (finite), so a missing param must be checked before conversion or it would clamp to 1.
        const rawText = url.searchParams.get('limit');
        const raw = rawText === null || rawText.trim() === '' ? NaN : Number(rawText);
        const limit = Number.isFinite(raw) ? Math.min(50, Math.max(1, Math.floor(raw))) : 50;
        return api.search(q, limit);
      },
    } : {}),
    ...(api.replay ? {
      '/api/replay': (url) => {
        const t = Date.now();
        const n = (k) => { const v = url.searchParams.get(k); return v === null || v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v); };
        const to = Math.min(n('to') ?? t, t);
        const from = Math.max(n('from') ?? to - DAY_MS, to - DAY_MS);
        const step = Math.max(5000, Math.floor(n('step') ?? 60_000));
        return api.replay(Math.min(from, to), to, step);
      },
    } : {}),
    ...(api.providerStatus ? { '/api/provider-status': () => api.providerStatus() } : {}),
  };

  async function handle(req, res) {
    const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`];
    const hostHdr = req.headers.host;
    if (!hostHdr || !allowedHosts.includes(hostHdr.toLowerCase())) return sendText(res, 403, 'forbidden host');
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${hostHdr}`) return sendText(res, 403, 'forbidden origin');
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });

    let url;
    try { url = new URL(req.url, `http://${hostHdr}`); } catch { return sendText(res, 400, 'bad request'); }
    // Raw-path traversal guard before WHATWG normalisation could hide it.
    const rawPath = req.url.split(/[?#]/)[0];
    if (/(^|\/)\.\.(\/|$)/.test(rawPath)) return sendText(res, 403, 'forbidden');
    const pathname = url.pathname;

    if (pathname === '/api/events') return openStream(req, res);
    if (pathname.startsWith('/api/')) {
      // Vault routes are raw on purpose: they return {status, headers, body} and bypass the JSON route table.
      const raw = api.rawRoutes?.[pathname];
      if (raw) {
        try {
          const r = await raw(url);
          res.writeHead(r.status, securityHeaders({ ...r.headers, 'Content-Length': r.body.length }));
          res.end(req.method === 'HEAD' ? undefined : r.body);
        } catch {
          sendText(res, 500, 'internal error', { 'Cache-Control': 'no-store' });
        }
        return;
      }
      const fn = routes[pathname];
      if (!fn) return sendText(res, 404, 'not found', { 'Cache-Control': 'no-store' });
      try {
        const result = await fn(url);
        if (result === null || result === undefined) return sendText(res, 404, 'not found', { 'Cache-Control': 'no-store' });
        if (result.error === 'bad_query') return sendText(res, 400, 'bad request', { 'Cache-Control': 'no-store' });
        const buf = Buffer.from(JSON.stringify(result));
        res.writeHead(200, securityHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' }));
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch {
        sendText(res, 500, 'internal error', { 'Cache-Control': 'no-store' });
      }
      return;
    }
    return serveStatic(req, res, pathname);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { try { if (!res.headersSent) sendText(res, 500, 'internal error'); else res.destroy(); } catch { /* ignore */ } });
  });
  server.keepAliveTimeout = 5000;

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  boundPort = server.address().port;

  return {
    port: boundPort,
    async close() {
      if (closed) return;
      closed = true;
      bus.off('patch', onPatch); bus.off('stats', onStats); bus.off('health', onHealth); bus.off('notify', onNotify); bus.off('limits', onLimits); bus.off('vault', onVault);
      if (pendingTimer) clearTimeout(pendingTimer);
      for (const c of [...clients]) { clearInterval(c.hb); try { c.res.end(); } catch { /* ignore */ } c.res.destroy(); }
      clients.clear();
      await new Promise((ok) => { server.close(() => ok()); server.closeAllConnections?.(); });
    },
  };
}
