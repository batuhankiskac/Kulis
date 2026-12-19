// Integration checks for the new Kulis features: demo API endpoints, budget config wiring and the Curtain runs masker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp } from '../src/app.js';
import { createCurtain } from '../web/lib/curtain.js';

const get = async (port, p) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Accept: 'application/json' } });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test('demo API: budget, waiting, workflows, archive, hotspots, film usage and limit samples', { timeout: 30_000 }, async () => {
  const home = path.join(os.tmpdir(), `kulis-new-features-demo-${process.pid}`);
  const app = await startApp({ home, port: 0, demo: true, notify: false });
  try {
    const budget = await get(app.port, '/api/budget');
    assert.equal(budget.status, 200);
    assert.equal(budget.body.configured, true);
    for (const k of ['today', 'd7', 'd30']) {
      const w = budget.body.windows[k];
      assert.ok(['none', 'ok', 'warn', 'over'].includes(w.level), k);
      assert.ok(w.spentUsd === null || number(w.spentUsd), k);
      assert.ok(w.budgetUsd === null || w.budgetUsd > 0, k);
    }
    assert.equal(typeof budget.body.anomaly.flagged, 'boolean');

    const waiting = await get(app.port, '/api/waiting');
    assert.equal(waiting.status, 200);
    assert.equal(waiting.body.totals.waiting, waiting.body.queue.length);
    assert.ok(waiting.body.queue.length >= 2);
    for (const q of waiting.body.queue) {
      assert.ok(['input', 'permission', 'stalled'].includes(q.kind));
      assert.ok(q.waitedMs >= 0);
      assert.notEqual(q.kind, 'tool-quiet');
    }
    assert.ok(Array.isArray(waiting.body.byHarness));
    assert.ok(waiting.body.totals.resolvedToday >= 0);

    const runs = await get(app.port, '/api/runs');
    assert.equal(runs.status, 200);
    assert.ok(runs.body.runs.length >= 1);
    for (const r of runs.body.runs) {
      assert.ok(typeof r.sessionId === 'string' && r.sessionId);
      assert.ok(Array.isArray(r.phases));
      for (const p of r.phases) assert.ok(['completed', 'in_progress', 'pending'].includes(p.status), p.status);
      assert.equal(typeof r.done, 'boolean');
      assert.ok(Array.isArray(r.agents));
      assert.ok(r.cost && typeof r.cost === 'object');
    }

    const archive = await get(app.port, '/api/archive?days=30');
    assert.equal(archive.status, 200);
    assert.equal(archive.body.days, 30);
    assert.ok(archive.body.sessions.length >= 1);
    assert.ok(archive.body.sessions.length <= 200);
    for (const s of archive.body.sessions.slice(0, 20)) {
      assert.match(s.h, /^[0-9a-f]{12}$/);
      assert.ok(!('id' in s) && !('title' in s) && !('path' in s), 'archive carries no raw id, title or path');
      assert.ok(typeof s.ts === 'number' && typeof s.harness === 'string');
      assert.ok(s.project === null || (typeof s.project === 'string' && !/[\\/]/.test(s.project)));
    }

    const projects = await get(app.port, '/api/projects?range=30d');
    assert.equal(projects.status, 200);
    assert.ok(projects.body.projects.length >= 1);
    const key = projects.body.projects[0].key;
    const hot = await get(app.port, `/api/hotspots?key=${encodeURIComponent(key)}`);
    assert.equal(hot.status, 200);
    assert.ok(Array.isArray(hot.body.files) && hot.body.files.length >= 1);
    for (let i = 1; i < hot.body.files.length; i++) assert.ok(hot.body.files[i - 1].edits >= hot.body.files[i].edits);
    for (const f of hot.body.files.slice(0, 20)) {
      assert.ok(typeof f.path === 'string' && f.path && !/[\\/]/.test(f.path), 'hot file path is shortened');
      assert.ok(f.edits >= 1 && f.sessions >= 1 && f.conflicts >= 0);
    }
    assert.equal((await get(app.port, '/api/hotspots')).status, 404);
    assert.equal((await get(app.port, '/api/hotspots?key=no-such-project')).body.files.length, 0);

    const limits = await get(app.port, '/api/limits');
    const wins = limits.body.providers.flatMap((p) => p.windows ?? []);
    assert.ok(wins.some((w) => Array.isArray(w.samples) && w.samples.length >= 1));
    for (const w of wins.filter((x) => Array.isArray(x.samples))) {
      for (const s of w.samples) {
        assert.equal(s.length, 2);
        assert.ok(Number.isFinite(s[0]) && Number.isFinite(s[1]));
      }
    }

    const summary = await get(app.port, '/api/summary');
    assert.ok(Array.isArray(summary.body.active));
    assert.ok(summary.body.active.length <= 12);
    for (const a of summary.body.active) {
      assert.ok(typeof a.id === 'string' && typeof a.harness === 'string' && typeof a.label === 'string' && a.label);
      assert.equal(a.status, 'running');
    }

    const snap = await get(app.port, '/api/snapshot');
    const withUsage = snap.body.sessions.find((s) => ((s.tokens?.in ?? 0) + (s.tokens?.out ?? 0)) > 0 && s.id);
    assert.ok(withUsage, 'a demo session with usage exists');
    const det = await get(app.port, `/api/session?id=${encodeURIComponent(withUsage.id)}`);
    assert.equal(det.status, 200);
    assert.ok(Array.isArray(det.body.usage) && det.body.usage.length >= 1);
    for (const u of det.body.usage.slice(0, 10)) {
      assert.ok(Number.isFinite(u.ts));
      assert.ok(u.tokens && typeof u.tokens === 'object');
      assert.ok(u.apiEquivalentUsd === null || Number.isFinite(u.apiEquivalentUsd));
    }

    assert.equal(fs.existsSync(home), false, 'demo touched no home dir');
  } finally {
    await app.close();
  }
});

test('budget override file is read without starting network and reflected by /api/budget', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-new-features-budget-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const budgetPath = path.join(dir, 'budget.json');
  fs.writeFileSync(budgetPath, JSON.stringify({ dailyUsd: 5, weeklyUsd: 30, monthlyUsd: 100, projects: { demo: 12 }, warnPct: 75, critPct: 110 }));
  const app = await startApp({ home, port: 0, notify: false, history: false, budgetOverridePath: budgetPath });
  try {
    const r = await get(app.port, '/api/budget');
    assert.equal(r.status, 200);
    assert.equal(r.body.configured, true);
    assert.equal(r.body.warnPct, 75);
    assert.equal(r.body.critPct, 110);
    assert.equal(r.body.windows.today.budgetUsd, 5);
    assert.equal(r.body.windows.d7.budgetUsd, 30);
    assert.equal(r.body.windows.d30.budgetUsd, 100);
    assert.ok(Array.isArray(r.body.projects));
    assert.ok(r.body.projects.some((p) => p.name === 'demo' && p.budgetUsd === 12));
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('curtain masks workflow runs: labels, titles, projects, phases and agent labels', () => {
  const c = createCurtain();
  const masked = c.maskRuns({
    runs: [{
      key: 'sess-secret|run-secret', sessionId: 'sess-secret', runId: 'run-secret',
      label: 'Claude Code · secret launch plan', title: 'secret launch plan', project: 'secret-project',
      model: 'claude-sonnet-4-5', current: 'Review secret plan', done: 0, durationMs: 12345,
      phases: [{ title: 'Implement secret plan', status: 'completed' }, { title: 'Review secret plan', status: 'in_progress' }],
      agents: [{ label: 'security-reviewer', phase: 'Review secret plan', active: true, startedAt: 1000, resultAt: null }],
      cost: { apiEquivalentUsd: 1.25, billedUsd: null, basis: 'notional' },
    }],
  });
  const text = JSON.stringify(masked);
  for (const leak of ['secret launch plan', 'secret-project', 'Review secret plan', 'Implement secret plan', 'security-reviewer', 'run-secret']) {
    assert.ok(!text.includes(leak), `leaked ${leak}`);
  }
  const r = masked.runs[0];
  assert.match(r.label, /^Agent \d+$/);
  assert.match(r.project, /^Project \d+$/);
  assert.equal(r.key, 'run');
  assert.equal(r.model, 'claude-sonnet-4-5');
  assert.equal(r.durationMs, 12345);
  assert.equal(r.cost.apiEquivalentUsd, 1.25);
  assert.match(r.phases[0].title, /^Phase \d+$/);
  assert.match(r.agents[0].label, /^Subagent \d+$/);
  assert.equal(r.agents[0].active, true);
  assert.deepEqual(c.maskRuns({ runs: null }), { runs: null }, 'malformed input stays safe');
});

function number(v) { return typeof v === 'number' && Number.isFinite(v); }
