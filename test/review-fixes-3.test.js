// Review fixes: progress reaches the HTTP snapshot; the index exposes aliases for client-side link resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../src/app.js';

test('review: demo /api/snapshot sessions carry progress', async () => {
  const app = await startApp({ port: 0, demo: true, notify: false });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    const res = await fetch(`http://127.0.0.1:${app.port}/api/snapshot`);
    const snap = await res.json();
    const withProg = snap.sessions.filter((s) => s.progress);
    assert.ok(withProg.length >= 3, 'progress present: ' + withProg.length);
    assert.ok(!('percent' in withProg[0].progress));
  } finally { await app.close(); }
});
