// Regression tests for bug-hunt round 96 and later (see .bughunt/ledger.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walkFiles } from '../src/adapters/safe.js';

test('R96-02 files with the same mtime are read in path order', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r96-'));
  try {
    const at = new Date(Date.now() - 3600_000);
    for (const n of ['b/2.jsonl', 'a/9.jsonl', 'a/1.jsonl', 'c.jsonl']) {
      const p = path.join(root, n);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
      fs.utimesSync(p, at, at);
    }
    const got = walkFiles(root, { accept: () => true }).map((f) => f.rel.join('/'));
    assert.deepEqual(got, ['a/1.jsonl', 'a/9.jsonl', 'b/2.jsonl', 'c.jsonl']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
