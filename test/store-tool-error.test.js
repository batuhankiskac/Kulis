/** The store ignores 'tool_error' events: no session, no activity, no status change. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/core/store.js';

test('tool_error never creates a session or touches status', () => {
  const store = createStore({ now: () => 1000 });
  store.apply([{ key: 'k1', harness: 'claude', sessionId: 'ghost', ts: 500, type: 'tool_error', sig: 'deadbeef' }]);
  assert.equal(store.get('ghost'), undefined);
  store.apply([{ key: 's', harness: 'claude', sessionId: 'a', ts: 100, type: 'session', cwd: '/w/p' }]);
  const before = JSON.stringify(store.list());
  store.apply([{ key: 'k2', harness: 'claude', sessionId: 'a', ts: 900, type: 'tool_error', sig: 'deadbeef' }]);
  assert.equal(JSON.stringify(store.list()), before);
});
