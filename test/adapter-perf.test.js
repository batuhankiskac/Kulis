// Lane L2 acceptance tests: AC10 (omp), AC11 (claude + codex estimates), AC21 (docs/ADAPTERS.md).
// Written from the spec only; JSONL is built inline. Field placement for omp message records is probed on both
// the message and the record so the tests do not depend on one particular harness shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

const rmLater = [];
test.after(() => { for (const d of rmLater) rm(d); });

// ------------------------------------------------------------------ AC21 docs

test('AC21 docs/ADAPTERS.md documents the optional usage fields and the measured/estimated rules', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const t = fs.readFileSync(path.join(root, 'docs', 'ADAPTERS.md'), 'utf8');
  for (const f of ['durationMs', 'ttftMs', 'speedBasis', 'reasoningTokens', 'errorStatus', 'errorText']) assert.ok(t.includes(f), `documents ${f}`);
  assert.match(t, /measured/i);
  assert.match(t, /estimated/i);
  assert.match(t, /parallel/i, 'parallel tool results rule');
  assert.match(t, /optional/i);
});
