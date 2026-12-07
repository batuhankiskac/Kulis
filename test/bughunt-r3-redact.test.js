// Regression tests for bug-hunt round 3 (redaction + wrapper detection). Secret-looking samples are assembled at
// runtime (repo-guard).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/core/redact.js';
import { isInjectedWrapper } from '../src/adapters/safe.js';

const U = '/Use' + 'rs/';
const r = createRedactor({ home: U + 'zed', username: 'zed' });
const j = (...a) => a.join('');
const PW = 'PASS' + 'WORD';
const AUTHZ = 'Author' + 'ization: ';

// [input, fragments that must disappear, exact expected output (optional)]
const MUST_SCRUB = [
  // tight NAME=value: the value is scrubbed even when it shares words with the name
  [j('docker run -e POSTGRES_', PW, '=postgres_prod_9x -e REDIS_', PW, '=redis-Pr0d-K3y img'), ['prod_9x', 'Pr0d-K3y'],
    j('docker run -e POSTGRES_', PW, '=[redacted] -e REDIS_', PW, '=[redacted] img')],
  [j('export DB_', PW, '=MyPass_2024 ADMIN_TOK', 'EN=Token-ab12'), ['MyPass', 'ab12'], j('export DB_', PW, '=[redacted] ADMIN_TOK', 'EN=[redacted]')],
  [j(PW, '=abc,def123LEAK'), ['abc', 'LEAK'], j(PW, '=[redacted]')],
  [j(PW, '=Hunter.Two'), ['Hunter'], j(PW, '=[redacted]')],
  // dotted prefixes, ENV_ prefix, concatenated names
  [j("process.env.DB_", PW, " = 'hunter2!'"), ['hunter2'], j("process.env.DB_", PW, " = '[redacted]'")],
  [j('ENV_SEC', 'RET=abc123xyz'), ['abc123xyz'], j('ENV_SEC', 'RET=[redacted]')],
  [j('PG', PW, '=hunter2x psql -h db -U app'), ['hunter2x'], j('PG', PW, '=[redacted] psql -h db -U app')],
  [j('MYSQL_P', 'WD=hunter2x mysql'), ['hunter2x']],
  [j('GITHUBTOK', 'EN=abcd1234'), ['abcd1234']],
  // URL credentials: empty username, '@' inside the password
  [j('redis-cli -u redis://:', 's3cretPassw0rd@localhost:6379'), ['s3cret'], 'redis-cli -u redis://:[redacted]@localhost:6379'],
  [j('REDIS_URL=redis://:', 's3cretPassw0rd@cache:6379/0'), ['s3cret'], 'REDIS_URL=redis://:[redacted]@cache:6379/0'],
  [j('git remote set-url origin https://user:', 'p@ss1@github.com/o/r'), ['ss1', 'p@'], 'git remote set-url origin https://user:[redacted]@github.com/o/r'],
  // escaped quote inside a quoted value
  [j('{"pass', 'word":"ab\\"cdLEAKTAIL"}'), ['LEAKTAIL', 'cd'], j('{"pass', 'word":"[redacted]"}')],
  // short base64 in a header context
  [j('curl -H "', AUTHZ, 'Bas', 'ic dXNlcjpwYXNz" https://x'), ['dXNlcjpwYXNz'], j('curl -H "', AUTHZ, 'Basic [redacted]" https://x')],
  // YAML-style loose value that shares words with the name
  [j('REDIS_', PW, ': redis-Pr0d-K3y'), ['Pr0d'], j('REDIS_', PW, ': [redacted]')],
];

const MUST_STAY = [
  'Add basic 404 handling and basic e2e tests', 'write a basic config.json and a basic re-render loop',
  'Implement Bearer-token refresh; see Basic 2.0 notes', 'Basic config-v2-with-defaults notes',
  'token=token', 'f(password=password)', 'password=self.password', 'token=lexer.next()', 'secret=true', 'PASSWORD=null',
  'PASSWORD=$PGPASS', 'TOKEN=${GH_TOKEN}', 'password=%s', 'password={{pw}}', 'password=<your-password>',
  'tests=5 pass=5 fail=0', 'TOKEN_ENV=GH_TOKEN', 'https://example.com:8080/a@b', 'ssh://git@host:22/x',
];

test('R3 must-scrub list', () => {
  for (const [input, frags, want] of MUST_SCRUB) {
    const out = r.str(input, 500);
    for (const f of frags) assert.ok(!out.includes(f), `${JSON.stringify(input)} -> ${JSON.stringify(out)} (leaks ${f})`);
    assert.ok(out.includes('[redacted]'), out);
    if (want !== undefined) assert.equal(out, want);
    assert.equal(r.str(out, 500), out, 'idempotent');
  }
});

test('R3 must-stay-intact list', () => {
  for (const s of MUST_STAY) assert.equal(r.str(s, 500), s, s);
});

test('R3 isInjectedWrapper: generic tags used as prose are real prompts', () => {
  for (const s of ['<image> elements in my SVG do not render', '<skill> tags are ignored by the parser', '<instructions> block is missing, add it',
    '<IMAGE> is broken']) assert.equal(isInjectedWrapper(s), false, s);
  for (const s of ['<image>', '<image name=[Image #1]>', '<skill>\n<name>x</name>\n</skill>', '<INSTRUCTIONS>\nx\n</INSTRUCTIONS>',
    '<skill>\n<name>x</name>\n<path>/a</path>', '<instructions>x</instructions>']) assert.equal(isInjectedWrapper(s), true, s);
});
