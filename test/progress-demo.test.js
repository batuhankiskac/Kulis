// AC17 (demo scenes) / AC22: the demo emits plan events for three sessions: workflow, task list, agents-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDemo } from '../src/demo.js';
import { createStore } from '../src/core/store.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const CFG = { idleMs: 90_000, finishMs: 300_000, graceMs: 20_000 };

function run() {
  const events = [];
  const demo = createDemo({ seed: 42, now: () => NOW, emit: (e) => events.push(...(Array.isArray(e) ? e : [e])) });
  demo.start();
  demo.stop();
  return events;
}
const sessionsOf = (events) => {
  const s = createStore({ now: () => NOW, cfg: CFG });
  s.apply(events);
  return JSON.parse(JSON.stringify(s.snapshot().sessions ?? []));
};

test('AC17 demo emits plan events for at least two sessions', () => {
  const ev = run();
  const bySession = new Map();
  for (const e of ev) if (e.plan) bySession.set(e.sessionId, (bySession.get(e.sessionId) ?? 0) + 1);
  assert.ok(bySession.size >= 2, `plan events from ${bySession.size} sessions`);
  assert.ok(ev.some((e) => e.plan && e.plan.source === 'workflow'));
  assert.ok(ev.some((e) => e.plan && e.plan.source === 'tasks'));
});

test('AC17 demo shows workflow, task-list and subagent-only progress on three sessions', () => {
  const list = sessionsOf(run());
  const withProgress = list.filter((s) => s.progress);
  const sources = new Set(withProgress.map((s) => s.progress.source));
  assert.ok(withProgress.length >= 3, `sessions with progress: ${withProgress.length}`);
  for (const k of ['workflow', 'tasks', 'agents']) assert.ok(sources.has(k), `missing ${k}`);
  const wf = withProgress.find((s) => s.progress.source === 'workflow').progress;
  assert.ok(wf.current && typeof wf.current === 'string');
  const tk = withProgress.find((s) => s.progress.source === 'tasks').progress;
  assert.ok(tk.total > 0);
  const ag = withProgress.find((s) => s.progress.source === 'agents').progress;
  assert.ok(ag.subagents.running + ag.subagents.finished > 0);
  assert.equal(ag.total, null);
});

test('AC17 demo progress is invented, percentage-free and deterministic', () => {
  const a = JSON.stringify(sessionsOf(run()).map((s) => s.progress ?? null));
  const b = JSON.stringify(sessionsOf(run()).map((s) => s.progress ?? null));
  assert.equal(a, b);
  assert.ok(!/pct|percent/i.test(a));
  assert.ok(!a.includes('/Use' + 'rs/'));
});

test('AC22 demo plan events carry only synthetic text without home paths', () => {
  const text = JSON.stringify(run().filter((e) => e.plan).map((e) => e.plan));
  assert.ok(!text.includes('/Use' + 'rs/') && !text.includes('/ho' + 'me/') || !/\/(Users|home)\/[a-z]/i.test(text.replace(/\/home\/demo/g, '')));
});
