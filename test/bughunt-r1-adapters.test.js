// Regression tests for bug-hunt round 1 (A1-A3). Secret-looking samples are assembled at runtime (repo-guard).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/core/redact.js';
import { clip, isInjectedWrapper } from '../src/adapters/safe.js';
import claude from '../src/adapters/claude.js';
import codex from '../src/adapters/codex.js';

const U = '/Use' + 'rs/';
const r = createRedactor({ home: U + 'zed', username: 'zed' });
const j = (...a) => a.join('');
const SECRETS = {
  envAssign: [j('export DB_PASS', 'WORD=hunter2', 'hunter2'), 'hunter2'],
  apiKeyEnv: [j('API_', 'KEY=abcd1234'), 'abcd1234'],
  glpat: [j('glp', 'at-abcdefghij0123456789'), 'abcdefghij0123'],
  npm: [j('np', 'm_abcdefghijklmnopqrstuvwxyz0123456789'), 'abcdefghijklmnop'],
  hf: [j('HF token h', 'f_abcdefghijklmnopqrstuvwxyzabcdefgh'), 'abcdefghijklmnop'],
  basic: [j('Authorization: Bas', 'ic dXNlcjpwYXNzd29yZA=='), 'dXNlcjpw'],
  urlpw: [j('postgres://admin:', 's3cretpw@db.example.com/x'), 's3cretpw'],
  pem: [j('-----BEGIN PRIV', 'ATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----'), 'MIIEvQ'],
  asia: [j('AS', 'IAIOSFODNN7EXAMPLE'), 'ASIAIOSF'],
  awsSecret: [j('aws_secret_acc', 'ess_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'), 'wJalrXUtn'],
};
for (const [k, [v, sec]] of Object.entries(SECRETS)) {
  test(`A1 ${k} is redacted`, () => { const o = r.str(v, 500); assert.ok(!o.includes(sec), o); });
}
test('A1 secret assignment keeps the name', () => {
  assert.match(r.str(j('export DB_PASS', 'WORD=hunter2hunter2')), /DB_PASSWORD=\[redacted\]/);
  assert.match(r.str('postgres://admin:s3cretpw@db.example.com/x'), /admin:\[redacted\]@db\.example\.com\/x/);
});
test('A1 non-secrets stay readable', () => {
  for (const s of ['TOKEN_COUNT=500', 'max_tokens=4096', 'tokens=12345', 'fix the login password prompt please',
    'see ' + U + 'zed/src/app/main.js and commit 1a2b3c4', 'https://example.com/a/b?x=1', 'user@host:~/dir', 'password reset flow']) {
    assert.equal(r.str(s), s.split(U + 'zed').join('~'));
  }
});
test('A2 clip and redactor.str keep strings well-formed', () => {
  for (let n = 5; n < 12; n++) {
    assert.ok(clip('😀'.repeat(100), n).isWellFormed());
    assert.ok(r.str('😀'.repeat(200), n).isWellFormed());
  }
});
const userEv = (content) => ({ obj: { type: 'user', uuid: 'u', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content } }, offset: 0 });
const isMsg = (ev) => ev.some((e) => e.type === 'message' && e.role === 'user');
test('A3 claude keeps "<T> ..." prompts but drops wrappers', () => {
  const parse = (c) => claude.parse({ path: '/h/s.jsonl', sessionHint: 's' }, [userEv(c)], {});
  assert.ok(isMsg(parse('<T> generics break my build, fix it')));
  assert.ok(!isMsg(parse('<system-reminder>x</system-reminder>')));
  assert.ok(!isMsg(parse('<command-name>/clear</command-name>')));
});
test('A3 codex keeps "<T> ..." prompts but drops wrappers', () => {
  const line = (t) => ({ obj: { type: 'response_item', timestamp: '2026-01-01T00:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] } }, offset: 0 });
  const parse = (t) => codex.parse({ path: '/h/rollout.jsonl', sessionHint: 's' }, [line(t)], {});
  assert.ok(isMsg(parse('<T> generics break my build, fix it')));
  assert.ok(!isMsg(parse('<environment_context>\n<cwd>/x</cwd>\n</environment_context>')));
});
test('A3 isInjectedWrapper', () => {
  assert.equal(isInjectedWrapper('<T> hi'), false);
  assert.equal(isInjectedWrapper('<div> broken'), false);
  assert.equal(isInjectedWrapper('<user_instructions>abc'), true);
  assert.equal(isInjectedWrapper('<foo>x</foo>'), true);
});
