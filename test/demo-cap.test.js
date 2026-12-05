// The demo's live scene must stay representative over time: a bounded number of live sessions (no pile-up of
// ended sessions sitting in the store's waiting/idle window), and subagent spawns announced by the parent's Task call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemo, DEMO_LIVE_CAP } from '../src/demo.js';
import { createStore } from '../src/core/store.js';

function run(minutes, seed = 42) {
  let T = Date.UTC(2026, 0, 10, 12, 0, 0);
  const hints = new Map();
  const store = createStore({ now: () => T });
  const evs = [];
  const d = createDemo({ seed, now: () => T, emit: (e) => { evs.push(...e); store.apply(e); }, liveHints: hints });
  d.start(); d.stop(); // opening scene only; ticks are driven by hand below
  const samples = [];
  for (let i = 1; i <= (minutes * 60) / 1.2; i++) {
    T += 1200; d.step(); store.tick(T, hints);
    assert.ok(d.liveCount() <= DEMO_LIVE_CAP, `demo-driven live ${d.liveCount()} > cap`);
    if (i % 50 === 0) {
      const live = store.list().filter((s) => s.status !== 'finished');
      const need = store.list().filter((s) => s.attention && s.attention.kind !== 'tool-quiet');
      samples.push({ live: live.length, need: need.length });
    }
  }
  return { samples, evs };
}

test('demo: live sessions stay within a realistic band over 30 minutes (no pile-up of ended sessions)', () => {
  const { samples } = run(30);
  const maxLive = Math.max(...samples.map((s) => s.live));
  const minLive = Math.min(...samples.map((s) => s.live));
  const maxNeed = Math.max(...samples.map((s) => s.need));
  assert.ok(maxLive <= 28, `max live ${maxLive}`);
  assert.ok(minLive >= 8, `min live ${minLive}`);
  assert.ok(maxNeed <= 10, `max needing the user ${maxNeed}`);
});

test('demo: finished subagents exit, and every live subagent spawn follows a Task call on its parent', () => {
  const { evs } = run(6, 7);
  const sessions = evs.filter((e) => e.type === 'session' && e.parentSessionId);
  assert.ok(sessions.length >= 3, 'subagents were spawned');
  for (const s of sessions) {
    const call = evs.find((e) => e.type === 'tool' && e.sessionId === s.parentSessionId && e.tool.name === 'Task' && e.ts <= s.ts && s.ts - e.ts < 5000);
    assert.ok(call, `Task call before ${s.sessionId}`);
    assert.ok(call.tool.summary.length <= 60, 'the delegation cue carries a short title only');
  }
  const ended = new Set(evs.filter((e) => e.type === 'end' && e.parentSessionId).map((e) => e.sessionId));
  const exited = new Set(evs.filter((e) => e.type === 'exit').map((e) => e.sessionId));
  assert.ok(ended.size > 0);
  for (const id of ended) assert.ok(exited.has(id), `subagent ${id} exited`);
});
