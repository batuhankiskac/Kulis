/**
 * redact.js - scrubs every string that leaves the process (applied at the API boundary).
 *
 * Maintainer notes (invariants):
 *  - Order inside str(): prefix-anchored secrets (sk-..., Bearer ..., GitHub tokens, AWS/Slack keys, JWTs,
 *    32+ hex), then auth schemes, CLI flag values (scrubFlags) and NAME=value assignments, then $HOME -> "~",
 *    then username -> "user", then the base64 heuristic, then truncation.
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
  // Slack incoming-webhook URLs: the path IS the credential, and its '/'-split segments are too short for scrubBase64.
  /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_-]+/g,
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
  // Alphanumeric bounds, not \b: '_' is a word character, so tok_<64 hex> / dop_v1_<hex> had no \b before the hex.
  /(?<![0-9A-Za-z])[0-9a-fA-F]{32,}(?![0-9A-Za-z])/g,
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
 * HTTP auth schemes: "Bearer <tok>" / "Basic <b64>". Other schemes (Token/ApiKey/Api-Key/Key/Bot) only right after "Authorization:" (HEADER_AUTH):
 *    as general words they would swallow a following "Bearer <tok>" and match `grep -H token <path>`. The label is kept ("Authorization: Bearer [redacted]").
 *  - In a header context (right after an auth header name, "Authorization: ", or a curl-style `-H "`), any
 *    credential is scrubbed, whatever its case or shape.
 *  - Elsewhere the scheme word must be capitalised (Bearer/Basic) and the credential clearly token-shaped:
 *    16+ chars with letters and digits and an unbroken 12+ alphanumeric run, or padded base64. So prose such as
 *    "basic 404 handling", "Basic 2.0 notes", "Basic authentication is required" stays readable.
 *  Trade-off: a short unpadded credential outside a header context ("Bearer abc123") is not caught.
 */
const AUTH_SCHEME = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/-]{1,4096}=*)(?![A-Za-z0-9._~+/=-])/gi;
const HEADER_BEFORE = /(?:authorization\\?["']?[ \t]*[:=]|(?:^|[\s"'])(?:-H|--header))[ \t]*\\?["']?$/i;
const tokenShaped = (v) => (v.length >= 16 && /[A-Za-z]/.test(v) && /[0-9]/.test(v) && /[A-Za-z0-9]{12}/.test(v)) || /^[A-Za-z0-9+/]{8,}={1,2}$/.test(v);

// Name forms: Authorization: / "Authorization": / \"Authorization\": / 'Authorization' => / "authorization":[ ...
// The credential is the header value up to a newline, quote, backslash (escaped JSON), ',' or ';', plus a quoted
// part right after '=' (Rails `Token token="x"`). One optional '[' only: two adjacent space runs went quadratic.
const HEADER_AUTH = /(authorization\\?["']?[ \t]*(?:=>|[:=])[ \t]*(?:\[[ \t]*)?\\?["']?)(Token|ApiKey|Api-Key|Key|Bot)([ \t]+)[^\r\n\\"',;]+(?:(?<==)"[^"\r\n]*"[^\r\n\\"',;]*)*/gi;

function scrubAuthSchemes(s) {
  s = s.replace(HEADER_AUTH, (m, pre, label, ws) => `${pre}${label}${ws}[redacted]`);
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
 *  5. Exception to 4: on a YAML/INI-shaped line an all-letter value is scrubbed too (see configLineSecret).
 *  Trade-off: an all-letter password after a loose operator mid-sentence (`the password: hunter is wrong`) is
 *  not caught; long random ones still fall to the base64 heuristic. A tight value that happens to be a call
 *  (`pw=a(b`) is kept.
 */
const ASSIGN = /(?<![\w.$-])([A-Za-z0-9_.-]{1,128})(\\?["']?)([ \t]*)(=|:)(?![=>:])([ \t]*)/g; // \" : escaped JSON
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

/*
 * Config-shaped lines (item: all-letter password after a loose operator). keepLoose() keeps an all-letter value
 * because `password: string` / "The token: abcd" are code and prose. On a YAML/INI-shaped line, though, the
 * value is scrubbed even when it is all letters: the key starts the line (indentation and a YAML "- " allowed),
 * the value is a single 4-64 letter word that is the whole rest of the line, and it is not a keyword/type,
 * a common status word (invalid, expired, ...), one of the key's own words (`token: Token`) or a camelCase
 * identifier (`secret: secretValue`). Trade-off: a one-word status not in the list ("Token: stale") on its own
 * line is redacted; an all-letter password mid-sentence ("the password: hunter is wrong") is not.
 */
const CONFIG_PROSE = new Set(['invalid', 'incorrect', 'expired', 'missing', 'wrong', 'changed', 'updated', 'set', 'saved', 'okay', 'valid',
  'default', 'needed', 'accepted', 'rejected', 'revoked', 'generated', 'rotated', 'sensitive', 'secret', 'password', 'token', 'unknown',
  'disabled', 'enabled', 'none', 'nothing', 'removed', 'deleted', 'pending', 'present', 'absent', 'stored', 'encrypted', 'example', 'todo', 'tbd']);
const LINE_LOOK = 64;
function atLineStart(s, i) {
  const from = Math.max(0, i - LINE_LOOK);
  const head = s.slice(from, i);
  const nl = head.lastIndexOf('\n');
  if (nl < 0 && from > 0) return false;
  return /^[ \t]*(?:-[ \t]+)?$/.test(nl < 0 ? head : head.slice(nl + 1));
}
function atLineEnd(s, i) {
  for (let k = i; k < s.length && k < i + LINE_LOOK; k++) {
    if (s[k] === '\n') return true;
    if (s[k] !== ' ' && s[k] !== '\t' && s[k] !== '\r') return false;
  }
  return i + LINE_LOOK >= s.length;
}
function configLineSecret(s, nameStart, name, v, vEnd) {
  if (!/^[A-Za-z]{4,64}$/.test(v) || /[a-z][A-Z]/.test(v)) return false;
  const low = v.toLowerCase();
  if (RESERVED.has(low) || CONFIG_PROSE.has(low) || nameWords(name).includes(low) || low === name.toLowerCase()) return false;
  return atLineStart(s, nameStart) && atLineEnd(s, vEnd);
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
    if (q === '\\' && (s[vStart + 1] === '"' || s[vStart + 1] === "'")) {
      // Escaped-JSON literal (curl -d "{\"password\":\"x\"}"): scrub up to the matching \" or the end of the line.
      const eq = s[vStart + 1];
      let i = vStart + 2;
      const lim = Math.min(s.length, vStart + 2 + QUOTED_MAX);
      // Two escape levels: \\ and \" are the outer ones; a decoded backslash then escapes the next decoded char
      // (`\\\"` is a quote inside the value, not its end).
      let esc = false;
      while (i < lim && s[i] !== '\n') {
        const outer = s[i] === '\\' && (s[i + 1] === '\\' || s[i + 1] === eq);
        const c = outer ? s[i + 1] : s[i];
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === eq && outer) break;
        i += outer ? 2 : 1;
      }
      const inner = s.slice(vStart + 2, i);
      if (!(inner.trim() === '' || inner.startsWith('[redacted]') || isReference(inner))) {
        out += s.slice(last, vStart + 2) + '[redacted]';
        last = i;
      }
      ASSIGN.lastIndex = Math.max(ASSIGN.lastIndex, i);
      continue;
    }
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
    const keep = tight ? keepTight(v, name) : keepLoose(v, name) && !configLineSecret(s, m.index, name, v, vStart + v.length);
    if (!keep) {
      out += s.slice(last, vStart) + '[redacted]';
      last = vStart + v.length;
    }
    ASSIGN.lastIndex = Math.max(ASSIGN.lastIndex, vEnd);
  }
  return last === 0 ? s : out + s.slice(last);
}

/*
 * Secrets passed as CLI flag values that are not NAME=value (those are scrubAssignments' job):
 *  1. `-u`/`--user`/`--auth` USER:PASS (curl, httpie, ...): the PASS part. Kept: a reference ($PASS), uid:gid
 *     digits, USER:USER, and any `-u` on a docker/podman/nerdctl/kubectl/sudo line (user:group, not a password).
 *  2. Glued `-pVALUE` after a mysql... / mariadb... client word, up to the end of that command (| ; & newline).
 *     A spaced `-p db` is mysql's prompt flag followed by the database and stays.
 *  3. `sshpass [opts] -p VALUE` / `-pVALUE` (only sshpass's own -p, so `ssh -p 22` after it stays).
 *  4. Space-separated `--NAME VALUE` where NAME is a secret name (rule of isSecretName: so `--password-file`,
 *     `--token-limit`, `--max-tokens` are not) and not a negation/stdin/helper form (`--no-password`,
 *     `--password-stdin`). Kept: a following flag (`--password --user x`), a reference, a keyword, a common
 *     prose word (`the --token flag`, `--password option`), docker's `--secret id=...`.
 * Every value is bounded (256 chars), each match starts behind a lookbehind, and the mysql scan skips the
 * span it consumed, so the pass stays linear. Values that already start with [redacted] are left alone.
 * Trade-off: `mysql --password mydb` (prompt + database) redacts the database name; a bare `-p` secret for
 * any other client is not caught.
 */
const USER_FLAG = /(?<![\w-])(?:-u|--user|--auth)(?:[ \t]+|=)(["']?)([^\s:"'$`]{1,128}):(?!\/\/)/g;
const USER_FLAG_SKIP = /(?:^|[\s;|&(])(?:docker|podman|nerdctl|kubectl|sudo|runuser|su)(?=\s)/;
const MYSQL_CMD = /(?<![\w.-])(?:mysql|mariadb)[\w-]{0,32}(?![\w.-])/g;
// A quoted value may be unclosed at the end of the text (a clipped head): it is still the password.
const GLUED_P = /(^|[ \t])-p(?!\[redacted\])((?:"(?:[^"\n]{1,256}(?:"|$)|")|'(?:[^'\n]{1,256}(?:'|$)|')|\\[^\n]|[^\s"'`|;&\\]{1,256}){1,16})/g;
const SSHPASS = /(?<![\w.-])(sshpass(?:[ \t]+-[^\s\-p]\S{0,64}){0,8}[ \t]+-p[ \t]*)((?:"(?:[^"\n]{1,256}(?:"|$)|")|'(?:[^'\n]{1,256}(?:'|$)|')|\\[^\n]|[^\s"'`|;&\\]{1,256}){1,16})/g;
// A -p value that is exactly one variable reference ($PW, "${PW}"): not a secret. "$U"literal is, and so is
// '$PW' (single quotes stop expansion: a literal password that starts with '$').
const VAR_ONLY = /^("?)\$(?:\w+|\{\w+\})\1$/;
const LONG_FLAG = /(?<![\w-])--([A-Za-z][\w-]{0,63})([ \t]+)/g;
const FLAG_SKIP_WORDS = new Set(['no', 'stdin', 'stdout', 'interactive', 'skip', 'disable', 'without', 'show', 'hide', 'change', 'update',
  'command', 'cmd', 'helper', 'store', 'cache', 'manager', 'min', 'prompt']);
const FLAG_PROSE = new Set(['option', 'options', 'flag', 'flags', 'argument', 'arguments', 'arg', 'args', 'parameter', 'param', 'switch',
  'is', 'was', 'are', 'to', 'and', 'or', 'the', 'a', 'an', 'with', 'for', 'from', 'in', 'on', 'of', 'if', 'when', 'instead', 'value',
  'values', 'also', 'must', 'should', 'can', 'will', 'not', 'as', 'that', 'which', 'here', 'there', 'then', 'only', 'field', 'variable',
  'works', 'does', 'did', 'has', 'had', 'but', 'so', 'it', 'its', 'this']);

// One flag value at `i`: a quoted literal (inner span) or a bare token. Returns [start, end] of the part to scrub.
function flagValue(s, i) {
  const q = s[i];
  if (q === '"' || q === "'") {
    let k = i + 1;
    while (k < s.length && k - i <= 256 && s[k] !== q && s[k] !== '\n') k++;
    return [i + 1, k];
  }
  let k = i;
  while (k < s.length && k - i < 256 && !/[\s"'`&;|]/.test(s[k])) k++;
  const v = s.slice(i, k).replace(TIGHT_TRAIL, '');
  return [i, i + v.length];
}

function keepFlagValue(v) {
  if (!v || v.startsWith('[redacted]') || v.startsWith('-') || isReference(v)) return true;
  const low = v.toLowerCase();
  return RESERVED.has(low) || TIGHT_LITERALS.has(low) || FLAG_PROSE.has(low) || /^(?:id|src|source|env|type|target)=/.test(v);
}

// Apply a sorted list of [start, end] spans: each becomes "[redacted]".
function applySpans(s, spans) {
  if (!spans.length) return s;
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let last = 0;
  for (const [a, b] of spans) {
    if (a < last) continue;
    out += s.slice(last, a) + '[redacted]';
    last = b;
  }
  return out + s.slice(last);
}

function scrubFlags(s) {
  if (!s.includes('-')) return s;
  const spans = [];
  USER_FLAG.lastIndex = 0;
  for (let m; (m = USER_FLAG.exec(s)) !== null;) {
    const [whole, q, user] = m;
    const vStart = m.index + whole.length;
    let vEnd = vStart;
    if (q) while (vEnd < s.length && vEnd - vStart < 256 && s[vEnd] !== q && s[vEnd] !== '\n') vEnd++;
    else while (vEnd < s.length && vEnd - vStart < 256 && !/[\s"'`]/.test(s[vEnd])) vEnd++;
    const pass = s.slice(vStart, vEnd);
    if (!pass || pass.startsWith('[redacted]') || isReference(pass) || pass === user || (/^\d+$/.test(user) && /^\d+$/.test(pass))) continue;
    const from = Math.max(0, m.index - 256);
    const head = s.slice(from, m.index);
    if (USER_FLAG_SKIP.test(head.slice(head.lastIndexOf('\n') + 1))) continue;
    spans.push([vStart, vEnd]);
    USER_FLAG.lastIndex = Math.max(USER_FLAG.lastIndex, vEnd);
  }
  // A quote glued to a short option (-e"...", -h'...', -p"..."): '-' + letter right after whitespace.
  const shortOpt = (str, i) => i >= 2 && str[i - 2] === '-' && /[A-Za-z]/.test(str[i - 1]) && (i === 2 || /\s/.test(str[i - 3]));
  MYSQL_CMD.lastIndex = 0;
  for (let m; (m = MYSQL_CMD.exec(s)) !== null;) {
    const start = m.index + m[0].length;
    let end = start;
    // The command ends at | ; & or a newline outside quotes: a quoted -p password may contain them.
    for (let q = ''; end < s.length && end - start < 4096; end++) {
      const c = s[end];
      if (c === '\n') break;
      // A quote opens only at a word start or right after -p/=: an apostrophe inside prose ("isn't") is not one.
      if (c === '\\' && q !== "'") { end++; continue; } // an escaped char (\" \; \') is literal
      if (q) { if (c === q) q = ''; } else if ((c === '"' || c === "'") && (end === start || /[\s=($"'\\]/.test(s[end - 1]) || shortOpt(s, end))) q = c;
      else if (c === '|' || c === ';' || c === '&') break;
    }
    const seg = s.slice(start, end);
    GLUED_P.lastIndex = 0;
    for (let g; (g = GLUED_P.exec(seg)) !== null;) {
      const val = g[2];
      if (VAR_ONLY.test(val)) continue; // the whole value is one $VAR reference, quoted or not
      const vStart = start + g.index + g[1].length + 2;
      if (val[0] === '"' || val[0] === "'") spans.push([vStart + 1, vStart + val.length - (val.length > 1 && /["']$/.test(val) ? 1 : 0)]);
      else spans.push([vStart, vStart + val.length]);
    }
    MYSQL_CMD.lastIndex = Math.max(MYSQL_CMD.lastIndex, end);
  }
  SSHPASS.lastIndex = 0;
  for (let m; (m = SSHPASS.exec(s)) !== null;) {
    const val = m[2];
    if (val.startsWith('[redacted]') || VAR_ONLY.test(val)) continue;
    const vStart = m.index + m[1].length;
    if (val[0] === '"' || val[0] === "'") spans.push([vStart + 1, vStart + val.length - (val.length > 1 && /["']$/.test(val) ? 1 : 0)]);
    else spans.push([vStart, vStart + val.length]);
  }
  LONG_FLAG.lastIndex = 0;
  for (let m; (m = LONG_FLAG.exec(s)) !== null;) {
    const name = m[1];
    if (!isSecretName(name) || nameWords(name).some((w) => FLAG_SKIP_WORDS.has(w))) continue;
    const vAt = m.index + m[0].length;
    if (s.startsWith('[redacted]', vAt)) continue;
    const [a, b] = flagValue(s, vAt);
    const v = s.slice(a, b);
    const quoted = a !== vAt;
    if (quoted ? !v.trim() || v.startsWith('[redacted]') || isReference(v) : keepFlagValue(v)) continue;
    spans.push([a, b]);
    LONG_FLAG.lastIndex = Math.max(LONG_FLAG.lastIndex, b);
  }
  return applySpans(s, spans);
}

function scrubSecrets(s) {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, g1) => (typeof g1 === 'string' ? `${g1}[redacted]` : '[redacted]'));
  return scrubAssignments(scrubFlags(scrubAuthSchemes(out)));
}

/** Secret scrubbing alone (no home/user rewriting), for adapters that clip text before it reaches the redactor. */
export function scrubSecretText(s) {
  return typeof s === 'string' ? scrubBase64(scrubSecrets(s)) : s;
}

const TOKEN_CHAR = /[A-Za-z0-9+/_=-]/;
const RUN_STOP = /[\s"'<>{}[\]()\\^`|/?#,]|[^\x00-\x7f]/;

/**
 * Cuts `t` to at most n chars with an ellipsis. A token-shaped run (ASCII token characters with a letter and a
 * digit) that the cut splits is dropped whole: a secret's first half no longer matches any pattern, so showing it
 * would leak most of the secret. CJK text, prose and plain paths keep their head.
 * opts.more: text was already dropped after `t` (always end in an ellipsis); opts.split: that drop split the last
 * token of `t`.
 */
/**
 * Where to cut back to when `cut` ends inside a URL credential the scrubber has not seen whole: the index right
 * after its '://', or -1. Mirrors the URL-credential rule in SECRET_PATTERNS (user `[^\s:/@]*`, password
 * `[^\s/?#]+` before '@'): an unfinished one is 'scheme://user:' + password chars running to the end of `cut`.
 * Passwords with '/', '?' or '#' are not caught whole either (shared trade-off). A ':' in a path or after an IPv6
 * host does not match. Exception: a JSON value boundary (`","` or `\",\"`) in the tail is data, not a password.
 */
function unfinishedAuth(cut) {
  const m = cut.match(/[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:[^\s/?#]*$/i); // the password may hold '@' (the scrubber's does)
  if (!m || /\\?",\\?"/.test(m[0])) return -1;
  return m.index + m[0].indexOf('://') + 3;
}

export function cutText(t, n, { more = false, split = false } = {}) {
  if (typeof t !== 'string') return t;
  if (!more && t.length <= n) return t;
  let cut = t.length > n - 1 ? t.slice(0, Math.max(0, n - 1)) : t;
  const continues = cut.length < t.length ? TOKEN_CHAR.test(t[cut.length]) : split;
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // do not leave half a surrogate pair
  const m = continues ? cut.match(/[A-Za-z0-9+/_=-]+$/) : null;
  if (split && !/\s/.test(t.slice(cut.length))) {
    // The head split the last run of t and the visible cut is inside it: no rule saw its far end (a URL password
    // needs its '@host'). Drop the trailing credential-shaped part, back to the last char a URL userinfo, token or
    // quoted value cannot contain (whitespace, quotes, brackets, '/', '?', '#', non-ASCII). CJK text, JSON and
    // paths keep their head.
    let i = cut.length;
    while (i > 0 && !RUN_STOP.test(cut[i - 1])) i--;
    cut = cut.slice(0, i);
    // A '/' inside an unfinished 'scheme://user:pa/ss' is still the password: back to the '://' then.
    const at = unfinishedAuth(cut);
    if (at >= 0) cut = cut.slice(0, at);
    cut = cut.trimEnd();
  } else if (m) {
    // Judge the last path segment only, and keep slug-like runs of short words (fix-login-bug-2024, handler_v2).
    const seg = m[0].slice(m[0].lastIndexOf('/') + 1);
    const parts = seg.split(/[-_]/).length;
    if (seg.length >= 8 && /[A-Za-z]/.test(seg) && /[0-9]/.test(seg) && seg.length / parts > 6) cut = cut.slice(0, cut.length - seg.length).trimEnd();
  }
  return cut + '…';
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
    return cutText(clean(s), max);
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
