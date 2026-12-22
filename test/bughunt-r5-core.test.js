// Bug hunt round 5 regression tests (ids from .bughunt/ledger.md).
import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';

test('R14-08 every percent display goes through roundPct (no real value shown as 0% or 100%)', async () => {
  const fs = await import('node:fs');
  const src = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  for (const p of ['web/app.js', 'web/views/sessions.js']) assert.doesNotMatch(src(p), /\$\{Math\.round\([\w.]*pct\)\}%/i, p);
  assert.doesNotMatch(src('native/KulisWindow.swift').replace(/func pctText.*/, ''), /Int\([\w$]+\.rounded\(\)\)\)%/, 'menu bar');
});
