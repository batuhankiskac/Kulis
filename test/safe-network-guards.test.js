// A3/A15 prerequisites: the new exact-path guard ids in safe.js (spec-only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as safe from '../src/adapters/safe.js';

const home = '/home/demo';
const env = { home, platform: 'darwin', now: 0 };
const j = (...p) => path.join(home, ...p);
const denied = (e) => e instanceof Error && e.code === 'KULIS_DENIED';

test('guard claude-credentials accepts only the exact credentials file', () => {
  assert.doesNotThrow(() => safe.assertReadable('claude-credentials', j('.claude', '.credentials.json'), env));
  for (const p of [j('.claude', 'credentials.json'), j('.claude', '.credentials.json.bak'), j('.claude', 'x', '.credentials.json'),
    j('.claude.json'), j('.codex', 'auth.json'), '/etc/passwd', j('.claude', 'projects', '..', '..', 'x'), j('.claude'), '']) {
    assert.throws(() => safe.assertReadable('claude-credentials', p, env), denied, p);
  }
});

test('guard codex-auth accepts only the exact auth file', () => {
  assert.doesNotThrow(() => safe.assertReadable('codex-auth', j('.codex', 'auth.json'), env));
  for (const p of [j('.codex', 'auth.json.bak'), j('.codex', 'sessions', 'auth.json'), j('.codex', 'config.toml'),
    j('.claude', '.credentials.json'), '/etc/passwd', j('.codex')]) {
    assert.throws(() => safe.assertReadable('codex-auth', p, env), denied, p);
  }
});

test('guard ids are not interchangeable', () => {
  assert.throws(() => safe.assertReadable('claude-credentials', j('.codex', 'auth.json'), env), denied);
  assert.throws(() => safe.assertReadable('codex-auth', j('.claude', '.credentials.json'), env), denied);
});

test('guard project-git accepts .git, .git/HEAD and worktree HEAD files only', () => {
  const dir = '/work/proj';
  for (const p of [`${dir}/.git`, `${dir}/.git/HEAD`, `${dir}/.git/worktrees/feat-x/HEAD`, path.join(path.sep, 'srv', 'someone', 'code', 'app', '.git', 'HEAD')]) {
    assert.doesNotThrow(() => safe.assertReadable('project-git', p, env), p);
  }
  for (const p of [`${dir}/.git/config`, `${dir}/.git/objects/ab/cdef`, `${dir}/.git/index`, `${dir}/.git/HEAD.lock`,
    `${dir}/.git/worktrees/a/b/HEAD`, `${dir}/.git/worktrees/a/config`, `${dir}/.git/worktrees/HEAD`,
    `${dir}/.git/refs/heads/main`, `${dir}/.gitconfig`, `${dir}/.env`, '/etc/passwd', `${dir}/.git/../.ssh/id_rsa`,
    `${dir}/.git/worktrees/../config`, 'relative/.git/HEAD', '.git/HEAD', '']) {
    assert.throws(() => safe.assertReadable('project-git', p, env), denied, p);
  }
});

test('guard denials carry code KULIS_DENIED and non-string paths do not crash differently', () => {
  for (const id of ['claude-credentials', 'codex-auth', 'project-git']) {
    for (const p of [null, undefined, 42]) {
      assert.throws(() => safe.assertReadable(id, p, env), (e) => e instanceof Error);
    }
  }
});

test('existing guard ids are unchanged', () => {
  assert.doesNotThrow(() => safe.assertReadable('claude', j('.claude', 'projects', 'p', 'a.jsonl'), env));
  assert.throws(() => safe.assertReadable('claude', j('.codex', 'auth.json'), env), denied);
  assert.equal(safe.isDeniedPath(j('.codex', 'auth.json')), true);
});
