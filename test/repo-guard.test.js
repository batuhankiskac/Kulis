// AC16 repo guards: privacy and no-network checks over tracked (and not-yet-ignored) files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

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
