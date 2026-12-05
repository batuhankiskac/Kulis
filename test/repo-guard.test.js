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
  const bad = files.filter((f) => text(f).toLowerCase().includes(name.toLowerCase()) || f.toLowerCase().includes(name.toLowerCase()));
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

test('AC16 src has no outbound network primitives', () => {
  const bad = [];
  for (const f of src) {
    const c = code(f);
    if (/\bfetch\s*\(/.test(c)) bad.push(`${relative(repo, f)}: fetch(`);
    if (/\bhttp\.request\b|\bhttp\.get\b/.test(c)) bad.push(`${relative(repo, f)}: http.request/get`);
    if (/(from\s+|import\s*\(\s*|require\s*\(\s*)['"](node:)?https['"]/.test(c)) bad.push(`${relative(repo, f)}: https import`);
    if (/\bnet\.connect\b|\bnet\.createConnection\b|\bnew\s+WebSocket\b|\bXMLHttpRequest\b|node:dgram|node:tls['"]/.test(c)) bad.push(`${relative(repo, f)}: socket`);
  }
  assert.deepEqual(bad, []);
});

test('AC16 child_process is used only as execFile: osascript in the notifier, the window toolchain in desktop.js', () => {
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
    if (basename(f) !== 'notifier.js') { bad.push(`${relative(repo, f)}: child_process outside notifier`); continue; }
    if (/\b(spawn|spawnSync|fork|execSync|execFileSync|exec)\s*\(/.test(c.replace(/\bexecFile\s*\(/g, ''))) bad.push(`${relative(repo, f)}: non-execFile process API`);
    const calls = [...c.matchAll(/\bexecFile\s*\(\s*([^,)]+)/g)].map((m) => m[1].trim());
    for (const a of calls) if (!/^['"]osascript['"]$/.test(a) && !/osascript/i.test(a)) bad.push(`${relative(repo, f)}: execFile(${a})`);
  }
  assert.deepEqual(bad, []);
});

test('AC16 server binds loopback only', () => {
  const f = join(repo, 'src/server.js');
  if (!existsSync(f)) return;
  const c = code(f);
  assert.doesNotMatch(c, /['"]0\.0\.0\.0['"]|['"]::['"]/);
});

test('AC16 the only filesystem writes in src are core/history.js (guarded) and the desktop installer', () => {
  const WRITE = /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync|rename|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|chmodSync|chmod|copyFileSync|copyFile|symlinkSync|truncateSync|openSync)\s*\(/;
  const bad = [];
  for (const f of src) {
    const c = code(f).replace(/\b(?:res|c\.res|sock)\.\w+\(/g, '');
    if (!WRITE.test(c)) continue;
    const rel = relative(repo, f).split('\\').join('/');
    if (rel === 'src/desktop.js') continue; // owned by the macOS lane: writes its own app bundle only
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
