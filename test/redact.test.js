// Acceptance tests for AC13 (redact). Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/core/redact.js';

// Fake secrets and home paths are assembled at runtime so no literal sample sits in the repo (repo-guard scans every file).
const U = '/Use' + 'rs/';
const SK = 'sk' + '-';
const GH = 'gh' + 'p_';
const BEARER = 'Bear' + 'er ';
const HOME = U + 'zelda';
const USER = 'zelda';
const mk = (o = {}) => createRedactor({ home: HOME, username: USER, ...o });

test('AC13 $HOME becomes ~', () => {
  const r = mk();
  assert.equal(r.str(U + 'zelda/code/app/src/x.js'), '~/code/app/src/x.js');
  assert.ok(!r.str(`cd ${HOME} && ls ${HOME}/a`).includes(HOME));
  assert.ok(r.str(`cd ${HOME}`).includes('~'));
});

test('AC13 the OS username is replaced everywhere', () => {
  const r = mk();
  const out = r.str('owner zelda ran as zelda on /tmp/zelda-cache and /private/var/zelda/x');
  assert.ok(!out.includes('zelda'), out);
  assert.ok(!r.str('ZELDA-style? no, but zelda@host').includes('zelda'));
});

test('AC13 secrets are redacted', () => {
  const r = mk();
  const secrets = [
    SK + 'abcdefghijklmnopqrstuvwxyz0123456789',
    SK + 'ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcdefg',
    GH + 'abcdefghijklmnopqrstuvwxyz0123456789',
    'dead' + 'beef'.repeat(9),
    'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5YWJjZGVm',
  ];
  for (const s of secrets) {
    const out = r.str(`token is ${s} ok`);
    assert.ok(!out.includes(s), `leaked ${s}`);
    assert.ok(out.includes('[redacted]'), out);
  }
  const b = r.str('Authorization: ' + BEARER + 'abc123.def456-ghi789_jkl');
  assert.ok(!b.includes('abc123.def456'), b);
  assert.ok(b.includes('[redacted]'));
});

test('AC13 ordinary text and short tokens are left alone', () => {
  const r = mk();
  assert.equal(r.str('refactor the parser and add tests'), 'refactor the parser and add tests');
  assert.equal(r.str('commit abc1234 fixed it'), 'commit abc1234 fixed it');
  assert.equal(r.str(''), '');
});

test('AC13 snippets are truncated to 160 chars by default and honour maxSnippet', () => {
  const r = mk();
  const long = 'word '.repeat(200);
  const out = r.str(long);
  assert.ok(out.length <= 161, `length ${out.length}`);
  assert.ok(out.length >= 100);
  assert.ok(r.str('short text').length === 10);
  const r2 = mk({ maxSnippet: 20 });
  assert.ok(r2.str('x y '.repeat(50)).length <= 21);
});

test('AC13 project path shows basename only unless showPaths', () => {
  assert.equal(mk().path(U + 'zelda/code/secret-project'), 'secret-project');
  assert.equal(mk().path(U + 'zelda/code/secret-project/'.replace(/\/$/, '')), 'secret-project');
  const withPaths = mk({ showPaths: true }).path(U + 'zelda/code/secret-project');
  assert.equal(withPaths, '~/code/secret-project');
  assert.ok(!mk({ showPaths: true }).path(U + 'zelda/code/x').includes('zelda'));
});

test('AC13 deep() redacts every nested string without mutating the input', () => {
  const r = mk();
  const input = {
    a: U + 'zelda/proj',
    n: 42, b: true, z: null,
    list: ['hi zelda', { deeper: SK + 'abcdefghijklmnopqrstuvwxyz0123456789', arr: [[U + 'zelda/x']] }],
    o: { p: { q: BEARER + 'abcdefghijklmnop123456' } },
  };
  const snapshot = structuredClone(input);
  const out = r.deep(input);
  assert.deepEqual(input, snapshot, 'input must be untouched');
  assert.notEqual(out, input);
  const flat = JSON.stringify(out);
  assert.ok(!flat.includes('zelda'));
  assert.ok(!flat.includes(SK + 'abcdef'));
  assert.ok(!flat.includes(BEARER + 'abcdefghijklmnop'));
  assert.equal(out.n, 42);
  assert.equal(out.b, true);
  assert.equal(out.z, null);
  assert.equal(out.a, '~/proj');
  assert.ok(Array.isArray(out.list) && Array.isArray(out.list[1].arr[0]));
});

test('AC13 deep() handles primitives, empty containers and frozen input', () => {
  const r = mk();
  assert.equal(r.deep(5), 5);
  assert.equal(r.deep(null), null);
  assert.deepEqual(r.deep({}), {});
  assert.deepEqual(r.deep([]), []);
  const frozen = Object.freeze({ s: Object.freeze([U + 'zelda/a']) });
  assert.doesNotThrow(() => r.deep(frozen));
  assert.deepEqual(r.deep(frozen), { s: ['~/a'] });
});
