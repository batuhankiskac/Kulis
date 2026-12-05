// AC2: safe-path denylist/allowlist and sqlite table guard (spec-only tests).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as safe from '../src/adapters/safe.js';

const home = '/home/demo';
const env = { home, platform: 'darwin', now: 0 };
const j = (...p) => path.join(home, ...p);

test('AC2 isDeniedPath denies secrets and config inside agent dirs', () => {
  const denied = [
    j('.claude', 'sessions', '123.key'), j('.omp', 'agent', 'server.key'),
    j('.codex', 'auth.json'), j('.vibe', 'auth_state.json'), j('.claude', 'x', 'my-credentials.json'),
    j('.codex', 'credential_store'), j('.omp', 'agent', 'oauth.json'), j('.gemini', 'oauth_creds.json'),
    j('.omp', 'agent', 'model-cache.json'), j('.claude', 'cache.json'), j('.claude', 'whoami.json'),
    j('.codex', 'whoami'), j('.codex', 'config.toml'), j('.vibe', 'config.toml'), j('.omp', 'agent', 'config.json'),
    j('.codex', 'config.local.toml'), j('proj', '.env'), j('proj', '.env.local'), j('.claude', '.env.production'),
  ];
  for (const p of denied) assert.equal(safe.isDeniedPath(p), true, `should deny ${p}`);
});

test('AC2 isDeniedPath allows ordinary transcripts', () => {
  const ok = [j('.claude', 'projects', '-home-demo-x', 'abc.jsonl'), j('.claude', 'sessions', '123.json'),
    j('.codex', 'sessions', '2026', '01', 'rollout-1.jsonl'), j('.omp', 'agent', 'sessions', 'x', 'a.jsonl')];
  for (const p of ok) assert.equal(safe.isDeniedPath(p), false, `should allow ${p}`);
});

test('AC2 isAllowedPath requires a location under the adapter roots', () => {
  assert.equal(safe.isAllowedPath('claude', j('.claude', 'projects', 'p', 'a.jsonl'), env), true);
  assert.equal(safe.isAllowedPath('claude', '/etc/passwd', env), false);
  assert.equal(safe.isAllowedPath('claude', j('Documents', 'notes.jsonl'), env), false);
  assert.equal(safe.isAllowedPath('claude', j('.claude', 'sessions', '1.key'), env), false);
});

test('AC2 assertReadable throws KULIS_DENIED for denied or non-allowlisted paths', () => {
  const bad = [j('.claude', 'sessions', '1.key'), '/etc/passwd', j('.codex', 'auth.json'), j('.claude', 'projects', '..', '..', 'Documents', 'x.jsonl')];
  for (const p of bad) {
    assert.throws(() => safe.assertReadable('claude', p, env), (e) => e instanceof Error && e.code === 'KULIS_DENIED', p);
  }
  assert.doesNotThrow(() => safe.assertReadable('claude', j('.claude', 'projects', 'p', 'a.jsonl'), env));
});

test('AC2 guardTable enforces the allowlist and the secret-name regex', () => {
  assert.equal(safe.guardTable('model_usage'), 'model_usage');
  assert.equal(safe.guardTable('usage_history'), 'usage_history');
  for (const t of ['auth_tokens', 'credentials', 'api_key', 'secrets', 'AUTH_x', 'token_store', 'my_Keys', 'conversations', 'messages', '', 'model_usage; DROP TABLE x']) {
    assert.throws(() => safe.guardTable(t), (e) => e.code === 'KULIS_DENIED', t);
  }
});

test('AC2 safeSelect reads only guarded tables with explicit columns', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE model_usage (id INTEGER PRIMARY KEY, model TEXT, secret_col TEXT)');
  db.exec('CREATE TABLE auth_tokens (id INTEGER PRIMARY KEY, token TEXT)');
  for (let i = 1; i <= 5; i++) db.prepare('INSERT INTO model_usage (model, secret_col) VALUES (?, ?)').run('m' + i, 'S');
  db.exec("INSERT INTO auth_tokens (token) VALUES ('sk-SENTINEL')");
  const rows = safe.safeSelect(db, 'model_usage', ['id', 'model'], { afterRowid: 2, limit: 2 });
  assert.deepEqual(rows.map((r) => r.id), [3, 4]);
  for (const r of rows) assert.equal('secret_col' in r, false);
  assert.throws(() => safe.safeSelect(db, 'auth_tokens', ['token'], {}), (e) => e.code === 'KULIS_DENIED');
  assert.throws(() => safe.safeSelect(db, 'model_usage', ['*'], {}));
  assert.throws(() => safe.safeSelect(db, 'model_usage', [], {}));
  db.close();
});

test('AC2 symlinks inside an allowed root cannot reach denied targets', async () => {
  const fsm = await import('node:fs');
  const os = await import('node:os');
  const root = fsm.mkdtempSync(path.join(os.tmpdir(), 'kulis-sym-'));
  try {
    const e = { home: root, platform: 'darwin', now: 0 };
    fsm.mkdirSync(path.join(root, '.claude', 'sessions'), { recursive: true });
    fsm.mkdirSync(path.join(root, '.claude', 'projects', 'p'), { recursive: true });
    fsm.writeFileSync(path.join(root, '.claude', '.credentials.json'), '{}');
    fsm.writeFileSync(path.join(root, '.claude', 'real.jsonl'), '{}\n');
    const l1 = path.join(root, '.claude', 'sessions', '123.json');
    const l2 = path.join(root, '.claude', 'projects', 'p', 'x.jsonl');
    const l3 = path.join(root, '.claude', 'projects', 'p', 'y.jsonl');
    fsm.symlinkSync(path.join(root, '.claude', '.credentials.json'), l1);
    fsm.symlinkSync(path.join(root, '.claude', '.credentials.json'), l2);
    fsm.symlinkSync(path.join(root, '.claude', 'real.jsonl'), l3); // outside allowed roots
    for (const l of [l1, l2, l3]) {
      assert.throws(() => safe.assertReadable('claude', l, e), (x) => x.code === 'KULIS_DENIED', l);
    }
    const ok = path.join(root, '.claude', 'projects', 'p', 'ok.jsonl');
    fsm.writeFileSync(ok, '{}\n');
    safe.assertReadable('claude', ok, e);
  } finally {
    fsm.rmSync(root, { recursive: true, force: true });
  }
});
