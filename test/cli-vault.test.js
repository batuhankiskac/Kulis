// AC20: bin/kulis.js --vault parsing, usage text, native app forwarding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

test('AC20: the native window treats --vault as needing its own server', () => {
  const swift = readFileSync(join(repo, 'native', 'KulisWindow.swift'), 'utf8');
  const m = swift.match(/wantsOwn[\s\S]{0,600}/);
  assert.ok(m, 'wantsOwn present');
  assert.match(m[0], /--vault/);
});
