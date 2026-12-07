// Regression tests for bug-hunt round 2 (R1-R5). Secret-looking samples are assembled at runtime (repo-guard).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/core/redact.js';
import { isInjectedWrapper, toMs } from '../src/adapters/safe.js';

const U = '/Use' + 'rs/';
const r = createRedactor({ home: U + 'zed', username: 'zed' });
const j = (...a) => a.join('');
const BEA = 'Bear' + 'er ';
const BAS = 'Bas' + 'ic ';

// [input, fragment that must disappear, exact expected output (optional)]
const MUST_SCRUB = [
  // round 1
  [j('export DB_PASS', 'WORD=hunter2hunter2'), 'hunter2', 'export DB_PASSWORD=[redacted]'],
  [j('API_', 'KEY=abcd1234'), 'abcd1234', 'API_KEY=[redacted]'],
  [j('glp', 'at-abcdefghij0123456789'), 'abcdefghij0123'],
  [j('np', 'm_abcdefghijklmnopqrstuvwxyz0123456789'), 'abcdefghijklmnop'],
  [j('HF token h', 'f_abcdefghijklmnopqrstuvwxyzabcdefgh'), 'abcdefghijklmnop'],
  [j('postgres://admin:', 's3cretpw@db.example.com/x'), 's3cretpw', 'postgres://admin:[redacted]@db.example.com/x'],
  [j('-----BEGIN PRIV', 'ATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----'), 'MIIEvQ'],
  [j('AS', 'IAIOSFODNN7EXAMPLE'), 'ASIAIOSF'],
  [j('aws_secret_acc', 'ess_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'), 'wJalrXUtn', 'aws_secret_access_key = [redacted]'],
  // R1: auth schemes keep their label
  [j('Authorization: ', BAS, 'dXNlcjpwYXNzd29yZA=='), 'dXNlcjpw', 'Authorization: Basic [redacted]'],
  [j('Authorization: ', BEA, 'abc.def'), 'abc.def', 'Authorization: Bearer [redacted]'],
  [j('curl -H "authorization: bearer ', 'a1b2c3d4e5"'), 'a1b2c3d4e5', 'curl -H "authorization: bearer [redacted]"'],
  // R2: quoted literals are scrubbed whole, spaces included
  [j('pass', 'word: "my long phrase here"'), 'long phrase', 'password: "[redacted]"'],
  [j('SECRET_', 'KEY="abc def ghij"'), 'def ghij', 'SECRET_KEY="[redacted]"'],
  [j('{"pass', 'word": "hunter2", "user": "x"}'), 'hunter2', '{"password": "[redacted]", "user": "x"}'],
  [j("token: '", "abc def'"), 'abc def', "token: '[redacted]'"],
  [j('SECRET_', 'KEY="abc def gh'), 'def gh', 'SECRET_KEY="[redacted]'], // clipped: no closing quote
  // R2: tight NAME=value (env, CLI flag, query string) and secret-shaped loose values
  [j('mysql --pass', 'word=letmein -u root'), 'letmein', 'mysql --password=[redacted] -u root'],
  [j('https://x.com/cb?code=1&tok', 'en=abcd1234&y=2'), 'abcd1234', 'https://x.com/cb?code=1&token=[redacted]&y=2'],
  [j('pass', 'word: hunter2'), 'hunter2', 'password: [redacted]'],
  [j('pass', 'word=hunter2x'), 'hunter2x', 'password=[redacted]'],
  [j('curl -H "X-Api-', 'Key: abc123def" x'), 'abc123def', 'curl -H "X-Api-Key: [redacted]" x'],
  [j('The tok', 'en: abcd1234 is it'), 'abcd1234', 'The token: [redacted] is it'],
];

const MUST_STAY = [
  // round 1
  'TOKEN_COUNT=500', 'max_tokens=4096', 'tokens=12345', 'fix the login password prompt please', 'password reset flow',
  'see ' + U + 'zed/src/app/main.js and commit 1a2b3c4', 'https://example.com/a/b?x=1', 'user@host:~/dir',
  // R1
  'Basic authentication is required here', 'Basic configuration steps', 'Bearer tokens expire after an hour',
  'Authorization: ' + BEA + '$TOKEN',
  // R2 code
  'token = lexer.next()', 'password: string', 'def f(password: str = None)', 'secret: true', 'auth_token: ${TOKEN}',
  'tokenizer: whitespace', 'api_key: SecretStr', 'password: Optional[str]', 'if token == "x":', 'this.token=token;',
  'GITHUB_TOKEN=$(gh auth token)', 'secret: process.env.SECRET', 'pass_rate=0.95', 'password_file=/run/pw',
  'const fn = (token) => token.trim()', 'password: ""',
  // R2 prose
  'The token: abcd efgh', 'API key: use the dashboard', 'Max tokens: 4096', 'Secret: keep it short',
];

test('R2 must-scrub list', () => {
  for (const [input, frag, want] of MUST_SCRUB) {
    const out = r.str(input, 500);
    assert.ok(!out.includes(frag), `${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
    assert.ok(out.includes('[redacted]'), out);
    if (want !== undefined) assert.equal(out, want);
  }
});

test('R2 must-stay-intact list', () => {
  for (const s of MUST_STAY) assert.equal(r.str(s, 500), s.split(U + 'zed').join('~'), s);
});

test('R2 redaction is idempotent (deep() over already redacted text)', () => {
  for (const [input] of MUST_SCRUB) {
    const once = r.str(input, 500);
    assert.equal(r.str(once, 500), once);
  }
});

test('R3 redaction stays linear on adversarial input', () => {
  const inputs = ['a-'.repeat(50000), 'a.'.repeat(50000), 'password'.repeat(20000), 'password: '.repeat(10000),
    'password='.repeat(10000), 'password="'.repeat(10000), BAS.repeat(20000), (BEA + 'a').repeat(20000), 'a://'.repeat(30000),
    'SECRET_A'.repeat(20000), 'token_'.repeat(20000), 'x'.repeat(100000) + ':', ' '.repeat(100000) + 'token'];
  for (const s of inputs) {
    const t = performance.now();
    r.str(s, 1e9);
    const ms = performance.now() - t;
    assert.ok(ms < 1500, `${JSON.stringify(s.slice(0, 20))}... took ${Math.round(ms)} ms`);
  }
});

test('R4 isInjectedWrapper: real wrappers are filtered', () => {
  for (const s of [
    '<system-reminder>x</system-reminder>', '<system-reminder>x', '<command-name>/clear</command-name>',
    '<local-command-stdout></local-command-stdout>', '<task-notification>\n<task-id>1</task-id>\n</task-notification>',
    '<environment_context>\n  <cwd>/x</cwd>\n</environment_context>', '<user_instructions>abc',
    '<permissions instructions>\nFile system\n</permissions instructions>', '<INSTRUCTIONS>\nx\n</INSTRUCTIONS>',
    '<image name=[Image #1]>', '<image>', '<skill>\n<name>x</name>\n</skill>', '<app-context>\n# Codex\n</app-context>',
    '<turn_aborted>\nThe user interrupted', '<multi_agent_mode>no</multi_agent_mode>', '<foo>x</foo>',
    '  <subagent_notification>\n{}\n</subagent_notification>  ',
  ]) assert.equal(isInjectedWrapper(s), true, s);
});

test('R4 isInjectedWrapper: real prompts that start with markup are kept', () => {
  for (const s of [
    '<T> generics break my build, fix it', '<div> broken', '<div>hi</div> fix this', '<my-widget> does not render',
    '<ROLE>\nAct as a reviewer\n</ROLE>\n<TASK>review x</TASK>', '<T extends X> fails to infer', 'plain prompt',
    '<foo>x</foo> and <foo>y</foo>? why', '', '<', '<>',
  ]) assert.equal(isInjectedWrapper(s), false, s);
  assert.equal(isInjectedWrapper(null), false);
});

test('R5 toMs rejects implausibly far-future timestamps but allows skew and reset times', () => {
  const now = Date.now();
  assert.equal(toMs('3000-01-01T00:00:00Z'), null);
  assert.equal(toMs(32503680000000), null);
  assert.equal(toMs(32503680000), null); // epoch seconds, year 3000
  assert.equal(toMs(now + 400 * 864e5), null);
  const skew = now + 5 * 60e3;
  assert.equal(toMs(skew), skew);
  const weekly = Math.floor((now + 7 * 864e5) / 1000);
  assert.equal(toMs(weekly), weekly * 1000);
  assert.equal(toMs('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(toMs(now + 3600e3, 60e3), null);
  assert.equal(toMs('nope'), null);
  assert.equal(toMs(undefined), null);
});
