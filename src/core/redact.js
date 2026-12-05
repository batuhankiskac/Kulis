/**
 * redact.js - scrubs every string that leaves the process (applied at the API boundary).
 *
 * Maintainer notes (invariants):
 *  - Order inside str(): prefix-anchored secrets (sk-..., Bearer ..., GitHub tokens, AWS/Slack keys, JWTs,
 *    32+ hex), then $HOME -> "~", then username -> "user", then the base64 heuristic, then truncation.
 *    The heuristic runs AFTER the path rewrites so a home prefix cannot inflate an ordinary path into a
 *    32+ char run.
 *  - Base64 heuristic (32+ chars of upper+lower+digit) -> "[redacted]". A run containing '/' is treated as
 *    a path: each '/'-separated segment is judged on its own, so long ordinary paths survive while a long
 *    token segment is still redacted. (Trade-off: a slash-bearing base64 blob whose pieces are all < 32
 *    chars is not caught.)
 *  - deep() never mutates its input. Values under keys `project`, `cwd`, `cwdLabel` go through path()
 *    (basename only unless showPaths); every other string goes through str().
 *  - Object KEYS are not rewritten. Non-string leaves are copied as-is.
 *  - Pure, no I/O.
 */

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\b[0-9a-fA-F]{32,}\b/g,
];
const BASE64_RUN = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

const looksLikeToken = (m) => m.length >= 32 && /[A-Z]/.test(m) && /[a-z]/.test(m) && /[0-9]/.test(m);

function scrubBase64(s) {
  return s.replace(BASE64_RUN, (m) => {
    if (!m.includes('/')) return looksLikeToken(m) ? '[redacted]' : m;
    return m.split('/').map((seg) => (looksLikeToken(seg) ? '[redacted]' : seg)).join('/');
  });
}

function scrubSecrets(s) {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

export function createRedactor({ home, username, showPaths = false, maxSnippet = 160 } = {}) {
  const homeNorm = typeof home === 'string' && home.length > 1 ? home.replace(/[\\/]+$/, '') : '';
  const user = typeof username === 'string' && username.length >= 3 ? username : '';

  function clean(s) {
    let out = scrubSecrets(s);
    if (homeNorm) out = out.split(homeNorm).join('~');
    if (user) out = out.split(user).join('user');
    return scrubBase64(out);
  }

  function str(s, max = maxSnippet) {
    if (typeof s !== 'string') return s;
    const out = clean(s);
    return out.length > max ? `${out.slice(0, max - 1)}…` : out;
  }

  /** Project/cwd label: basename only unless showPaths. */
  function path(p) {
    if (typeof p !== 'string' || !p) return p;
    if (showPaths) return str(p, Math.max(maxSnippet, 1024));
    const trimmed = p.replace(/[\\/]+$/, '');
    if (homeNorm && trimmed === homeNorm) return '~';
    const base = trimmed.split(/[\\/]/).pop() || trimmed;
    return str(base);
  }

  const PATH_KEYS = new Set(['project', 'cwd', 'cwdLabel']);

  function deep(v, key) {
    if (typeof v === 'string') return PATH_KEYS.has(key) ? path(v) : str(v);
    if (Array.isArray(v)) return v.map((x) => deep(x, key));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = deep(x, k);
      return out;
    }
    return v;
  }

  return { str, path, deep };
}
