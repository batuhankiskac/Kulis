// AC22 hygiene: every new file (all lanes) is free of home paths, the OS username, long hex strings, the CI-guarded word,
// credential-header words, child_process in src modules and HTML-injection APIs in web modules. Files not yet present are skipped.
// Forbidden words are assembled from parts so this file itself stays clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';

const repo = join(import.meta.dirname, '..');
const W_CI_USER = 'run' + 'ner';
const W_AUTH = 'author' + 'ization';
const W_BEARER = 'bea' + 'rer';
const W_PLATFORM = 'platform' + '\\.claude\\.com';
const HOME_PREFIXES = ['/Us' + 'ers/', '/ho' + 'me/', 'C:\\Us' + 'ers\\'];
const INJECT = ['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML', 'document\\.wri' + 'te\\b'];

const CODE_EXT = /\.(m?js|css|html|swift|sh)$/;
const exists = (f) => existsSync(join(repo, f));

function listDir(dir, re) {
  const abs = join(repo, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs).filter((n) => re.test(n) && statSync(join(abs, n)).isFile()).map((n) => `${dir}/${n}`);
}

function untracked() {
  try {
    const out = execFileSync('git', ['-C', repo, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').filter(Boolean);
  } catch { return []; }
}

const fresh = untracked().filter((f) => !f.startsWith('test/') && !f.startsWith('node_modules/') && !f.startsWith('.'));
const named = [
  ...listDir('src/core', /^(vault|setup-status|workflow|plan|progress|config)[\w-]*\.js$/),
  'src/core/setup-status.js', 'src/core/vault.js', 'src/core/vault-routes.js', 'src/core/vault-watch.js',
  'web/lib/md.js', 'web/lib/graph.js', 'web/lib/progress.js', 'web/lib/nav.js', 'web/views/brain.js',
  'web/brain.css', 'web/progress.css',
];
const unique = (a) => [...new Set(a)];
const codeFiles = unique([...named, ...fresh]).filter((f) => CODE_EXT.test(f) && exists(f));
const docFiles = unique(['README.md', 'docs/PROTOCOL.md', 'docs/ADAPTERS.md', ...fresh.filter((f) => /\.md$/.test(f))]).filter(exists);
const srcModules = codeFiles.filter((f) => f.startsWith('src/') || f.startsWith('bin/'));
const webModules = codeFiles.filter((f) => f.startsWith('web/') && f.endsWith('.js'));
const text = (f) => readFileSync(join(repo, f), 'utf8');

// Occurrences of a needle already present at HEAD are pre-existing text, not something this change introduced.
function headCount(f, needle) {
  try {
    const t = execFileSync('git', ['-C', repo, 'show', `HEAD:${f}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return t.toLowerCase().split(needle.toLowerCase()).length - 1;
  } catch { return 0; }
}
const countOf = (t, needle) => t.toLowerCase().split(needle.toLowerCase()).length - 1;

function osUser() { try { const n = userInfo().username; return n && n.length >= 4 ? n : null; } catch { return null; } }

test('hygiene: the scan finds files to check (sanity)', () => {
  assert.ok(codeFiles.length > 0, `scanned ${codeFiles.length} files`);
});

test('AC22 no home path prefix, OS username, 40+ char hex string or the CI-guarded word in any new file', () => {
  const user = osUser();
  const hex = /\b[0-9a-f]{40,}\b/i;
  const bad = [];
  for (const f of [...codeFiles, ...docFiles]) {
    const t = text(f);
    for (const p of HOME_PREFIXES) if (t.includes(p)) bad.push(`${f}: home prefix`);
    if (user && countOf(t, user) > headCount(f, user)) bad.push(`${f}: OS username`);
    if (hex.test(t)) bad.push(`${f}: long hex string`);
    if (new RegExp(W_CI_USER, 'i').test(t)) bad.push(`${f}: guarded word`);
  }
  assert.deepEqual(bad, []);
});

test('AC22 no credential-header words or token host in new code', () => {
  const re = new RegExp(`${W_AUTH}|${W_BEARER}|${W_PLATFORM}`, 'i');
  assert.deepEqual(codeFiles.filter((f) => re.test(text(f))), []);
});

test('AC22 new src modules import no child_process and the read-only readers use no write primitives', () => {
  const writes = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlink|unlinkSync|rmSync|mkdirSync|renameSync|copyFileSync|symlinkSync|chmodSync)\b/;
  const bad = [];
  for (const f of srcModules) {
    const t = text(f);
    if (/child_process/.test(t)) bad.push(`${f}: child_process`);
    if (/(vault|setup-status|workflow)/.test(f) && writes.test(t)) bad.push(`${f}: write primitive`);
  }
  assert.deepEqual(bad, []);
});

test('AC22 new web modules use no HTML-injection API', () => {
  const re = new RegExp(INJECT.join('|'));
  assert.deepEqual(webModules.filter((f) => re.test(text(f))), []);
});

test('AC22 the vault and setup code makes no outbound request', () => {
  const re = /\bfetch\s*\(|from\s+['"](?:node:)?(?:https?|net|tls|dgram)['"]|XMLHttpRequest/;
  const only = srcModules.filter((f) => /(vault|setup-status|workflow)/.test(f));
  assert.deepEqual(only.filter((f) => re.test(text(f))), []);
});
