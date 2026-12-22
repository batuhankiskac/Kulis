// R95: bug-hunt round 95 regression tests (see .bughunt/ledger.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('R95-01 the web client deletes tombstoned sessions instead of storing them', () => {
  const src = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const i = src.indexOf("case 'patch'");
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 600), /removed === true\) state\.sessions\.delete/);
});
