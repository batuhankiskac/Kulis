// AC16 repo guards: privacy and no-network checks over tracked (and not-yet-ignored) files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, dirname, basename, relative } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: repo, encoding: 'utf8' })
  .split('\n').filter(Boolean).filter((f) => existsSync(join(repo, f)));

const isBinary = (buf) => buf.subarray(0, 4096).includes(0);
const text = (f) => { const b = readFileSync(join(repo, f)); return isBinary(b) ? '' : b.toString('utf8'); };

test('AC16 no tracked file contains an absolute home path', () => {
  const needle = '/Use' + 'rs/';
  const bad = files.filter((f) => text(f).includes(needle));
  assert.deepEqual(bad, []);
});

test('AC16 no tracked file contains the current OS username', () => {
  const name = userInfo().username;
  if (!name || name.length < 4) return;
  // One exemption: the address of the skills repository that setup/ installs. On its owner's machine the GitHub
  // handle in that address equals the OS username. Only the `<owner>/batuhan-skills` slug is dropped before the
  // check, so a home path or any other mention of the username still fails.
  const scrub = (t) => t.replace(/[\w-]+\/batuhan-skills\b/g, '');
  const bad = files.filter((f) => scrub(text(f)).toLowerCase().includes(name.toLowerCase()) || f.toLowerCase().includes(name.toLowerCase()));
  assert.deepEqual(bad, []);
});

test('AC16 no key-like secrets are tracked', () => {
  const patterns = [
    /\bsk-[A-Za-z0-9_-]{16,}/,
    /\bghp_[A-Za-z0-9]{16,}/,
    /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\b[0-9a-f]{40,}\b/,
  ];
  const hits = [];
  for (const f of files) {
    const t = text(f);
    for (const p of patterns) if (p.test(t)) hits.push(`${f} ~ ${p}`);
  }
  assert.deepEqual(hits, []);
});

test('AC16 no *.key file is tracked', () => {
  assert.deepEqual(files.filter((f) => /\.key$/i.test(f)), []);
  assert.deepEqual(files.filter((f) => /(^|\/)\.env/.test(f) && !/\.example$/.test(f)), []);
});

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(m?js|cjs)$/.test(e)) out.push(p);
  }
  return out;
}
const src = walk(join(repo, 'src'));

// strip comments so header notes that mention these names do not trip the guard
const code = (f) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('AC16 src has files to check', () => {
  assert.ok(src.length > 0, 'src/ should not be empty');
});

const rel = (f) => relative(repo, f).split('\\').join('/');

test('AC16 src has no outbound network primitives beyond the net.js boundary', () => {
  const bad = [];
  for (const f of src) {
    const c = code(f);
    const r = rel(f);
    if (/\bfetch\s*\(/.test(c) && r !== 'src/core/net.js') bad.push(`${r}: fetch(`);
    if (/\bhttp\.request\b|\bhttp\.get\b/.test(c)) bad.push(`${r}: http.request/get`);
    // src/server.js legitimately imports node:http to SERVE the local UI/API (inbound only); outbound http stays banned elsewhere.
    const banned = r === 'src/server.js' ? 'https|http2|net|tls|dgram' : 'http|https|http2|net|tls|dgram';
    if (new RegExp(`(from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*)['"](node:)?(${banned})['"]`).test(c)) bad.push(`${r}: network module import`);
    if (/\bnet\.connect\b|\bnet\.createConnection\b|\bnew\s+WebSocket\b|\bXMLHttpRequest\b|node:dgram|node:tls['"]/.test(c)) bad.push(`${r}: socket`);
  }
  assert.deepEqual(bad, []);
});

test('A25 net.js is the only fetch caller and every host literal in it is in HOSTS', async () => {
  const f = join(repo, 'src/core/net.js');
  assert.ok(existsSync(f), 'src/core/net.js must exist');
  assert.match(code(f), /\bfetch\s*\(|fetchImpl/);
  const { HOSTS } = await import('../src/core/net.js');
  // platform.claude.com: Claude OAuth token refresh (core/claude-auth.js), added deliberately with user approval.
  // opencode.ai: OpenCode Go plan usage with the key omp stores (core/live-limits.js), added with user approval.
  // api.github.com: the optional "new version available" check (core/update-check.js), only when KULIS_RELEASES_URL is set.
  assert.deepEqual([...HOSTS].sort(), ['api.anthropic.com', 'api.github.com', 'chatgpt.com', 'opencode.ai', 'openrouter.ai', 'platform.claude.com', 'status.anthropic.com', 'status.openai.com']);
  const c = code(f);
  const literals = new Set();
  for (const m of c.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) literals.add(m[1].toLowerCase());
  for (const m of c.matchAll(/['"`]([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|ai|io|net|org|dev))['"`]/gi)) literals.add(m[1].toLowerCase());
  for (const h of literals) assert.ok(HOSTS.includes(h), `host literal not in HOSTS: ${h}`);
});

test('A28 the token-refresh host appears only in the net.js allowlist and the claude-auth.js endpoint', () => {
  const bad = [];
  for (const f of src) {
    const r = rel(f);
    if (r === 'src/core/net.js' || r === 'src/core/claude-auth.js') continue;
    if (/platform\.claude\.com/.test(code(f))) bad.push(r); // comments may mention it; code may not
  }
  assert.deepEqual(bad, []);
  assert.match(code(join(repo, 'src/core/claude-auth.js')), /'https:\/\/platform\.claude\.com\/v1\/oauth\/token'/);
});

test('A28 /usr/bin/security (incl. `security -i`) is used only by credentials.js', () => {
  const bad = [];
  for (const f of src) if (rel(f) !== 'src/core/credentials.js' && /\/usr\/bin\/security|['"]-i['"]/.test(code(f))) bad.push(rel(f));
  assert.deepEqual(bad, []);
});

const CRED_MODULES = ['src/core/credentials.js', 'src/core/net.js', 'src/core/live-limits.js', 'src/core/claude-auth.js'];

test('A25 credentials.js, net.js, live-limits.js and claude-auth.js never print', () => {
  for (const r of CRED_MODULES) {
    const f = join(repo, r);
    assert.ok(existsSync(f), `${r} must exist`);
    assert.doesNotMatch(code(f), /console\.|process\.std(out|err)/, r);
  }
});

test('A25 the Authorization and Bearer literals appear only in live-limits.js', () => {
  const bad = [];
  for (const f of src) {
    if (rel(f) === 'src/core/live-limits.js') continue;
    const c = code(f);
    for (const m of c.matchAll(/(['"`])((?:(?!\1)[^\n\\]|\\.)*)\1/g)) if (/\b(authorization|bearer)\b/i.test(m[2])) bad.push(`${rel(f)}: ${m[0].slice(0, 40)}`);
  }
  assert.deepEqual(bad, []);
  const ll = join(repo, 'src/core/live-limits.js');
  assert.ok(existsSync(ll));
  assert.match(code(ll), /Authorization/);
});

test('AC16 child_process is used only as execFile: osascript / notify-send / powershell.exe in the notifier, the window toolchain in desktop.js; security (read + `security -i` write) in credentials.js', () => {
  const bad = [];
  for (const f of src) {
    const c = code(f);
    const uses = /child_process/.test(c);
    if (!uses) continue;
    if (basename(f) === 'desktop.js') {
      // The window installer may start a fixed set of programs, always through execFile with an argument array.
      if (/\b(spawn|spawnSync|fork|execSync|execFileSync)\s*\(/.test(c) || /\bexec\s*\(/.test(c)) bad.push(`${relative(repo, f)}: non-execFile process API`);
      const progs = [...c.matchAll(/\bexecFile(?:Cb)?\s*\(\s*([^,)]+)/g)].map((m) => m[1].trim());
      for (const a of progs) if (!["'swiftc'", "'iconutil'", "'open'", 'bin', 'chromium'].includes(a)) bad.push(`${relative(repo, f)}: execFile(${a})`);
      continue;
    }
    if (rel(f) === 'src/core/credentials.js') {
      // Exactly two process calls, both /usr/bin/security (the SECURITY constant) with fixed argv and no shell:
      //  - one execFile Keychain read: find-generic-password -s 'Claude Code-credentials' -w
      //  - one spawn for the token-refresh write-back, in one of the Claude Code CLI's two shapes only:
      //    `security -i` with one `add-generic-password -U -a ... -s ... -X <hex>` stdin line, or (payload line over
      //    4032 chars, the CLI's own fallback) the fixed argv add-generic-password -U -a <acct> -s <svc> -X <hex>.
      const rest = c.replace(/\bexecFile(?:Impl)?\s*\(/g, '').replace(/\(typeof spawnImpl === 'function' \? spawnImpl : spawn\)\(/g, '');
      if (/\b(spawn|spawnSync|fork|execSync|execFileSync|exec)\s*\(/.test(rest)) bad.push(`${rel(f)}: unexpected process API`);
      const calls = [...c.matchAll(/\bexecFile(?:Impl)?\s*\(/g)];
      if (calls.length !== 1) bad.push(`${rel(f)}: expected exactly one execFile call, found ${calls.length}`);
      const spawns = [...c.matchAll(/\(typeof spawnImpl === 'function' \? spawnImpl : spawn\)\(\s*SECURITY\s*,\s*argv\s*,\s*\{\s*stdio:\s*\[\s*viaStdin \? 'pipe' : 'ignore'\s*,\s*'ignore'\s*,\s*'ignore'\s*\]\s*\}\s*\)/g)];
      if (spawns.length !== 1) bad.push(`${rel(f)}: expected exactly one fixed security spawn, found ${spawns.length}`);
      // argv is one of exactly two literal shapes; the argv form carries the hex only as the final -X value.
      if (!/const argv = viaStdin \? \['-i'\] : securityWriteArgv\(text, user\);/.test(c)) bad.push(`${rel(f)}: spawn argv is not ['-i'] / securityWriteArgv`);
      if (!/return \['add-generic-password', '-U', '-a', keychainAccount\(user\), '-s', 'Claude Code-credentials', '-X', hexOf\(text\)\];/.test(c)) bad.push(`${rel(f)}: argv write form is not the fixed CLI shape`);
      if ((c.match(/\bargv\b/g) || []).length !== 2) bad.push(`${rel(f)}: argv must be built once and used once`);
      if (!/export const MAX_SECURITY_LINE = 4032;/.test(c)) bad.push(`${rel(f)}: stdin limit is not the CLI's 4032`);
      if (/\bshell\s*:/.test(c)) bad.push(`${rel(f)}: shell option`);
      if ((c.match(/\/usr\/bin\/security/g) || []).length !== 1 || !/const SECURITY = '\/usr\/bin\/security';/.test(c)) bad.push(`${rel(f)}: security path must appear exactly once, as SECURITY`);
      if (!/execFileImpl\(SECURITY, \[\s*['"]find-generic-password['"]\s*,\s*['"]-s['"]\s*,\s*['"]Claude Code-credentials['"]\s*,\s*['"]-w['"]\s*\]/.test(c)) bad.push(`${rel(f)}: argv is not the fixed literal`);
      if (!/`add-generic-password -U -a "\$\{keychainAccount\(user\)\}" -s "\$\{CLAUDE_KEYCHAIN_SERVICE\}" -X "\$\{hex\}"\\n`/.test(c)) bad.push(`${rel(f)}: security -i stdin line is not the fixed hex form`);
      continue;
    }
    if (basename(f) !== 'notifier.js') { bad.push(`${relative(repo, f)}: child_process outside notifier`); continue; }
    if (/\b(spawn|spawnSync|fork|execSync|execFileSync|exec)\s*\(/.test(c.replace(/\bexecFile(?:Impl)?\s*\(/g, ''))) bad.push(`${relative(repo, f)}: non-execFile process API`);
    const calls = [...c.matchAll(/\bexecFile(?:Impl)?\s*\(\s*([^,)]+)/g)].map((m) => m[1].trim());
    if (/\bshell\s*:/.test(c)) bad.push(`${relative(repo, f)}: shell option`);
    for (const a of calls) if (!/^['"](osascript|notify-send|powershell\.exe)['"]$/.test(a) && !/osascript/i.test(a)) bad.push(`${relative(repo, f)}: execFile(${a})`);
  }
  assert.deepEqual(bad, []);
});

test('AC16 server binds loopback only', () => {
  const f = join(repo, 'src/server.js');
  if (!existsSync(f)) return;
  const c = code(f);
  assert.doesNotMatch(c, /['"]0\.0\.0\.0['"]|['"]::['"]/);
});

test('AC16 the only filesystem writes in src are core/history.js (guarded), the Claude credentials write-back and the desktop installer', () => {
  const WRITE = /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync|rename|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|chmodSync|chmod|copyFileSync|copyFile|symlinkSync|truncateSync|ftruncateSync|writeSync|openSync)\s*\(/;
  const bad = [];
  for (const f of src) {
    const c = code(f).replace(/\b(?:res|c\.res|sock)\.\w+\(/g, '');
    if (!WRITE.test(c)) continue;
    const rel = relative(repo, f).split('\\').join('/');
    if (rel === 'src/desktop.js') continue; // owned by the macOS lane: writes its own app bundle only
    if (rel === 'src/core/credentials.js') {
      // Token-refresh write-back to ~/.claude/.credentials.json (non-Keychain platforms): guarded, exclusive temp
      // sibling at 0600 (fsynced), atomic rename over the existing file, chmod 0600; when the rename cannot work (a
      // single-file bind mount), an in-place rewrite of that same regular file (O_NOFOLLOW, inode re-checked).
      assert.match(c, /assertClaudeCredentialsWritable\(file, home\)[\s\S]*assertClaudeCredentialsWritable\(tmp, home\)[\s\S]*openSync\(tmp, 'wx', 0o600\)[\s\S]*writeFileSync\(fd, text\)[\s\S]*renameSync\(tmp, file\)[\s\S]*chmodSync\(file, 0o600\)[\s\S]*writeInPlace\(file, text, st\)/);
      assert.match(c, /function writeInPlace\(file, text, st\) \{[\s\S]*?openSync\(file, c\.O_RDWR \| \(c\.O_NOFOLLOW \?\? 0\)\)[\s\S]*?now\.ino !== st\.ino[\s\S]*?ftruncateSync\(fd, 0\)[\s\S]*?writeSync\(fd, buf, off, buf\.length - off, off\)/);
      const writes = [...c.matchAll(new RegExp(WRITE.source, 'g'))].map((m) => m[1]);
      assert.deepEqual(writes.sort(), ['chmodSync', 'ftruncateSync', 'openSync', 'openSync', 'renameSync', 'unlinkSync', 'unlinkSync', 'writeFileSync', 'writeSync'], 'credentials.js write calls');
      assert.match(c, /function writeCredentialsFile\(text, home\) \{[\s\S]*?path\.join\(path\.resolve\(home\), '\.claude', '\.credentials\.json'\)/, 'the only write target is ~/.claude/.credentials.json');
      continue;
    }
    if (rel === 'src/core/project.js') {
      // A read by handle (R80-03): the single openSync is read-only and non-blocking, and nothing else writes.
      const writes = [...c.matchAll(new RegExp(WRITE.source, 'g'))].map((m) => m[1]);
      assert.deepEqual(writes, ['openSync'], 'project.js write-shaped calls');
      assert.match(c, /openSync\(p, c\.O_RDONLY \| \(c\.O_NONBLOCK \?\? 0\) \| \(c\.O_NOFOLLOW \?\? 0\)\)/);
      continue;
    }
    if (rel !== 'src/core/history.js') { bad.push(`${rel}: ${c.match(WRITE)[1]}`); continue; }
    // history.js: every write is preceded by the state-dir guard, and only Kulis' own directory is used.
    assert.match(c, /assertKulisWritable\(file, home\)[\s\S]*mkdirSync[\s\S]*writeFileSync\(tmp[\s\S]*renameSync\(tmp, file\)/);
    assert.match(c, /mode: 0o600/);
    assert.doesNotMatch(c, /\.claude|\.omp|\.codex|\.gemini|\.vibe/);
  }
  assert.deepEqual(bad, []);
});

test('AC16 the ~/.claude.json reader keeps the path guard and never logs', () => {
  const c = code(join(repo, 'src/core/limits.js'));
  assert.match(c, /assertReadable\('claude-account', file/);
  assert.doesNotMatch(c, /console\.|process\.std(out|err)/);
});

test('A29 omp agent.db is queried for a credential only by credentials.js, with one fixed SQL literal', () => {
  const bad = [];
  for (const f of src) {
    const r = rel(f);
    if (r !== 'src/core/credentials.js' && /auth_credentials|omp-auth-db/.test(code(f)) && r !== 'src/adapters/safe.js') bad.push(r);
  }
  assert.deepEqual(bad, []);
  const c = code(join(repo, 'src/core/credentials.js'));
  // Exactly one prepare(), on the exported constant; the constant is one plain string with no interpolation.
  assert.deepEqual([...c.matchAll(/\.prepare\(([^)]*)\)/g)].map((m) => m[1]), ['OPENCODE_GO_SQL']);
  assert.match(c, /export const OPENCODE_GO_SQL = "SELECT data FROM auth_credentials WHERE provider = 'opencode-go' AND credential_type = 'api_key' AND disabled_cause IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1";/);
  assert.match(c, /new DatabaseSync\(p, \{ readOnly: true \}\)/);
  assert.match(c, /guard\('omp-auth-db', file/);
  // The adapters' sqlite guard still refuses the credentials table.
  const s = code(join(repo, 'src/adapters/safe.js'));
  assert.match(s, /const DENIED_TABLE = \/auth\|cred\|token\|key\|secret\/i;/);
});
