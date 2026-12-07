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

// Every pattern must stay linear on adversarial input (redaction runs on the server's event loop): no
// unanchored `[..]*` prefix in front of a fixed word, which would rescan the same run from every start.
const SECRET_PATTERNS = [
  // PEM private key blocks (whole body), then a dangling BEGIN header whose END was clipped away.
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // password in URL credentials: scheme://user:PASSWORD@host (lookbehind, not \b: "a.a.a..." has a \b everywhere).
  // The user may be empty (redis://:pw@host) and the password may contain '@' (it runs to the LAST '@' before
  // the host). Linear: neither the user nor the password run can cross '/', and each needs its own '://'.
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/?#]+(?=@[^\s/@?#]*(?:[\s/?#]|$))/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bhf_[A-Za-z]{30,}/g,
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

/*
 * HTTP auth schemes: "Bearer <tok>" / "Basic <b64>". The label is kept ("Authorization: Bearer [redacted]").
 *  - In a header context (right after an auth header name, "Authorization: ", or a curl-style `-H "`), any
 *    credential is scrubbed, whatever its case or shape.
 *  - Elsewhere the scheme word must be capitalised (Bearer/Basic) and the credential clearly token-shaped:
 *    16+ chars with letters and digits and an unbroken 12+ alphanumeric run, or padded base64. So prose such as
 *    "basic 404 handling", "Basic 2.0 notes", "Basic authentication is required" stays readable.
 *  Trade-off: a short unpadded credential outside a header context ("Bearer abc123") is not caught.
 */
const AUTH_SCHEME = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/-]{1,4096}=*)(?![A-Za-z0-9._~+/=-])/gi;
const HEADER_BEFORE = /(?:authorization["']?[ \t]*[:=]|(?:^|[\s"'])(?:-H|--header))[ \t]*["']?$/i;
const tokenShaped = (v) => (v.length >= 16 && /[A-Za-z]/.test(v) && /[0-9]/.test(v) && /[A-Za-z0-9]{12}/.test(v)) || /^[A-Za-z0-9+/]{8,}={1,2}$/.test(v);

function scrubAuthSchemes(s) {
  return s.replace(AUTH_SCHEME, (m, label, ws, cred, off) => {
    const header = HEADER_BEFORE.test(s.slice(Math.max(0, off - 40), off));
    if (!header && (!/^B(?:earer|asic)$/.test(label) || !tokenShaped(cred))) return m;
    return `${label}${ws}[redacted]`;
  });
}

/*
 * Secret assignments: NAME=value, NAME = value, NAME: value, "NAME": "value", --name=value.
 *
 * Rule (deliberate, not case by case):
 *  1. NAME is a whole identifier (found once, lookbehind-anchored, so the scan is linear). Only its last
 *     dotted segment is judged (process.env.DB_PASSWORD -> DB_PASSWORD), and a leading ENV_/VAR_ word is
 *     ignored. Its words (split on _ - and camelCase) must include a secret word (password/passwd/pass/pwd/
 *     passphrase/secret/token/credential(s), or api+key, access+key, private+key, auth+key), or a word that
 *     ends in one (PGPASSWORD, GITHUBTOKEN, OPENAIAPIKEY), and no "metadata" word (count, limit, max, type,
 *     id, file, path, url, name, env, ...). So `tokenizer`, `max_tokens`, `TOKEN_COUNT`, `password_file`,
 *     `TOKEN_ENV` are not secret names.
 *  2. A quoted value ("..." / '...') is a literal: its whole content (backslash escapes skipped, so \" does
 *     not end it) is scrubbed, spaces included, unless it is a reference/placeholder (${X}, $X, {{x}}, <x>).
 *  3. Tight `NAME=value` (shell/env/query/CLI flag, no spaces around '='): the value runs to whitespace, a
 *     quote, '&' or ';' and is scrubbed by default. The only exemptions are a reference ($X, ${X}, %s,
 *     {{x}}, <x>, ***), an obvious literal (true/false/null/none/undefined/yes/no/on/off/...), a function
 *     call (`token=lexer.next()`), the value naming the variable itself (`token=token`,
 *     `password=self.password`), and the test-summary form `pass=5`. Trailing `) ] } > , .` are left
 *     outside the scrubbed span.
 *  4. Looser `NAME: value` / `NAME = value` (code, YAML, prose) keep the careful treatment: kept when a
 *     reference, code (call or dotted member chain), a keyword/type (true, string, str, None, ...) or the
 *     name itself; otherwise scrubbed only when the value is secret-shaped (a digit or a symbol like
 *     @#!%+/), so prose ("The token: abcd efgh") and annotations (`password: string`, `api_key: SecretStr`)
 *     survive.
 *  Trade-off: an all-letter password after a loose operator (`password: hunter`) is not caught; long
 *  random ones still fall to the base64 heuristic. A tight value that happens to be a call (`pw=a(b`) is kept.
 */
const ASSIGN = /(?<![\w.$-])([A-Za-z0-9_.-]{1,128})(["']?)([ \t]*)(=|:)(?![=>:])([ \t]*)/g;
const SECRET_WORDS = new Set(['password', 'passwd', 'pass', 'pwd', 'passphrase', 'secret', 'token', 'credential', 'credentials', 'apikey', 'secretkey', 'accesskey', 'privatekey', 'authkey']);
// A concatenated word ending in one of these is a secret word too (no 'pass'/'pwd': bypass, compass).
const SECRET_SUFFIXES = ['password', 'passwd', 'passphrase', 'secret', 'token', 'apikey', 'secretkey', 'accesskey', 'privatekey', 'authkey'];
const KEY_PREFIXES = new Set(['api', 'access', 'private', 'auth', 'secret', 'signing', 'encryption', 'master']);
const META_WORDS = new Set(['count', 'counts', 'limit', 'limits', 'max', 'min', 'budget', 'usage', 'total', 'used', 'type', 'id', 'ids', 'len', 'length', 'size',
  'file', 'path', 'dir', 'name', 'field', 'prompt', 'reset', 'url', 'uri', 'endpoint', 'expiry', 'expires', 'expiration', 'ttl', 'header', 'kind',
  'rate', 'ratio', 'pct', 'percent', 'threshold', 'score', 'mode', 'policy', 'required', 'enabled', 'label', 'hint', 'placeholder', 'env', 'var', 'ref', 'arn', 'source', 'provider', 'format', 'pattern', 'regex', 'rule']);
const RESERVED = new Set(['true', 'false', 'null', 'none', 'nil', 'undefined', 'yes', 'no', 'on', 'off', 'string', 'str', 'bytes', 'int', 'integer', 'number',
  'float', 'bool', 'boolean', 'any', 'object', 'optional', 'required', 'secretstr', 'function', 'new', 'this', 'self', 'await', 'async', 'return',
  'lambda', 'void', 'unknown', 'never', 'redacted', 'hidden', 'masked', 'empty', 'unset', 'xxx', 'xxxx', '...']);
const TIGHT_LITERALS = new Set(['true', 'false', 'null', 'none', 'nil', 'undefined', 'yes', 'no', 'on', 'off', 'redacted', 'empty', 'unset', 'xxx', 'xxxx', '...']);

function nameWords(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[_.-]+/).filter(Boolean);
}
const lastSegment = (name) => name.slice(name.lastIndexOf('.') + 1);
const isSecretWord = (x) => SECRET_WORDS.has(x) || SECRET_SUFFIXES.some((suf) => x.length > suf.length && x.endsWith(suf));
function isSecretName(name) {
  let w = nameWords(lastSegment(name));
  if (w.length > 1 && (w[0] === 'env' || w[0] === 'var')) w = w.slice(1);
  if (!w.length || w.some((x) => META_WORDS.has(x))) return false;
  for (let i = 0; i < w.length; i++) {
    if (isSecretWord(w[i])) return true;
    if (w[i] === 'key' && i > 0 && KEY_PREFIXES.has(w[i - 1])) return true;
  }
  return false;
}
const isReference = (v) => /^(?:\$|%|\{\{|<|\*{0,3}$)/.test(v) || /^(?:process\.env|os\.environ|env\.)/.test(v);
const isCode = (v) => v.includes('(') || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v);
const isCall = (v) => /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(/.test(v);
const secretShaped = (v) => /[0-9!@#%^&*+=~?/\\|]/.test(v);
// `token=token`, `password=self.password`: the value is the variable's own name (optionally behind a member chain).
const namesItself = (v, name) => {
  const m = /^(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)$/.exec(v);
  return m !== null && m[1] === lastSegment(name);
};

function keepTight(v, name) {
  if (!v || v.startsWith('[redacted]')) return true;
  if (TIGHT_LITERALS.has(v.toLowerCase()) || isReference(v) || isCall(v) || namesItself(v, name)) return true;
  return name.toLowerCase() === 'pass' && /^\d+$/.test(v);
}

function keepLoose(v, name) {
  if (v.length < 4 || v.startsWith('[redacted]')) return true;
  const low = v.toLowerCase().replace(/[,;]+$/, '');
  if (RESERVED.has(low) || isReference(v) || isCode(v) || namesItself(v, name)) return true;
  return !secretShaped(v);
}

const QUOTED_MAX = 256;
const VALUE_STOP = /[\s"'`&;,<>)\]}]/;
const TIGHT_STOP = /[\s"'`&;]/;
const TIGHT_TRAIL = /[)\]}>,.]+$/;

function scrubAssignments(s) {
  ASSIGN.lastIndex = 0;
  let out = '';
  let last = 0;
  let m;
  while ((m = ASSIGN.exec(s)) !== null) {
    const [whole, name, , ws1, op, ws2] = m;
    const vStart = m.index + whole.length;
    if (!isSecretName(name) || s.startsWith('[redacted]', vStart)) continue;
    const q = s[vStart];
    if (q === '"' || q === "'") {
      // Quoted literal: scrub everything up to the closing quote (same line, bounded, backslash escapes
      // skipped) or the end of the line.
      let i = vStart + 1;
      const lim = Math.min(s.length, vStart + 1 + QUOTED_MAX);
      while (i < lim && s[i] !== q && s[i] !== '\n') i += s[i] === '\\' && i + 1 < lim && s[i + 1] !== '\n' ? 2 : 1;
      i = Math.min(i, lim);
      const inner = s.slice(vStart + 1, i);
      const keep = inner.trim() === '' || inner.startsWith('[redacted]') || isReference(inner);
      if (!keep) {
        out += s.slice(last, vStart + 1) + '[redacted]';
        last = i;
      }
      ASSIGN.lastIndex = Math.max(ASSIGN.lastIndex, i);
      continue;
    }
    const tight = op === '=' && !ws1 && !ws2;
    const stop = tight ? TIGHT_STOP : VALUE_STOP;
    let vEnd = vStart;
    while (vEnd < s.length && vEnd - vStart < 512 && !stop.test(s[vEnd])) vEnd++;
    let v = s.slice(vStart, vEnd);
    if (tight) v = v.replace(TIGHT_TRAIL, '');
    const keep = tight ? keepTight(v, name) : keepLoose(v, name);
    if (!keep) {
      out += s.slice(last, vStart) + '[redacted]';
      last = vStart + v.length;
    }
    ASSIGN.lastIndex = Math.max(ASSIGN.lastIndex, vEnd);
  }
  return last === 0 ? s : out + s.slice(last);
}

function scrubSecrets(s) {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, g1) => (typeof g1 === 'string' ? `${g1}[redacted]` : '[redacted]'));
  return scrubAssignments(scrubAuthSchemes(out));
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
    if (out.length <= max) return out;
    let cut = out.slice(0, max - 1);
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    return `${cut}…`;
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
