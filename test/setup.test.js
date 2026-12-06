// setup/ installer scenarios. The scenarios live in setup/test.sh (bash, because they exercise bash scripts);
// this file only runs them under `npm test` and guards the boundary between setup/ and the dashboard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

test('setup/test.sh: installer scenarios pass against fake claude and git', { skip: process.platform === 'win32' }, () => {
  let out;
  try { out = execFileSync('bash', [join(repo, 'setup', 'test.sh')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { assert.fail(`setup/test.sh failed:\n${e.stdout || ''}${e.stderr || ''}`); }
  assert.match(out, /all checks passed/);
  assert.doesNotMatch(out, /^FAIL/m);
});

test('the dashboard never reaches into setup/: no file under src, bin or web mentions it', () => {
  const walk = (d) => readdirSync(d).flatMap((e) => { const p = join(d, e); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const bad = ['src', 'bin', 'web'].flatMap((d) => walk(join(repo, d)))
    .filter((f) => /\.(m?js|html|css)$/.test(f) && /setup\/(install|doctor|test)\.sh/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(bad, []);
});
