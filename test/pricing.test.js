// Acceptance tests for AC10 (pricing). Written from the spec only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const bundledPath = fileURLToPath(new URL('../pricing/pricing.json', import.meta.url));

test('AC10 pricing.json carries an updated date', () => {
  const raw = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
  assert.equal(typeof raw.updated, 'string');
  assert.ok(!Number.isNaN(Date.parse(raw.updated)), 'updated must parse as a date');
});
