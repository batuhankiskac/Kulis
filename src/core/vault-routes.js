/**
 * vault-routes.js - raw GET handlers for /api/vault, /api/vault/index, /api/vault/note, /api/vault/file,
 * /api/vault/search (content search) and /api/vault/sessions (agent sessions that edited a note).
 *
 * These responses BYPASS the out() redactor on purpose: out() clips every string to a snippet length, which
 * would truncate note bodies, and the redactor exists to scrub transcript text that this data never mixes
 * with. In exchange: responses carry only vault-relative paths and the vault folder's basename, errors are
 * generic codes ({error}) without paths or note text, nothing is logged, and nothing here reaches history,
 * the notifier, the snapshot or SSE payloads.
 *
 * /api/vault/sessions gets its rows from the injected writers(absPaths) (app.js), which joins insights' per-path
 * edits to the store and returns already-redacted {id, harness, title, project, ts, n} rows; absolute paths stay server-side.
 * /api/vault/search clips q to 200 chars and limit to 1..100 before the vault sees them.
 *
 * Invariants: every response has Cache-Control: no-store and X-Content-Type-Options: nosniff; image
 * responses use a fixed content type from the allowlist plus a Content-Security-Policy of default-src 'none'.
 * Side effects: none (reads go through the vault object).
 */
import { VaultError } from './vault.js';
import { clipUnits, MAX_QUERY } from './vault-search.js';

const BASE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const STATUS = { bad_path: 400, not_found: 404, too_large: 413 };

function json(status, obj) {
  return { status, headers: { ...BASE, 'Content-Type': 'application/json; charset=utf-8' }, body: Buffer.from(JSON.stringify(obj)) };
}

const fail = (code) => json(STATUS[code] ?? 404, { error: code });

function guarded(fn) {
  return async (url) => {
    try {
      return await fn(url);
    } catch (e) {
      if (e instanceof VaultError) return fail(e.code);
      return json(500, { error: 'error' });
    }
  };
}

/**
 * @param {ReturnType<import('./vault.js').createVault>|null} vault
 * @param {{reason?: string}} [opts]
 */
export function vaultRoutes(vault, { reason, writers = null } = {}) {
  const pathParam = (url) => {
    const p = url.searchParams.get('path');
    if (!p) throw new VaultError('bad_path');
    return p;
  };
  if (!vault) {
    const none = async () => fail('not_found');
    return {
      '/api/vault': async () => json(200, { connected: false, reason: reason || 'none' }),
      '/api/vault/index': none,
      '/api/vault/note': none,
      '/api/vault/file': none,
      '/api/vault/search': none,
      '/api/vault/sessions': none,
    };
  }
  return {
    '/api/vault': guarded(async () => json(200, await vault.status())),
    '/api/vault/index': guarded(async () => json(200, await vault.index())),
    '/api/vault/note': guarded(async (url) => json(200, await vault.note(pathParam(url)))),
    '/api/vault/search': guarded(async (url) => {
      const q = clipUnits(String(url.searchParams.get('q') ?? ''), MAX_QUERY);
      const n = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(n) && n >= 1 ? Math.min(100, Math.floor(n)) : undefined;
      return json(200, { q, ...(await vault.search(q, { limit })) });
    }),
    '/api/vault/sessions': guarded(async (url) => {
      const rel = pathParam(url);
      const abs = await vault.locate(rel);
      let rows = [];
      try { rows = typeof writers === 'function' ? await writers(abs) : []; } catch { rows = []; }
      return json(200, { path: rel.normalize('NFC'), sessions: Array.isArray(rows) ? rows.slice(0, 20) : [] });
    }),
    '/api/vault/file': guarded(async (url) => {
      const f = await vault.file(pathParam(url));
      return {
        status: 200,
        headers: { ...BASE, 'Content-Type': f.type, 'Content-Security-Policy': "default-src 'none'", 'Cross-Origin-Resource-Policy': 'same-origin' },
        body: f.bytes,
      };
    }),
  };
}
